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
import { StaffRole, scopesFor } from '../src/modules/identity/domain/account';
import { RequirementsService } from '../src/modules/applications/application/requirements.service';
import { EvaluationStage } from '../src/modules/applications/domain/evaluation-stages';
import { LifecycleStatus } from '../src/modules/applications/domain/lifecycle';

/**
 * Who issues a Zoning / Locational Clearance (owner ruling, 2026-10-19): the
 * zoning office -- the MPDO's Zoning Administrator (JMC 2018-01 Sec. 6.1.7) --
 * not the Building Official. So for a zoning clearance the issuing steps (the
 * Final Approval stage, approving it, generating the clearance) are its Zoning
 * officers', and the Building Official holds none of them. Every other permit
 * type is still the Building Official's (issuing-office.ts).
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

jest.setTimeout(30_000);

const ZONING_CLEARANCE = 'Zoning / Locational Clearance';
const SCOPE = 'Locational clearance for a two-storey residence, Lot 12, Poblacion';
const APPLICANT_ACCOUNT = randomUUID();

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
let requirements: RequirementsService;
let applicantId: string;

interface Officer { readonly id: string; readonly token: string }

/** An officer as the office sets one up: their roles, and only the stages they decide. */
async function officer(roles: readonly StaffRole[], stages: readonly EvaluationStage[]): Promise<Officer> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`, [id, `${roles.join('-')}-${id.slice(0, 8)}@lgu.gov.ph`]);
  for (const role of roles) {
    await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  }
  await db.query("insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [id]);
  await db.query(
    'insert into staff_permit_access (account_id, permit_type, granted_by) select $1, permit_type, $1 from permit_types',
    [id]);
  for (const stage of stages) {
    await db.query('insert into staff_evaluation_stages (account_id, stage, granted_by) values ($1,$2,$1)', [id, stage]);
  }
  const token = (await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: [...roles] })],
  })).token;
  return { id, token };
}

const PATH: readonly LifecycleStatus[] = [
  'Submitted', 'Received', 'Document Verification', 'Under Evaluation', 'Assessed', 'Payment Submitted',
  'Payment Under Verification', 'Payment Verified', 'For Approval',
];

/** Filed the way the service files, its documents accepted, and left at `status`. */
async function file(permitType: string, status: LifecycleStatus): Promise<string> {
  const checklist = await requirements.forPermitType(permitType, 'New');
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by, required_documents)
     values ($1,$2,$3,$4,'New','Submitted',now(),$5,$6)`,
    [id, `T-${id.slice(0, 6)}`, applicantId, permitType, APPLICANT_ACCOUNT, JSON.stringify(checklist)],
  );
  // One legal move at a time: the database refuses a jump (migration triggers).
  for (const next of PATH.slice(1, PATH.indexOf(status) + 1)) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
  }
  for (const document of checklist.filter((entry) => entry.required)) {
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type, byte_size, sha256,
                              storage_key, status, scan_cleared, requirement_code, review_status, reviewed_at)
       values ($1,$2,$3,$4,$5,'application/pdf',1024,$6,$7,'Approved',true,$8,'Accepted',now())`,
      [randomUUID(), id, APPLICANT_ACCOUNT, document.label, `${document.code}.pdf`,
        randomUUID().replace(/-/g, '').padEnd(64, '0'), `objects/${randomUUID()}.pdf`, document.code],
    );
  }
  return id;
}

/** Every stage passed and the fees paid, so only who approves is under test. */
async function readyForApproval(applicationId: string, verifier: string): Promise<void> {
  await db.query(
    `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
     select $1, s.stage, 'Passed', $2, now()
       from unnest(application_evaluation_stages((select required_documents from applications where id = $1))) as s(stage)`,
    [applicationId, verifier]);
  const orderId = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos,
       processing_centavos, architectural_centavos, structural_centavos,
       electrical_centavos, others_centavos, total_centavos, fee_schedule_version, assessed_by)
     values ($1,$2,$3,50000,120000,0,0,0,0,170000,'2026.1',$4)`,
    [orderId, applicationId, `OP-${orderId.slice(0, 8)}`, verifier]);
  await db.query(
    `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method,
                           status, submitted_by, verified_at, verified_by, official_receipt_number)
     values ($1,$2,'BT-1',170000,'Bank Transfer','Paid',$3,now(),$4,'OR-1')`,
    [orderId, applicationId, APPLICANT_ACCOUNT, verifier]);
}

const post = (url: string, token: string, payload: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST', url,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    payload,
  });

const get = (url: string, token: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

let initial: Officer;
let zoning: Officer;
let zoningColleague: Officer;
let official: Officer;
let cashier: Officer;

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);
  requirements = new RequirementsService(db);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`, [APPLICANT_ACCOUNT]);
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT]);

  initial = await officer(['evaluator'], ['Initial']);
  zoning = await officer(['evaluator'], ['Zoning']);
  zoningColleague = await officer(['evaluator'], ['Zoning']);
  // The Building Official position (officer-positions): approves, and decides Final Approval.
  official = await officer(['evaluator', 'building-official'], ['Final Approval']);
  cashier = await officer(['cashier'], []);
});

afterEach(async () => {
  await app.close();
});

describe('a Zoning / Locational Clearance is issued by the Zoning team', () => {
  it('has its Final Approval decided by the Zoning officer, not the Building Official', async () => {
    const id = await file(ZONING_CLEARANCE, 'Under Evaluation');
    expect((await post(`/staff/applications/${id}/evaluations`, initial.token, { stage: 'Initial', result: 'Passed' }))
      .statusCode).toBe(201);
    expect((await post(`/staff/applications/${id}/evaluations`, zoning.token, { stage: 'Zoning', result: 'Passed' }))
      .statusCode).toBe(201);

    // Waiting on the Zoning team, and its officers are the ones named.
    const detail = (await get(`/staff/applications/${id}`, official.token)).json<{
      summary: { responsibility: { holder: string; stage: string; team: string; officers: { id: string }[] } };
    }>();
    expect(detail.summary.responsibility).toMatchObject({ holder: 'Zoning Officer', stage: 'Final Approval', team: 'zoning' });
    expect(detail.summary.responsibility.officers.map((o) => o.id).sort()).toEqual([zoning.id, zoningColleague.id].sort());

    expect((await post(`/staff/applications/${id}/evaluations`, official.token, { stage: 'Final Approval', result: 'Passed' }))
      .statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/evaluations`, zoning.token, { stage: 'Final Approval', result: 'Passed' }))
      .statusCode).toBe(201);
  });

  it('is approved and generated by the Zoning officer, and refused to the Building Official', async () => {
    const id = await file(ZONING_CLEARANCE, 'For Approval');
    await readyForApproval(id, cashier.id);

    const detail = (await get(`/staff/applications/${id}`, official.token)).json<{
      summary: { responsibility: { holder: string; team: string } };
    }>();
    expect(detail.summary.responsibility).toMatchObject({ holder: 'Zoning Officer', team: 'zoning' });

    expect((await post(`/staff/applications/${id}/transitions`, official.token, { to: 'Approved' })).statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/transitions`, zoning.token, { to: 'Approved' })).statusCode).toBe(200);

    // Told to the Zoning team -- the colleague, not the officer who approved --
    // and not to the Building Official.
    const told = await db.query<{ account_id: string }>(
      `select account_id from staff_notifications where application_id = $1`, [id]);
    const recipients = told.rows.map((row) => row.account_id);
    expect(recipients).toContain(zoningColleague.id);
    expect(recipients).not.toContain(zoning.id);
    expect(recipients).not.toContain(official.id);

    expect((await post(`/staff/applications/${id}/permit`, official.token, { scope: SCOPE })).statusCode).toBe(403);
    const generated = await post(`/staff/applications/${id}/permit`, zoning.token, { scope: SCOPE });
    expect(generated.statusCode).toBe(201);
    expect(generated.json<{ permitNumber: string; lifecycleStatus: string }>()).toMatchObject({
      lifecycleStatus: 'Permit Generated',
    });
    expect(generated.json<{ permitNumber: string }>().permitNumber).toMatch(/^ZLC-/);
  });

  it('can be returned for revision by the Zoning officer, not the Building Official', async () => {
    const id = await file(ZONING_CLEARANCE, 'For Approval');
    await readyForApproval(id, cashier.id);
    const back = { to: 'Revision Required', remarks: 'The vicinity map does not show the nearest road.' };
    expect((await post(`/staff/applications/${id}/transitions`, official.token, back)).statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/transitions`, zoning.token, back)).statusCode).toBe(200);
  });
});

describe('every other permit type is still issued by the Building Official', () => {
  it('approves and generates a Building Permit; the Zoning officer cannot', async () => {
    const id = await file('Building Permit', 'For Approval');
    await readyForApproval(id, cashier.id);

    const detail = (await get(`/staff/applications/${id}`, official.token)).json<{
      summary: { responsibility: { holder: string; team: string } };
    }>();
    expect(detail.summary.responsibility).toMatchObject({ holder: 'Building Official', team: 'building-official' });

    expect((await post(`/staff/applications/${id}/transitions`, zoning.token, { to: 'Approved' })).statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/transitions`, official.token, { to: 'Approved' })).statusCode).toBe(200);
    expect((await post(`/staff/applications/${id}/permit`, zoning.token, { scope: SCOPE })).statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/permit`, official.token, { scope: SCOPE })).statusCode).toBe(201);
  });

  it('keeps the Final Approval stage of a Building Permit with the Building Official', async () => {
    const id = await file('Building Permit', 'Under Evaluation');
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       select $1, s.stage, 'Passed', $2, now() from unnest(array['Initial','Zoning','Fire Safety','OBO']) as s(stage)`,
      [id, cashier.id]);
    expect((await post(`/staff/applications/${id}/evaluations`, zoning.token, { stage: 'Final Approval', result: 'Passed' }))
      .statusCode).toBe(403);
    expect((await post(`/staff/applications/${id}/evaluations`, official.token, { stage: 'Final Approval', result: 'Passed' }))
      .statusCode).toBe(201);
  });
});
