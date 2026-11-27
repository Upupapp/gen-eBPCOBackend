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

/**
 * Live updates (owner request 2026-11-15): GET /staff/changes and GET
 * /me/changes, which every open screen asks about once a second, refetching
 * only when a fingerprint moves.
 *
 * What carries the feature is that the fingerprints move for the right people
 * and only for them: an officer's move reaches every officer and that
 * application's citizen but no other citizen; a citizen's own act reaches them
 * and the office but never a neighbour. A test that only checked that the
 * answer changes would pass against a server that changed it on every call.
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

interface ChangeCheck {
  v: string;
  t: Record<string, string>;
}

interface Person {
  id: string;
  token: string;
}

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
const logLines: string[] = [];

/** The Records Officer, who files claims away and moves new filings to Received. */
let desk: Person;
/** The Receiving Officer, whose queue a filing joins at Received. */
let intake: Person;
let maria: Person;
let jose: Person;
let filing: string;

const send = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: Record<string, unknown>) =>
  app.inject({
    method, url,
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
    },
    ...(payload === undefined ? {} : { payload }),
  });

/** Lets the half-second answer memory lapse, so the next check asks the database. */
const lapse = () => new Promise<void>((resolve) => { setTimeout(resolve, 600); });

async function check(path: '/staff/changes' | '/me/changes', person: Person): Promise<ChangeCheck> {
  const response = await send('GET', path, person.token);
  expect(response.statusCode).toBe(200);
  return response.json<ChangeCheck>();
}

/** Everyone's answer at one moment. */
async function everyone(): Promise<{ desk: ChangeCheck; intake: ChangeCheck; maria: ChangeCheck; jose: ChangeCheck }> {
  return {
    desk: await check('/staff/changes', desk),
    intake: await check('/staff/changes', intake),
    maria: await check('/me/changes', maria),
    jose: await check('/me/changes', jose),
  };
}

async function officer(role: StaffRole): Promise<Person> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  // Assigned to every form, as an Administrator would (migration 032): an
  // officer with no assignment has no queue and is told about nothing.
  await db.query("insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [id]);
  await db.query(
    'insert into staff_permit_access (account_id, permit_type, granted_by) select $1, permit_type, $1 from permit_types', [id]);
  const issued = await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  });
  return { id, token: issued.token };
}

async function citizen(first: string, last: string): Promise<Person> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number)
     values ($1,'applicant',$2,$2,'scrypt$1$1$1$a$b','09171234567')`,
    [id, `${first.toLowerCase()}-${id.slice(0, 8)}@example.ph`],
  );
  await db.query(
    'insert into applicants (account_id, first_name, last_name) values ($1,$2,$3)', [id, first, last]);
  const issued = await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  });
  return { id, token: issued.token };
}

/**
 * One database and one app for the file: a fresh PGlite plus every migration
 * per test starves the other Jest workers (see staff-notifications.e2e-spec.ts).
 * The tests below run in order on the state their predecessors left.
 */
beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // `info`, so the request log is captured: whether a poll is written to it is
  // one of the things under test.
  app = await createApp(loadConfig(ENV), new StructuredLogger('info', (line) => logLines.push(line)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);

  desk = await officer('records-officer');
  intake = await officer('receiving-officer');
  maria = await citizen('Maria', 'Santos');
  jose = await citizen('Jose', 'Bautista');

  filing = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     select $1::uuid, $2::text, ap.id, 'Fencing Permit', 'New', 'Submitted', now(), $3::uuid
       from applicants ap where ap.account_id = $3::uuid`,
    [filing, `EB-2026-${filing.slice(0, 6)}`, maria.id],
  );
}, 60_000);

afterEach(() => {
  const failures = logLines.filter((line) => line.includes('"status":500'));
  logLines.length = 0;
  if (failures.length > 0) {
    throw new Error(failures.join('\n').replace(/\\n\s+at [^"]*/g, '').slice(0, 800));
  }
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('the answer', () => {
  it('is one fingerprint per topic and one for them all, and is never cached', async () => {
    const staff = await send('GET', '/staff/changes', desk.token);
    expect(staff.statusCode).toBe(200);
    expect(staff.headers['cache-control']).toBe('private, no-store');
    const staffBody = staff.json<ChangeCheck>();
    expect(Object.keys(staffBody).sort()).toEqual(['t', 'v']);
    expect(Object.keys(staffBody.t).sort())
      .toEqual(['applications', 'businesses', 'citizens', 'notifications', 'payments', 'records', 'settings']);

    const mine = await send('GET', '/me/changes', maria.token);
    expect(mine.statusCode).toBe(200);
    expect(mine.headers['cache-control']).toBe('private, no-store');
    const mineBody = mine.json<ChangeCheck>();
    expect(Object.keys(mineBody).sort()).toEqual(['t', 'v']);
    expect(Object.keys(mineBody.t).sort()).toEqual(['account', 'applications', 'notifications', 'payments']);

    for (const fingerprint of [staffBody.v, ...Object.values(staffBody.t), mineBody.v, ...Object.values(mineBody.t)]) {
      expect(fingerprint).toMatch(/^[A-Za-z0-9_-]{16}$/);
    }
  });

  it('stays the same while nothing changes, and asking writes nothing -- not even an audit entry', async () => {
    const audited = async () =>
      (await db.query<{ n: number }>('select count(*)::int as n from audit_events')).rows[0]!.n;
    const entries = await audited();

    await lapse();
    const first = await everyone();
    for (let round = 0; round < 3; round += 1) {
      await lapse();
      expect(await everyone()).toEqual(first);
    }

    expect(await audited()).toBe(entries);
  });
});

describe('who sees a change', () => {
  it('an officer’s move: every officer, and that application’s citizen, but no other citizen', async () => {
    await lapse();
    const before = await everyone();

    const moved = await send('POST', `/staff/applications/${filing}/transitions`, desk.token, { to: 'Received' });
    expect(moved.statusCode).toBe(200);
    await lapse();
    const after = await everyone();

    expect(after.desk.t.applications).not.toBe(before.desk.t.applications);
    expect(after.desk.v).not.toBe(before.desk.v);
    for (const untouched of ['payments', 'citizens', 'records', 'businesses', 'settings']) {
      expect(`${untouched}: ${after.desk.t[untouched]}`).toBe(`${untouched}: ${before.desk.t[untouched]}`);
    }
    expect(after.intake.t.applications).toBe(after.desk.t.applications);

    // Inboxes are each officer's own: the filing joined the Receiving
    // Officer's queue and they were told; the officer who moved it was not.
    expect(after.intake.t.notifications).not.toBe(before.intake.t.notifications);
    expect(after.desk.t.notifications).toBe(before.desk.t.notifications);

    expect(after.maria.t.applications).not.toBe(before.maria.t.applications);
    expect(after.maria.v).not.toBe(before.maria.v);
    expect(after.jose).toEqual(before.jose);
  });

  it('a citizen’s claim of an earlier permit: them, the records desk and its officer’s inbox, nobody else', async () => {
    await lapse();
    const before = await everyone();

    const claimed = await send('POST', '/me/record-claims', maria.token,
      { permitNumber: 'BP-2019-0412', dateIssued: '2019-03-14' });
    expect(claimed.statusCode).toBe(201);
    await lapse();
    const after = await everyone();

    expect(after.maria.t.applications).not.toBe(before.maria.t.applications);
    expect(after.jose).toEqual(before.jose);
    expect(after.desk.t.records).not.toBe(before.desk.t.records);
    expect(after.desk.t.notifications).not.toBe(before.desk.t.notifications);
    expect(after.intake.t.notifications).toBe(before.intake.t.notifications);
    expect(after.desk.t.applications).toBe(before.desk.t.applications);
  });

  it('a citizen correcting their own profile: their account, and the office’s citizens list', async () => {
    await lapse();
    const before = await everyone();

    expect((await send('PATCH', '/me', maria.token, { street: '3 Mabini St.' })).statusCode).toBe(200);
    await lapse();
    const after = await everyone();

    expect(after.maria.t.account).not.toBe(before.maria.t.account);
    expect(after.maria.t.applications).toBe(before.maria.t.applications);
    expect(after.jose).toEqual(before.jose);
    expect(after.desk.t.citizens).not.toBe(before.desk.t.citizens);
  });

  it('a write no request made -- a scheduled job, the checkout page -- even one that stamps no time', async () => {
    await lapse();
    const before = await everyone();

    // An Order of Payment on Maria's filing, written straight to the table.
    const order = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
         architectural_centavos, structural_centavos, electrical_centavos, others_centavos, total_centavos,
         fee_schedule_version, assessed_by)
       values ($1,$2,$3,50000,120000,0,0,0,0,170000,'2026.1',$4)`,
      [order, filing, `OP-${order.slice(0, 8)}`, desk.id],
    );
    await lapse();
    const issued = await everyone();

    expect(issued.desk.t.payments).not.toBe(before.desk.t.payments);
    expect(issued.maria.t.payments).not.toBe(before.maria.t.payments);
    expect(issued.jose).toEqual(before.jose);

    // A change of due date: no column on this table records WHEN a row
    // changed, which is exactly the write a max(updated_at) check misses.
    await db.query('update orders_of_payment set due_date = $2 where id = $1', [order, '2026-12-01']);
    await lapse();
    const due = await everyone();

    expect(due.desk.t.payments).not.toBe(issued.desk.t.payments);
    expect(due.maria.t.payments).not.toBe(issued.maria.t.payments);
    expect(due.jose).toEqual(before.jose);
  });

  it('a notice read: only the reader’s own inbox fingerprint', async () => {
    const notice = (await db.query<{ id: string }>(
      'select id from staff_notifications where account_id = $1 and read_at is null limit 1', [intake.id])).rows[0];
    expect(notice).toBeDefined();
    await lapse();
    const before = await everyone();

    expect((await send('POST', `/staff/notifications/${notice!.id}/read`, intake.token)).statusCode).toBe(204);
    await lapse();
    const after = await everyone();

    expect(after.intake.t.notifications).not.toBe(before.intake.t.notifications);
    expect(after.desk).toEqual(before.desk);
  });
});

describe('access', () => {
  it('refuses a citizen on the staff check, an officer on the citizen check, and anyone without a token', async () => {
    expect((await send('GET', '/staff/changes', maria.token)).statusCode).toBe(403);
    expect((await send('GET', '/me/changes', desk.token)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/staff/changes' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/me/changes' })).statusCode).toBe(401);
  });
});

describe('polling every second', () => {
  it('does not write a log line for each answer, but does for a refusal', async () => {
    logLines.length = 0;
    expect((await send('GET', '/me/changes', maria.token)).statusCode).toBe(200);
    expect((await send('GET', '/staff/changes', desk.token)).statusCode).toBe(200);
    expect((await send('GET', '/me/changes', desk.token)).statusCode).toBe(403);

    const requests = logLines.map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.message === 'request')
      .map((line) => `${String(line.route)} ${String(line.status)}`);
    expect(requests).toEqual(['/me/changes 403']);
  });

  it('lets a browser keep its preflight for ten minutes rather than send one before every poll', async () => {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/me/changes',
      headers: {
        origin: 'http://localhost:4201',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });

    expect(response.statusCode).toBeLessThan(300);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:4201');
    expect(response.headers['access-control-max-age']).toBe('600');
  });

  it('is neither rate limited nor counted against the budget every other route shares', async () => {
    // The same database, borrowed: this app may not close it.
    const borrowed: SqlClient = {
      query<Row>(text: string, values?: readonly unknown[]) { return db.query<Row>(text, values); },
      exec(sql: string) { return db.exec(sql); },
      transaction<T>(fn: (tx: SqlClient) => Promise<T>) { return db.transaction(fn); },
      close() { return Promise.resolve(); },
    };
    const limited = await createApp(
      loadConfig({ ...ENV, RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' }),
      new StructuredLogger('error', () => undefined), borrowed);
    await limited.init();
    await limited.getHttpAdapter().getInstance().ready();
    try {
      const polls: number[] = [];
      for (let poll = 0; poll < 10; poll += 1) {
        for (const [url, person] of [['/me/changes', maria], ['/staff/changes', desk]] as const) {
          polls.push((await limited.inject({
            method: 'GET', url, headers: { authorization: `Bearer ${person.token}` },
          })).statusCode);
        }
      }
      expect(polls.filter((code) => code !== 200)).toEqual([]);

      // Twenty polls later the budget of two is still whole: two ordinary
      // calls fit and only the third is refused.
      const ordinary: number[] = [];
      for (let call = 0; call < 3; call += 1) {
        ordinary.push((await limited.inject({ method: 'GET', url: '/version' })).statusCode);
      }
      expect(ordinary).toEqual([200, 200, 429]);
    } finally {
      await limited.close();
    }
  });
});
