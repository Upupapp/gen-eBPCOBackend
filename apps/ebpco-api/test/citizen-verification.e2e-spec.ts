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
import { APPLICANT_SCOPES, scopesFor } from '../src/modules/identity/domain/account';
import { makePng } from '../src/modules/documents/domain/__fixtures__';
import { seedLguSettings } from './support/lgu-settings';

/**
 * Citizen accounts are verified by the Municipality before they can file, and
 * a citizen account does not need a business (migration 067, owner request
 * 2026-10-21). One account files both residential and business applications;
 * each application says which.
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

jest.setTimeout(60_000);

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;

const EMAIL = 'rosa.dimaculangan@example.ph';
const PASSWORD = 'A-long-enough-passphrase-9284';

const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, token: string | null, payload?: Record<string, unknown>) =>
  app.inject({
    method, url,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      'idempotency-key': randomUUID(),
    },
    ...(payload === undefined ? {} : { payload }),
  });

async function administrator(): Promise<{ id: string; token: string }> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`, [id, `admin-${id.slice(0, 8)}@lgu.gov.ph`]);
  await db.query("insert into account_roles (account_id, role) values ($1,'administrator')", [id]);
  await db.query("insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [id]);
  const token = (await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['administrator'] })],
  })).token;
  return { id, token };
}

/** A citizen who signs up through the real public registration, then signs in. */
async function signUp(registeredAs: 'residential' | 'business' | 'both' = 'both'): Promise<{ id: string; token: string }> {
  const registered = await send('POST', '/auth/register', null, {
    firstName: 'Rosa', lastName: 'Dimaculangan', email: EMAIL, mobileNumber: '09171234567',
    password: PASSWORD, registeredAs,
  });
  expect(registered.statusCode).toBe(202);
  const signedIn = await send('POST', '/auth/token', null, { grantType: 'password', email: EMAIL, password: PASSWORD });
  expect(signedIn.statusCode).toBe(200);
  const token = signedIn.json<{ accessToken: string }>().accessToken;
  const me = await send('GET', '/me', token);
  return { id: me.json<{ id: string }>().id, token };
}

const ID = { fileName: 'philid-front.png', contentBase64: makePng({ width: 300, height: 190 }).toString('base64') };

const sendId = (token: string) => send('PUT', '/me/verification', token, {
  idType: 'PhilSys National ID (PhilID / ePhilID)', idNumber: '1234-5678-9012-3456', front: ID,
});

/** A residential application filed outright (no documents needed to test the gate). */
const fileResidential = (token: string, form: Record<string, unknown> = {}) => send('POST', '/applications', token, {
  permitType: 'Building Permit', applicationAction: 'New',
  location: 'Purok 3, Poblacion Barangay I, San Jose, Batangas',
  form: { applyingAs: 'residential', scopeOfWork: 'Two-storey house', occupancyGroup: 'A', ...form },
});

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);
});

afterEach(async () => {
  await app.close();
});

describe('a new citizen account is verified by the Municipality before it can file', () => {
  it('starts unverified, may prepare a draft, and may not file', async () => {
    const citizen = await signUp('residential');
    const me = await send('GET', '/me', citizen.token);
    expect(me.json()).toMatchObject({ registeredAs: 'residential', verification: { status: 'unsubmitted' } });

    const draft = await send('POST', '/applications', citizen.token, {
      permitType: 'Building Permit', applicationAction: 'New', saveAsDraft: true,
      form: { applyingAs: 'residential' },
    });
    expect(draft.statusCode).toBe(201);

    const filed = await fileResidential(citizen.token);
    expect(filed.statusCode).toBe(422);
    expect(filed.json<{ detail: string }>().detail).toContain('upload a valid government ID');

    const submitDraft = await send('POST', `/applications/${draft.json<{ id: string }>().id}/submit`, citizen.token);
    expect(submitDraft.statusCode).toBe(422);
  });

  it('goes to the Administrators for review once the ID is sent, and is returned with the reason', async () => {
    const citizen = await signUp();
    const admin = await administrator();

    const sent = await sendId(citizen.token);
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ verification: { status: 'pending', idType: 'PhilSys National ID (PhilID / ePhilID)' } });

    const told = await db.query("select 1 from staff_notifications where account_id = $1 and type = 'citizen-verification-requested'", [admin.id]);
    expect(told.rows).toHaveLength(1);

    const pending = await send('GET', '/staff/citizens?accountVerification=pending', admin.token);
    expect(pending.json<{ rows: { id: string; accountVerification: string }[] }>().rows)
      .toEqual([expect.objectContaining({ id: citizen.id, accountVerification: 'pending' })]);
    expect((await send('GET', '/staff/citizens/metrics', admin.token)).json()).toMatchObject({ pendingVerification: 1 });

    const detail = await send('GET', `/staff/citizens/${citizen.id}`, admin.token);
    expect(detail.json()).toMatchObject({ verification: { status: 'pending', idNumber: '1234-5678-9012-3456', hasFront: true, hasBack: false } });
    const image = await send('GET', `/staff/citizens/${citizen.id}/verification/front`, admin.token);
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');

    expect((await send('POST', `/staff/citizens/${citizen.id}/verification/reject`, admin.token, { reason: 'blurry' })).statusCode).toBe(400);
    const returned = await send('POST', `/staff/citizens/${citizen.id}/verification/reject`, admin.token, {
      reason: 'The photo of the ID is too blurry to read the name.',
    });
    expect(returned.statusCode).toBe(200);
    const filed = await fileResidential(citizen.token);
    expect(filed.statusCode).toBe(422);
    expect(filed.json<{ detail: string }>().detail).toContain('too blurry');
    const notice = await db.query<{ title: string }>("select title from notifications where account_id = $1", [citizen.id]);
    expect(notice.rows.map((r) => r.title)).toContain('Your ID was not accepted');
  });

  it('files once verified, and only an Administrator or the Super Admin verifies', async () => {
    const citizen = await signUp();
    const admin = await administrator();
    await sendId(citizen.token);

    const cashierId = randomUUID();
    await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                    values ($1,'staff','c@lgu.gov.ph','c@lgu.gov.ph','scrypt$1$1$1$a$b')`, [cashierId]);
    const cashier = (await tokens.issueAccessToken({
      sub: cashierId, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['cashier'] })],
    })).token;
    expect((await send('POST', `/staff/citizens/${citizen.id}/verify`, cashier, {})).statusCode).toBe(403);

    const verified = await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ verification: { status: 'verified' } });
    expect((await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {})).statusCode).toBe(409);
    expect((await sendId(citizen.token)).statusCode).toBe(409);

    expect((await fileResidential(citizen.token)).statusCode).toBe(201);
  });

  it('can be verified in person at the counter, without an upload', async () => {
    const citizen = await signUp();
    const admin = await administrator();
    const verified = await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {
      note: 'Verified in person: PhilID shown at the counter.',
    });
    expect(verified.statusCode).toBe(200);
    expect((await fileResidential(citizen.token)).statusCode).toBe(201);
  });

  it('leaves accounts made before verification began able to file', async () => {
    const accountId = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'applicant','old@example.ph','old@example.ph','scrypt$1$1$1$a$b')`, [accountId]);
    await db.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Old','Citizen')`,
      [randomUUID(), accountId]);
    const token = (await tokens.issueAccessToken({
      sub: accountId, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    expect((await fileResidential(token)).statusCode).toBe(201);
  });
});

describe('a verified citizen who changes their own name is checked again', () => {
  // Verification is an officer comparing an ID with THIS name. A self-service
  // rename used to keep "verified", so the account filed under a name nobody
  // had checked.
  const statusOf = async (token: string): Promise<string> =>
    (await send('GET', '/me', token)).json<{ verification: { status: string } }>().verification.status;

  it('goes back to the Administrators to compare the ID, and files again once verified', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await sendId(citizen.token);
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    await db.query('delete from staff_notifications');

    const renamed = await send('PATCH', '/me', citizen.token, { lastName: 'Santos' });

    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ lastName: 'Santos', verification: { status: 'pending' } });
    expect((await fileResidential(citizen.token)).statusCode).toBe(422);
    const told = await db.query<{ account_id: string }>(
      "select account_id from staff_notifications where type = 'citizen-verification-requested'");
    expect(told.rows.map((r) => r.account_id)).toContain(admin.id);

    expect((await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {})).statusCode).toBe(200);
    expect((await fileResidential(citizen.token)).statusCode).toBe(201);
  });

  it('asks for an ID when none is on file (verified at the counter)', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, { note: 'PhilID shown at the counter.' });

    await send('PATCH', '/me', citizen.token, { firstName: 'Rosalinda' });

    expect(await statusOf(citizen.token)).toBe('unsubmitted');
    expect((await fileResidential(citizen.token)).json<{ detail: string }>().detail)
      .toContain('upload a valid government ID');
  });

  it('stays verified for a change that is not a different name, or for an address', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});

    await send('PATCH', '/me', citizen.token, { firstName: 'ROSA', lastName: 'Dimaculangan' });
    await send('PATCH', '/me', citizen.token, { street: '12 Rizal St.' });

    expect(await statusOf(citizen.token)).toBe('verified');
  });

  it('stays verified for the same name re-sent as parts, with an accent, a period or "Ma." (no meaningful change)', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    // As stored before the standards round: the suffix typed in the last
    // name, a bare middle initial, no accent, "Ma." for Maria.
    await db.query(
      `update applicants set first_name = 'Ma. Rosa', middle_name = 'B', last_name = 'Pena Jr.', suffix = null
        where account_id = $1`, [citizen.id]);

    const resent = await send('PATCH', '/me', citizen.token,
      { firstName: 'Maria Rosa', middleName: 'b', lastName: 'Peña', suffix: 'Jr.' });

    expect(resent.statusCode).toBe(200);
    expect(resent.json()).toMatchObject({ lastName: 'Peña', suffix: 'Jr.', middleName: 'B.' });
    expect(await statusOf(citizen.token)).toBe('verified');
  });

  it('is checked again when a suffix is added, changed or removed (a legal-name change)', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});

    await send('PATCH', '/me', citizen.token, { suffix: 'Jr.' });
    expect(await statusOf(citizen.token)).toBe('unsubmitted');

    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    await send('PATCH', '/me', citizen.token, { suffix: 'III' });
    expect(await statusOf(citizen.token)).toBe('unsubmitted');

    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    await send('PATCH', '/me', citizen.token, { suffix: '' });
    expect(await statusOf(citizen.token)).toBe('unsubmitted');
  });

  it('stays verified when an officer corrects the name from the Citizens screen', async () => {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await sendId(citizen.token);
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});

    const corrected = await send('POST', `/staff/citizens/${citizen.id}/rectification`, admin.token, {
      reason: 'Typo in the surname, checked against the PhilID.', changes: { lastName: 'Dimaculangan-Reyes' },
    });

    expect(corrected.statusCode).toBe(200);
    expect(await statusOf(citizen.token)).toBe('verified');
  });
});

describe('one account files residential and business applications', () => {
  async function verifiedCitizen(): Promise<{ id: string; token: string }> {
    const citizen = await signUp('residential');
    const admin = await administrator();
    await send('POST', `/staff/citizens/${citizen.id}/verify`, admin.token, {});
    return citizen;
  }

  it('files a residential application with no business, and a business one with its business', async () => {
    const citizen = await verifiedCitizen();
    const residential = await fileResidential(citizen.token);
    expect(residential.statusCode).toBe(201);
    const view = await send('GET', `/applications/${residential.json<{ id: string }>().id}`, citizen.token);
    expect(view.json()).toMatchObject({ applyingAs: 'residential', businessId: null });

    const business = await send('POST', '/businesses', citizen.token, {
      name: 'Dimaculangan Sari-Sari Store', category: 'Retail', street: 'Rizal St.', barangay: 'Poblacion Barangay I',
      city: 'San Jose', province: 'Batangas', registrationNumber: 'DTI-2026-0042', dateRegistered: '2026-01-15',
    });
    expect(business.statusCode).toBe(201);
    const filed = await send('POST', '/applications', citizen.token, {
      permitType: 'Sign Permit', applicationAction: 'New', businessId: business.json<{ id: string }>().id,
      location: 'Rizal St., Poblacion', form: { applyingAs: 'business' },
    });
    expect(filed.statusCode).toBe(201);
    const businessView = await send('GET', `/applications/${filed.json<{ id: string }>().id}`, citizen.token);
    expect(businessView.json()).toMatchObject({ applyingAs: 'business' });
  });

  it('refuses a business application without its business, and a residential one with a business', async () => {
    const citizen = await verifiedCitizen();
    const noBusiness = await send('POST', '/applications', citizen.token, {
      permitType: 'Sign Permit', applicationAction: 'New', form: { applyingAs: 'business' },
    });
    expect(noBusiness.statusCode).toBe(422);
    expect(noBusiness.json<{ detail: string }>().detail).toContain('Choose the business');

    // Owner ruling 2026-10-28: a citizen applies only for themselves. An
    // older app's "applying for the owner" is refused with the rule.
    const forSomeoneElse = await fileResidential(citizen.token, {
      propertyOwner: { isApplicant: false, name: 'Lorenzo Dimaculangan', relationship: 'Father' },
    });
    expect(forSomeoneElse.statusCode).toBe(422);
    expect(forSomeoneElse.json<{ detail: string }>().detail).toContain('only for your own property');
    expect((await fileResidential(citizen.token)).statusCode).toBe(201);
  });
});
