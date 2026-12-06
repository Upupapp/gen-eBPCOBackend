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
import { seedLguSettings } from './support/lgu-settings';

/**
 * Records before eBPCO (migration 069, owner request 2026-10-23): the
 * Municipality imports the permits it issued and the businesses it registered
 * before eBPCO. They are marked imported everywhere, kept out of the working
 * queue and the RA 11032 figures, and belong to the person the register names
 * until an officer links that person to a citizen's account -- after which the
 * citizen sees them.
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
let citizenApplicant: string;
let records: string;
let evaluator: string;

const send = (method: 'GET' | 'POST', url: string, token: string | null, payload?: unknown) =>
  app.inject({
    method, url,
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), 'idempotency-key': randomUUID() },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function staff(role: StaffRole): Promise<string> {
  const id = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                  values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`, [id, `${role}-${id.slice(0, 6)}@lgu.gov.ph`]);
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  // Every form, as an Administrator assigns them (no assignment means no queue).
  await db.query("insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)", [id]);
  await db.query(
    'insert into staff_permit_access (account_id, permit_type, granted_by) select $1, permit_type, $1 from permit_types', [id]);
  return (await app.get(TokenService).issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  })).token;
}

/** The register, as the officer's browser reads it from the file. */
const PERMITS = [
  { rowNumber: 2, permitType: 'Building Permit', permitNumber: 'BP-2019-0412', dateIssued: '2019-03-14',
    surname: 'Dela Cruz', givenName: 'Ma. Elena', middleName: 'Santos', barangay: 'poblacion barangay i',
    birthDate: '1980-05-02', location: 'Rizal St., Poblacion', scopeOfWork: 'Two-storey residence',
    validUntil: null, orNumber: '7712345', registerRef: 'Logbook 3, p. 41' },
  { rowNumber: 3, permitType: 'Certificate of Occupancy', permitNumber: 'CO 2020/0033', dateIssued: '2020-07-01',
    surname: 'DELA CRUZ', givenName: 'Maria Elena', middleName: 'S.', barangay: 'Poblacion Barangay I',
    birthDate: '1980-05-02', registerRef: 'Logbook 4, p. 2' },
  { rowNumber: 4, permitType: 'Fencing Permit', permitNumber: 'FP-2026-000500', dateIssued: '2026-01-20',
    surname: 'Bautista', givenName: 'Jose', barangay: 'Lumil' },
  { rowNumber: 5, permitType: 'FSEC', permitNumber: 'X-1', dateIssued: '2020-01-01',
    surname: 'Reyes', givenName: 'Ana', barangay: 'Lumil' },
  { rowNumber: 6, permitType: 'Sign Permit', permitNumber: 'SGP-77', dateIssued: '03/04/2021',
    surname: 'Reyes', givenName: 'Ana', barangay: 'Manila' },
];

const BUSINESSES = [
  { rowNumber: 2, businessName: 'Dela Cruz Sari-Sari Store', registrationNumber: 'DTI-1234567',
    dateRegistered: '2015-06-01', ownerSurname: 'Dela Cruz', ownerGivenName: 'Maria Elena', ownerMiddleName: 'Santos',
    barangay: 'Poblacion Barangay I', birthDate: '1980-05-02', category: 'sari-sari', registerRef: 'BPLO register 2015' },
];

async function importAll(kind: 'permits' | 'businesses', rows: readonly Record<string, unknown>[]): Promise<{
  id: string; ref: string; answers: { rowNumber: number; outcome: string; message: string | null }[];
}> {
  const started = await send('POST', '/staff/imports', records, {
    kind, fileName: `${kind}-register.xlsx`, rowCount: rows.length, columns: { 'Permit No.': 'permitNumber' },
  });
  expect(started.statusCode).toBe(201);
  const { id, ref } = started.json<{ id: string; ref: string }>();
  const sent = await send('POST', `/staff/imports/${id}/rows`, records, { rows });
  expect(sent.statusCode).toBe(200);
  const finished = await send('POST', `/staff/imports/${id}/finish`, records);
  expect(finished.statusCode).toBe(200);
  return { id, ref, answers: sent.json<{ rows: { rowNumber: number; outcome: string; message: string | null }[] }>().rows };
}

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  citizenAccount = randomUUID();
  citizenApplicant = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number)
                  values ($1,'applicant','elena@example.ph','elena@example.ph','scrypt$1$1$1$a$b','09171234567')`,
    [citizenAccount]);
  await db.query(
    `insert into applicants (id, account_id, first_name, middle_name, last_name, barangay, date_of_birth)
     values ($1,$2,'Maria Elena','Santos','dela Cruz','Poblacion Barangay I','1980-05-02')`,
    [citizenApplicant, citizenAccount]);
  citizen = (await app.get(TokenService).issueAccessToken({
    sub: citizenAccount, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;
  records = await staff('records-officer');
  evaluator = await staff('evaluator');
});

afterEach(async () => {
  await app.close();
});

describe('importing a register', () => {
  it('checks a file row by row without writing anything', async () => {
    const checked = await send('POST', '/staff/imports/check', records, { kind: 'permits', rows: PERMITS });
    expect(checked.statusCode).toBe(200);
    const rows = checked.json<{ rows: { rowNumber: number; outcome: string; message: string | null; holder?: { kind: string } }[] }>().rows;
    expect(rows.map((r) => r.outcome)).toEqual(['ready', 'ready', 'ready', 'error', 'error']);
    expect(rows[3]!.message).toContain('eBPCO does not issue a "FSEC"');
    expect(rows[4]!.message).toContain('"Manila" is not a barangay of San Jose');
    expect(rows[4]!.message).toContain('YYYY-MM-DD');
    expect(rows[0]!.holder?.kind).toBe('new');
    expect((await db.query('select 1 from applications')).rows).toHaveLength(0);
  });

  it('is for Records Officers and Administrators', async () => {
    expect((await send('POST', '/staff/imports/check', evaluator, { kind: 'permits', rows: PERMITS })).statusCode).toBe(403);
    expect((await send('POST', '/staff/imports/check', citizen, { kind: 'permits', rows: PERMITS })).statusCode).toBe(403);
  });

  it('imports finished permits, once, marked as records before eBPCO', async () => {
    const { id, ref, answers } = await importAll('permits', PERMITS);
    expect(ref).toMatch(/^IMP-\d{4}-0001$/);
    expect(answers.map((a) => a.outcome)).toEqual(['imported', 'imported', 'imported', 'error', 'error']);

    // A batch sent again (a dropped connection) gets the same answers and no second record.
    const again = await send('POST', `/staff/imports/${id}/rows`, records, { rows: PERMITS });
    expect(again.statusCode).toBe(409); // finished
    const count = await db.query<{ n: number }>('select count(*)::int as n from applications where import_id = $1', [id]);
    expect(count.rows[0]!.n).toBe(3);

    // The same person written two ways ("Ma." and "Maria", "Dela Cruz" and "DELA CRUZ") is one holder.
    const holders = await db.query<{ n: number }>('select count(*)::int as n from applicants where record_holder');
    expect(holders.rows[0]!.n).toBe(2);

    // Completed, dated the day issued, with the register's own number.
    const bp = await db.query<{ lifecycle_status: string; reference_number: string; occurred_at: Date; office: string }>(
      `select a.lifecycle_status, a.reference_number, t.occurred_at, t.office
         from applications a join generated_permits g on g.application_id = a.id
         join application_transitions t on t.application_id = a.id
        where g.permit_number = 'BP-2019-0412'`);
    expect(bp.rows[0]).toMatchObject({ lifecycle_status: 'Completed', office: 'Records before eBPCO' });
    expect(bp.rows[0]!.reference_number).toMatch(/^PRE-2019-\d{6}$/);
    expect(bp.rows[0]!.occurred_at.toISOString()).toBe('2019-03-13T16:00:00.000Z');
    // The permit names the holder as the register wrote them (migration 073).
    const owner = await db.query(
      "select owner_name, owner_address, owner_contact from generated_permits where permit_number = 'BP-2019-0412'");
    expect(owner.rows[0]).toEqual({
      // Written now, so in the new permit form: official name, and the barangay
      // as the national list spells it (it already says "Barangay"; owner decisions, 6 Dec 2026).
      owner_name: 'MA. ELENA SANTOS DELA CRUZ', owner_address: 'Poblacion Barangay I, San Jose, Batangas', owner_contact: null,
    });

    // A number in eBPCO's own pattern moves that series past it.
    const series = await db.query<{ last_issued: number }>(
      "select last_issued from document_number_sequences where series = 'FP' and year = 2026");
    expect(Number(series.rows[0]!.last_issued)).toBe(500);

    // A second import of the same file skips what is already on file.
    const second = await importAll('permits', PERMITS.slice(0, 2));
    expect(second.answers.map((a) => a.outcome)).toEqual(['skipped', 'skipped']);
    expect(second.answers[0]!.message).toContain(`Already imported (${ref}, row 2)`);

    const detail = await send('GET', `/staff/imports/${id}`, records);
    expect(detail.json()).toMatchObject({
      import: { counts: { imported: 3, error: 2, byYear: { 2019: 1, 2020: 1, 2026: 1 } }, canUndo: true },
    });
    expect(detail.json<{ heldBack: unknown[] }>().heldBack).toHaveLength(2);
  });

  it('keeps imported permits out of the working queue and its counts, and lists them on their own', async () => {
    await importAll('permits', PERMITS);
    const live = await send('GET', '/staff/applications', records);
    expect(live.json<{ items: unknown[] }>().items).toHaveLength(0);
    const metrics = await send('GET', '/staff/applications/metrics', records);
    expect(JSON.stringify(metrics.json())).not.toContain('"Completed":3');

    const imported = await send('GET', '/staff/applications?source=imported&q=0412', records);
    const items = imported.json<{ items: { imported: Record<string, unknown> | null }[] }>().items;
    expect(items).toHaveLength(1);
    expect(items[0]!.imported).toMatchObject({
      permitNumber: 'BP-2019-0412', dateIssued: '2019-03-14', holderName: 'Ma. Elena Santos Dela Cruz',
      registerRef: 'Logbook 3, p. 41', linked: false,
    });
  });

  it('answers the public permit check for an imported number, as issued before eBPCO', async () => {
    await importAll('permits', PERMITS);
    const found = await send('GET', `/public/permits/${encodeURIComponent('co 2020/0033')}`, null);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ permitNumber: 'CO 2020/0033', issuedBeforeEbpco: true, permitType: 'Certificate of Occupancy' });
  });

  it('imports the business registry; the people it names are not citizens', async () => {
    const { answers } = await importAll('businesses', BUSINESSES);
    expect(answers[0]).toMatchObject({ outcome: 'imported', message: 'Category "sari-sari" filed under Other.' });
    const list = await send('GET', '/staff/businesses?source=imported', records);
    expect(list.json<{ data: Record<string, unknown>[] }>().data[0]).toMatchObject({
      name: 'Dela Cruz Sari-Sari Store', category: 'Other',
      owner: { accountId: null, email: null, isRecordHolder: true },
      imported: { registerRef: 'BPLO register 2015', linked: false },
    });
    const admin = await staff('administrator');
    const citizens = await send('GET', '/staff/citizens', admin);
    expect(JSON.stringify(citizens.json())).not.toContain('records.ebpco.invalid');
  });
});

describe('matching records to the people they belong to', () => {
  it('suggests the holder, links on an officer\'s word, and the citizen then sees the records', async () => {
    await importAll('permits', PERMITS);
    await importAll('businesses', BUSINESSES);

    // Before an officer links them, the citizen sees nothing.
    expect((await send('GET', '/me/earlier-permits', citizen)).json()).toEqual({ data: [] });

    const view = await send('GET', `/staff/records/citizens/${citizenAccount}`, records);
    expect(view.statusCode).toBe(200);
    const suggestions = view.json<{ suggestions: { holder: { id: string; name: string }; strength: string; reasons: string[];
      permits: unknown[]; businesses: unknown[] }[] }>().suggestions;
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ strength: 'strong' });
    expect(suggestions[0]!.reasons).toEqual(expect.arrayContaining(['same name', 'same birth date', 'same barangay']));
    expect(suggestions[0]!.permits).toHaveLength(2);
    expect(suggestions[0]!.businesses).toHaveLength(1);

    const holderId = suggestions[0]!.holder.id;
    expect((await send('POST', `/staff/records/holders/${holderId}/link`, evaluator, { applicantId: citizenApplicant })).statusCode).toBe(403);
    // By account id, as an officer who found the citizen in the Citizens list names them.
    expect((await send('POST', `/staff/records/holders/${holderId}/link`, records,
      { applicantId: citizenApplicant, accountId: citizenAccount })).statusCode).toBe(400);
    const linked = await send('POST', `/staff/records/holders/${holderId}/link`, records, { accountId: citizenAccount });
    expect(linked.json()).toEqual({ permits: 2, businesses: 1 });
    const after = await send('GET', `/staff/records/citizens/${citizenAccount}`, records);
    expect(after.json<{ linked: { permits: { holderId: string }[] } }>().linked.permits[0]!.holderId).toBe(holderId);

    const mine = await send('GET', '/me/earlier-permits', citizen);
    expect(mine.json<{ data: { permitNumber: string }[] }>().data.map((p) => p.permitNumber).sort())
      .toEqual(['BP-2019-0412', 'CO 2020/0033']);
    expect(JSON.stringify(mine.json())).not.toContain('holderId');
    expect(mine.json<{ data: Record<string, unknown>[] }>().data[0]).toHaveProperty('businessId', null);
    const told = await db.query<{ deep_link: string }>(
      "select deep_link from notifications where account_id = $1 and title = 'Your earlier records are on your account'", [citizenAccount]);
    expect(told.rows).toEqual([{ deep_link: '/applications' }]);
    const businesses = await send('GET', '/businesses', citizen);
    expect(JSON.stringify(businesses.json())).toContain('"importedBeforeEbpco":true');
    // Not among the applications the citizen filed.
    expect((await send('GET', '/applications', citizen)).json<{ data: unknown[] }>().data).toHaveLength(0);

    // Linked records stop an undo; unlinking first lets it go through.
    const imports = await send('GET', '/staff/imports?kind=permits', records);
    const first = imports.json<{ items: { id: string; canUndo: boolean; undoBlockedBecause: string | null }[] }>().items.at(-1)!;
    expect(first.canUndo).toBe(false);
    expect(first.undoBlockedBecause).toContain('linked to a citizen');
    expect((await send('POST', `/staff/imports/${first.id}/undo`, records, { reason: 'Wrong file sent' })).statusCode).toBe(409);
    expect((await send('POST', `/staff/records/holders/${holderId}/unlink`, records, { reason: 'Linked to the wrong person' })).statusCode).toBe(200);
    expect((await send('GET', '/me/earlier-permits', citizen)).json()).toEqual({ data: [] });
    const holdersBefore = (await db.query('select 1 from applicants where record_holder')).rows.length;
    const undone = await send('POST', `/staff/imports/${first.id}/undo`, records, { reason: 'Wrong file sent' });
    expect(undone.statusCode).toBe(200);
    expect(undone.json()).toMatchObject({ import: { undoneAt: expect.any(String), undoReason: 'Wrong file sent' } });
    // Archived, never deleted (owner, 2026-11-14): every permit is still on file, archived with the reason.
    const kept = await db.query<{ archived_at: Date | null; archive_remarks: string | null }>(
      'select archived_at, archive_remarks from applications where import_id = $1', [first.id]);
    expect(kept.rows.length).toBeGreaterThan(0);
    expect(kept.rows.every((r) => r.archived_at !== null && r.archive_remarks?.endsWith('undone: Wrong file sent') === true)).toBe(true);
    expect((await db.query('select 1 from applicants where record_holder')).rows.length).toBe(holdersBefore);
    // ...and a QR scan of the paper no longer verifies it.
    expect((await send('GET', `/public/permits/${encodeURIComponent('BP-2019-0412')}`, null)).statusCode).toBe(404);
    // A corrected file brings the same numbers in again, not "Already imported".
    const again = await importAll('permits', PERMITS);
    expect(again.answers.filter((a) => a.outcome === 'imported')).toHaveLength(kept.rows.length);
  });

  it('lets a citizen claim a permit, decided by an officer', async () => {
    await importAll('permits', PERMITS);
    const claimed = await send('POST', '/me/record-claims', citizen, { permitNumber: 'bp-2019-0412', dateIssued: '2019-03-14' });
    expect(claimed.statusCode).toBe(201);
    // The answer is the same whether or not the number is on file.
    const unknown = await send('POST', '/me/record-claims', citizen, { permitNumber: 'NOPE-1', orNumber: '1' });
    expect(unknown.statusCode).toBe(201);
    expect((await send('POST', '/me/record-claims', citizen, { permitNumber: 'BP-1' })).statusCode).toBe(400);

    const notice = await db.query<{ n: number }>("select count(*)::int as n from staff_notifications where type = 'record-claimed'");
    expect(notice.rows[0]!.n).toBeGreaterThan(0);

    const pending = await send('GET', '/staff/record-claims', records);
    const items = pending.json<{ items: { id: string; permitNumber: string; record: Record<string, unknown> | null }[] }>().items;
    const real = items.find((c) => c.permitNumber === 'bp-2019-0412')!;
    expect(real.record).toMatchObject({
      permitNumber: 'BP-2019-0412', agrees: { dateIssued: true }, linkedToSomeoneElse: false, match: { strength: 'strong' },
    });
    const confirmed = await send('POST', `/staff/record-claims/${real.id}/confirm`, records, {});
    expect(confirmed.statusCode).toBe(200);
    // Only the permit claimed moves; the holder's other record waits for the officer.
    expect((await send('GET', '/me/earlier-permits', citizen)).json<{ data: unknown[] }>().data).toHaveLength(1);

    const fake = items.find((c) => c.permitNumber === 'NOPE-1')!;
    expect(fake.record).toBeNull();
    expect((await send('POST', `/staff/record-claims/${fake.id}/confirm`, records, {})).statusCode).toBe(422);
    const declined = await send('POST', `/staff/record-claims/${fake.id}/decline`, records, { note: 'No permit with that number is in the register.' });
    expect(declined.statusCode).toBe(200);
    const claims = await send('GET', '/me/record-claims', citizen);
    expect(claims.json<{ data: { status: string }[] }>().data.map((c) => c.status).sort()).toEqual(['confirmed', 'rejected']);
  });

  it('moves the claimed permit\'s business with it, so the citizen can renew it', async () => {
    // The permit was tied at import to the holder's imported business. Moving
    // the permit alone left it naming a business the citizen did not own, and
    // every renewal was refused.
    await importAll('businesses', BUSINESSES);
    await importAll('permits', [{ ...PERMITS[0]!, businessName: 'Dela Cruz Sari-Sari Store', businessRegNo: 'DTI-1234567' }]);
    await send('POST', '/me/record-claims', citizen, { permitNumber: 'BP-2019-0412', dateIssued: '2019-03-14' });
    const items = (await send('GET', '/staff/record-claims', records))
      .json<{ items: { id: string; permitNumber: string }[] }>().items;

    const confirmed = await send('POST', `/staff/record-claims/${items[0]!.id}/confirm`, records, {});

    expect(confirmed.statusCode).toBe(200);
    const permits = (await send('GET', '/me/earlier-permits', citizen))
      .json<{ data: { permitNumber: string; businessId: string | null }[] }>().data;
    expect(permits).toHaveLength(1);
    expect(permits[0]!.businessId).not.toBeNull();
    const owner = await db.query<{ owner_applicant_id: string }>(
      'select owner_applicant_id from businesses where id = $1', [permits[0]!.businessId]);
    expect(owner.rows[0]?.owner_applicant_id).toBe(citizenApplicant);
    expect(JSON.stringify((await send('GET', '/businesses', citizen)).json())).toContain(permits[0]!.businessId!);
  });

  it('shows the dashboard its own figures for records before eBPCO', async () => {
    await importAll('permits', PERMITS);
    await importAll('businesses', BUSINESSES);
    const summary = await send('GET', '/staff/records/summary', records);
    expect(summary.json()).toMatchObject({
      permits: {
        total: 3, linked: 0,
        byYear: [{ year: '2019', count: 1 }, { year: '2020', count: 1 }, { year: '2026', count: 1 }],
        // What the Admin dashboard adds to its own figures (4 Nov 2026).
        byMonth: [{ month: '2019-03', count: 1 }, { month: '2020-07', count: 1 }, { month: '2026-01', count: 1 }],
        byStatus: [{ status: 'Completed', count: 3 }],
        byBusiness: [],
      },
      businesses: { total: 1, linked: 0 }, holdersWaiting: 2, claimsPending: 0, imports: 2,
    });
  });
});
