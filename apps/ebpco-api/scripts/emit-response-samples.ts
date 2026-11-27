/**
 * Records what the staff endpoints ACTUALLY return, against a real database.
 *
 * The contract repository validates these samples against its OpenAPI schemas.
 * That is the whole point of recording them rather than writing examples by
 * hand: a hand-written example states what someone believed the server returns,
 * and it agrees with the schema because the same person wrote both. These are
 * real bytes, from the real controllers, over the real route table, reading real
 * PostgreSQL — so a schema that disagrees with them disagrees with production.
 *
 * Run: npm run emit:samples
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/bootstrap';
import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { loadConfig } from '../src/config/app-config';
import { StructuredLogger } from '../src/common/logging/logger';
import { TokenService } from '../src/modules/identity/application/token.service';
import { APPLICANT_SCOPES, ROLE_SCOPES, StaffRole } from '../src/modules/identity/domain/account';
import { LifecycleStatus } from '../src/modules/applications/domain/lifecycle';
import { stabilise } from '../src/common/evidence/stabilise';
import { LguSettingsService } from '../src/modules/lgu-settings/application/lgu-settings.service';
import { SAMPLE_PRESET, applyPreset } from './lgu-preset';

/**
 * Where the evidence is written.
 *
 * Inside THIS repository by default. It used to default to
 * `../ebpco-contract/reconciliation/`, which meant regenerating the backend's
 * own evidence wrote into a sibling repository owned by a different lane —
 * a script that edits somebody else's checkout as a side effect of running
 * `npm run emit:samples`.
 *
 * The path is still an argument, so handing the files over is one command.
 */
const outputDirectory = process.argv[2] ?? resolve(__dirname, '../contract');
const target = resolve(outputDirectory, 'response-samples.json');

const ENV: NodeJS.ProcessEnv = {
  EBPCO_ENVIRONMENT: 'staging',
  DATABASE_URL: 'postgres://ebpco@db.internal:5432/ebpco',
  OBJECT_STORE_ENDPOINT: 'https://objects.internal',
  OBJECT_STORE_BUCKET: 'ebpco-documents',
  MALWARE_SCANNER_URL: 'http://scanner.internal:3310',
  JWT_SIGNING_KEY: 'a-sample-signing-key-of-at-least-32-chars',
  PASSWORD_PEPPER: 'a-sample-pepper-of-at-least-32-characters',
  TOTP_ENCRYPTION_KEY: 'a-test-totp-key-of-at-least-32-characters',
  PUSH_TOKEN_ENCRYPTION_KEY: 'a-test-push-key-of-at-least-32-characters',
  RATE_LIMIT_MAX: '10000',
};

/**
 * The transition table, walked so a fixture reaches a status by a legal route.
 *
 * The database refuses an application created mid-lifecycle, and rightly: a row
 * that appeared at "Approved" never passed an evaluation. Samples that skipped
 * that would describe records production cannot produce.
 */
const EDGES: ReadonlyArray<readonly [LifecycleStatus, LifecycleStatus]> = [
  ['Submitted', 'Received'], ['Received', 'Document Verification'],
  ['Document Verification', 'Under Evaluation'], ['Under Evaluation', 'Assessed'],
  ['Assessed', 'Payment Submitted'], ['Payment Submitted', 'Payment Under Verification'],
  ['Payment Under Verification', 'Payment Verified'], ['Payment Verified', 'For Approval'],
  ['For Approval', 'Approved'], ['Approved', 'Permit Generated'],
  ['Permit Generated', 'Ready for Release'],
];

interface Seeded {
  official: string;
  records: string;
  receiving: string;
  evaluator: string;
  assessor: string;
  cashier: string;
  releasing: string;
  applicantAccount: string;
  business: string;
  detailed: string;
  fresh: string;
  completed: string;
  assessable: string;
  approved: string;
  payment: string;
  rejectedDocument: string;
}

async function file(db: SqlClient, options: {
  applicant: string; business: string | null; charter: string; applicantAccount: string;
  reference: string; target: LifecycleStatus; submittedAt: string;
}): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, business_id, permit_type,
                               application_action, location, lifecycle_status, classification,
                               charter_entry_id, submitted_at, created_by)
     values ($1,$2,$3,$4,'Fencing Permit','New','12 Rizal Street, Poblacion Uno, Cabuyao',
             'Submitted','Simple',$5,$6,$7)`,
    [id, options.reference, options.applicant, options.business, options.charter,
     options.submittedAt, options.applicantAccount],
  );

  let current: LifecycleStatus = 'Submitted';
  while (current !== options.target) {
    const next = EDGES.find(([from]) => from === current)?.[1];
    if (next === undefined) throw new Error(`no legal route from ${current} to ${options.target}`);
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
    current = next;
  }
  // The walk touches updated_at; the filing date is what the pledge measures from.
  await db.query('update applications set submitted_at = $1 where id = $2', [options.submittedAt, id]);
  return id;
}

/**
 * A dataset with enough shape that the samples exercise the fields that are
 * usually null.
 *
 * A sample where every optional field is absent proves nothing about the
 * schema's handling of the present case, and "it validated" would mean only
 * that nothing was checked.
 */
async function seed(db: SqlClient): Promise<Seeded> {
  const applicantAccount = randomUUID();
  // One account per role, because the samples have to exercise separation of
  // duty and a single all-powerful officer would make every refusal
  // unreachable.
  const official = randomUUID();
  const records = randomUUID();
  const evaluator = randomUUID();
  const assessor = randomUUID();
  const cashier = randomUUID();
  const releasing = randomUUID();
  // Added 2026-08-30 with `staff:receive`. Without an account holding it, the
  // intake statuses route to a role that does not exist and the worklist sample
  // records an empty envelope -- which documents nothing, and is also the exact
  // condition the service now warns about.
  const receiving = randomUUID();

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria.santos@example.ph','maria.santos@example.ph','scrypt$1$1$1$a$b')`,
    [applicantAccount],
  );
  for (const [id, role] of [
    [official, 'building-official'], [records, 'records-officer'], [evaluator, 'evaluator'],
    [assessor, 'assessor'], [cashier, 'cashier'], [releasing, 'releasing-officer'],
    [receiving, 'receiving-officer'],
  ] as const) {
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
      [id, `${role}@cabuyao.gov.ph`],
    );
    await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
    // What migration 032's backfill grants an existing staff account. A fixture
    // that inserts a staff row directly skips the backfill, and the access
    // control added in 032 then filters every staff queue down to nothing --
    // which records as an EMPTY list. An empty list validates against almost
    // any schema, so the evidence would have gone quietly worthless rather
    // than failing. Granted here so the samples stay real bytes.
    await db.query(
      `insert into staff_access (account_id, level, assigned_by) values ($1,$2,$1)`,
      // view-edit for all seven: the samples must show what each role can DO,
      // and a view-only officer records a narrower response than the role has.
      [id, 'view-edit'],
    );
    await db.query(
      `insert into staff_permit_access (account_id, permit_type, granted_by)
       select $1, t.permit_type, $1 from permit_types t where t.retired_at is null`,
      [id],
    );
    // The stages an evaluator decides (migration 057), all five, as a fully
    // assigned officer has. Without them an evaluator belongs to no team, and
    // every evaluation sample recorded the step guard's "view only" refusal
    // instead of a decision (or, for the out-of-order sample, a refusal for a
    // stage not assigned rather than the ordering rule it is there to show).
    if (role === 'evaluator') {
      await db.query(
        `insert into staff_evaluation_stages (account_id, stage, granted_by)
         select $1, stage, $1 from unnest(array['Initial','Zoning','Fire Safety','OBO','Final Approval']) as stage`,
        [id],
      );
    }
  }

  const applicant = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicant, applicantAccount],
  );

  const business = randomUUID();
  await db.query(
    `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city,
                             province, registration_number, date_registered, status)
     values ($1,$2,'Aling Nena Sari-Sari Store','Retail','12 Rizal Street','Poblacion Uno',
             'Cabuyao','Laguna','DTI-2024-004417','2024-01-15','Active')`,
    [business, applicant],
  );

  // A charter entry, so the pledge is a real computation rather than null in
  // every sample. The calendar is deliberately NOT marked complete: that is the
  // honest default under M-12, and it is the case a client is most likely to
  // render wrongly.
  const charter = randomUUID();
  await db.query(
    `insert into charter_entries (id, permit_type, classification, pledged_working_days,
                                  effective_from, fee_schedule_version, legal_basis)
     values ($1,'Fencing Permit','Simple',7,'2026-01-01','2026.1','Citizen''s Charter 2026, p.14')`,
    [charter],
  );
  await db.query(`insert into holiday_calendars (year, complete) values (2026, false)`);
  await db.query(
    `insert into holidays (year, holiday_date, name, kind)
     values (2026,'2026-08-21','Ninoy Aquino Day','Special Non-Working Day'),
            (2026,'2026-08-31','National Heroes Day','Regular Holiday')`,
  );

  const detailed = await file(db, {
    applicant, business, charter, applicantAccount,
    reference: 'BP-2026-000041', target: 'Under Evaluation', submittedAt: '2026-08-10T01:30:00Z',
  });
  await db.query(
    `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                            byte_size, sha256, storage_key, status, scan_cleared, scanned_at)
     values ($1,$2,$3,'Valid identity document','psa-birth-certificate.pdf','application/pdf',
             182344,'3b1f2c9a4d8e7f60112233445566778899aabbccddeeff00112233445566778f',
             'documents/2026/08/psa.pdf','Approved',true,now())`,
    [randomUUID(), detailed, applicantAccount],
  );
  // The checklist this application was judged against, snapshotted the way a
  // real filing does it (migration 022), plus one document attributed to an
  // entry (C-6). The OTHER document is left unattributed on purpose: that is
  // the state every application filed before migration 035 is in, and the
  // sample has to show a client what `attributionComplete: false` looks like.
  await db.query(
    `update applications set required_documents = $2::jsonb where id = $1`,
    [detailed, JSON.stringify([
      { code: 'lot-plan', label: 'Lot plan',
        description: 'A survey plan signed by a licensed geodetic engineer.', required: true },
      { code: 'tax-clearance', label: 'Real property tax clearance',
        description: 'Issued by the Municipal Treasurer for the current year.', required: true },
      { code: 'site-photographs', label: 'Site photographs',
        description: 'Two views of the site as it stands today.', required: false },
    ])],
  );

  const rejectedDocument = randomUUID();
  // A SECOND document, turned back with a standard reason and custom feedback
  // (C-2). Recorded because a sample of the documents route showing only an
  // approved file would not exercise the fields the route exists for -- the
  // reason code, its label, and the remark written for this applicant.
  await db.query(
    `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                            byte_size, sha256, storage_key, status, scan_cleared, scanned_at,
                            review_status, review_reason_code, review_remark, reviewed_at,
                            reviewed_by, requirement_code)
     values ($1,$2,$3,'Lot plan','lot-plan.pdf','application/pdf',
             941233,'7c2e5a1b9f3d4068223344556677889900aabbccddeeff00112233445566aa91',
             'documents/2026/08/lot-plan.pdf','Pending',true,now(),
             'Rejected','illegible',
             'Page 3 is cut off at the right margin -- the setback dimension cannot be read.',
             now(),$4,'lot-plan')`,
    [rejectedDocument, detailed, applicantAccount, evaluator],
  );
  // Initial and Zoning decided, so the recorded POST is the NEXT stage in turn
  // rather than an out-of-order refusal. The order matters: Fire Safety
  // examines a plan the earlier stages have already checked.
  await db.query(
    `insert into evaluations (id, application_id, stage, result, evaluator_id, remarks, evaluated_at)
     values ($1,$2,'Initial','Passed',$3,null,now()),
            ($4,$2,'Zoning','Passed',$3,'Setbacks conform to the zoning ordinance.',now())`,
    [randomUUID(), detailed, evaluator, randomUUID()],
  );

  // An unresolved instruction, so the openInstructions shape is exercised
  // rather than validated as an empty array. A schema no sample reaches is a
  // schema nothing has checked.
  const letter = randomUUID();
  await db.query(
    `insert into letters_of_instruction (id, application_id, issued_at, issued_by)
     values ($1,$2,now(),$3)`,
    [letter, detailed, official],
  );
  await db.query(
    `insert into instruction_items (id, letter_id, subject, remark)
     values ($1,$2,'Lot plan','The submitted lot plan is not signed by a geodetic engineer.')`,
    [randomUUID(), letter],
  );

  // Migration 044 already seeds this same '2026.1' schedule (including
  // Fencing Permit's filing/processing/structural entries) on every fresh
  // database, so these inserts are made idempotent rather than colliding.
  await db.query(
    `insert into fee_schedules (version, effective_from, published_by)
     values ('2026.1','2026-01-01','City Ordinance 2026-004')
     on conflict (version) do nothing`,
  );
  for (const [line, amount] of [
    ['filing', 50_000], ['processing', 120_000], ['structural', 512_000],
  ] as const) {
    await db.query(
      `insert into fee_schedule_entries (version, permit_type, line, amount_centavos, basis)
       values ('2026.1','Fencing Permit',$1,$2,'City Ordinance 2026-004 s.3')
       on conflict (version, permit_type, line) do nothing`,
      [line, amount],
    );
  }

  const fresh = await file(db, {
    applicant, business: null, charter, applicantAccount,
    reference: 'BP-2026-000042', target: 'Submitted', submittedAt: '2026-08-18T02:00:00Z',
  });

  // A complete application, so the order of payment, payment, permit and
  // release schemas are exercised against real rows rather than against null.
  const completed = await file(db, {
    applicant, business, charter, applicantAccount,
    reference: 'BP-2026-000043', target: 'Ready for Release', submittedAt: '2026-07-02T01:00:00Z',
  });
  const order = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                    architectural_centavos, structural_centavos, electrical_centavos,
                                    others_centavos, total_centavos, fee_schedule_version,
                                    assessed_at, assessed_by, due_date)
     values ($1,$2,'OP-2026-000018',50000,120000,0,512000,0,0,682000,'2026.1',
             '2026-07-08T02:00:00Z',$3,'2026-07-23')`,
    [order, completed, official],
  );
  await db.query(
    `insert into payments (id, order_of_payment_id, application_id, reference_number,
                           amount_centavos, method, status, submitted_at, submitted_by,
                           verified_at, verified_by, official_receipt_number)
     values ($1,$2,$3,'BT-9931882',682000,'Bank Transfer','Paid','2026-07-10T03:00:00Z',$4,
             '2026-07-11T01:30:00Z',$5,'OR-2026-114772')`,
    [randomUUID(), order, completed, applicantAccount, official],
  );
  await db.query(
    `insert into generated_permits (application_id, permit_number, issued_date, scope, conditions, generated_by)
     values ($1,'FP-2026-000212','2026-07-20','Perimeter fence, 42 linear metres, hollow block on RC footing',
             array['Maintain a 1.5m setback from the property line.',
                   'Notify the Office of the Building Official before backfilling.'],$2)`,
    [completed, official],
  );
  await db.query(
    `insert into permit_releases (application_id, status, claim_location, office_hours, bring_with_you)
     values ($1,'Ready for Release','Office of the Building Official, 2/F Cabuyao City Hall',
             'Monday to Friday, 8:00am - 5:00pm',
             array['One valid government ID.', 'The Official Receipt.'])`,
    [completed],
  );

  // An application ready to be assessed: every evaluation stage decided, so
  // the Order of Payment sample is a real issue rather than a refusal.
  const assessable = await file(db, {
    applicant, business, charter, applicantAccount,
    reference: 'BP-2026-000044', target: 'Under Evaluation', submittedAt: '2026-08-12T01:00:00Z',
  });
  for (const stage of ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']) {
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       values ($1,$2,'Passed',$3,now())`,
      [assessable, stage, evaluator],
    );
  }

  // An approved application, so the permit sample is a real generation.
  const approved = await file(db, {
    applicant, business, charter, applicantAccount,
    reference: 'BP-2026-000045', target: 'Approved', submittedAt: '2026-07-15T01:00:00Z',
  });

  // Its fee, Paid: a permit is generated only for a fee that is Paid
  // (18 Nov 2026), as it is in life for every application that got this far.
  const approvedOrder = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                    architectural_centavos, structural_centavos, electrical_centavos,
                                    others_centavos, total_centavos, fee_schedule_version, assessed_by)
     values ($1,$2,'OP-2026-000019',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
    [approvedOrder, approved, assessor],
  );
  await db.query(
    `insert into payments (id, order_of_payment_id, application_id, reference_number, amount_centavos,
                           method, status, submitted_at, submitted_by, verified_at, verified_by,
                           official_receipt_number)
     values ($1,$2,$3,'BT-7741208',682000,'Bank Transfer','Paid','2026-07-16T02:00:00Z',$4,
             '2026-07-16T06:00:00Z',$5,'OR-2026-114770')`,
    [randomUUID(), approvedOrder, approved, applicantAccount, cashier],
  );

  // A payment awaiting verification, submitted by the APPLICANT so the cashier
  // may verify it — an officer cannot verify what they themselves recorded. On
  // an application at the Cashier's step: since 18 Nov 2026 a cashier verifies
  // only there (the team/step rule), not on one already Approved.
  const paying = await file(db, {
    applicant, business, charter, applicantAccount,
    reference: 'BP-2026-000046', target: 'Payment Submitted', submittedAt: '2026-07-16T01:00:00Z',
  });
  const pendingOrder = randomUUID();
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                    architectural_centavos, structural_centavos, electrical_centavos,
                                    others_centavos, total_centavos, fee_schedule_version, assessed_by)
     values ($1,$2,'OP-2026-000020',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
    [pendingOrder, paying, assessor],
  );
  const payment = randomUUID();
  await db.query(
    `insert into payments (id, order_of_payment_id, application_id, reference_number, amount_centavos,
                           method, status, submitted_at, submitted_by)
     values ($1,$2,$3,'BT-7741209',682000,'Bank Transfer','Pending Verification','2026-07-18T02:00:00Z',$4)`,
    [payment, pendingOrder, paying, applicantAccount],
  );

  return {
    official, records, evaluator, assessor, cashier, releasing, receiving,
    applicantAccount, business, detailed, fresh, completed, assessable, approved, payment,
    rejectedDocument,
  };
}

async function main(): Promise<void> {
  const db: SqlClient = await PgliteClient.create();
  await migrate(db, loadMigrations(resolve(__dirname, '../db/migrations')));

  const app: NestFastifyApplication = await createApp(
    loadConfig(ENV),
    new StructuredLogger('error', () => undefined),
    db,
  );
  // The real route table, collected as Fastify registers each route. This is
  // what makes "declared in the contract" and "implemented by the server" two
  // separable claims — a path can be in the OpenAPI document and reach nothing,
  // which is what every client-facing endpoint was until TAB 13.
  const routes: string[] = [];
  app.getHttpAdapter().getInstance().addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routes.push(`${method} ${route.url}`);
    }
  });

  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  // The LGU the samples describe: the sample preset's settings (no files,
  // which would only be written to a local store and thrown away). Addresses
  // are checked against it, as on any configured deployment.
  await applyPreset(app.get(LguSettingsService), SAMPLE_PRESET, { replace: false, withFiles: false });
  const tokens = app.get(TokenService);
  const seeded = await seed(db);

  const tokenFor = async (role: StaffRole, accountId: string): Promise<string> =>
    (await tokens.issueAccessToken({
      sub: accountId, sid: randomUUID(), kind: 'staff', scopes: [...ROLE_SCOPES[role]],
    })).token;

  const officialToken = await tokenFor('building-official', seeded.official);
  const recordsToken = await tokenFor('records-officer', seeded.records);
  const evaluatorToken = await tokenFor('evaluator', seeded.evaluator);
  const assessorToken = await tokenFor('assessor', seeded.assessor);
  const cashierToken = await tokenFor('cashier', seeded.cashier);
  const releasingToken = await tokenFor('releasing-officer', seeded.releasing);
  const receivingToken = await tokenFor('receiving-officer', seeded.receiving);

  // The administration and audit surfaces need scopes no operational role
  // holds -- `staff:administer` and `audit:read`. Minted from the same seeded
  // account rather than a new one: what is being recorded is the RESPONSE
  // shape, and which officer asked does not change it.
  const adminToken = await tokenFor('super-admin', seeded.official);

  const samples: Record<string, unknown> = {};

  async function record(
    name: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, token: string,
    payload?: Record<string, unknown>, idempotencyKey?: string,
  ): Promise<void> {
    const response = await app.inject({
      method, url,
      headers: {
        // An empty token means an UNAUTHENTICATED call, which is what the three
        // public auth routes are. Sending `Bearer ` there would record a sample
        // carrying a header no real client sends.
        ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
    const [path, query] = url.split('?');
    samples[name] = {
      request: { method, path, query: query ?? null },
      status: response.statusCode,
      contentType: response.headers['content-type'],
      // `json()` is typed `any` by light-my-request; narrowed here rather than
      // left to spread through the sample file's type.
      //
      // An EMPTY body is recorded as null rather than crashing the emitter.
      // `POST /auth/register` answers 202 with nothing at all, which is a fact
      // a client needs -- it must not try to parse a body -- and losing the
      // whole run to it would be the evidence tool refusing to record the
      // truth.
      body: response.body === '' ? null : response.json<unknown>(),
    };
  }

  // ── How a citizen gets a token ──────────────────────────────────────────
  //
  // Recorded end to end, through the API, because the citizen web portal is
  // writing an HTTP client from scratch and asked what issues a bearer token.
  // The seeded applicant cannot be used: its password hash is a fixture and
  // unusable by construction, so this registers a real one and signs in as
  // them -- which is also the only way the sample proves the path works.
  //
  // The tokens themselves are REDACTED by `stabilise` before this file is
  // written. This repository is public, and evidence of a working sign-in must
  // not be a published credential.
  // An upload the applicant started and never filed (C-7), so the sample shows
  // the state this route exists for rather than an empty list.
  await db.query(
    `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                            byte_size, sha256, storage_key, status, scan_cleared, scanned_at,
                            requirement_code)
     values (gen_random_uuid(), null, $1,'Site photographs','site-photos.jpg','image/jpeg',
             221844,'9a1c4e7b2f5d3068334455667788990011aabbccddeeff00112233445566bb02',
             'documents/2026/08/site-photos.jpg','Pending',true,now(),'site-photographs')`,
    [seeded.applicantAccount],
  );

  await record('limits', 'GET', '/limits', '');
  // What every client reads before anyone signs in (docs/LGU-SETTINGS.md).
  await record('lgu', 'GET', '/lgu', '');

  const citizenEmail = 'juan.delacruz@example.ph';
  // One the password policy accepts: it asks for an uppercase letter and a number.
  const citizenPassword = 'A-long-enough-passphrase-for-a-citizen-2026';
  await record('auth.register', 'POST', '/auth/register', '', {
    firstName: 'Juan', lastName: 'Dela Cruz', email: citizenEmail,
    mobileNumber: '09171234567', password: citizenPassword,
  });
  await record('auth.token', 'POST', '/auth/token', '', {
    grantType: 'password', email: citizenEmail, password: citizenPassword,
  });
  // Read BEFORE the file is written, so this is the real token rather than the
  // redacted placeholder the sample will carry.
  const issued = (samples['auth.token'] as { body?: { refreshToken?: string } } | undefined)?.body;
  if (issued?.refreshToken === undefined) {
    // Says why, so the next person does not have to instrument the script to
    // find out (a password policy change broke it silently on 18 Nov 2026).
    const answered = (name: string): string => {
      const sample = samples[name] as { status?: number; body?: unknown } | undefined;
      return `${name} ${sample?.status ?? '?'}: ${JSON.stringify(sample?.body ?? null).slice(0, 400)}`;
    };
    throw new Error('sign-in did not return a refresh token; the auth samples would be a lie '
      + `(${answered('auth.register')}; ${answered('auth.token')})`);
  }
  await record('auth.token.refresh', 'POST', '/auth/token/refresh', '', {
    refreshToken: issued.refreshToken,
  });

  await record('me.staff', 'GET', '/me', officialToken);
  // The applicant shape too: the two are different responses from one path, and
  // recording only the staff one is how the applicant half drifts unnoticed —
  // which is exactly what had already happened.
  const applicantToken = (await tokens.issueAccessToken({
    sub: seeded.applicantAccount, sid: randomUUID(), kind: 'applicant',
    // The full applicant scope set: a token missing `notifications:read`
    // records a 403 for a route that works, which is a sample that documents
    // the fixture rather than the server.
    scopes: [...APPLICANT_SCOPES],
  })).token;
  await record('me.applicant', 'GET', '/me', applicantToken);
  // Correcting an inaccurate record (C-3, RA 10173 s.16(d)). Recorded with a
  // NAME change rather than a number, so the sample shows the ordinary case --
  // and `mobileVerificationCleared: false`, which is the field a client must
  // read before deciding whether to re-prompt for verification.
  // The address only. A self-service NAME change reopens the account's ID
  // verification (citizen verification, 18 Nov 2026), and the filing samples
  // below need a verified account.
  await record('me.rectify', 'PATCH', '/me', applicantToken, {
    // A real address, because a sample of all-nulls shows a client nothing
    // about the shape it has to render. Both citizen lanes are building this
    // screen from these bytes.
    // One of the configured LGU's barangays (the sample preset's), which is
    // all the field accepts.
    street: '12 Rizal Street', barangay: 'Poblacion Barangay I',
    city: 'San Jose', province: 'Batangas', postalCode: '4227',
  });
  await record('staff.applications.list', 'GET', '/staff/applications?limit=3', officialToken);
  await record('staff.applications.list.filtered', 'GET', '/staff/applications?status=Submitted', officialToken);
  await record('staff.applications.metrics', 'GET', '/staff/applications/metrics', officialToken);
  await record('staff.applications.detail', 'GET', `/staff/applications/${seeded.detailed}`, officialToken);
  // A complete application as well as one mid-flight. Recording only the
  // in-progress case leaves the order of payment, the permit and the release
  // validated as null — which proves nothing about the shapes a client will
  // actually have to render.
  await record('staff.applications.detail.complete', 'GET',
    `/staff/applications/${seeded.completed}`, officialToken);

  // The refusals matter as much as the successes: a client that renders a
  // Problem Details body must be built against the real shape, and each of
  // these is a different next action for the officer at the counter.
  const moveKey = randomUUID();
  await record('staff.applications.transition.ok', 'POST',
    `/staff/applications/${seeded.fresh}/transitions`, recordsToken,
    { to: 'Received', expectedVersion: 1 }, moveKey);
  // The same key, the same body: a replay, which must return the original
  // result rather than a stale-version refusal. Recorded so a client can be
  // built against what a retry actually looks like.
  await record('staff.applications.transition.replay', 'POST',
    `/staff/applications/${seeded.fresh}/transitions`, recordsToken,
    { to: 'Received', expectedVersion: 1 }, moveKey);
  await record('problem.illegalTransition', 'POST',
    `/staff/applications/${seeded.fresh}/transitions`, recordsToken, { to: 'Approved' }, randomUUID());
  await record('problem.staleVersion', 'POST',
    `/staff/applications/${seeded.fresh}/transitions`, recordsToken,
    { to: 'Document Verification', expectedVersion: 1 }, randomUUID());
  await record('problem.missingIdempotencyKey', 'POST',
    `/staff/applications/${seeded.fresh}/transitions`, recordsToken, { to: 'Document Verification' });
  await record('problem.notFound', 'GET', `/staff/applications/${randomUUID()}`, officialToken);
  await record('problem.validation', 'GET', '/staff/applications?status=Nearly%20Done', officialToken);


  // The actions, and the refusals that matter most. An evaluator issuing an
  // Order of Payment and an assessor generating a permit are the two mistakes
  // separation of duty exists to stop, so both are recorded rather than
  // assumed.
  await record('staff.evaluations.create', 'POST',
    `/staff/applications/${seeded.detailed}/evaluations`, evaluatorToken,
    { stage: 'Fire Safety', result: 'Passed' }, randomUUID());
  await record('problem.outOfOrderEvaluation', 'POST',
    `/staff/applications/${seeded.detailed}/evaluations`, evaluatorToken,
    { stage: 'Final Approval', result: 'Passed' }, randomUUID());
  await record('problem.separationOfDuty', 'POST',
    `/staff/applications/${seeded.detailed}/order-of-payment`, evaluatorToken, {}, randomUUID());
  await record('staff.orderOfPayment.create', 'POST',
    `/staff/applications/${seeded.assessable}/order-of-payment`, assessorToken, {}, randomUUID());
  await record('staff.payments.queue', 'GET', '/staff/payments', cashierToken);
  await record('staff.onsitePayment', 'POST',
    `/staff/applications/${seeded.assessable}/onsite-payment`, cashierToken,
    { officialReceiptNumber: 'OR-2026-114773', amountCentavos: 682_000 }, randomUUID());
  await record('staff.payments.verify', 'POST',
    `/staff/payments/${seeded.payment}/verify`, cashierToken,
    // A number no other payment carries: OR-2026-114772 is the completed
    // application's, and a receipt number is used once.
    { officialReceiptNumber: 'OR-2026-114774' }, randomUUID());
  await record('staff.permit.create', 'POST',
    `/staff/applications/${seeded.approved}/permit`, officialToken,
    {
      scope: 'Perimeter fence, 42 linear metres, hollow block on reinforced concrete footing',
      conditions: ['Maintain a 1.5m setback from the property line.'],
    }, randomUUID());
  // The permit as the citizen sees it BEFORE any officer has prepared the
  // release (C-1). Recorded here, between generation and release preparation,
  // because `release: null` is a state the citizen web lane has to render and
  // there was otherwise no recorded bytes for it -- only the populated case.
  // Two samples, one per branch, rather than a sentence in a document.
  await record('applicant.applications.permit.beforeRelease', 'GET',
    `/applications/${seeded.approved}/permit`, applicantToken);
  await record('staff.releasePreparation', 'POST',
    `/staff/applications/${seeded.approved}/release-preparation`, releasingToken,
    {
      claimLocation: 'Office of the Building Official, 2/F Cabuyao City Hall',
      officeHours: 'Monday to Friday, 8:00am - 5:00pm',
      bringWithYou: ['One valid government ID.', 'The Official Receipt.'],
    }, randomUUID());
  // The applicant's own surface. Recorded because these are the responses the
  // mobile client parses, and its enum parsers THROW on an unknown value —
  // drift here is a crash on a handset rather than a warning in a log.
  await record('applicant.applications.list', 'GET', '/applications', applicantToken);
  await record('applicant.applications.detail', 'GET',
    `/applications/${seeded.detailed}`, applicantToken);
  await record('applicant.applications.timeline', 'GET',
    `/applications/${seeded.detailed}/timeline`, applicantToken);
  // The permit itself, read by the citizen it was issued to (C-1). Recorded
  // AFTER staff.generatePermit above, so these are the real bytes of a real
  // generation rather than a fixture shaped like one.
  await record('applicant.applications.permit', 'GET',
    `/applications/${seeded.approved}/permit`, applicantToken);
  // The wizard's check on a Renewal/Amendment's typed permit number, before
  // step 1 lets the citizen continue. One sample per branch a client renders:
  // a match (the seeded FP-2026-000212, issued to this business), a number
  // that is not a permit at all, and the citizen's own permit quoted under
  // the wrong permit type.
  await record('applicant.applications.renewalCheck.valid', 'GET',
    `/applications/renewal-check?permitNumber=fp-2026-000212&permitType=Fencing%20Permit&businessId=${seeded.business}`,
    applicantToken);
  await record('applicant.applications.renewalCheck.notFound', 'GET',
    `/applications/renewal-check?permitNumber=BP&permitType=Fencing%20Permit&businessId=${seeded.business}`,
    applicantToken);
  await record('applicant.applications.renewalCheck.typeMismatch', 'GET',
    `/applications/renewal-check?permitNumber=FP-2026-000212&permitType=Building%20Permit&businessId=${seeded.business}`,
    applicantToken);
  // The office's verdict on each document, in the applicant's view (C-2). Also
  // the only recorded response that carries a document id at all.
  await record('applicant.applications.documents', 'GET',
    `/applications/${seeded.detailed}/documents`, applicantToken);
  // Replacing that rejected document (D-8). Recorded AFTER the documents GET
  // above, so that sample still shows the state an applicant reads before
  // acting -- this call is what changes it.
  await record('applicant.applications.resubmitDocument', 'POST',
    `/applications/${seeded.detailed}/documents/${seeded.rejectedDocument}/resubmit`,
    applicantToken,
    {
      fileName: 'lot-plan-corrected.pdf',
      label: 'Lot plan',
      contentBase64: Buffer.from(
        '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
      ).toString('base64'),
    }, randomUUID());
  // The checklist this application was judged against, and what answers it
  // (C-6). Recorded with attributionComplete FALSE, which is the state every
  // application filed before migration 035 is in -- the honest case, and the
  // one a client must render correctly.
  await record('applicant.applications.requirements', 'GET',
    `/applications/${seeded.detailed}/requirements`, applicantToken);
  // What the citizen uploaded and never filed. Listed by nothing before C-7.
  await record('applicant.documents.unattached', 'GET', '/documents/me', applicantToken);
  await record('applicant.notifications', 'GET', '/notifications', applicantToken);
  await record('applicant.notificationPreferences', 'GET', '/notification-preferences', applicantToken);
  await record('applicant.businesses', 'GET', '/businesses', applicantToken);

  // The write path. Recorded because these are the responses the offline queue
  // has to interpret on replay, and a client built against a guessed shape
  // fails on a handset rather than in a log.
  await record('applicant.applications.submit', 'POST', '/applications', applicantToken, {
    permitType: 'Fencing Permit',
    applicationAction: 'New',
    location: '12 Rizal Street, Poblacion Uno, Cabuyao',
    // A form, so the recorded shape shows what an application actually carries
    // rather than the empty case.
    form: {
      lotArea: 240,
      scope: { fencing: { linearMetres: 42, material: 'hollow block on RC footing' } },
      engineer: 'Ana Dela Cruz, PRC 0012345',
    },
  }, randomUUID());
  await record('problem.formTooLarge', 'POST', '/applications', applicantToken, {
    permitType: 'Fencing Permit', applicationAction: 'New',
    form: { notes: 'x'.repeat(300_000) },
  }, randomUUID());
  await record('problem.paymentBeforeAssessment', 'POST',
    `/applications/${seeded.detailed}/payments`, applicantToken, {
      referenceNumber: 'BT-9931882', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    }, randomUUID());
  await record('problem.missingApplicantIdempotencyKey', 'POST', '/applications', applicantToken, {
    permitType: 'Fencing Permit', applicationAction: 'New',
  });

  // The RA 10173 §18 portability right. Recorded before erasure, because that
  // disables the account.
  // ── The surfaces this programme added (TABs 00-15) ────────────────────
  //
  // Reads only. A recorded sample is REAL SERVER BYTES, so every one of these
  // is the shape a client will actually receive — which is the whole point of
  // recording them rather than writing examples by hand. The write endpoints
  // are not recorded here: each needs state built up in a particular order, and
  // a sample produced from a half-built fixture would document a response the
  // system never really sends.
  await record('staff.config.workflow', 'GET', '/staff/config/workflow', officialToken);
  await record('staff.config.feeSchedules', 'GET', '/staff/config/fee-schedules', officialToken);
  await record('staff.config.paymentMethods', 'GET', '/staff/config/payment-methods', officialToken);
  await record('staff.config.requirements', 'GET', '/staff/config/requirements/Fencing', officialToken);
  await record('requirements.applicant', 'GET', '/requirements/Fencing', applicantToken);
  await record('staff.businesses.list', 'GET', '/staff/businesses', officialToken);
  await record('staff.evaluations.queue', 'GET', '/staff/evaluations', evaluatorToken);
  await record('staff.users.list', 'GET', '/staff/users', adminToken);
  await record('staff.audit.stream', 'GET', '/staff/audit?limit=5', adminToken);

  // ── The Citizens module ──────────────────────────────────────────────
  //
  // Read samples come from the SAME seeded applicant every other sample in
  // this file depends on (`seeded.applicantAccount`) — reads change nothing.
  // Mutating samples (disable/sessions/rectify/erase) use a SEPARATE,
  // dedicated citizen created here, so this section cannot disable, sign
  // out or erase the account `me.export`/`me.erase` below still need alive.
  await record('staff.citizens.list', 'GET', '/staff/citizens?pageSize=5', receivingToken);
  await record('staff.citizens.metrics', 'GET', '/staff/citizens/metrics', receivingToken);
  await record('staff.citizens.detail', 'GET', `/staff/citizens/${seeded.applicantAccount}`, receivingToken);
  await record('staff.citizens.sessions', 'GET', `/staff/citizens/${seeded.applicantAccount}/sessions`, adminToken);
  await record('problem.citizens.staffAccountId', 'GET', `/staff/citizens/${seeded.official}`, receivingToken);
  await record('problem.citizens.forbidden', 'GET', '/staff/citizens', applicantToken);

  const citizenForAdmin = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, mobile_number, password_hash)
     values ($1,'applicant','sample.citizen@example.ph','sample.citizen@example.ph','09170000000','erased')`,
    [citizenForAdmin],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values (gen_random_uuid(),$1,'Sample','Citizen')`,
    [citizenForAdmin],
  );
  const citizenKey = () => randomUUID();
  await record('staff.citizens.rectify', 'POST', `/staff/citizens/${citizenForAdmin}/rectification`, adminToken, {
    reason: 'front-desk correction: surname misspelled at intake', changes: { lastName: 'Citizen-Corrected' },
  }, citizenKey());
  await record('staff.citizens.passwordResetLink', 'POST',
    `/staff/citizens/${citizenForAdmin}/password-reset-link`, adminToken,
    { reason: 'citizen forgot their password at the counter' }, citizenKey());
  await record('staff.citizens.sessions.revoke', 'DELETE', `/staff/citizens/${citizenForAdmin}/sessions`, adminToken,
    { reason: 'citizen reported a lost phone' }, citizenKey());
  await record('staff.citizens.disable', 'POST', `/staff/citizens/${citizenForAdmin}/disable`, adminToken,
    { reason: 'records dispute pending Municipal Engineer review' }, citizenKey());
  await record('staff.citizens.enable', 'POST', `/staff/citizens/${citizenForAdmin}/enable`, adminToken,
    { reason: 'dispute resolved in the citizen’s favour' }, citizenKey());
  await record('problem.citizens.missingReason', 'POST', `/staff/citizens/${citizenForAdmin}/disable`, adminToken,
    {}, citizenKey());
  await record('staff.citizens.erase', 'POST', `/staff/citizens/${citizenForAdmin}/erasure`, adminToken,
    { reason: 'citizen requested erasure at the counter', requestReference: 'SAMPLE-2026-0001' }, citizenKey());
  // The officer's worklist. Recorded from the RECEIVING officer, because the
  // routing is the feature and a sample taken from an account nothing routes to
  // documents an empty envelope. It was the evaluator until `staff:receive`
  // moved the intake statuses to the officers who actually receive; the empty
  // sample that produced is why this is worth stating rather than assuming.
  await record('staff.notifications', 'GET', '/staff/notifications', receivingToken);
  await record('staff.reports.processingTimes', 'GET',
    '/staff/reports/processing-times?from=2026-01-01&to=2027-01-01', officialToken);

  // The unauthenticated three. Recorded because an operator reads them at three
  // in the morning and their shape is as much a contract as any other.
  await record('health', 'GET', '/health', applicantToken);
  await record('ready', 'GET', '/ready', applicantToken);
  await record('version', 'GET', '/version', applicantToken);

  await record('me.export.request', 'POST', '/me/export', applicantToken);
  const exportRequestId = (samples['me.export.request'] as { body: { requestId: string } })
    .body.requestId;
  await record('me.export.status', 'GET', `/me/export/${exportRequestId}`, applicantToken);
  await record('problem.exportNotReady', 'GET',
    `/me/export/${exportRequestId}/content`, applicantToken);

  // Erasure, recorded because it is the response a data subject reads. Last,
  // because it disables the applicant account every other sample depends on.
  await record('me.erase', 'DELETE', '/me', applicantToken);
  await record('problem.staffErasure', 'DELETE', '/me', evaluatorToken);

  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(
    resolve(outputDirectory, 'route-table.json'),
    `${JSON.stringify({
      _comment:
        'GENERATED by ebpco-api/scripts/emit-response-samples.ts from the real Fastify route table. '
        + 'The contract repository checks that every path a client calls is not merely DECLARED but '
        + 'actually reachable — a path can be in the OpenAPI document and reach nothing, which is what '
        + 'every client-facing endpoint was before TAB 13.',
      contractVersion: '0.1.0',
      routes: [...routes].sort(),
    }, null, 2)}\n`,
    'utf8',
  );
  process.stdout.write(`wrote the route table (${routes.length} routes)\n`);

  const document = {
    _comment:
      'GENERATED by ebpco-api/scripts/emit-response-samples.ts against a migrated PGlite database. ' +
      'Real responses from the real controllers over the real route table, not hand-written examples. ' +
      'The contract repository validates them against its OpenAPI schemas: a schema that disagrees ' +
      'with a sample here disagrees with what the server actually sends.',
    contractVersion: '0.1.0',
    samples,
  };

  writeFileSync(target, `${JSON.stringify(stabilise(document), null, 2)}\n`, 'utf8');
  process.stdout.write(`wrote ${target} (${Object.keys(samples).length} samples)\n`);

  await app.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
