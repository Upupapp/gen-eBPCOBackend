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
import { IdentityService } from '../src/modules/identity/application/identity.service';
import { Scope, StaffRole, scopesFor } from '../src/modules/identity/domain/account';
import { LifecycleStatus } from '../src/modules/applications/domain/lifecycle';
import { visibleStatusesFor } from '../src/modules/applications/application/staff-queue.service';
import { seedLguSettings } from './support/lgu-settings';

/**
 * The staff surface over real HTTP.
 *
 * Every request here goes through the global authentication guard, the real
 * route table and the real database. The unit tests prove the query is right;
 * these prove it is reachable only by the right caller — which is a different
 * claim, and the one an in-memory admin never had to make.
 */

const env: NodeJS.ProcessEnv = {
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

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
let applicantId: string;
const APPLICANT_ACCOUNT = randomUUID();

async function tokenFor(kind: 'applicant' | 'staff', scopes: readonly Scope[], sub = randomUUID()): Promise<string> {
  // `sid` is not optional: an access token that cannot be traced back to a
  // sign-in cannot be revoked with it, and the verifier rejects one without.
  const issued = await tokens.issueAccessToken({ sub, sid: randomUUID(), kind, scopes: [...scopes] });
  return issued.token;
}

/**
 * A real staff account, then a token for it.
 *
 * Not a token over an invented subject: `application_transitions` has a
 * foreign key to `accounts`, so an officer who does not exist cannot be
 * recorded as having moved anything. The constraint is right — an audit row
 * naming nobody is worse than no audit row — and a fixture that skips it tests
 * a database this service does not run against.
 */
async function staffToken(role: StaffRole): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  // The access assignment migration 032 backfills for every real officer.
  // A fixture that skips it tests an officer no deployment produces: the
  // allow-list fails CLOSED, so an unassigned account reaches nothing, and the
  // queue would correctly return an empty page for reasons unrelated to the
  // test. Same principle as the note above about scopesFor().
  await db.query(
    `insert into staff_access (account_id, level, assigned_by) values ($1,$2,$1)`,
    [id, 'view-edit']);
  await db.query(
    `insert into staff_permit_access (account_id, permit_type, granted_by)
     select $1, permit_type, $1 from permit_types`, [id]);
  // Every evaluation stage too (migration 057): this fixture stands for a fully
  // assigned officer, the one these tests were written against.
  await db.query(
    `insert into staff_evaluation_stages (account_id, stage, granted_by)
     select $1, stage, $1 from unnest(array['Initial','Zoning','Fire Safety','OBO','Final Approval']) as stage`, [id]);
  // scopesFor(), not ROLE_SCOPES: production issues tokens through it, and it
  // grants profile:* to every account on top of the role's job scopes. A helper
  // reading the role table directly quietly tests a narrower token than any
  // real caller holds.
  return tokenFor('staff', scopesFor({ kind: 'staff', roles: [role] }), id);
}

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
    await db.query('update applications set lifecycle_status = $1 where id = $2', [next, id]);
    current = next;
  }
  return id;
}

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  const config = loadConfig(env);
  app = await createApp(config, new StructuredLogger('error', () => {}), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','a@x.ph','a@x.ph','scrypt$1$1$1$a$b')`,
    [APPLICANT_ACCOUNT],
  );
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT],
  );
});

afterEach(async () => {
  await app.close();
});

interface QueueBody { items: { referenceNumber: string }[]; nextCursor: string | null }

const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url, ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }) });

describe('the staff surface is closed by default', () => {
  it('refuses an unauthenticated request', async () => {
    const response = await get('/staff/applications');

    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('refuses a caller holding no application scope', async () => {
    // A REAL account with a narrow scope set. Minting a token over an invented
    // subject used to reach the scope check; it now stops at the guard's
    // account lookup with a 401, which is correct and is not what this test is
    // about.
    const id = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','narrow@lgu.gov.ph','narrow@lgu.gov.ph','scrypt$1$1$1$a$b')`,
      [id],
    );

    const response = await get(
      '/staff/applications',
      await tokenFor('staff', ['staff:administer'] as const, id),
    );

    expect(response.statusCode).toBe(403);
  });

  it('refuses a token whose account no longer exists, as 401 and not 500', async () => {
    // The defect this replaces. A verified signature was let straight through,
    // and the first write that referenced the account hit a foreign key —
    // producing a 500 on a write and a 200 on a read, which is an existence
    // oracle wearing a server error.
    const response = await get('/staff/applications', await tokenFor('staff', ['applications:read'] as const));

    expect(response.statusCode).toBe(401);
  });

  it('answers a vanished account exactly as it answers a forged token', async () => {
    // Answering differently would make this an oracle for whether an account id
    // exists — the defect being fixed, repeated in a new place.
    const vanished = await get('/staff/applications', await tokenFor('staff', ['applications:read'] as const));
    const forged = await get('/staff/applications', 'not-a-real-token');

    expect(vanished.statusCode).toBe(forged.statusCode);
    expect(vanished.json()).toEqual({ ...forged.json(), instance: vanished.json().instance,
      correlationId: vanished.json().correlationId });
  });

  it('stops a DISABLED account inside its token’s lifetime', async () => {
    // `disabled_at` was checked at sign-in and at refresh and nowhere else, so
    // an account disabled a moment after either kept full access for up to
    // fifteen minutes. That window covers a staff member just offboarded and an
    // account suspended for suspected fraud.
    const token = await staffToken('building-official');
    expect((await get('/staff/applications', token)).statusCode).toBe(200);

    await db.query('update accounts set disabled_at = now() where kind = $1', ['staff']);

    const after = await get('/staff/applications', token);
    expect(after.statusCode).toBe(401);
    expect(after.json().detail).toMatch(/disabled/i);
  });

  it('stops an ERASED account, because erasure disables it', async () => {
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
      scopes: ['profile:read', 'profile:write'],
    })).token;
    expect((await get('/me', token)).statusCode).toBe(200);

    await app.inject({ method: 'DELETE', url: '/me', headers: { authorization: `Bearer ${token}` } });

    expect((await get('/me', token)).statusCode).toBe(401);
  });

  it('stops an access token the moment its session is signed out', async () => {
    // Revoking the refresh token stops NEW access tokens being minted and does
    // nothing to one already issued — so signing out of a lost handset did
    // nothing for up to fifteen minutes, which is the whole window in which
    // signing out was the thing to do.
    const sid = randomUUID();
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid, kind: 'applicant', scopes: ['profile:read'],
    })).token;
    expect((await get('/me', token)).statusCode).toBe(200);

    await app.get(IdentityService).signOut(sid);

    const after = await get('/me', token);
    expect(after.statusCode).toBe(401);
    expect(after.json().detail).toMatch(/signed out/i);
  });

  it('signs every session out, not just the live ones', async () => {
    // Revoking only families with a live refresh token would leave an access
    // token from an already-expired family still working — exactly the case
    // someone signing out everywhere is worried about.
    const sid = randomUUID();
    await db.query(
      `insert into refresh_tokens (id, family_id, account_id, secret_digest, issued_at, expires_at, revoked_at)
       values ($1,$2,$3,'digest',now(),now() + interval '30 days', now())`,
      [randomUUID(), sid, APPLICANT_ACCOUNT],
    );
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid, kind: 'applicant', scopes: ['profile:read'],
    })).token;

    await app.get(IdentityService).signOutEverywhere(APPLICANT_ACCOUNT);

    expect((await get('/me', token)).statusCode).toBe(401);
  });

  it('leaves a session nobody signed out alone', async () => {
    // The revocation table records sessions that HAVE been signed out; it is
    // not a register of every session that exists. Treating an unrecorded
    // family as revoked would infer liveness from the absence of a row.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;

    expect((await get('/me', token)).statusCode).toBe(200);
  });

  it('never asks the database on a public route', async () => {
    // The probes an orchestrator polls must not pay for this. They are
    // `@Public()`, so they skip the guard entirely — asserted by closing the
    // database and finding liveness still answers.
    await db.close();

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('refuses an applicant at the guard, even holding the read scope', async () => {
    // An applicant's token legitimately carries `applications:read` — it is how
    // they read their own — so scope never separated the two populations. It
    // used to pass the guard and be stopped by the row filter alone; /staff is
    // now staff-only at the guard, because the row filter is a rule each
    // service has to remember and `/staff/businesses` was written without it.
    await file('BP-1', 'Submitted');

    const response = await get('/staff/applications', await tokenFor('applicant', ['applications:read'] as const, APPLICANT_ACCOUNT));

    expect(response.statusCode).toBe(403);
  });

  it('still filters the rows, so the second gate has not quietly become the only one', () => {
    // The original intent of the test above, preserved. Defence in depth means
    // BOTH gates hold, and a guard added today is exactly the thing that makes
    // someone delete the filter tomorrow as redundant. Asserted directly,
    // because the guard now stops the request before the filter is reached.
    expect(visibleStatusesFor({
      accountId: APPLICANT_ACCOUNT, kind: 'applicant', scopes: ['applications:read'],
    })).toEqual([]);
  });
});

describe('what /me tells a portal', () => {
  it('names the roles and the scopes the token actually carries', async () => {
    // A portal that guesses from a role name it invented is how a menu comes
    // to offer actions the server will refuse.
    const response = await get('/me', await staffToken('cashier'));

    expect(response.statusCode).toBe(200);
    const body = response.json<{ kind: string; roles: string[]; scopes: string[] }>();
    expect(body.kind).toBe('staff');
    expect(body.roles).toEqual(['cashier']);
    expect(body.scopes).toContain('staff:verify-payment');
    expect(body.scopes).not.toContain('staff:approve');
  });

  it('gives an applicant their own name and number, which the mobile client reads', async () => {
    // A real defect this caught: /me returned neither, the Flutter client fell
    // back to empty strings, and every applicant saw a blank name and an empty
    // contact number. Nothing failed loudly enough for anyone to notice.
    const token = await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
      scopes: ['profile:read'],
    });

    const body = (await get('/me', token.token)).json<{
      kind: string; firstName: string; lastName: string; mobileNumber: string | null;
    }>();

    expect(body.kind).toBe('applicant');
    expect(body.firstName).toBe('Maria');
    expect(body.lastName).toBe('Santos');
  });

  it('does not give an applicant a roles or scopes field to read', async () => {
    // An applicant has no role: their authority comes entirely from owning the
    // record they are acting on. A null `roles` would invite a client to branch
    // on it.
    const token = await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    });

    const body = (await get('/me', token.token)).json<Record<string, unknown>>();

    expect(body).not.toHaveProperty('roles');
    expect(body).not.toHaveProperty('scopes');
  });

  it('erases an applicant over HTTP, and says what survives', async () => {
    // 202 with a body rather than 204. A 204 would be the LGU quietly keeping a
    // permit record while implying it kept nothing.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:write'],
    })).token;

    const response = await app.inject({
      method: 'DELETE', url: '/me', headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(202);
    const body = response.json<{
      acceptedAt: string;
      erasedCategories: string[];
      retainedCategories: { category: string; basis: string; until: string | null }[];
    }>();
    expect(body.erasedCategories.length).toBeGreaterThan(0);
    expect(body.retainedCategories.map((r) => r.basis).join(' ')).toContain('PD 1096');
  });

  it('never names an internal table in the erasure receipt', async () => {
    // The row counts are evidence for the LGU, not for the applicant, and table
    // names are internal structure.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:write'],
    })).token;

    const response = await app.inject({
      method: 'DELETE', url: '/me', headers: { authorization: `Bearer ${token}` },
    });

    expect(JSON.stringify(response.json())).not.toMatch(/refresh_tokens|notification_deliveries|counts/);
  });

  it('refuses to erase a staff account, and says what to do instead', async () => {
    const response = await app.inject({
      method: 'DELETE', url: '/me',
      headers: { authorization: `Bearer ${await staffToken('evaluator')}` },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().detail).toMatch(/offboarding/i);
  });

  it('queues a data export and answers with a request id', async () => {
    // RA 10173 §18. 202 and a request id, not the file: an export reads every
    // application, document record, payment and notification an applicant has,
    // and doing that inside a request times out for exactly the people with the
    // most data.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;

    const response = await app.inject({
      method: 'POST', url: '/me/export', headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(202);
    const body = response.json<{ requestId: string; requestedAt: string }>();
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('returns the same request when the button is pressed twice', async () => {
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;
    const post = () => app.inject({
      method: 'POST', url: '/me/export', headers: { authorization: `Bearer ${token}` },
    });

    const first = (await post()).json<{ requestId: string }>();
    const second = (await post()).json<{ requestId: string }>();

    expect(second.requestId).toBe(first.requestId);
  });

  it('lets an officer export their own data, because they are a data subject too', async () => {
    // RA 10173 rights belong to the person. Scoping the /me routes locked staff
    // out of their own export until `profile:*` was granted to every account
    // rather than to job roles — which is where it belongs, since reading your
    // own record is not a job function.
    const response = await app.inject({
      method: 'POST', url: '/me/export',
      headers: { authorization: `Bearer ${await staffToken('cashier')}` },
    });

    expect(response.statusCode).toBe(202);
  });

  it('will not show one applicant another’s export request', async () => {
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;
    const requestId = (await app.inject({
      method: 'POST', url: '/me/export', headers: { authorization: `Bearer ${token}` },
    })).json<{ requestId: string }>().requestId;

    // Another APPLICANT, which is the meaningful comparison — a staff caller
    // would now be refused by scope before reaching the ownership check, and
    // would prove the wrong thing.
    const someoneElse = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'applicant','other@example.ph','other@example.ph','scrypt$1$1$1$a$b')`,
      [someoneElse],
    );
    const theirToken = (await tokens.issueAccessToken({
      sub: someoneElse, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;

    const other = await app.inject({
      method: 'GET', url: `/me/export/${requestId}`,
      headers: { authorization: `Bearer ${theirToken}` },
    });

    expect(other.statusCode).toBe(404);
  });

  it('does not offer a download before the file exists', async () => {
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;
    const requestId = (await app.inject({
      method: 'POST', url: '/me/export', headers: { authorization: `Bearer ${token}` },
    })).json<{ requestId: string }>().requestId;

    const download = await app.inject({
      method: 'GET', url: `/me/export/${requestId}/content`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(download.statusCode).toBe(404);
    expect(download.json().detail).toMatch(/still being produced|expired/i);
  });

  it('never returns anything that could authenticate the account', async () => {
    const response = await get('/me', await staffToken('evaluator'));

    expect(JSON.stringify(response.json())).not.toMatch(/scrypt|passwordHash|totp/i);
  });
});

describe('the queue', () => {
  it('returns the applications an officer may see', async () => {
    await file('BP-1', 'Submitted');
    await file('BP-2', 'Ready for Release');

    const response = await get('/staff/applications', await staffToken('building-official'));

    expect(response.statusCode).toBe(200);
    expect(response.json<QueueBody>().items.map((r) => r.referenceNumber).sort())
      .toEqual(['BP-1', 'BP-2']);
  });

  it('narrows to the requested status', async () => {
    await file('BP-1', 'Submitted');
    await file('BP-2', 'Ready for Release');

    const response = await get('/staff/applications?status=Submitted', await staffToken('building-official'));

    expect(response.json().items).toHaveLength(1);
  });

  it('rejects a status that is not one', async () => {
    const response = await get('/staff/applications?status=Nearly%20Done', await staffToken('building-official'));

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].pointer).toBe('/status');
  });

  it('serves the dashboard from its own path, not as an application id', async () => {
    // Route order. Registered after `:applicationId`, this request becomes a
    // lookup for an application called "metrics" and 404s.
    await file('BP-1', 'Submitted');

    const response = await get('/staff/applications/metrics', await staffToken('building-official'));

    expect(response.statusCode).toBe(200);
    expect(response.json().total).toBe(1);
  });
});

describe('opening one application', () => {
  it('returns it whole, in one request', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await get(`/staff/applications/${id}`, await staffToken('evaluator'));

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.summary.referenceNumber).toBe('BP-1');
    expect(body.applicantEmail).toBe('a@x.ph');
    expect(body).toHaveProperty('documents');
    expect(body).toHaveProperty('timeline');
  });

  it('surfaces the applicant\'s own real address, not just their email and mobile', async () => {
    // Migration 036 added applicants.street/barangay/city/province/
    // postal_code so the office has somewhere to send correspondence -- "a
    // citizen who moves currently has to telephone the Municipal Engineer"
    // is that migration's own stated reason. Nothing staff-facing read the
    // columns until now: this is the whole reason they were added, checked.
    await db.query(
      `update applicants set street = $1, barangay = $2, city = $3, province = $4, postal_code = $5
        where id = $6`,
      ['123 Rizal Street', 'Poblacion Barangay I', 'San Jose', 'Batangas', '4227', applicantId],
    );
    const id = await file('BP-1', 'Under Evaluation');

    const response = await get(`/staff/applications/${id}`, await staffToken('evaluator'));

    expect(response.statusCode).toBe(200);
    expect(response.json().applicantAddress).toEqual({
      street: '123 Rizal Street', barangay: 'Poblacion Barangay I', city: 'San Jose',
      province: 'Batangas', postalCode: '4227',
    });
  });

  it('answers null fields, not a missing object, for an applicant who has never given an address', async () => {
    const id = await file('BP-1', 'Under Evaluation');

    const response = await get(`/staff/applications/${id}`, await staffToken('evaluator'));

    expect(response.json().applicantAddress).toEqual({
      street: null, barangay: null, city: null, province: null, postalCode: null,
    });
  });

  it('reads payments and the permit as the citizen side does: displayStatus, date paid, bank reference, Manila day', async () => {
    const id = await file('BP-1', 'Under Evaluation');
    const orderId = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-1',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [orderId, id, APPLICANT_ACCOUNT]);
    await db.query(
      `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method, status,
                             submitted_at, submitted_by, rejection_reason, rejected_at, paid_on, bank_reference)
       values ($1,$2,'BT-1',682000,'Bank Transfer','Not Yet Available','2026-12-01T01:00:00Z',$3,
               'No such transfer.','2026-12-01T05:00:00Z','2026-11-30','BPI 2026-0001 23')`,
      [orderId, id, APPLICANT_ACCOUNT]);
    // 01:30 on 6 Dec in Manila is still 5 Dec in UTC.
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
       values ($1,'FP-2026-000001','2026-12-05T17:30:00Z',$2)`,
      [id, APPLICANT_ACCOUNT]);

    const body = (await get(`/staff/applications/${id}`, await staffToken('evaluator'))).json<{
      payments: Array<Record<string, unknown>>; permit: Record<string, unknown>;
    }>();

    expect(body.payments[0]).toMatchObject({
      status: 'Not Yet Available', displayStatus: 'Rejected', paidOn: '2026-11-30', bankReference: 'BPI 2026-0001 23',
    });
    expect(body.payments[0]).not.toHaveProperty('rejectedAt');
    expect(body.permit).toMatchObject({ issuedOn: '2026-12-06', issuedOnText: 'December 6, 2026' });
    expect(body.permit).not.toHaveProperty('issuedAt');
  });

  it('spells its fields the way the rest of the API does', async () => {
    // Postgres answers in snake_case and every other response here is
    // camelCase. Letting raw rows through made this the one endpoint a client
    // had to spell differently — and the admin's mapper had already grown
    // `row['uploaded_at'] ?? row['uploadedAt']` hedges, written by someone who
    // could not tell which they would get.
    const id = await file('BP-1', 'Under Evaluation');
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type,
                              byte_size, sha256, storage_key, status, scan_cleared)
       values ($1,$2,$3,'Identity','id.pdf','application/pdf',1024,
               '${'a'.repeat(64)}','documents/id.pdf','Approved',true)`,
      [randomUUID(), id, APPLICANT_ACCOUNT],
    );

    const body = (await get(`/staff/applications/${id}`, await staffToken('evaluator')))
      .json<{ documents: Record<string, unknown>[] }>();

    expect(Object.keys(body.documents[0]!)).toContain('fileName');
    expect(JSON.stringify(body)).not.toMatch(/"[a-z]+_[a-z]/);
  });

  it('never sends a business column the client has no use for', async () => {
    // `select b.*` sends whatever the next migration adds — owner ids, audit
    // columns, a field added for something else entirely — and nobody reviews
    // a disclosure that happened by default.
    const businessId = randomUUID();
    await db.query(
      `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city,
                               province, registration_number, date_registered, status)
       values ($1,$2,'Aling Nena','Retail','1 Main','Poblacion','Cabuyao','Laguna','DTI-1','2024-01-15','Active')`,
      [businessId, applicantId],
    );
    const id = randomUUID();
    await db.query(
      `insert into applications (id, reference_number, applicant_id, business_id, permit_type,
                                 application_action, lifecycle_status, submitted_at, created_by)
       values ($1,'BP-9',$2,$3,'Fencing Permit','New','Submitted',now(),$4)`,
      [id, applicantId, businessId, APPLICANT_ACCOUNT],
    );

    const body = (await get(`/staff/applications/${id}`, await staffToken('records-officer')))
      .json<{ business: Record<string, unknown> }>();

    expect(Object.keys(body.business).sort()).toEqual([
      'barangay', 'category', 'city', 'dateRegistered', 'id', 'name',
      'province', 'registrationNumber', 'status', 'street',
    ]);
  });

  it('lets any officer open any application, to read (owner request, 2026-09-29)', async () => {
    // Every officer sees every application; working on one is the step
    // guard's question (teams-and-archive.e2e-spec.ts). This used to answer a
    // releasing officer 404 for an application still at Receiving.
    const id = await file('BP-1', 'Submitted');

    const response = await get(`/staff/applications/${id}`, await staffToken('releasing-officer'));

    expect(response.statusCode).toBe(200);
  });

  it('answers 404 for an id that is not a UUID, without touching the database', async () => {
    const response = await get('/staff/applications/1%20or%201=1', await staffToken('building-official'));

    expect(response.statusCode).toBe(404);
  });
});

describe('moving an application', () => {
  const post = (url: string, token: string, payload: Record<string, unknown>, key = randomUUID()) =>
    app.inject({
      method: 'POST', url,
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
      payload,
    });

  it('records a legal move and returns the new version', async () => {
    const id = await file('BP-1', 'Submitted');

    const response = await post(`/staff/applications/${id}/transitions`, await staffToken('records-officer'), {
      to: 'Received',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('Received');
    expect(response.json().version).toBeGreaterThan(1);
  });

  it('refuses an illegal move with 409 and says what IS legal', async () => {
    // An officer told only "no" tries again. Told what the application can do
    // next, they do that instead.
    const id = await file('BP-1', 'Submitted');

    const response = await post(`/staff/applications/${id}/transitions`, await staffToken('records-officer'), {
      to: 'Approved',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toContain('Received');
  });

  it('refuses a stale write with 412 rather than overwriting', async () => {
    // Two officers with the same application open. The second must be told
    // their view is out of date, not silently win.
    const id = await file('BP-1', 'Submitted');
    const token = await staffToken('records-officer');
    await post(`/staff/applications/${id}/transitions`, token, { to: 'Received' });

    const late = await post(`/staff/applications/${id}/transitions`, token, {
      to: 'Received', expectedVersion: 1,
    });

    expect(late.statusCode).toBe(412);
    expect(late.json().detail).toContain('Reload');
  });

  it('refuses an unmet precondition with 422 and names what is missing', async () => {
    // Not 403. "You have not paid yet" and "you may not do this" send an
    // officer to two different places.
    const id = await file('BP-1', 'Payment Under Verification');

    const response = await post(`/staff/applications/${id}/transitions`, await staffToken('cashier'), {
      to: 'Payment Verified',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/payment/i);
  });

  it('refuses a move with no Idempotency-Key rather than doing it anyway', async () => {
    const id = await file('BP-1', 'Submitted');

    const response = await app.inject({
      method: 'POST', url: `/staff/applications/${id}/transitions`,
      headers: { authorization: `Bearer ${await staffToken('records-officer')}` },
      payload: { to: 'Received' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('replays a lost response instead of blaming a colleague', async () => {
    // The failure this exists for: an officer clicks Receive, the server
    // commits, the response is lost. Without a key the retry carries the
    // version still on screen, the server finds it stale, and answers "someone
    // else changed this application while it was open" — untrue, unhelpful, and
    // in a permit office a question about who did what.
    const id = await file('BP-1', 'Submitted');
    const token = await staffToken('records-officer');
    const key = randomUUID();

    const first = await post(`/staff/applications/${id}/transitions`, token, { to: 'Received', expectedVersion: 1 }, key);
    const retry = await post(`/staff/applications/${id}/transitions`, token, { to: 'Received', expectedVersion: 1 }, key);

    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
  });

  it('moves the application exactly once, however many times the key is replayed', async () => {
    const id = await file('BP-1', 'Submitted');
    const token = await staffToken('records-officer');
    const key = randomUUID();

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await post(`/staff/applications/${id}/transitions`, token, { to: 'Received' }, key);
    }

    const transitions = await db.query<{ n: string }>(
      `select count(*) as n from application_transitions
        where application_id = $1 and to_status = 'Received'`, [id],
    );
    expect(Number(transitions.rows[0]!.n)).toBe(1);
  });

  it('refuses the same key used for a DIFFERENT request', async () => {
    // Honouring it would answer for the wrong request — the caller would be
    // told a move succeeded that was never attempted.
    const id = await file('BP-1', 'Submitted');
    const token = await staffToken('records-officer');
    const key = randomUUID();

    await post(`/staff/applications/${id}/transitions`, token, { to: 'Received' }, key);
    const different = await post(`/staff/applications/${id}/transitions`, token, { to: 'Cancelled' }, key);

    expect(different.statusCode).toBe(409);
    expect(different.json().detail).toMatch(/already used for a different request/i);
  });

  it('does not record a key for a move that was refused', async () => {
    // A key recorded outside the transaction would replay a result nothing
    // produced: the officer retries a corrected request with the same key and
    // is told the original failure succeeded.
    const id = await file('BP-1', 'Submitted');
    const token = await staffToken('records-officer');
    const key = randomUUID();

    const refused = await post(`/staff/applications/${id}/transitions`, token, { to: 'Approved' }, key);
    expect(refused.statusCode).toBe(409);

    const keys = await db.query<{ n: string }>('select count(*) as n from idempotency_keys');
    expect(Number(keys.rows[0]!.n)).toBe(0);
  });

  it('refuses to move one at another team’s step, though the officer can read it', async () => {
    const id = await file('BP-1', 'Submitted');

    const response = await post(`/staff/applications/${id}/transitions`, await staffToken('releasing-officer'), {
      to: 'Received',
    });

    expect(response.statusCode).toBe(403);
  });
});

describe('what an officer learns about themselves (F-32)', () => {
  it('returns the officer’s own name, not just their email', async () => {
    // Raised by the admin portal lane: every officer saw their EMAIL ADDRESS in
    // the topbar, because /me returned no name for a staff account. The name
    // was never missing — the office types it on the access request — it was
    // dropped when the account was created.
    const token = await staffToken('evaluator');
    await db.query("update accounts set full_name = 'Ana Cruz' where kind = 'staff'");

    const body = (await get('/me', token)).json<{ fullName: string | null; email: string }>();

    expect(body.fullName).toBe('Ana Cruz');
  });

  it('says null for an officer whose name was never recorded', async () => {
    // A staff account created before the access-request flow — the seeded super
    // admin among them — genuinely has no name. Null means not recorded, and a
    // client showing the email for that case is right to.
    const token = await staffToken('evaluator');

    const body = (await get('/me', token)).json<{ fullName: string | null }>();

    expect(body.fullName).toBeNull();
  });

  it('reports all three axes of access, not just roles', async () => {
    // Role, level, and the permit types an officer may work on. Scopes encode
    // the level — a view-only token is issued without the authority scopes —
    // but NOTHING encoded the forms, so a portal could not tell which permit
    // types to offer and three built screens had nothing to drive them.
    const token = await staffToken('evaluator');

    const body = (await get('/me', token))
      .json<{ roles: string[]; level: string; permitTypes: string[] }>();

    expect(body.roles).toEqual(['evaluator']);
    expect(body.level).toBe('view-edit');
    // Every seeded type, which is what the 032 backfill grants.
    expect(body.permitTypes).toContain('Fencing Permit');
    expect(body.permitTypes.length).toBeGreaterThan(1);
  });

  it('does not offer a retired permit type', async () => {
    // An officer keeps the grant on a retired type — it is how their historical
    // work stays attributable — but a screen must not offer something nobody
    // can file against today.
    const token = await staffToken('evaluator');
    await db.query(
      "update permit_types set retired_at = now() where permit_type = 'Fencing Permit'");

    const body = (await get('/me', token)).json<{ permitTypes: string[] }>();

    expect(body.permitTypes).not.toContain('Fencing Permit');
    // Still granted underneath: this is a display rule, not a revocation.
    const held = await db.query<{ n: string }>(
      "select count(*)::text as n from staff_permit_access where permit_type = 'Fencing Permit'");
    expect(Number(held.rows[0]!.n)).toBeGreaterThan(0);
  });

  it('tells an applicant nothing about staff access', async () => {
    // The three axes are meaningless for an applicant and their presence would
    // suggest an account kind they do not have.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant', scopes: ['profile:read'],
    })).token;

    const body = (await get('/me', token)).json<Record<string, unknown>>();

    expect(body).not.toHaveProperty('level');
    expect(body).not.toHaveProperty('permitTypes');
    expect(body).not.toHaveProperty('fullName');
  });
});

describe('correcting what the LGU holds about you (C-3, RA 10173 s.16(d))', () => {
  const patch = (token: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH', url: '/me',
      headers: { authorization: `Bearer ${token}` }, payload,
    });

  const applicantToken = async (): Promise<string> => (await tokens.issueAccessToken({
    sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
    scopes: ['profile:read', 'profile:write'],
  })).token;

  it('corrects a name and reads it back', async () => {
    const token = await applicantToken();

    const response = await patch(token, { firstName: 'Maria Cristina', lastName: 'Santos-Reyes' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      firstName: 'Maria Cristina', lastName: 'Santos-Reyes',
    });
    // And it is what /me answers afterwards, not just what PATCH echoed.
    expect((await get('/me', token)).json()).toMatchObject({ firstName: 'Maria Cristina' });
  });

  it('un-verifies the mobile number when the number changes', async () => {
    // THE one that matters. The verification belonged to the OLD number -- a
    // code was sent there and answered from there. Carrying the verified stamp
    // across would assert somebody proved control of a number nobody ever sent
    // anything to.
    const token = await applicantToken();
    await db.query(
      'update accounts set mobile_number = $1, mobile_verified_at = now() where id = $2',
      ['09171234567', APPLICANT_ACCOUNT]);

    const response = await patch(token, { mobileNumber: '09181112222' });

    expect(response.json()).toMatchObject({
      mobileNumber: '09181112222',
      mobileVerifiedAt: null,
      // Said out loud, so a client re-prompts rather than leaving the citizen
      // with an unverified contact they believe is verified.
      mobileVerificationCleared: true,
    });
  });

  it('keeps the verification when the number is unchanged', async () => {
    // Correcting a name must not cost a citizen a verification they already
    // completed.
    const token = await applicantToken();
    await db.query(
      'update accounts set mobile_number = $1, mobile_verified_at = now() where id = $2',
      ['09171234567', APPLICANT_ACCOUNT]);

    const response = await patch(token, { firstName: 'Maria Cristina' });

    expect(response.json<{ mobileVerifiedAt: string | null }>().mobileVerifiedAt).not.toBeNull();
    expect(response.json()).toMatchObject({ mobileVerificationCleared: false });
  });

  it('deletes a pending challenge against the old number', async () => {
    // An outstanding challenge would otherwise be confirmable afterwards and
    // would verify the NEW number using a code sent to the old one.
    const token = await applicantToken();
    await db.query(
      'update accounts set mobile_number = $1 where id = $2', ['09171234567', APPLICANT_ACCOUNT]);
    await app.inject({
      method: 'POST', url: '/me/contacts/mobile/request',
      headers: { authorization: `Bearer ${token}` },
    });
    const pending = async (): Promise<number> => Number((await db.query<{ n: string }>(
      `select count(*)::text as n from contact_verification_challenges
        where account_id = $1 and channel = 'mobile'`, [APPLICANT_ACCOUNT])).rows[0]!.n);
    expect(await pending()).toBeGreaterThan(0);

    await patch(token, { mobileNumber: '09181112222' });

    expect(await pending()).toBe(0);
  });

  it('refuses to change the email, because that is the sign-in identity', async () => {
    // Not a correction but a transfer of who can reach the account. The schema
    // is strict so the client is TOLD, rather than watching the field be
    // dropped and believing the address changed.
    const response = await patch(await applicantToken(), { email: 'someone.else@example.ph' });

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response.json())).toMatch(/email/i);
  });

  it('refuses an empty correction rather than reporting one', async () => {
    expect((await patch(await applicantToken(), {})).statusCode).toBe(400);
  });

  it('tells a staff member their name is not self-service', async () => {
    // Set by the office on the access request, and standing against their acts
    // in the audit trail. Correcting it is an administrator's job.
    const response = await patch(await staffToken('evaluator'), { firstName: 'Renamed' });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/no applicant profile/i);
  });

  it('records the correction, because s.16(d) is a right the LGU must evidence', async () => {
    await patch(await applicantToken(), { firstName: 'Maria Cristina' });

    const recorded = await db.query<{ n: string }>(
      `select count(*)::text as n from audit_events
        where action = 'profile.rectified' and subject_id = $1`,
      [APPLICANT_ACCOUNT]);
    expect(Number(recorded.rows[0]!.n)).toBe(1);
  });

  it('keeps the corrected values out of the audit entry', async () => {
    // An append-only table naming the old and new number would re-create the
    // personal data the citizen just corrected, in the one place nobody can
    // edit afterwards.
    await patch(await applicantToken(), { mobileNumber: '09181112222' });

    const entries = await db.query<{ before_state: unknown; after_state: unknown }>(
      `select before_state, after_state from audit_events where action = 'profile.rectified'`);
    expect(JSON.stringify(entries.rows)).not.toContain('09181112222');
  });
});

describe('the address the office writes to (both citizen lanes)', () => {
  const patch = (token: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH', url: '/me',
      headers: { authorization: `Bearer ${token}` }, payload,
    });

  const citizen = async (): Promise<string> => (await tokens.issueAccessToken({
    sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
    scopes: ['profile:read', 'profile:write'],
  })).token;

  it('accepts a full postal address and reads it back from /me', async () => {
    // Asked for independently by mobile and the citizen web portal. Until
    // migration 036 there was nowhere to store any of this, so both clients
    // accepted the change, showed it back, and sent nothing.
    const token = await citizen();

    const response = await patch(token, {
      middleName: 'Reyes', street: '12 Rizal Street', barangay: 'Poblacion Barangay I',
      city: 'San Jose', province: 'Batangas', postalCode: '4227',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      middleName: 'Reyes', street: '12 Rizal Street', barangay: 'Poblacion Barangay I',
      city: 'San Jose', province: 'Batangas', postalCode: '4227',
    });
    // And it is what /me answers afterwards, not just what PATCH echoed back.
    expect((await get('/me', token)).json()).toMatchObject({
      street: '12 Rizal Street', postalCode: '4227',
    });
  });

  it('leaves untouched fields alone, so a partial correction is partial', async () => {
    // A citizen fixing a barangay must not lose the street they entered last
    // month.
    const token = await citizen();
    await patch(token, { street: '12 Rizal Street', barangay: 'Poblacion Barangay I' });

    await patch(token, { barangay: 'Balagtasin' });

    expect((await get('/me', token)).json()).toMatchObject({
      street: '12 Rizal Street', barangay: 'Balagtasin',
    });
  });

  it('lets a citizen CLEAR a field, because a right to correct that cannot remove is half a right', async () => {
    // null is distinct from absent: absent leaves it, null clears it. Somebody
    // who has no middle name, or typed one by mistake, has to be able to say so.
    const token = await citizen();
    await patch(token, { middleName: 'Reyes' });

    await patch(token, { middleName: null });

    expect((await get('/me', token)).json<{ middleName: string | null }>().middleName).toBeNull();
  });

  it('refuses a ZIP that is not four digits', async () => {
    // An address the office cannot post to is worse than none, because it is
    // acted on.
    const response = await patch(await citizen(), { postalCode: '47' });

    expect(response.statusCode).toBe(400);
  });

  it('starts a newly registered citizen with the address NOT RECORDED', async () => {
    // Null, not empty strings. Registration does not collect an address, and a
    // blank would read as a citizen who chose to leave it out.
    const registered = await app.inject({
      method: 'POST', url: '/auth/register',
      payload: {
        firstName: 'Juan', lastName: 'Dela Cruz', email: 'juan.address@example.ph',
        mobileNumber: '09171234567', password: 'A-long-enough-passphrase-9!',
      },
    });
    expect(registered.statusCode).toBe(202);

    const [row] = (await db.query<{ street: string | null; middle_name: string | null }>(
      `select ap.street, ap.middle_name from applicants ap
         join accounts a on a.id = ap.account_id
        where a.email_normalised = 'juan.address@example.ph'`)).rows;
    expect(row!.street).toBeNull();
    expect(row!.middle_name).toBeNull();
  });
});

describe('GET /me and PATCH /me cannot mislead one interface', () => {
  it('makes PATCH a strict superset of GET, plus one field a read cannot answer', async () => {
    // The citizen web lane typed ONE interface for both and getMe() therefore
    // declared mobileVerifiedAt, a field that was absent at runtime -- it would
    // have rendered as a verified-looking blank on the one screen where
    // verification state is the thing being shown.
    //
    // Neither shape contained the other: GET had id/kind/email, PATCH had the
    // verification fields. So whichever way a client typed it, something was
    // missing. A superset cannot do that.
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
      scopes: ['profile:read', 'profile:write'],
    })).token;

    const read = Object.keys((await get('/me', token)).json<Record<string, unknown>>()).sort();
    const corrected = Object.keys((await app.inject({
      method: 'PATCH', url: '/me',
      headers: { authorization: `Bearer ${token}` },
      payload: { firstName: 'Maria Cristina' },
    })).json<Record<string, unknown>>()).sort();

    // Everything a read returns, a correction returns too.
    expect(corrected).toEqual(expect.arrayContaining(read));
    // And exactly one thing more: what THIS request did, which no read can say.
    expect(corrected.filter((key) => !read.includes(key)))
      .toEqual(['mobileVerificationCleared']);
  });

  it('reports verification state on the READ, where a client needs it on load', async () => {
    const token = (await tokens.issueAccessToken({
      sub: APPLICANT_ACCOUNT, sid: randomUUID(), kind: 'applicant',
      scopes: ['profile:read'],
    })).token;
    await db.query('update accounts set mobile_verified_at = now() where id = $1',
      [APPLICANT_ACCOUNT]);

    const body = (await get('/me', token)).json<{ mobileVerifiedAt: string | null }>();

    expect(body.mobileVerifiedAt).not.toBeNull();
  });
});
