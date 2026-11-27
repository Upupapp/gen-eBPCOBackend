import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createApp } from '../src/bootstrap';
import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { loadConfig } from '../src/config/app-config';
import { StructuredLogger } from '../src/common/logging/logger';
import { TokenService } from '../src/modules/identity/application/token.service';
import { APPLICANT_SCOPES, StaffRole, scopesFor } from '../src/modules/identity/domain/account';
import { LifecycleStatus } from '../src/modules/applications/domain/lifecycle';
import { seedLguSettings } from './support/lgu-settings';

/**
 * Permit delivery (migration 070, owner request 2026-11-03): the citizen
 * chooses pick-up or delivery; the releasing officer hands the permit to a
 * courier with its tracking number; the citizen confirms receipt, which closes
 * the application. Unconfirmed, an officer closes it seven days after the
 * courier delivered it; a parcel that comes back is claimable at the office.
 */

const ENV: NodeJS.ProcessEnv = {
  EBPCO_ENVIRONMENT: 'staging',
  DATABASE_URL: 'postgres://ebpco@db.internal:5432/ebpco',
  OBJECT_STORE_ENDPOINT: 'https://objects.internal',
  OBJECT_STORE_BUCKET: 'ebpco-documents',
  MALWARE_SCANNER_URL: 'http://scanner.internal:3310',
  JWT_SIGNING_KEY: 'a-test-signing-key-of-at-least-32-chars',
  PASSWORD_PEPPER: 'a-test-pepper-of-at-least-32-characters',
  TOTP_ENCRYPTION_KEY: 'a-test-totp-key-of-at-least-32-characters',
  PUSH_TOKEN_ENCRYPTION_KEY: 'a-test-push-key-of-at-least-32-characters',
  RATE_LIMIT_MAX: '10000',
};

jest.setTimeout(90_000);

let app: NestFastifyApplication;
let db: SqlClient;
let citizen: string;
let citizenAccount: string;
let applicantId: string;
let releaser: { id: string; token: string };

const ADDRESS = {
  recipientName: 'Maria Elena Dela Cruz', recipientMobile: '0917 123 4567',
  addressLine: '12 Rizal Street, Purok 3', barangay: 'Poblacion Barangay I', city: 'San Jose', province: 'Batangas',
  postalCode: '4227', landmark: 'Beside the chapel',
};

const send = (method: 'GET' | 'POST' | 'PUT', url: string, token: string, payload?: unknown) =>
  app.inject({
    method, url,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function staff(role: StaffRole): Promise<{ id: string; token: string }> {
  const id = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                  values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`, [id, `${role}-${id.slice(0, 6)}@lgu.gov.ph`]);
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  await db.query("insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [id]);
  await db.query(
    'insert into staff_permit_access (account_id, permit_type, granted_by) select $1, permit_type, $1 from permit_types', [id]);
  const token = (await app.get(TokenService).issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  })).token;
  return { id, token };
}

const PATH: readonly LifecycleStatus[] = [
  'Submitted', 'Received', 'Document Verification', 'Under Evaluation', 'Assessed', 'Payment Submitted',
  'Payment Under Verification', 'Payment Verified', 'For Approval', 'Approved', 'Permit Generated',
];

/** An application whose permit has just been generated, as the issuing office leaves it. */
async function issued(): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by, form)
     values ($1,$2,$3,'Fencing Permit','New','Submitted',now(),$4,'{"applyingAs":"residential"}')`,
    [id, `E-BPCO-T-${id.slice(0, 6)}`, applicantId, citizenAccount]);
  for (const next of PATH.slice(1)) {
    if (next === 'Permit Generated') {
      await db.query(
        `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
         values ($1,$2,now(),$3)`, [id, `FP-2026-${id.slice(0, 6)}`, releaser.id]);
    }
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
  }
  return id;
}

const statusOf = async (id: string): Promise<string> =>
  (await db.query<{ lifecycle_status: string }>('select lifecycle_status from applications where id = $1', [id])).rows[0]!.lifecycle_status;

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  citizenAccount = randomUUID();
  applicantId = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                  values ($1,'applicant','elena@example.ph','elena@example.ph','scrypt$1$1$1$a$b')`, [citizenAccount]);
  await db.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria Elena','Dela Cruz')`,
    [applicantId, citizenAccount]);
  citizen = (await app.get(TokenService).issueAccessToken({
    sub: citizenAccount, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;
  releaser = await staff('releasing-officer');
});

afterEach(async () => {
  await app.close();
});

describe('choosing how to receive the permit', () => {
  it('is pick-up by default, delivery on request, with the cost said plainly', async () => {
    const id = await issued();
    const before = await send('GET', `/applications/${id}/delivery`, citizen);
    expect(before.json()).toMatchObject({ receiveBy: 'pickup', delivery: null, canChange: true });
    expect(before.json<{ feeNote: string }>().feeNote).toContain('you pay the courier');

    const bad = await send('PUT', `/applications/${id}/delivery`, citizen, {
      receiveBy: 'delivery', address: { ...ADDRESS, recipientMobile: '12345' },
    });
    expect(bad.statusCode).toBe(422);

    const chosen = await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json()).toMatchObject({
      receiveBy: 'delivery', delivery: { status: 'requested', recipientMobile: '09171234567', city: 'San Jose' },
    });

    // Someone else's application is not theirs to change.
    const otherAccount = randomUUID();
    await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                    values ($1,'applicant','neighbour@example.ph','neighbour@example.ph','scrypt$1$1$1$a$b')`, [otherAccount]);
    await db.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Jose','Reyes')`,
      [randomUUID(), otherAccount]);
    const other = await app.get(TokenService).issueAccessToken({
      sub: otherAccount, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    });
    expect((await send('PUT', `/applications/${id}/delivery`, other.token, { receiveBy: 'pickup' })).statusCode).toBe(404);

    const staffView = await send('GET', `/staff/applications/${id}`, releaser.token);
    expect(staffView.json()).toMatchObject({ summary: { receiveBy: 'delivery' }, delivery: { status: 'requested' } });

    // Back to pick-up while it is still at the office.
    expect((await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'pickup' })).json())
      .toMatchObject({ receiveBy: 'pickup', delivery: null });
  });
});

describe('the delivery cycle', () => {
  it('goes out with a tracking number, and closes when the citizen confirms receipt', async () => {
    const id = await issued();
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });

    const sent = await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, {
      courier: 'LBC Express', trackingNumber: 'LBC 1234 5678 9012',
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ lifecycleStatus: 'Out for Delivery', delivery: { status: 'out-for-delivery', courier: 'LBC Express' } });

    const notice = await db.query<{ title: string; body: string }>(
      "select title, body from notifications where application_id = $1 and type = 'out-for-delivery'", [id]);
    expect(notice.rows[0]!.title).toBe('Permit on its way');
    expect(notice.rows[0]!.body).toContain('Tracking no.: LBC 1234 5678 9012');

    // Too late to change how it arrives; and not the counter's to hand over twice.
    expect((await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'pickup' })).statusCode).toBe(409);
    expect((await send('POST', `/staff/applications/${id}/release`, releaser.token, {
      claimantName: 'Someone', method: 'Physical Claim',
    })).statusCode).toBe(422);

    const delivered = await send('POST', `/staff/applications/${id}/delivery/delivered`, releaser.token, { proofReference: 'POD 77' });
    expect(delivered.json()).toMatchObject({ delivery: { status: 'delivered', proofReference: 'POD 77' } });
    expect((await db.query("select 1 from notifications where application_id = $1 and type = 'permit-delivered'", [id])).rows).toHaveLength(1);
    // Delivered, it waits on the citizen's confirmation.
    expect(JSON.stringify((await send('GET', `/applications/${id}`, citizen)).json())).toContain('"requiresApplicantAction":true');

    // The citizen still has a week to confirm.
    const early = await send('POST', `/staff/applications/${id}/delivery/close`, releaser.token, { note: 'LBC proof of delivery' });
    expect(early.statusCode).toBe(422);

    const view = await send('GET', `/applications/${id}/delivery`, citizen);
    expect(view.json()).toMatchObject({ canChange: false, canConfirmReceipt: true });

    const received = await send('POST', `/applications/${id}/delivery/received`, citizen);
    expect(received.statusCode).toBe(200);
    expect(received.json()).toMatchObject({ lifecycleStatus: 'Completed', delivery: { status: 'received' } });
    const release = await db.query<{ method: string; claimant_name: string; releasing_officer: string }>(
      'select method, claimant_name, releasing_officer from permit_releases where application_id = $1', [id]);
    expect(release.rows[0]).toEqual({ method: 'Courier Delivery', claimant_name: 'Maria Elena Dela Cruz', releasing_officer: releaser.id });
    expect((await send('POST', `/applications/${id}/delivery/received`, citizen)).statusCode).toBe(409);
  });

  it('is closed by an officer when the citizen never confirms, seven days after delivery', async () => {
    const id = await issued();
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, { courier: 'J&T Express', trackingNumber: 'JT0001' });
    await send('POST', `/staff/applications/${id}/delivery/delivered`, releaser.token, {});
    await db.query("update permit_deliveries set delivered_on = current_date - 8, sent_on = current_date - 9 where application_id = $1", [id]);

    const closed = await send('POST', `/staff/applications/${id}/delivery/close`, releaser.token, { note: 'J&T proof of delivery, signed by recipient' });
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ lifecycleStatus: 'Completed', delivery: { status: 'closed' } });
  });

  it('comes back to the office when the courier cannot deliver, and can be sent again', async () => {
    const id = await issued();
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, { courier: 'PHLPost', trackingNumber: 'RR123PH' });

    const back = await send('POST', `/staff/applications/${id}/delivery/returned`, releaser.token, {
      reason: 'No one at the address after three attempts', claimLocation: 'OBO, Municipal Hall, San Jose',
      officeHours: 'Mon-Fri 8:00-17:00', bringWithYou: ['A valid ID'],
    });
    expect(back.json()).toMatchObject({ lifecycleStatus: 'Ready for Release', delivery: { status: 'returned' } });

    // The citizen asks for it again, to another address; it goes out again.
    const again = await send('PUT', `/applications/${id}/delivery`, citizen, {
      receiveBy: 'delivery', address: { ...ADDRESS, addressLine: 'Office of Dela Cruz Trading, Rizal St.' },
    });
    expect(again.json()).toMatchObject({ delivery: { status: 'requested' } });
    const resent = await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, { courier: 'LBC Express', trackingNumber: 'LBC999' });
    expect(resent.json()).toMatchObject({ lifecycleStatus: 'Out for Delivery' });
  });

  it('lets a citizen who asked for delivery collect it at the counter instead', async () => {
    const id = await issued();
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    expect((await send('POST', `/staff/applications/${id}/release-preparation`, releaser.token, {
      claimLocation: 'OBO, Municipal Hall', officeHours: 'Mon-Fri 8-5',
    })).statusCode).toBe(200);
    const released = await send('POST', `/staff/applications/${id}/release`, releaser.token, {
      claimantName: 'Maria Elena Dela Cruz', method: 'Physical Claim', idPresented: 'PhilSys',
    });
    expect(released.statusCode).toBe(201);
    expect(await statusOf(id)).toBe('Completed');
    expect((await db.query('select 1 from permit_deliveries where application_id = $1', [id])).rows).toHaveLength(0);
  });

  it('cannot be sent for an applicant who chose pick-up, nor by an officer without the release scope', async () => {
    const id = await issued();
    expect((await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, {
      courier: 'LBC Express', trackingNumber: 'LBC1',
    })).statusCode).toBe(422);
    const evaluator = await staff('evaluator');
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    expect((await send('POST', `/staff/applications/${id}/delivery/dispatch`, evaluator.token, {
      courier: 'LBC Express', trackingNumber: 'LBC1',
    })).statusCode).toBe(403);
  });
});

describe('the next step of a permit the applicant asked to have delivered (finding of 4 Nov 2026)', () => {
  type Step = { step: string; holder: string | null; officers: { id: string }[] };
  const nextStep = async (id: string): Promise<Step> =>
    (await send('GET', `/staff/applications/${id}`, releaser.token)).json<{ summary: { responsibility: Step } }>()
      .summary.responsibility;

  it('is Send by courier, by the Releasing Officer, where a pick-up is prepared for the counter', async () => {
    const pickup = await issued();
    const courier = await issued();
    await send('PUT', `/applications/${courier}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });

    expect(await nextStep(pickup)).toMatchObject({ step: 'Prepare the release', holder: 'Releasing Officer' });
    const step = await nextStep(courier);
    expect(step).toMatchObject({ step: 'Send by courier', holder: 'Releasing Officer' });
    expect(step.officers.map((o) => o.id)).toContain(releaser.id);

    // The queue row says the same.
    const queue = await send('GET', '/staff/applications', releaser.token);
    const row = queue.json<{ items: { id: string; responsibility: Step }[] }>().items.find((item) => item.id === courier);
    expect(row?.responsibility.step).toBe('Send by courier');

    // A parcel back from the courier before the release was ever prepared is sent again too.
    await db.query("update permit_deliveries set status = 'returned' where application_id = $1", [courier]);
    expect((await nextStep(courier)).step).toBe('Send by courier');
  });

  it('waits at the counter once the parcel comes back, and is Send by courier again when asked for again', async () => {
    const id = await issued();
    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    await send('POST', `/staff/applications/${id}/delivery/dispatch`, releaser.token, { courier: 'PHLPost', trackingNumber: 'RR123PH' });
    expect((await nextStep(id)).step).toBe('Follow the delivery until the applicant confirms receipt');

    await send('POST', `/staff/applications/${id}/delivery/returned`, releaser.token, {
      reason: 'No one at the address', claimLocation: 'OBO, Municipal Hall, San Jose', officeHours: 'Mon-Fri 8:00-17:00',
    });
    expect((await nextStep(id)).step).toBe('Release the permit to the applicant');

    await send('PUT', `/applications/${id}/delivery`, citizen, { receiveBy: 'delivery', address: ADDRESS });
    expect(await nextStep(id)).toMatchObject({ step: 'Send by courier', holder: 'Releasing Officer' });
  });
});
