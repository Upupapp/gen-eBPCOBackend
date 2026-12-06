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
import { LifecycleStatus } from '../src/modules/applications/domain/lifecycle';
import { APPLICANT_SCOPES } from '../src/modules/identity/domain/account';
import { makePng } from '../src/modules/documents/domain/__fixtures__';
import { seedLguSettings } from './support/lgu-settings';

/**
 * One application walked from filing to release, over HTTP, by five different
 * officers.
 *
 * Every previous test proved a piece. This proves the pieces connect — and it
 * is the only kind of test that can, because the thing being asserted is that
 * an evaluation written by one route satisfies a precondition read by another.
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

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
let applicantId: string;
const APPLICANT_ACCOUNT = randomUUID();

async function staffToken(role: StaffRole, teamRole: 'lead' | 'member' = 'member'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  // The access assignment migration 032 backfills for every real officer.
  // Without it the allow-list fails CLOSED and every transition is refused
  // `forms:<permit type>` — correct behaviour, and a fixture that skips it is
  // testing an officer no deployment produces.
  await db.query(
    'insert into staff_access (account_id, level, assigned_by, team_role) values ($1,$2,$1,$3)',
    [id, 'view-edit', teamRole]);
  await db.query(
    `insert into staff_permit_access (account_id, permit_type, granted_by)
     select $1, permit_type, $1 from permit_types`, [id]);
  // Every evaluation stage too (migration 057): this fixture stands for a fully
  // assigned officer, the one these tests were written against.
  await db.query(
    `insert into staff_evaluation_stages (account_id, stage, granted_by)
     select $1, stage, $1 from unnest(array['Initial','Zoning','Fire Safety','OBO','Final Approval']) as stage`, [id]);
  const issued = await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', // scopesFor(), not ROLE_SCOPES: production issues tokens through it, and it
    // grants profile:* to every account on top of the role's job scopes. A
    // helper that reads the role table directly quietly tests a narrower
    // token than any real caller holds.
    scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  });
  return issued.token;
}

/**
 * An Order of Payment now requires an APPROVED assessment behind it (TAB 05).
 *
 * Two officers, because that is the point: the one who prepares the figures may
 * not be the one who approves them. A test that used one token would pass only
 * while the separation of duty was broken.
 */
// Raised from the five-second default because the work is genuinely larger:
// since TAB 05 an Order of Payment requires a drafted, submitted and approved
// assessment behind it, which is three more round trips and two more accounts
// per test against a real PostgreSQL. The alternative — keeping the old limit
// by not exercising the approval — would be testing a flow that no longer
// exists.
jest.setTimeout(30_000);

let preparerToken: string | null = null;
let approverToken: string | null = null;

async function approvedAssessment(applicationId: string, preparerOverride?: string): Promise<void> {
  // The officer who then issues the Order, when the test has one: drafting
  // takes the application for its preparer (team/step rule, 18 Nov 2026), so
  // only they or the lead may issue it afterwards.
  if (preparerOverride !== undefined) preparerToken = preparerOverride;
  // Minted once PER TEST, not per call. Every call meant two account inserts
  // and two token signings, which pushed these tests past the five-second
  // default — a fixture cost masquerading as a slow endpoint. Caching across
  // tests fails differently and more confusingly: the database is rebuilt in
  // `beforeEach`, so a token from the previous test names an account that no
  // longer exists and the guard answers 401.
  preparerToken ??= await staffToken('assessor');
  // A SECOND ASSESSOR, not a building official. The review is four-eyes within
  // the assessing function — the same shape as evaluation's self-review rule,
  // where the refusal is between people holding the same role rather than
  // between roles. `staff:approve` is for approving the PERMIT.
  // The team LEAD since 18 Nov 2026: drafting takes the application for the
  // preparer under the team/step rule, and then only they or the lead act on it.
  approverToken ??= await staffToken('assessor', 'lead');
  const preparer = preparerToken;
  const approver = approverToken;
  const draft = await post(`/staff/applications/${applicationId}/assessments`, preparer);
  if (draft.statusCode !== 201) throw new Error(`draft failed: ${draft.body}`);
  const assessmentId = draft.json<{ id: string }>().id;
  const submitted = await post(`/staff/assessments/${assessmentId}/submit`, preparer);
  if (submitted.statusCode !== 200) throw new Error(`submit failed: ${submitted.body}`);
  const approved = await post(`/staff/assessments/${assessmentId}/approve`, approver);
  if (approved.statusCode !== 200) throw new Error(`approve failed: ${approved.body}`);
}

const post = (
  url: string, token: string, payload: Record<string, unknown> = {}, key: string = randomUUID(),
) =>
  app.inject({
    method: 'POST', url,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    payload,
  });

const get = (url: string, token: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

const EDGES: ReadonlyArray<readonly [LifecycleStatus, LifecycleStatus]> = [
  ['Submitted', 'Received'], ['Received', 'Document Verification'],
  ['Document Verification', 'Under Evaluation'], ['Under Evaluation', 'Assessed'],
  ['Assessed', 'Payment Submitted'], ['Payment Submitted', 'Payment Under Verification'],
  ['Payment Under Verification', 'Payment Verified'], ['Payment Verified', 'For Approval'],
  ['For Approval', 'Approved'], ['Approved', 'Permit Generated'],
  ['Permit Generated', 'Ready for Release'],
];

async function file(reference: string, target: LifecycleStatus): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,$2,$3,'Fencing Permit','New','Submitted',now(),$4)`,
    [id, reference, applicantId, APPLICANT_ACCOUNT],
  );
  let current: LifecycleStatus = 'Submitted';
  while (current !== target) {
    const next = EDGES.find(([from]) => from === current)?.[1];
    if (next === undefined) throw new Error(`no route from ${current} to ${target}`);
    if (next === 'Payment Verified') await paid(id);
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
    current = next;
  }
  return id;
}

/**
 * The Order of Payment and the Paid payment an application past Payment
 * Verified has in life: a permit is generated only for a fee that is Paid
 * (18 Nov 2026). Verified by an officer of its own, never the applicant.
 */
async function paid(applicationId: string): Promise<void> {
  const officer = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [officer, `fixture-cashier-${officer.slice(0, 8)}@lgu.gov.ph`],
  );
  const order = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
       architectural_centavos, structural_centavos, electrical_centavos, others_centavos, total_centavos,
       fee_schedule_version, assessed_by)
     values ($1,$2,$3,50000,120000,0,512000,0,0,682000,'2026.1',$4)`,
    [order, applicationId, `OP-T-${order.slice(0, 8)}`, officer],
  );
  await db.query(
    `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method,
                           status, submitted_by, verified_at, verified_by, official_receipt_number)
     values ($1,$2,'BT-FIXTURE',682000,'Bank Transfer','Paid',$3,now(),$4,$5)`,
    [order, applicationId, APPLICANT_ACCOUNT, officer, `OR-${order.slice(0, 8)}`],
  );
}

const STAGES = ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval'] as const;
const SCOPE = 'Perimeter fence, 42 linear metres, hollow block on reinforced concrete footing';

beforeEach(async () => {
  preparerToken = null;
  approverToken = null;
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`,
    [APPLICANT_ACCOUNT],
  );
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT],
  );
  // Migration 044 already seeds this same '2026.1' schedule (including
  // Fencing Permit's filing/processing/structural entries) on every fresh
  // database, so these inserts are made idempotent rather than colliding.
  await db.query(
    `insert into fee_schedules (version, effective_from, published_by)
     values ('2026.1','2026-01-01','City Ordinance 2026-004')
     on conflict (version) do nothing`,
  );
  for (const [line, amount] of [['filing', 50_000], ['processing', 120_000], ['structural', 512_000]] as const) {
    await db.query(
      `insert into fee_schedule_entries (version, permit_type, line, amount_centavos, basis)
       values ('2026.1','Fencing Permit',$1,$2,'City Ordinance 2026-004 s.3')
       on conflict (version, permit_type, line) do nothing`,
      [line, amount],
    );
  }
});

afterEach(async () => {
  await app.close();
});

describe('separation of duty, over HTTP', () => {
  it('refuses an evaluator issuing an Order of Payment', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await post(`/staff/applications/${id}/order-of-payment`, await staffToken('evaluator'));

    expect(response.statusCode).toBe(403);
  });

  it('refuses an assessor generating a permit', async () => {
    const id = await file('BP-1', 'Approved');

    const response = await post(`/staff/applications/${id}/permit`,
      await staffToken('assessor'), { scope: SCOPE });

    expect(response.statusCode).toBe(403);
  });

  it('refuses a cashier releasing a permit', async () => {
    const id = await file('BP-1', 'Ready for Release');

    const response = await post(`/staff/applications/${id}/release`,
      await staffToken('cashier'), { claimantName: 'Maria Santos', method: 'Physical Claim' });

    expect(response.statusCode).toBe(403);
  });
});

describe('recording an evaluation', () => {
  it('reports whether the application can now be assessed', async () => {
    // Returned with the write, so the portal does not need a second request
    // that would race the first.
    const id = await file('BP-1', 'Under Evaluation');
    const token = await staffToken('evaluator');

    const results = [];
    for (const stage of STAGES) {
      const response = await post(`/staff/applications/${id}/evaluations`, token, { stage, result: 'Passed' });
      results.push(response.json<{ evaluationsComplete: boolean }>().evaluationsComplete);
    }

    expect(results).toEqual([false, false, false, false, true]);
  });

  // Found in the 6 Oct 2026 live test: Advance Stage recorded "Initial — Passed"
  // but the application stayed at Document Verification until the officer also
  // used Action > Send to Evaluation, and the Zoning list named the Initial
  // Evaluator as Assigned To meanwhile.
  it('passing the Initial stage at Document Verification sends the application to evaluation', async () => {
    const id = await file('BP-INIT-1', 'Document Verification');
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type, byte_size,
                              sha256, storage_key, status, scan_cleared)
       values ($1,$2,$3,'Valid Government-Issued ID of Applicant/Owner','id.png','image/png',1024,repeat('d',64),$4,'Approved',true)`,
      [randomUUID(), id, APPLICANT_ACCOUNT, `key-${randomUUID()}`]);

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Initial', result: 'Passed' });

    expect(response.statusCode).toBe(201);
    expect(response.json<{ status: string }>().status).toBe('Under Evaluation');
    const row = await db.query<{ lifecycle_status: string }>('select lifecycle_status from applications where id = $1', [id]);
    expect(row.rows[0]?.lifecycle_status).toBe('Under Evaluation');
  });

  it('keeps the Initial pass when the move to evaluation is refused, and stays put', async () => {
    // No valid ID on file: Document Verification -> Under Evaluation is refused
    // by its own precondition. The stage result still stands; Send to
    // Evaluation remains for the officer, and says why.
    const id = await file('BP-INIT-2', 'Document Verification');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Initial', result: 'Passed' });

    expect(response.statusCode).toBe(201);
    expect(response.json<{ status?: string }>().status).toBeUndefined();
    const row = await db.query<{ lifecycle_status: string }>('select lifecycle_status from applications where id = $1', [id]);
    expect(row.rows[0]?.lifecycle_status).toBe('Document Verification');
    const passed = await db.query('select 1 from evaluations where application_id = $1 and stage = $2 and result = $3',
      [id, 'Initial', 'Passed']);
    expect(passed.rows.length).toBe(1);
  });

  it('does not try to move an application already under evaluation', async () => {
    const id = await file('BP-INIT-3', 'Under Evaluation');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Initial', result: 'Passed' });

    expect(response.statusCode).toBe(201);
    expect(response.json<{ status?: string }>().status).toBeUndefined();
  });

  it('refuses an adverse result with nothing the applicant can act on', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Initial', result: 'Revision Required' });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/what the applicant has to fix/i);
  });

  it('refuses a stage out of turn, and names the one that is next', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'OBO', result: 'Passed' });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toContain('Initial');
  });

  it('refuses a stage that is not one', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Vibes Check', result: 'Passed' });

    expect(response.statusCode).toBe(400);
  });

  it('refuses an evaluation on an application at another team’s step (2026-09-29)', async () => {
    // Every officer reads every application now; this one is with Releasing.
    const id = await file('BP-1', 'Ready for Release');

    const response = await post(`/staff/applications/${id}/evaluations`,
      await staffToken('evaluator'), { stage: 'Initial', result: 'Passed' });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ detail: string }>().detail).toMatch(/Releasing team/);
  });

  it('lets a corrected stage reach Assessed — a real application got stuck exactly here', async () => {
    // Reproduces a live bug: Initial was marked Revision Required, the
    // applicant fixed the deficiency, and Zoning/Fire Safety/OBO/Final
    // Approval were all then marked Passed — but Initial's own row could
    // never be corrected, so evaluationsComplete stayed false forever and
    // Under Evaluation -> Assessed was permanently refused.
    const id = await file('BP-1', 'Under Evaluation');
    const evaluator = await staffToken('evaluator');
    const assessor = await staffToken('assessor');

    const adverse = await post(`/staff/applications/${id}/evaluations`, evaluator,
      { stage: 'Initial', result: 'Revision Required', remarks: 'Missing the engineer\'s signature.' });
    expect(adverse.statusCode).toBe(201);
    // The verdict sends the application back to the applicant, with the remarks
    // (2026-09-30: it used to stay Under Evaluation, and nobody told them).
    expect(adverse.json<{ status: string }>().status).toBe('Revision Required');
    const told = await db.query<{ body: string }>(
      `select body from notifications where application_id = $1 and type = 'revision-required'`, [id]);
    expect(told.rows.length).toBe(1);
    // The applicant fixes it and sends it back to the office.
    await db.query(`update applications set lifecycle_status = 'Under Evaluation' where id = $1`, [id]);

    // Skipping straight to the next stage while Initial is uncorrected must
    // still be refused — the fix corrects the SAME row, it does not let
    // ordering be bypassed.
    const skipped = await post(`/staff/applications/${id}/evaluations`, evaluator,
      { stage: 'Zoning', result: 'Passed' });
    expect(skipped.statusCode).toBe(422);
    expect(skipped.json().detail).toContain('Initial');

    const corrected = await post(`/staff/applications/${id}/evaluations`, evaluator,
      { stage: 'Initial', result: 'Passed' });
    expect(corrected.statusCode).toBe(201);

    let complete = false;
    for (const stage of STAGES.slice(1)) {
      const response = await post(`/staff/applications/${id}/evaluations`, evaluator, { stage, result: 'Passed' });
      expect(response.statusCode).toBe(201);
      complete = response.json<{ evaluationsComplete: boolean }>().evaluationsComplete;
    }
    expect(complete).toBe(true);

    await approvedAssessment(id, assessor);
    const order = await post(`/staff/applications/${id}/order-of-payment`, assessor);

    // Issuing the Order is what moves it to Assessed now (2026-09-20) — the
    // route makes the move and says so. The corrected evaluation is what
    // let that move's `evaluations-complete` precondition hold.
    expect(order.statusCode).toBe(201);
    expect(order.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Assessed');
  });

  it('names only the incomplete evaluation, not a downstream Order of Payment the officer cannot act on yet', async () => {
    // Live bug: an officer who tried Send to Assessed before finishing
    // evaluation saw "Not every evaluation stage has been completed. No
    // Order of Payment has been issued for this application, so there is
    // nothing to pay." in one breath — the second sentence names a step
    // that is not reachable at all until the first is fixed (issue() itself
    // now refuses to be called before evaluations-complete), so it read as
    // confusing noise rather than a second thing to do.
    const id = await file('BP-1', 'Under Evaluation');
    const assessor = await staffToken('assessor');

    const response = await post(`/staff/applications/${id}/transitions`, assessor, { to: 'Assessed' });

    // Since 2026-09-29 the first answer is whose step it is: it is still being
    // evaluated, so the Assessor cannot move it at all yet.
    expect(response.statusCode).toBe(403);
    const detail = response.json<{ detail: string }>().detail;
    expect(detail).toContain('Initial Evaluation team');
    expect(detail).not.toContain('nothing to pay');
    expect(detail).not.toContain('Order of Payment');
  });
});

describe('the permit precondition that was missing', () => {
  it('refuses to announce a permit that does not exist', async () => {
    // Before this, Approved -> Permit Generated had no precondition. The
    // applicant was told their permit had been generated, and there was no
    // permit — and an applicant may travel to a counter on that notification.
    const id = await file('BP-1', 'Approved');

    const response = await post(`/staff/applications/${id}/transitions`,
      await staffToken('building-official'), { to: 'Permit Generated' });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/no permit has been generated/i);
  });

  it('makes the move itself once a permit really has been generated', async () => {
    const id = await file('BP-1', 'Approved');
    const token = await staffToken('building-official');
    const permit = await post(`/staff/applications/${id}/permit`, token, { scope: SCOPE });

    // The precondition holds the instant the permit exists, and generating
    // it is the act that means "Permit Generated" — so the route carries the
    // application there rather than leaving a status click owed.
    expect(permit.statusCode).toBe(201);
    expect(permit.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Permit Generated');
    // Already there, and now at Releasing's step: not the official's to move.
    const repeated = await post(`/staff/applications/${id}/transitions`, token, { to: 'Permit Generated' });
    expect(repeated.statusCode).toBe(403);
  });
});

describe('the release precondition that was missing', () => {
  it('refuses a direct status change to Released with no real release recorded', async () => {
    // Before this, Ready for Release -> Released checked only the same
    // permit-generated fact the PREVIOUS hop already checked. An officer
    // holding staff:release could call this endpoint directly, skip
    // POST .../release entirely, and the application would read as Released
    // with no claimant, method, or releasing officer ever recorded.
    const id = await file('BP-1', 'Ready for Release');

    const response = await post(`/staff/applications/${id}/transitions`,
      await staffToken('releasing-officer'), { to: 'Released' });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/not actually been released/i);
  });

  it('allows it once the permit really has been released', async () => {
    // `file()` only raw-SQL-jumps `lifecycle_status` — it never inserts into
    // `generated_permits`/`permit_releases`, so getting to a real release
    // needs the real calls, same sequence as "the whole path" test below.
    const id = await file('BP-1', 'Approved');
    const official = await staffToken('building-official');
    const releasing = await staffToken('releasing-officer');
    // Each act carries the application to the status it means (2026-09-20):
    // permit -> Permit Generated, preparation -> Ready for Release, release
    // -> Released and on to Completed. No status clicks in between.
    await post(`/staff/applications/${id}/permit`, official, { scope: SCOPE });
    await post(`/staff/applications/${id}/release-preparation`, releasing, {
      claimLocation: 'OBO, 2/F Cabuyao City Hall', officeHours: 'Mon-Fri 8:00-17:00',
      bringWithYou: ['One valid government ID'],
    });
    const release = await post(`/staff/applications/${id}/release`, releasing,
      { claimantName: 'Maria Santos', method: 'Physical Claim' });

    expect(release.statusCode).toBe(201);
    expect(release.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Completed');
    const row = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [id]);
    expect(row.rows[0]?.lifecycle_status).toBe('Completed');
  });
});

describe('staff resubmitting a document for a walk-in citizen', () => {
  // The applicant-only route (POST /applications/:id/documents/:id/resubmit)
  // is kind-gated, not merely scope-gated — a citizen with no portal access
  // could never have it fixed on their behalf until this staff equivalent.
  async function rejectedDocument(applicationId: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                              byte_size, sha256, storage_key, status, scan_cleared, review_status,
                              review_remark, reviewed_at)
       values ($1,$2,$3,'Valid Government-Issued ID','id.pdf','application/pdf',1024,
               repeat('a',64),$4,'Rejected',true,'Rejected','The scan is illegible.',now())`,
      [id, applicationId, APPLICANT_ACCOUNT, `key-${id}`],
    );
    return id;
  }

  const PDF = Buffer.from('%PDF-1.4 minimal test file');

  it('records the replacement, attributed to the officer who handled it', async () => {
    const id = await file('BP-1', 'Received');
    const documentId = await rejectedDocument(id);
    const token = await staffToken('records-officer');

    const response = await post(`/staff/applications/${id}/documents/${documentId}/resubmit`, token, {
      fileName: 'id-v2.pdf', label: 'Valid Government-Issued ID', contentBase64: PDF.toString('base64'),
    });

    expect(response.statusCode).toBe(201);
    const body = response.json<{ documentId: string; supersedesDocumentId: string }>();
    expect(body.supersedesDocumentId).toBe(documentId);

    const row = await db.query<{ uploaded_by: string; supersedes_document_id: string }>(
      'select uploaded_by, supersedes_document_id from documents where id = $1', [body.documentId],
    );
    // The officer, not the citizen — they are the one who actually handled
    // the replacement, and recording the citizen as uploader would claim they
    // were at a machine they were never at.
    const officer = await db.query<{ id: string }>(
      'select id from accounts where email like $1', ['records-officer-%'],
    );
    expect(row.rows[0]!.uploaded_by).toBe(officer.rows[0]!.id);
    expect(row.rows[0]!.supersedes_document_id).toBe(documentId);
  });

  it('refuses an evaluator, who holds no documents:write', async () => {
    const id = await file('BP-1', 'Received');
    const documentId = await rejectedDocument(id);

    const response = await post(`/staff/applications/${id}/documents/${documentId}/resubmit`,
      await staffToken('evaluator'),
      { fileName: 'id-v2.pdf', label: 'Valid Government-Issued ID', contentBase64: PDF.toString('base64') });

    expect(response.statusCode).toBe(403);
  });
});

describe('the cashier’s queue', () => {
  async function paymentAwaitingVerification(
    status: LifecycleStatus = 'Assessed', reference = 'BP-1',
  ): Promise<{ paymentId: string; applicationId: string }> {
    const applicationId = await file(reference, status);
    const orderId = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,$4,50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [orderId, applicationId, APPLICANT_ACCOUNT, `OP-${reference}`],
    );
    const paymentId = randomUUID();
    await db.query(
      `insert into payments (id, order_of_payment_id, application_id, reference_number, amount_centavos,
                             method, status, submitted_by)
       values ($1,$2,$3,'BT-1',682000,'Bank Transfer','Pending Verification',$4)`,
      [paymentId, orderId, applicationId, APPLICANT_ACCOUNT],
    );
    return { paymentId, applicationId };
  }

  it('shows what is waiting, with enough to match a bank statement', async () => {
    await paymentAwaitingVerification();

    const response = await get('/staff/payments', await staffToken('cashier'));

    expect(response.statusCode).toBe(200);
    const item = response.json<{ items: Record<string, unknown>[] }>().items[0]!;
    expect(item['referenceNumber']).toBe('BT-1');
    expect(item['amountCentavos']).toBe(682_000);
    expect(item['applicantName']).toBe('Maria Santos');
  });

  it('names the business and the citizen on the row itself, whatever stage the application is at', async () => {
    // The portal used to join each payment to the application list for these
    // names, and a cashier cannot list a Completed application — so every
    // paid-and-finished payment showed "—" and "Not provided".
    const { applicationId } = await paymentAwaitingVerification();
    const businessId = randomUUID();
    await db.query(
      `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city,
                               province, registration_number, date_registered)
       values ($1,$2,'Santos Bakery','Retail','1 Main','Poblacion Barangay I','San Jose','Batangas','DTI-1','2024-01-15')`,
      [businessId, applicantId],
    );
    await db.query('update applications set business_id = $1 where id = $2', [businessId, applicationId]);

    const item = (await get('/staff/payments', await staffToken('cashier')))
      .json<{ items: Record<string, unknown>[] }>().items[0]!;

    expect(item['applicantName']).toBe('Maria Santos');
    expect(item['businessName']).toBe('Santos Bakery');
    expect(item['applicantHasPhoto']).toBe(false);
  });

  it('gives no business name for an application filed without one', async () => {
    await paymentAwaitingVerification();

    const item = (await get('/staff/payments', await staffToken('cashier')))
      .json<{ items: Record<string, unknown>[] }>().items[0]!;

    expect(item['businessName']).toBeNull();
  });

  it('can be read by every staff position, and acted on only by the cashier', async () => {
    const { paymentId } = await paymentAwaitingVerification();
    const evaluator = await staffToken('evaluator');

    expect((await get('/staff/payments', evaluator)).statusCode).toBe(200);
    expect((await get('/staff/payments', await staffToken('assessor'))).statusCode).toBe(200);
    expect((await post(`/staff/payments/${paymentId}/verify`, evaluator,
      { officialReceiptNumber: 'OR-2026-000001' })).statusCode).toBe(403);
  });

  it('verifies against an Official Receipt number', async () => {
    const { paymentId } = await paymentAwaitingVerification();

    const response = await post(`/staff/payments/${paymentId}/verify`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-114772' });

    expect(response.statusCode).toBe(200);
    const row = await db.query<{ official_receipt_number: string }>(
      'select official_receipt_number from payments where id = $1', [paymentId],
    );
    expect(row.rows[0]!.official_receipt_number).toBe('OR-2026-114772');
  });

  it('refuses to verify without one', async () => {
    // A verified payment with no receipt number cannot be reconciled against
    // the Treasurer's records, which is the only thing that makes it true.
    const { paymentId } = await paymentAwaitingVerification();

    const response = await post(`/staff/payments/${paymentId}/verify`, await staffToken('cashier'), {});

    expect(response.statusCode).toBe(400);
  });

  it('refuses "abc" as an Official Receipt number, and says what one looks like (TC-03)', async () => {
    const { paymentId } = await paymentAwaitingVerification();

    const response = await post(`/staff/payments/${paymentId}/verify`, await staffToken('cashier'),
      { officialReceiptNumber: 'abc' });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('at least 4 digits');
    const row = await db.query<{ status: string }>('select status from payments where id = $1', [paymentId]);
    expect(row.rows[0]!.status).toBe('Pending Verification');
  });

  it('refuses an Official Receipt number already recorded on another payment (TC-03)', async () => {
    const first = await paymentAwaitingVerification('Assessed', 'BP-OR-1');
    const second = await paymentAwaitingVerification('Assessed', 'BP-OR-2');
    const cashier = await staffToken('cashier');
    expect((await post(`/staff/payments/${first.paymentId}/verify`, cashier,
      { officialReceiptNumber: 'OR-2026-000500' })).statusCode).toBe(200);

    const response = await post(`/staff/payments/${second.paymentId}/verify`, cashier,
      { officialReceiptNumber: ' or-2026-000500 ' });

    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('BP-OR-1');
  });

  it('names the cashier who verified each payment, for the receipt (TC-09)', async () => {
    const { paymentId } = await paymentAwaitingVerification();
    const cashier = await staffToken('cashier');
    await post(`/staff/payments/${paymentId}/verify`, cashier, { officialReceiptNumber: 'OR-2026-000777' });

    const item = (await get('/staff/payments', cashier))
      .json<{ items: Record<string, unknown>[] }>().items.find((row) => row['id'] === paymentId)!;
    expect(item['verifiedByName']).toMatch(/^cashier-/);
    expect(item['verifiedAt']).not.toBeNull();
  });

  it('refuses a rejection with no reason the applicant can act on', async () => {
    // The money may genuinely have left their account.
    const { paymentId } = await paymentAwaitingVerification();

    const response = await post(`/staff/payments/${paymentId}/reject`,
      await staffToken('cashier'), { reason: 'no' });

    expect(response.statusCode).toBe(400);
  });

  it('after a rejection the applicant is asked to pay again, not told to wait for the Cashier', async () => {
    // Found in a live pass (2026-09-30): the rejected payment still counted as
    // submitted, so the applicant read "waiting for the Cashier" and had no Pay Now.
    const { paymentId, applicationId } = await paymentAwaitingVerification();
    const citizen = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    const paymentStatus = async (): Promise<string> =>
      (await get(`/applications/${applicationId}`, citizen)).json<{ payment: { status: string } }>().payment.status;
    expect(await paymentStatus()).toBe('Pending Verification');

    const rejected = await post(`/staff/payments/${paymentId}/reject`, await staffToken('cashier'),
      { reason: 'The reference number does not match any deposit.' });
    expect(rejected.statusCode).toBeLessThan(300);

    expect(await paymentStatus()).toBe('Not Yet Available');
  });

  it('after a reversal the applicant is no longer told the fee is Paid (18 Nov 2026)', async () => {
    // A reversed payment keeps its verification date as evidence; the
    // applicant's page read "Paid" from that date, with the money gone.
    const { paymentId, applicationId } = await paymentAwaitingVerification();
    const citizen = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    const paymentStatus = async (): Promise<string> =>
      (await get(`/applications/${applicationId}`, citizen)).json<{ payment: { status: string } }>().payment.status;
    expect((await post(`/staff/payments/${paymentId}/verify`, await staffToken('cashier'),
      { officialReceiptNumber: 'OR-2026-000901' })).statusCode).toBe(200);
    expect(await paymentStatus()).toBe('Paid');

    const reversed = await post(`/staff/payments/${paymentId}/reverse`, await staffToken('cashier'),
      { reason: 'The transfer was returned unpaid by the bank.' });
    expect(reversed.statusCode).toBe(200);

    const status = await paymentStatus();
    expect(status).not.toBe('Paid');
    expect(status).not.toBe('Pending Verification');
  });

  const lifecycleOf = async (applicationId: string): Promise<string> =>
    (await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    )).rows[0]!.lifecycle_status;

  it('a rejected payment puts the application back to awaiting payment (2026-10-01)', async () => {
    // Found with the payments demo: the rejection reset the payment, and the
    // application went on reading "Payment Submitted, awaiting verification".
    const { paymentId, applicationId } = await paymentAwaitingVerification('Payment Submitted');

    const rejected = await post(`/staff/payments/${paymentId}/reject`, await staffToken('cashier'),
      { reason: 'The reference number does not match any deposit.' });

    expect(rejected.statusCode).toBeLessThan(300);
    expect(rejected.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Assessed');
    expect(await lifecycleOf(applicationId)).toBe('Assessed');
  });

  it('takes it back through Payment Submitted when the cashier had already started verifying', async () => {
    const { paymentId, applicationId } = await paymentAwaitingVerification('Payment Under Verification');

    await post(`/staff/payments/${paymentId}/reject`, await staffToken('cashier'),
      { reason: 'The amount is less than the Order of Payment total.' });

    expect(await lifecycleOf(applicationId)).toBe('Assessed');
  });

  it('leaves the application where it is while another payment on it is still being checked', async () => {
    const { paymentId, applicationId } = await paymentAwaitingVerification('Payment Submitted');
    const { rows: [order] } = await db.query<{ order_of_payment_id: string }>(
      'select order_of_payment_id from payments where id = $1', [paymentId],
    );
    await db.query(
      `insert into payments (id, order_of_payment_id, application_id, reference_number, amount_centavos,
                             method, status, submitted_by)
       values ($1,$2,$3,'BT-2',682000,'Bank Transfer','Pending Verification',$4)`,
      [randomUUID(), order!.order_of_payment_id, applicationId, APPLICANT_ACCOUNT],
    );

    await post(`/staff/payments/${paymentId}/reject`, await staffToken('cashier'),
      { reason: 'This one was sent twice; the other copy is being checked.' });

    expect(await lifecycleOf(applicationId)).toBe('Payment Submitted');
  });

  it('refuses a second verification', async () => {
    const { paymentId } = await paymentAwaitingVerification();
    const token = await staffToken('cashier');
    await post(`/staff/payments/${paymentId}/verify`, token, { officialReceiptNumber: 'OR-2026-000101' });

    const again = await post(`/staff/payments/${paymentId}/verify`, token, { officialReceiptNumber: 'OR-2026-000102' });

    expect(again.statusCode).toBe(409);
  });
});

describe('cash across a counter', () => {
  async function assessed(reference = 'BP-CASH'): Promise<{ applicationId: string; total: number }> {
    const applicationId = await file(reference, 'Under Evaluation');
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                              byte_size, sha256, storage_key, status, scan_cleared, scanned_at)
       values ($1,$2,$3,'Valid identity document','psa.pdf','application/pdf',1024,
               '${'c'.repeat(64)}','documents/${reference}.pdf','Approved',true,now())`,
      [randomUUID(), applicationId, APPLICANT_ACCOUNT],
    );
    const evaluator = await staffToken('evaluator');
    for (const stage of STAGES) {
      await post(`/staff/applications/${applicationId}/evaluations`, evaluator, { stage, result: 'Passed' });
    }
    const assessor = await staffToken('assessor');
    await approvedAssessment(applicationId, assessor);
    const order = await post(`/staff/applications/${applicationId}/order-of-payment`, assessor);
    return { applicationId, total: order.json<{ totalCentavos: number }>().totalCentavos };
  }

  it('records the payment as settled, in one act', async () => {
    // The applicant hands over money and the cashier issues an Official
    // Receipt. That is one act, not two — modelling it as "record, then have
    // somebody else verify" asks an officer to confirm money they never
    // handled.
    const { applicationId, total } = await assessed();

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-114772', amountCentavos: total });

    expect(response.statusCode).toBe(201);
    const row = await db.query<{ status: string; method: string; official_receipt_number: string }>(
      'select status, method, official_receipt_number from payments where application_id = $1',
      [applicationId],
    );
    expect(row.rows[0]!.status).toBe('Paid');
    expect(row.rows[0]!.method).toBe('Onsite');
    expect(row.rows[0]!.official_receipt_number).toBe('OR-2026-114772');
  });

  it('follows the team/step rule: a cashier may not receipt an application another cashier has taken (18 Nov 2026)', async () => {
    const { applicationId, total } = await assessed();
    await db.query(`update applications set lifecycle_status = 'Payment Submitted' where id = $1`, [applicationId]);
    const taker = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','taker@lgu.gov.ph','taker@lgu.gov.ph','scrypt$1$1$1$a$b')`, [taker]);
    await db.query(
      `insert into application_assignments (application_id, team, assigned_to, assigned_by)
       values ($1,'cashier',$2,$2)`, [applicationId, taker]);

    const member = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-114780', amountCentavos: total });
    expect(member.statusCode).toBe(403);
    expect(member.json<{ reason: string }>().reason).toBe('assigned-to-other');

    const lead = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier', 'lead'), { officialReceiptNumber: 'OR-2026-114780', amountCentavos: total });
    expect(lead.statusCode).toBe(201);
  });

  it('records the APPLICANT as the one who paid, and the cashier as the one who received it', async () => {
    // Not a workaround for the separation-of-duty constraint — it is what
    // happened. Recording the cashier as submitter would be recording them as
    // having paid their own LGU's fee.
    const { applicationId, total } = await assessed();

    await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total });

    const row = await db.query<{ submitted_by: string; verified_by: string }>(
      'select submitted_by, verified_by from payments where application_id = $1', [applicationId],
    );
    expect(row.rows[0]!.submitted_by).toBe(APPLICANT_ACCOUNT);
    expect(row.rows[0]!.verified_by).not.toBe(APPLICANT_ACCOUNT);
  });

  it('names the cashier in the audit trail, where who handled the money belongs', async () => {
    const { applicationId, total } = await assessed();

    await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total });

    const audit = await db.query<{ n: string }>(
      `select count(*) as n from audit_events where action = 'payment.recorded-onsite'`,
    );
    expect(Number(audit.rows[0]!.n)).toBe(1);
  });

  it('refuses a cashier receipting their own application', async () => {
    // Staff do apply for permits on their own houses. The database constraint
    // would refuse this anyway; answering here says why.
    const cashier = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','selfcashier@lgu.gov.ph','selfcashier@lgu.gov.ph','scrypt$1$1$1$a$b')`,
      [cashier],
    );
    await db.query('insert into account_roles (account_id, role) values ($1,$2)', [cashier, 'cashier']);
    // The access row every real officer has (migration 032): receipting
    // follows the team/step rule since 18 Nov 2026, which reads an officer
    // without one as view-only.
    await db.query(
      "insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [cashier]);
    const theirApplicant = randomUUID();
    await db.query(
      `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Cash','Ier')`,
      [theirApplicant, cashier],
    );
    const { total } = await assessed('BP-OTHER');
    const own = randomUUID();
    await db.query(
      `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                 lifecycle_status, submitted_at, created_by)
       values ($1,'BP-OWN',$2,'Fencing Permit','New','Submitted',now(),$3)`,
      [own, theirApplicant, cashier],
    );
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-OWN',50000,120000,0,512000,0,0,$3,'2026.1',$4)`,
      [randomUUID(), own, total, APPLICANT_ACCOUNT],
    );
    // Awaiting payment, where a cashier receipts it (the applicant's step).
    for (const status of ['Received', 'Document Verification', 'Under Evaluation', 'Assessed']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, own]);
    }
    const token = (await tokens.issueAccessToken({
      sub: cashier, sid: randomUUID(), kind: 'staff',
      scopes: [...scopesFor({ kind: 'staff', roles: ['cashier'] })],
    })).token;

    const response = await post(`/staff/applications/${own}/onsite-payment`, token,
      { officialReceiptNumber: 'OR-2026-000201', amountCentavos: total });

    expect(response.statusCode).toBe(403);
    expect(response.json().detail).toMatch(/your own application/i);
  });

  it('refuses a receipt that does not settle the Order of Payment', async () => {
    // ADR 0010: an LGU that accepts part of a fee has to track a balance, chase
    // it, and decide what a half-paid permit is.
    const { applicationId, total } = await assessed();

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total - 1 });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/partial payments are not accepted/i);
  });

  it('refuses before an Order of Payment exists, and says so', async () => {
    // At the applicant's step, which the team/step rule leaves open to any
    // cashier, so the refusal is about the missing Order.
    const applicationId = await file('BP-NOOP', 'Under Evaluation');
    await db.query(`update applications set lifecycle_status = 'Revision Required' where id = $1`, [applicationId]);

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: 1000 });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/no order of payment/i);
  });

  it('tells a cashier whose step it is when the application is still being evaluated (18 Nov 2026)', async () => {
    const applicationId = await file('BP-EVAL', 'Under Evaluation');

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: 1000 });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ reason: string }>().reason).toBe('not-your-stage');
  });

  it('refuses a second receipt against an application already paid', async () => {
    const { applicationId, total } = await assessed();
    const cashier = await staffToken('cashier');
    await post(`/staff/applications/${applicationId}/onsite-payment`, cashier,
      { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total });

    // The first receipt moved the application on to the Building Official, so
    // the cashier is now told it is not their step (the team/step rule, 18 Nov
    // 2026). A super admin stands above the teams and meets the rule this test
    // is about: one settled payment per application.
    const again = await post(`/staff/applications/${applicationId}/onsite-payment`, cashier,
      { officialReceiptNumber: 'OR-2026-000102', amountCentavos: total });
    expect(again.statusCode).toBe(403);

    const bySuperAdmin = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('super-admin'), { officialReceiptNumber: 'OR-2026-000103', amountCentavos: total });
    expect(bySuperAdmin.statusCode).toBe(409);
  });

  it('records one payment however many times the receipt is replayed', async () => {
    const { applicationId, total } = await assessed();
    const cashier = await staffToken('cashier');
    const key = randomUUID();
    const receipt = { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await post(`/staff/applications/${applicationId}/onsite-payment`, cashier, receipt, key);
    }

    const count = await db.query<{ n: string }>(
      'select count(*) as n from payments where application_id = $1', [applicationId],
    );
    expect(Number(count.rows[0]!.n)).toBe(1);
  });

  it('is closed to an evaluator', async () => {
    const { applicationId, total } = await assessed();

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('evaluator'), { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total });

    expect(response.statusCode).toBe(403);
  });

  it('will not let a cashier record a bank transfer as cash', async () => {
    // No `method` field: this endpoint IS the onsite one. Letting a caller
    // choose would let a cashier record a transfer as though they had received
    // it in person.
    const { applicationId, total } = await assessed();

    const response = await post(`/staff/applications/${applicationId}/onsite-payment`,
      await staffToken('cashier'),
      { officialReceiptNumber: 'OR-2026-000101', amountCentavos: total, method: 'Bank Transfer' });

    expect(response.statusCode).toBe(400);
  });

  describe('a reversal or refund before the permit sends it back to awaiting payment (migration 076)', () => {
    /** Paid at the counter, which carries the application on to For Approval. */
    async function paidAtCounter(): Promise<{ applicationId: string; paymentId: string; total: number; receivedBy: string }> {
      const { applicationId, total } = await assessed();
      const receivedBy = await staffToken('cashier');
      const paid = await post(`/staff/applications/${applicationId}/onsite-payment`, receivedBy,
        { officialReceiptNumber: 'OR-2026-076001', amountCentavos: total });
      expect(paid.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('For Approval');
      return { applicationId, paymentId: paid.json<{ paymentId: string }>().paymentId, total, receivedBy };
    }

    const lifecycleOf = async (applicationId: string): Promise<string> =>
      (await db.query<{ lifecycle_status: string }>(
        'select lifecycle_status from applications where id = $1', [applicationId],
      )).rows[0]!.lifecycle_status;

    const paymentStatusOf = async (paymentId: string): Promise<string> =>
      (await db.query<{ status: string }>('select status from payments where id = $1', [paymentId])).rows[0]!.status;

    const citizenNotices = async (): Promise<Array<Record<string, unknown>>> => {
      const citizen = (await tokens.issueAccessToken({
        sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
      })).token;
      return (await get('/notifications', citizen)).json<{ data: Array<Record<string, unknown>> }>().data
        .filter((notice) => notice['type'] === 'payment-reversed' || notice['type'] === 'payment-refunded');
    };

    it('reversed at For Approval: back to Assessed, the citizen told, and paying again carries it on', async () => {
      const { applicationId, paymentId, total, receivedBy } = await paidAtCounter();

      const reversed = await post(`/staff/payments/${paymentId}/reverse`, await staffToken('cashier', 'lead'),
        { reason: 'The bank refused the deposit of these bills.' });

      expect(reversed.statusCode).toBe(200);
      expect(reversed.json()).toEqual({ paymentId, status: 'Reversed', lifecycleStatus: 'Assessed' });
      expect(await lifecycleOf(applicationId)).toBe('Assessed');
      expect(await citizenNotices()).toEqual([expect.objectContaining({
        type: 'payment-reversed', applicationId, title: 'Payment reversed', requiresAction: true,
        deepLink: `/applications/${applicationId}/pay`,
      })]);

      const again = await post(`/staff/applications/${applicationId}/onsite-payment`, receivedBy,
        { officialReceiptNumber: 'OR-2026-076002', amountCentavos: total });

      expect(again.statusCode).toBe(201);
      expect(again.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('For Approval');
    });

    it('refunded at Approved: back to Assessed, with the refund notice', async () => {
      const { applicationId, paymentId } = await paidAtCounter();
      await db.query(`update applications set lifecycle_status = 'Approved' where id = $1`, [applicationId]);

      const refunded = await post(`/staff/payments/${paymentId}/refund`, await staffToken('cashier', 'lead'),
        { reason: 'The revised assessment lowered the fee; the payment goes back.' });

      expect(refunded.statusCode).toBe(200);
      expect(refunded.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Assessed');
      expect((await citizenNotices()).map((notice) => notice['title'])).toEqual(['Payment refunded']);
    });

    it('still refused once the permit is generated: the application stays Approved, nobody is asked to pay', async () => {
      const { applicationId, paymentId } = await paidAtCounter();
      await db.query(`update applications set lifecycle_status = 'Approved' where id = $1`, [applicationId]);
      const official = await db.query<{ id: string }>(`select id from accounts where kind = 'staff' limit 1`);
      await db.query(
        `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
         values ($1,'FP-2026-000076', now(), $2)`,
        [applicationId, official.rows[0]!.id],
      );

      const refunded = await post(`/staff/payments/${paymentId}/refund`, await staffToken('cashier', 'lead'),
        { reason: 'The revised assessment lowered the fee; the payment goes back.' });

      expect(refunded.statusCode).toBe(409);
      expect(await lifecycleOf(applicationId)).toBe('Approved');
      expect(await paymentStatusOf(paymentId)).toBe('Paid');
      expect(await citizenNotices()).toEqual([]);
    });

    it('changes nothing when the application cannot be moved back, and says why', async () => {
      // A cashier with no permit types assigned: the lifecycle refuses them
      // the move, so the reversal is refused with it.
      const { applicationId, paymentId } = await paidAtCounter();
      const unassigned = randomUUID();
      await db.query(
        `insert into accounts (id, kind, email, email_normalised, password_hash)
         values ($1,'staff','unassigned-cashier@lgu.gov.ph','unassigned-cashier@lgu.gov.ph','scrypt$1$1$1$a$b')`,
        [unassigned],
      );
      await db.query("insert into account_roles (account_id, role) values ($1,'cashier')", [unassigned]);
      const token = (await tokens.issueAccessToken({
        sub: unassigned, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['cashier'] })],
      })).token;

      const reversed = await post(`/staff/payments/${paymentId}/reverse`, token,
        { reason: 'The bank refused the deposit of these bills.' });

      expect(reversed.statusCode).toBe(403);
      expect(reversed.json<{ detail: string }>().detail)
        .toMatch(/^The payment was not reversed: its application could not go back to awaiting payment/);
      expect(await paymentStatusOf(paymentId)).toBe('Paid');
      expect(await lifecycleOf(applicationId)).toBe('For Approval');
      expect(await citizenNotices()).toEqual([]);
    });
  });
});

describe('release', () => {
  async function readyForRelease(): Promise<string> {
    const id = await file('BP-1', 'Approved');
    await post(`/staff/applications/${id}/permit`, await staffToken('building-official'), { scope: SCOPE });
    await db.query(`update applications set lifecycle_status = 'Permit Generated' where id = $1`, [id]);
    await db.query(`update applications set lifecycle_status = 'Ready for Release' where id = $1`, [id]);
    return id;
  }

  it('refuses to release before the claim details exist', async () => {
    // An applicant needs a place and a time before they travel.
    const id = await readyForRelease();

    const response = await post(`/staff/applications/${id}/release`,
      await staffToken('releasing-officer'), { claimantName: 'Maria Santos', method: 'Physical Claim' });

    expect(response.statusCode).toBe(422);
  });

  it('records who collected it', async () => {
    const id = await readyForRelease();
    const token = await staffToken('releasing-officer');
    await post(`/staff/applications/${id}/release-preparation`, token, {
      claimLocation: 'Office of the Building Official, 2/F Cabuyao City Hall',
      officeHours: 'Monday to Friday, 8:00am - 5:00pm',
      bringWithYou: ['One valid government ID', 'The Official Receipt'],
    });

    const response = await post(`/staff/applications/${id}/release`, token, {
      claimantName: 'Maria Santos', method: 'Physical Claim',
    });

    expect(response.statusCode).toBe(201);
    const detail = (await get(`/staff/applications/${id}`, await staffToken('building-official')))
      .json<{ release: { claimantName: string; bringWithYou: string[] } }>();
    expect(detail.release.claimantName).toBe('Maria Santos');
    expect(detail.release.bringWithYou).toHaveLength(2);
  });

  it('records the ID presented and a representative\'s authorization (TC-14)', async () => {
    const id = await readyForRelease();
    const token = await staffToken('releasing-officer');
    await post(`/staff/applications/${id}/release-preparation`, token, {
      claimLocation: 'Office of the Building Official', officeHours: 'Monday to Friday, 8:00am - 5:00pm',
    });

    const response = await post(`/staff/applications/${id}/release`, token, {
      claimantName: 'Jose Santos', method: 'Authorized Representative',
      idPresented: "Driver's licence N01-23-456789", authorization: 'Letter of authorization from Maria Santos',
    });

    expect(response.statusCode).toBe(201);
    const detail = (await get(`/staff/applications/${id}`, await staffToken('building-official')))
      .json<{ release: Record<string, unknown> }>();
    expect(detail.release).toMatchObject({
      idPresented: "Driver's licence N01-23-456789",
      authorizationReference: 'Letter of authorization from Maria Santos',
    });
  });
});

describe('what an issued permit says about itself (TC-04, 2026-10-03)', () => {
  it('keeps its validity, approving official and office, and shows them to the office and the applicant', async () => {
    const id = await file('BP-VALID-1', 'Approved');
    const nextYear = `${new Date().getUTCFullYear() + 1}-06-30`;

    const response = await post(`/staff/applications/${id}/permit`, await staffToken('building-official'), {
      scope: SCOPE, expiresOn: nextYear,
      approvingOfficial: 'Engr. Antonio Salvador', approvingOffice: 'Office of the Building Official',
    });

    expect(response.statusCode).toBe(201);
    const detail = (await get(`/staff/applications/${id}`, await staffToken('building-official')))
      .json<{ permit: Record<string, unknown> }>();
    expect(detail.permit).toMatchObject({
      expiresOn: nextYear, approvingOfficial: 'Engr. Antonio Salvador', approvingOffice: 'Office of the Building Official',
    });
    const citizen = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    expect((await get(`/applications/${id}/permit`, citizen)).json<Record<string, unknown>>()).toMatchObject({
      expiresOn: nextYear, approvingOfficial: 'Engr. Antonio Salvador',
    });
  });

  it('defaults the validity and the office when the request leaves them out (finding of 4 Nov 2026)', async () => {
    const id = await file('FP-DEFAULT-1', 'Approved');

    const response = await post(`/staff/applications/${id}/permit`, await staffToken('building-official'), { scope: SCOPE });

    expect(response.statusCode).toBe(201);
    // A Fencing Permit: six months from its day of issue in Manila (migration 072).
    const sixMonths = (await db.query<{ day: string }>(
      `select to_char((issued_date at time zone 'Asia/Manila')::date + interval '6 months', 'YYYY-MM-DD') as day
         from generated_permits where application_id = $1`, [id])).rows[0]?.day;
    const detail = (await get(`/staff/applications/${id}`, await staffToken('building-official')))
      .json<{ permit: Record<string, unknown> }>();
    expect(detail.permit).toMatchObject({
      expiresOn: sixMonths, approvingOffice: 'Office of the Building Official',
    });
    expect(sixMonths).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('names the owner as on the day it was issued, on every route, after the citizen edits the profile (migration 073)', async () => {
    await db.query(
      `update applicants set street = '12 Rizal St.', barangay = 'Sabang', city = 'San Jose', province = 'Batangas'
        where id = $1`, [applicantId]);
    await db.query(`update accounts set mobile_number = '09171234567' where id = $1`, [APPLICANT_ACCOUNT]);
    const id = await file('FP-OWNER-1', 'Approved');
    // A NEW permit: the official name and the 0917 phone shape (owner decisions, 6 Dec 2026).
    const owner = { ownerName: 'MARIA SANTOS', ownerAddress: '12 Rizal St., Barangay Sabang, San Jose, Batangas', ownerContact: '0917 123 4567' };

    const response = await post(`/staff/applications/${id}/permit`, await staffToken('building-official'), { scope: SCOPE });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject(owner);

    const citizen = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    const edited = await app.inject({
      method: 'PATCH', url: '/me',
      headers: { authorization: `Bearer ${citizen}`, 'idempotency-key': randomUUID() },
      payload: { firstName: 'Ana', middleName: 'Reyes', mobileNumber: '09998887777', street: '3 Mabini St.' },
    });
    expect(edited.statusCode).toBe(200);

    const detail = (await get(`/staff/applications/${id}`, await staffToken('building-official')))
      .json<{ permit: Record<string, unknown>; applicantMobile: string | null }>();
    expect(detail.permit).toMatchObject(owner);
    // The profile itself did change; the permit did not.
    expect(detail.applicantMobile).toBe('09998887777');
    expect((await get(`/applications/${id}/permit`, citizen)).json<Record<string, unknown>>()).toMatchObject(owner);
  });

  it('refuses a validity that has already ended', async () => {
    const id = await file('BP-VALID-2', 'Approved');

    const response = await post(`/staff/applications/${id}/permit`, await staffToken('building-official'),
      { scope: SCOPE, expiresOn: '2020-01-01' });

    expect(response.statusCode).toBe(422);
  });
});

describe('the record an officer reads (TC-01, TC-02, 2026-10-03)', () => {
  it('carries the checklist the application is judged against, each document with its stage', async () => {
    const id = await file('BP-CHECK-1', 'Document Verification');
    await db.query(`update applications set required_documents = $2 where id = $1`, [id, JSON.stringify([
      { code: 'bpnc-oct-tct', label: 'Certified True Copy of OCT/TCT', required: true, stage: 'Initial' },
      { code: 'bpnc-unified-form', label: 'Unified Building Permit Form', required: true, stage: 'Initial' },
      { code: 'bpnc-survey-plan', label: 'Survey Plan', required: true, stage: 'OBO' },
    ])]);

    const detail = (await get(`/staff/applications/${id}`, await staffToken('evaluator')))
      .json<{ checklist: { code: string; stage: string | null }[] }>();

    expect(detail.checklist.map((entry) => [entry.code, entry.stage])).toEqual([
      ['bpnc-oct-tct', 'Initial'], ['bpnc-unified-form', 'Initial'], ['bpnc-survey-plan', 'OBO'],
    ]);
  });

  it('names the position of whoever moved the application on its timeline', async () => {
    const id = await file('BP-TIME-1', 'Submitted');
    const receiver = await staffToken('receiving-officer');
    await post(`/staff/applications/${id}/transitions`, receiver, { to: 'Received' });

    const detail = (await get(`/staff/applications/${id}`, receiver))
      .json<{ timeline: { toStatus: string; actorName: string | null; actorPosition: string | null }[] }>();
    const received = detail.timeline.find((entry) => entry.toStatus === 'Received')!;
    expect(received.actorName).toMatch(/^receiving-officer-/);
    expect(received.actorPosition).toBe('Receiving Officer');
  });
});

describe('the whole path, five officers, one application', () => {
  it('goes from filing to released without any status being asserted early', async () => {
    const id = await file('BP-2026-000041', 'Document Verification');
    // Document Verification -> Under Evaluation requires a verified identity
    // document and no missing or rejected ones. Without this the move is
    // refused and the application never leaves the receiving desk — which is
    // the precondition doing its job, and was how this test first failed.
    //
    // The label here is real, not a fixture invented to satisfy the check:
    // "Valid Government-Issued ID of Applicant/Owner" is what every real
    // permit type's requirements-catalog.ts (both portals) actually calls
    // this document. The original fixture used the literal string 'Valid
    // identity document' — which matched the query's old `label ilike
    // '%identity%'` by construction, not by resemblance to anything a real
    // applicant ever uploads. That masked the predicate being unsatisfiable
    // by any real checklist item; caught live walking an actual citizen's
    // application through this exact transition.
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                              byte_size, sha256, storage_key, status, scan_cleared, scanned_at)
       values ($1,$2,$3,'Valid Government-Issued ID of Applicant/Owner','psa.pdf','application/pdf',182344,
               '${'b'.repeat(64)}','documents/psa.pdf','Approved',true,now())`,
      [randomUUID(), id, APPLICANT_ACCOUNT],
    );
    const evaluator = await staffToken('evaluator');
    const assessor = await staffToken('assessor');
    const cashier = await staffToken('cashier');
    // The evaluator here holds every stage, Final Approval included, so it
    // takes the Building Official team's application when it decides that
    // stage; the official leads the team, as the Building Official does, and
    // so still approves it (2026-09-29).
    const official = await staffToken('building-official', 'lead');
    const releasing = await staffToken('releasing-officer');

    await post(`/staff/applications/${id}/transitions`, evaluator, { to: 'Under Evaluation' });
    for (const stage of STAGES) {
      await post(`/staff/applications/${id}/evaluations`, evaluator, { stage, result: 'Passed' });
    }

    await approvedAssessment(id, assessor);
    const order = await post(`/staff/applications/${id}/order-of-payment`, assessor);
    expect(order.statusCode).toBe(201);
    expect(order.json<{ totalCentavos: number }>().totalCentavos).toBe(682_000);

    await post(`/staff/applications/${id}/transitions`, assessor, { to: 'Assessed' });

    // The applicant pays. Their half of this is TAB 09's routes; the row is
    // what the cashier's queue reads.
    const paymentId = randomUUID();
    const orderId = order.json<{ orderId: string }>().orderId;
    await db.query(
      `insert into payments (id, order_of_payment_id, application_id, reference_number, amount_centavos,
                             method, status, submitted_by)
       values ($1,$2,$3,'BT-9931882',682000,'Bank Transfer','Pending Verification',$4)`,
      [paymentId, orderId, id, APPLICANT_ACCOUNT],
    );
    await db.query(`update applications set lifecycle_status = 'Payment Submitted' where id = $1`, [id]);

    await post(`/staff/applications/${id}/transitions`, cashier, { to: 'Payment Under Verification' });
    await post(`/staff/payments/${paymentId}/verify`, cashier, { officialReceiptNumber: 'OR-2026-114772' });
    await post(`/staff/applications/${id}/transitions`, cashier, { to: 'Payment Verified' });
    await post(`/staff/applications/${id}/transitions`, cashier, { to: 'For Approval' });
    await post(`/staff/applications/${id}/transitions`, official, { to: 'Approved' });

    const permit = await post(`/staff/applications/${id}/permit`, official, {
      scope: SCOPE,
      conditions: ['Maintain a 1.5m setback from the property line.'],
    });
    expect(permit.statusCode).toBe(201);

    expect(permit.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Permit Generated');
    const prepared = await post(`/staff/applications/${id}/release-preparation`, releasing, {
      claimLocation: 'OBO, 2/F Cabuyao City Hall', officeHours: 'Mon-Fri 8:00-17:00',
      bringWithYou: ['One valid government ID'],
    });
    expect(prepared.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Ready for Release');
    const released = await post(`/staff/applications/${id}/release`, releasing, {
      claimantName: 'Maria Santos', method: 'Physical Claim',
    });

    expect(released.statusCode).toBe(201);
    // Released, then Completed, in the one call — nothing further happens to
    // a permit in the claimant's hands.
    expect(released.json<{ lifecycleStatus: string }>().lifecycleStatus).toBe('Completed');

    const detail = (await get(`/staff/applications/${id}`, official)).json<{
      summary: { lifecycleStatus: string };
      permit: { permitNumber: string };
      release: { claimantName: string };
      evaluations: unknown[];
      timeline: Array<{ toStatus: string; actorName: string | null }>;
    }>();
    expect(detail.summary.lifecycleStatus).toBe('Completed');
    expect(detail.permit.permitNumber).toMatch(/^FP-2026-\d{6}$/);
    expect(detail.release.claimantName).toBe('Maria Santos');
    expect(detail.evaluations).toHaveLength(5);
    expect(detail.timeline.length).toBeGreaterThanOrEqual(11);

    // The specific officer, not just the office — Archive's own "Archived By"
    // column used to read this same timeline and find no such field, so it
    // always showed blank on real data (there was nothing to show).
    const releasedEntry = detail.timeline.find((entry) => entry.toStatus === 'Released');
    expect(releasedEntry?.actorName).toMatch(/^releasing-officer-[0-9a-f]{8}@lgu\.gov\.ph$/);

    // The SHAPE, not just the count. Nothing pinned this, which is how the
    // detail view and EvaluationService.of could hold two near-identical
    // queries over the same rows without either one having to agree with the
    // other. They are one reader now, and this is what it must return.
    expect(detail.evaluations[0]).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      stage: 'Initial',
      result: 'Passed',
      remarks: null,
      evaluatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/) as unknown,
    });
    // Decided in order, and reported in it.
    expect((detail.evaluations as Array<{ stage: string }>).map((e) => e.stage))
      .toEqual(['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']);
  });
});

describe("the applicant's profile photo, seen by staff", () => {
  // Until 2026-09-20 the only reader of a profile photo was the citizen who
  // set it (`GET /me/photo`), so every staff screen drew initials for an
  // applicant who had a photo on file. The queue row now says whether one
  // exists and a staff route serves it, gated exactly like the detail route.
  async function applicantToken(): Promise<string> {
    return (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
  }

  it('reports applicantHasPhoto false and 404s the bytes while there is no photo', async () => {
    const id = await file('BP-PHOTO-0', 'Submitted');
    const officer = await staffToken('records-officer');
    const row = (await get(`/staff/applications/${id}`, officer)).json<{ summary: { applicantHasPhoto: boolean } }>();
    expect(row.summary.applicantHasPhoto).toBe(false);
    expect((await get(`/staff/applications/${id}/applicant-photo`, officer)).statusCode).toBe(404);
  });

  it("serves the citizen's own bytes to an officer who can see the application, and flags the row", async () => {
    const id = await file('BP-PHOTO-1', 'Submitted');
    const png = makePng({ width: 64, height: 64 });
    const uploaded = await app.inject({
      method: 'PUT', url: '/me/photo',
      headers: { authorization: `Bearer ${await applicantToken()}` },
      payload: { fileName: 'me.png', contentBase64: png.toString('base64') },
    });
    expect(uploaded.statusCode).toBe(200);

    const officer = await staffToken('records-officer');
    const served = await get(`/staff/applications/${id}/applicant-photo`, officer);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.rawPayload.length).toBeGreaterThan(0);

    const row = (await get(`/staff/applications/${id}`, officer)).json<{ summary: { applicantHasPhoto: boolean } }>();
    expect(row.summary.applicantHasPhoto).toBe(true);
    const queue = (await get('/staff/applications', officer)).json<{ items: Array<{ id: string; applicantHasPhoto: boolean }> }>();
    expect(queue.items.find((r) => r.id === id)?.applicantHasPhoto).toBe(true);
  });

  it('answers 404, not the photo, for an application the caller cannot see', async () => {
    const id = await file('BP-PHOTO-2', 'Submitted');
    const stranger = (await tokens.issueAccessToken({
      sub: randomUUID(), sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    // The authentication guard turns any citizen away from /staff/* structurally (401) before
    // the route's own visibility check could answer; either way, no bytes.
    const refused = await get(`/staff/applications/${id}/applicant-photo`, stranger);
    expect([401, 403]).toContain(refused.statusCode);
    expect(refused.headers['content-type']).not.toBe('image/png');
    expect((await get(`/staff/applications/${randomUUID()}/applicant-photo`, await staffToken('records-officer'))).statusCode).toBe(404);
  });
});

describe('returning an application, and the applicant answering it (found live 2026-09-27)', () => {
  const applicantToken = async (): Promise<string> => (await tokens.issueAccessToken({
    sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;

  it('Return for Revision issues a Letter of Instruction the applicant can read and resubmit against', async () => {
    // Before the fix nothing wrote a letter, so an application an officer
    // returned could be moved by nobody: the applicant had no letter to
    // answer, and no officer is allowed Revision Required -> Under Evaluation.
    const id = await file('RR-LETTER-1', 'Document Verification');
    const evaluator = await staffToken('evaluator');

    const returned = await post(`/staff/applications/${id}/transitions`, evaluator, {
      to: 'Revision Required', remarks: 'Add the lot owner’s written consent; the tax declaration is under another name.',
    });
    expect(returned.statusCode).toBe(200);

    const citizen = await applicantToken();
    const letters = await get(`/applications/${id}/instructions`, citizen);
    expect(letters.statusCode).toBe(200);
    const [letter] = letters.json<Array<{ letterId: string; items: Array<{ remark: string; resolvedAt: string | null }> }>>();
    expect(letter?.items).toHaveLength(1);
    expect(letter?.items[0]?.remark).toContain('written consent');
    expect(letter?.items[0]?.resolvedAt).toBeNull();

    const resubmitted = await post(`/applications/${id}/instructions/${letter!.letterId}/resubmit`, citizen);
    expect(resubmitted.statusCode).toBe(200);
    const status = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [id]);
    expect(status.rows[0]?.lifecycle_status).toBe('Under Evaluation');

    const after = await get(`/applications/${id}/instructions`, citizen);
    expect(after.json<unknown[]>()).toEqual([]);
  });

  it('Send Back to the Office answers the letter and moves the application on, in one step', async () => {
    // Both fixes for the stranded return met here: the office's return issues
    // a letter (its reason is what the citizen reads), and the citizen's Send
    // Back (POST /applications/:id/resubmit) is their answer to it. The open
    // letter must not refuse its own answer.
    const id = await file('RR-LETTER-SENDBACK', 'Document Verification');
    const evaluator = await staffToken('evaluator');
    await post(`/staff/applications/${id}/transitions`, evaluator, {
      to: 'Revision Required', remarks: 'Add the lot owner’s written consent.',
    });

    const sent = await post(`/applications/${id}/resubmit`, await applicantToken());
    expect(sent.statusCode).toBe(200);

    const after = await db.query<{ lifecycle_status: string; open: number }>(
      `select a.lifecycle_status,
              (select count(*)::int from instruction_items i join letters_of_instruction l on l.id = i.letter_id
                where l.application_id = a.id and i.resolved_at is null) as open
         from applications a where a.id = $1`, [id]);
    expect(after.rows[0]).toEqual({ lifecycle_status: 'Under Evaluation', open: 0 });
  });

  it('a refused Send Back leaves the letter open', async () => {
    // A returned document not yet replaced refuses the move
    // (returned-documents-replaced); the letter must stay unanswered with it.
    const id = await file('RR-LETTER-REFUSED', 'Document Verification');
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type, byte_size,
                              sha256, storage_key, status, scan_cleared, review_status, review_remark, reviewed_at)
       values ($1,$2,$3,'Fence Plan','plan.pdf','application/pdf',1024,repeat('c',64),$4,'Approved',true,
               'Revision Required','Not signed.',now())`,
      [randomUUID(), id, APPLICANT_ACCOUNT, `key-${randomUUID()}`]);
    const evaluator = await staffToken('evaluator');
    await post(`/staff/applications/${id}/transitions`, evaluator, { to: 'Revision Required', remarks: 'Sign the plan, please.' });

    const sent = await post(`/applications/${id}/resubmit`, await applicantToken());
    expect(sent.statusCode).toBeGreaterThanOrEqual(400);

    const open = await db.query<{ n: number }>(
      `select count(*)::int as n from instruction_items i join letters_of_instruction l on l.id = i.letter_id
        where l.application_id = $1 and i.resolved_at is null`, [id]);
    expect(open.rows[0]?.n).toBe(1);
  });

  it('a later return closes the earlier letter instead of leaving its item open for ever', async () => {
    const id = await file('RR-LETTER-2', 'Document Verification');
    const evaluator = await staffToken('evaluator');
    await post(`/staff/applications/${id}/transitions`, evaluator, { to: 'Revision Required', remarks: 'First request, please.' });
    const citizen = await applicantToken();
    const first = (await get(`/applications/${id}/instructions`, citizen)).json<Array<{ letterId: string }>>()[0]!;
    await post(`/applications/${id}/instructions/${first.letterId}/resubmit`, citizen);
    await post(`/staff/applications/${id}/transitions`, evaluator, { to: 'Revision Required', remarks: 'Second request, please.' });

    const open = (await get(`/applications/${id}/instructions`, citizen)).json<Array<{ items: Array<{ remark: string }> }>>();
    expect(open).toHaveLength(1);
    expect(open[0]?.items[0]?.remark).toBe('Second request, please.');
  });

  it('refuses another applicant reading the letters', async () => {
    const id = await file('RR-LETTER-3', 'Submitted');
    const strangerId = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'applicant','jose@example.ph','jose@example.ph','scrypt$1$1$1$a$b')`, [strangerId]);
    await db.query(
      `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Jose','Reyes')`,
      [randomUUID(), strangerId]);
    const stranger = (await tokens.issueAccessToken({
      sub: strangerId, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;
    expect((await get(`/applications/${id}/instructions`, stranger)).statusCode).toBe(404);
  });
});

describe('document decisions reach the other side (found live 2026-09-27)', () => {
  const PDF = Buffer.from('%PDF-1.4 minimal test file');
  const applicantToken = async (): Promise<string> => (await tokens.issueAccessToken({
    sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;

  async function clearedDocument(applicationId: string, reviewStatus: string | null): Promise<string> {
    const id = randomUUID();
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                              byte_size, sha256, storage_key, status, scan_cleared, review_status,
                              review_remark, reviewed_at)
       values ($1,$2,$3,'Fence Plan / Site Development Plan','plan.pdf','application/pdf',1024,
               repeat('b',64),$4,'Approved',true,$5,$6,$7)`,
      [id, applicationId, APPLICANT_ACCOUNT, `key-${id}`, reviewStatus,
       reviewStatus === 'Revision Required' ? 'Not signed.' : null,
       reviewStatus === null ? null : new Date()],
    );
    return id;
  }

  it('tells the applicant, with the reason, when a document is sent back', async () => {
    const id = await file('DOC-NOTE-1', 'Document Verification');
    const documentId = await clearedDocument(id, null);
    const records = await staffToken('records-officer');

    const reviewed = await post(`/staff/applications/${id}/documents/${documentId}/review`, records, {
      status: 'Revision Required', remark: 'The plan is not signed and sealed by the engineer.',
    });
    expect(reviewed.statusCode).toBeLessThan(300);

    const told = await db.query<{ title: string; body: string; deep_link: string }>(
      `select title, body, deep_link from notifications
        where account_id = $1 and application_id = $2 and type = 'letter-of-instruction-issued'`,
      [APPLICANT_ACCOUNT, id],
    );
    expect(told.rows).toHaveLength(1);
    expect(told.rows[0]?.body).toContain('Fence Plan / Site Development Plan');
    expect(told.rows[0]?.body).toContain('not signed and sealed');
    expect(told.rows[0]?.deep_link).toBe(`/applications/${id}`);
  });

  it('does not notify for a favourable verdict', async () => {
    const id = await file('DOC-NOTE-2', 'Document Verification');
    const documentId = await clearedDocument(id, null);
    const records = await staffToken('records-officer');
    await post(`/staff/applications/${id}/documents/${documentId}/review`, records, { status: 'Accepted' });

    const told = await db.query('select 1 from notifications where application_id = $1', [id]);
    expect(told.rows).toHaveLength(0);
  });

  it('tells the Records Officers when the applicant replaces a document', async () => {
    const id = await file('DOC-NOTE-3', 'Document Verification');
    const documentId = await clearedDocument(id, 'Revision Required');
    await staffToken('records-officer');

    const replaced = await post(`/applications/${id}/documents/${documentId}/resubmit`, await applicantToken(), {
      fileName: 'plan-signed.pdf', label: 'Fence Plan / Site Development Plan', contentBase64: PDF.toString('base64'),
    });
    expect(replaced.statusCode).toBe(201);

    const told = await db.query<{ title: string; body: string; routed_to_role: string }>(
      `select title, body, routed_to_role from staff_notifications
        where application_id = $1 and type = 'document-resubmitted'`, [id],
    );
    expect(told.rows).toHaveLength(1);
    expect(told.rows[0]?.routed_to_role).toBe('records-officer');
    expect(told.rows[0]?.body).toContain('replaced "Fence Plan / Site Development Plan"');
    // The staff catalogue's rule: the reference, never the applicant's name.
    expect(told.rows[0]?.body).not.toContain('Maria');
  });
});

describe('the permit, outside the office (found live 2026-09-27)', () => {
  async function issued(reference: string, permitNumber: string): Promise<string> {
    const id = await file(reference, 'Ready for Release');
    const officer = await staffToken('building-official');
    const officerId = (await db.query<{ id: string }>(
      "select id from accounts where kind = 'staff' order by created_at desc limit 1")).rows[0]!.id;
    void officer;
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, scope, generated_by)
       values ($1,$2,now(),'A perimeter fence',$3)`, [id, permitNumber, officerId]);
    await db.query(
      `insert into permit_releases (application_id, status, claim_location, office_hours, bring_with_you)
       values ($1,'Ready for Release','Office of the Municipal Engineer','Mon–Fri, 8:00 AM – 5:00 PM',
               array['Valid government-issued ID','Copy of the Official Receipt'])`, [id]);
    return id;
  }

  it('gives the applicant the pickup place, hours and what to bring that the officer typed', async () => {
    const id = await issued('PERMIT-PICKUP-1', 'FP-2026-000901');
    const citizen = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
    })).token;

    const permit = await get(`/applications/${id}/permit`, citizen);
    expect(permit.statusCode).toBe(200);
    expect(permit.json<{ release: Record<string, unknown> }>().release).toMatchObject({
      claimLocation: 'Office of the Municipal Engineer',
      officeHours: 'Mon–Fri, 8:00 AM – 5:00 PM',
      bringWithYou: ['Valid government-issued ID', 'Copy of the Official Receipt'],
    });
  });

  it('confirms a permit number on record to anyone, without the owner’s details', async () => {
    await issued('PERMIT-PUBLIC-1', 'FP-2026-000902');

    const found = await app.inject({ method: 'GET', url: '/public/permits/fp-2026-000902' });
    expect(found.statusCode).toBe(200);
    const body = found.json<Record<string, unknown>>();
    expect(body).toMatchObject({ permitNumber: 'FP-2026-000902', permitType: 'Fencing Permit', released: false });
    expect(JSON.stringify(body)).not.toContain('Maria');
    expect(JSON.stringify(body)).not.toContain('maria@example.ph');
  });

  it('answers an unknown or malformed number the same way', async () => {
    expect((await app.inject({ method: 'GET', url: '/public/permits/FP-1999-000001' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/public/permits/%27%3B%20drop' })).statusCode).toBe(404);
  });
});

