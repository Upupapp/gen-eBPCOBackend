import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { backfillLguPlaces } from '../modules/lgu-settings/application/lgu-place-backfill';
import { seedLguSettings } from '../../test/support/lgu-settings';
import { loadMigrations, migrate } from './migrator';
import { PgliteClient } from './pglite-client';
import { SqlClient } from './sql-client';

/**
 * Migrations 080 and 081 (standards round, 6 Dec 2026; eBPCO's 078 and 079)
 * against data written the way a deployment holds it before them: the schema
 * up to 079, rows typed every way the findings saw, then 080 and 081, then the
 * per-tenant place backfill (lgu-place-backfill.ts) that scripts/migrate.ts
 * runs after them. Each backfill fixes what it is sure of, leaves the rest as
 * it was, deletes nothing, and a second run of 081 (or of the place backfill)
 * changes nothing. Synthetic people, the sample LGU (San Jose, Batangas).
 */
const MIGRATIONS_DIR = join(__dirname, '../../db/migrations');
const ALL = loadMigrations(MIGRATIONS_DIR);
const BEFORE = ALL.filter((migration) => migration.version <= 79);
const BACKFILL_SQL = readFileSync(join(MIGRATIONS_DIR, '081_standards_backfill.sql'), 'utf8');
const RECASE_SQL = readFileSync(join(MIGRATIONS_DIR, '083_recase_all_caps_names.sql'), 'utf8');

const OFFICER = randomUUID();
const SURE = randomUUID();     // an account whose values can be fixed for sure
const UNSURE = randomUUID();   // one whose values cannot
const JUAN = randomUUID();
const HOLDER = randomUUID();
const BUSINESS = randomUUID();
const MARKED = randomUUID();   // location with "Brgy. Lumil"
const STREET = randomUUID();   // location whose only barangay word is in a street
const PART = randomUUID();     // location with a bare barangay part
const AMOUNT = randomUUID();   // imported amount with two decimals
const ODD_AMOUNT = randomUUID(); // imported amount with three decimals
const DOUBT_ACCOUNT = randomUUID();
const DOUBT = randomUUID();    // a name in capitals that is not surely a name

let db: SqlClient;

async function snapshot(): Promise<string> {
  const tables = ['accounts', 'applicants', 'businesses', 'applications', 'permit_deliveries', 'access_requests',
    'record_claims', 'generated_permits'];
  const parts: string[] = [];
  for (const table of tables) {
    const { rows } = await db.query<{ data: unknown }>(
      `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb) as data from ${table} t`);
    parts.push(JSON.stringify(rows[0]?.data));
  }
  return parts.join('\n');
}

async function application(id: string, location: string | null, form: unknown = {}): Promise<void> {
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by, location, form)
     values ($1, $2, $3, 'Fencing Permit', 'New', 'Submitted', now(), $4, $5, $6)`,
    [id, `T-${id.slice(0, 8)}`, JUAN, OFFICER, location, JSON.stringify(form)]);
}

beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, BEFORE);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number) values
       ($1, 'staff', 'officer@lgu.test', 'officer@lgu.test', 'scrypt$1$1$1$a$b', null),
       ($2, 'applicant', ' Juan.DelaCruz@Example.PH ', 'juan.delacruz@example.ph', 'scrypt$1$1$1$a$b', '+63 917 123 4567'),
       ($3, 'applicant', 'someone@example.ph', 'another@example.ph', 'scrypt$1$1$1$a$b', 'call the office'),
       ($4, 'applicant', 'doubt@example.ph', 'doubt@example.ph', 'scrypt$1$1$1$a$b', null)`,
    [OFFICER, SURE, UNSURE, DOUBT_ACCOUNT]);

  await db.query(
    `insert into applicants (id, account_id, first_name, middle_name, last_name, date_of_birth) values
       ($1, $2, '  Juan  ', ' Santos  ', 'Dela  Cruz Jr.', '1990-02-30')`,
    [JUAN, SURE]);
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name, date_of_birth, record_holder, holder_facts) values
       ($1, $2, 'PEDRO', 'SANTOS', '1985-05-17', true, $3)`,
    [HOLDER, UNSURE, JSON.stringify({ suffix: 'sr', mobile: '0917-765-4321', email: 'Pedro@Example.PH' })]);
  await db.query(
    `insert into applicants (id, account_id, first_name, middle_name, last_name) values
       ($1, $2, 'JOSÉ MA.', 'B', 'DELA CRUZ/REYES')`,
    [DOUBT, DOUBT_ACCOUNT]);

  await db.query(
    `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city, province,
                             registration_number, date_registered)
     values ($1, $2, '  Aling   Nena  Store ', 'Retail', 'Not in the register', 'Lumil', 'san jose',
             'BATANGAS', 'dti 1234-5678', '2020-01-01')`,
    [BUSINESS, JUAN]);

  await application(MARKED, '12 Rizal St., Brgy. Lumil, San Jose, Batangas');
  await application(STREET, 'Taysan Road, San Jose, Batangas');
  await application(PART, 'Purok 2, Taysan, San Jose');
  await application(AMOUNT, null, { imported: { amountPaid: 1234.5 } });
  await application(ODD_AMOUNT, null, { imported: { amountPaid: 12.345 } });

  await db.query(
    `insert into permit_deliveries (application_id, recipient_name, recipient_mobile, address_line, barangay, city, province)
     values ($1, 'Maria Santos', '+639171234567', '12 Rizal St.', 'brgy. lumil', 'San Jose', 'Batangas')`,
    [MARKED]);
  await db.query(
    `insert into access_requests (full_name, email, email_normalised, mobile, office_position, requested_level, justification)
     values ('Nina Ocampo', 'Nina@Lgu.Test', 'nina@lgu.test', '0917 555 1234', 'Clerk', 'view',
             'I process permits at the front desk.')`);
  await db.query(
    `insert into record_claims (account_id, permit_number, date_issued) values ($1, 'BP-2019-0412', '2019-13-01'),
                                                                            ($1, 'BP-2019-0413', '2019-12-01')`,
    [SURE]);
  await db.query(
    `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
     values ($1, 'bp 2019-0412', '2019-12-01T00:00:00+08:00', $2)`,
    [PART, OFFICER]);
  // One citizen waiting for an officer, so "untouched" is not just the default.
  await db.query(`update applicants set verification_status = 'pending' where id = $1`, [DOUBT]);
  verificationBefore = await verifications();

  await migrate(db, ALL);
});

/** Every applicant's verification columns, as text, to compare before and after. */
async function verifications(): Promise<string> {
  const { rows } = await db.query<Record<string, unknown>>(
    `select id, verification_status, verification_submitted_at, verification_decided_at, verification_decided_by
       from applicants order by id`);
  return JSON.stringify(rows);
}
let verificationBefore = '';

afterAll(async () => {
  await db.close();
});

describe('080: the schema', () => {
  it('keeps a date of birth that is not a real day as typed, and makes the rest DATE', async () => {
    const { rows } = await db.query<{ id: string; dob: string | null; typed: string | null }>(
      `select id, to_char(date_of_birth, 'YYYY-MM-DD') as dob, date_of_birth_as_typed as typed from applicants`);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(JUAN)).toMatchObject({ dob: null, typed: '1990-02-30' });
    expect(byId.get(HOLDER)).toMatchObject({ dob: '1985-05-17', typed: null });
  });

  it('does the same for a claimed date issued', async () => {
    const { rows } = await db.query<{ permit_number: string; issued: string | null; typed: string | null }>(
      `select permit_number, to_char(date_issued, 'YYYY-MM-DD') as issued, date_issued_as_typed as typed
         from record_claims order by permit_number`);
    expect(rows).toEqual([
      { permit_number: 'BP-2019-0412', issued: null, typed: '2019-13-01' },
      { permit_number: 'BP-2019-0413', issued: '2019-12-01', typed: null },
    ]);
  });

  it('keys identifiers by letters and digits', async () => {
    const permit = await db.query<{ key: string }>('select permit_number_key as key from generated_permits');
    expect(permit.rows[0]?.key).toBe('BP20190412');
    const business = await db.query<{ key: string }>('select registration_number_key as key from businesses');
    expect(business.rows[0]?.key).toBe('DTI12345678');
  });

  it('shows an expired application to the citizen as Expired', async () => {
    const { rows } = await db.query<{ applicant_status: string }>(
      `select applicant_status from lifecycle_statuses where status = 'Expired'`);
    expect(rows[0]?.applicant_status).toBe('Expired');
  });

  it('checks only that a site barangay is not blank: the list is the tenant\'s, checked by the API', async () => {
    await expect(db.query(`update applications set site_barangay = '  ' where id = $1`, [AMOUNT])).rejects.toThrow();
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.check_constraints
        where check_clause ilike '%site_barangay%' and check_clause ilike '%in (%'`);
    expect(rows[0]?.n).toBe(0);
  });
});

/** The tenant's place backfill as scripts/migrate.ts runs it, once with the LGU set up. */
const placeRuns: Awaited<ReturnType<typeof backfillLguPlaces>>[] = [];
async function runPlaceBackfill(): Promise<void> {
  if (placeRuns.length > 0) return;
  placeRuns.push(await backfillLguPlaces(db));   // no LGU set up yet
  await seedLguSettings(db);                     // the sample LGU: San Jose, Batangas
  placeRuns.push(await backfillLguPlaces(db));
  placeRuns.push(await backfillLguPlaces(db));   // again: changes nothing
}

describe('081: the backfills', () => {
  it('tidies names and moves a suffix to its own column', async () => {
    const { rows } = await db.query<{ id: string; first_name: string; middle_name: string | null; last_name: string; suffix: string | null }>(
      'select id, first_name, middle_name, last_name, suffix from applicants');
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(JUAN)).toMatchObject({ first_name: 'Juan', middle_name: 'Santos', last_name: 'Dela Cruz', suffix: 'Jr.' });
    expect(byId.get(HOLDER)).toMatchObject({ suffix: 'Sr.' });
  });

  it('stores mobiles as 09XXXXXXXXX where sure, and leaves the rest as typed', async () => {
    const accounts = await db.query<{ id: string; mobile_number: string | null }>('select id, mobile_number from accounts');
    const byId = new Map(accounts.rows.map((row) => [row.id, row.mobile_number]));
    expect(byId.get(SURE)).toBe('09171234567');
    expect(byId.get(UNSURE)).toBe('call the office');

    const delivery = await db.query<{ recipient_mobile: string; barangay: string }>(
      'select recipient_mobile, barangay from permit_deliveries');
    // The barangay's spelling waits for the tenant's own list (below).
    expect(delivery.rows[0]).toEqual({ recipient_mobile: '09171234567', barangay: 'brgy. lumil' });

    const request = await db.query<{ mobile: string; email: string }>('select mobile, email from access_requests');
    expect(request.rows[0]).toEqual({ mobile: '09175551234', email: 'nina@lgu.test' });

    const holder = await db.query<{ facts: { mobile: string; email: string; suffix: string } }>(
      'select holder_facts as facts from applicants where id = $1', [HOLDER]);
    expect(holder.rows[0]?.facts).toEqual({ suffix: 'sr', mobile: '09177654321', email: 'pedro@example.ph' });
  });

  it('lower-cases an email only where that IS its normalised address', async () => {
    const { rows } = await db.query<{ id: string; email: string }>('select id, email from accounts');
    const byId = new Map(rows.map((row) => [row.id, row.email]));
    expect(byId.get(SURE)).toBe('juan.delacruz@example.ph');
    expect(byId.get(UNSURE)).toBe('someone@example.ph');
  });

  it('tidies a business and nulls a placeholder street; its city/province wait for the tenant\'s LGU', async () => {
    const { rows } = await db.query<{ name: string; street: string | null; city: string; province: string }>(
      'select name, street, city, province from businesses');
    expect(rows[0]).toEqual({ name: 'Aling Nena Store', street: null, city: 'san jose', province: 'BATANGAS' });
  });

  it('names no barangay itself: no site barangay is filled by the SQL', async () => {
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from applications where site_barangay is not null');
    expect(rows[0]?.n).toBe(0);
  });

  it('adds centavos beside an imported amount with at most two decimals', async () => {
    const { rows } = await db.query<{ id: string; imported: Record<string, unknown> }>(
      `select id, form -> 'imported' as imported from applications where id in ($1, $2)`, [AMOUNT, ODD_AMOUNT]);
    const byId = new Map(rows.map((row) => [row.id, row.imported]));
    expect(byId.get(AMOUNT)).toEqual({ amountPaid: 1234.5, amountPaidCentavos: 123450 });
    expect(byId.get(ODD_AMOUNT)).toEqual({ amountPaid: 12.345 });
  });

  it('holds a delivery mobile to the one shape from now on', async () => {
    await expect(db.query(
      `update permit_deliveries set recipient_mobile = '+639171234567'`)).rejects.toThrow();
  });

  it('changes nothing on a second run, and deleted nothing on the first', async () => {
    await runPlaceBackfill();
    const counts = await db.query<{ n: number }>(
      `select (select count(*) from applicants)::int + (select count(*) from businesses)::int
            + (select count(*) from applications)::int + (select count(*) from accounts)::int as n`);
    expect(counts.rows[0]?.n).toBe(3 + 1 + 5 + 4);

    const before = await snapshot();
    await db.transaction(async (tx) => { await tx.exec(BACKFILL_SQL); });
    await db.transaction(async (tx) => { await tx.exec(RECASE_SQL); });
    expect(await snapshot()).toBe(before);
  });
});

describe('the tenant\'s own places (lgu-place-backfill.ts, after 081)', () => {
  beforeAll(runPlaceBackfill);

  it('skips a tenant with no LGU set up, counting what is left for an officer', () => {
    expect(placeRuns[0]).toEqual({
      configured: false, siteBarangaysFilled: 0, siteBarangaysLeft: 3,
      deliveryBarangaysRespelled: 0, businessCitiesRespelled: 0, businessProvincesRespelled: 0,
    });
  });

  it('fills the site barangay from the LGU\'s own list only where the location names one for sure', async () => {
    expect(placeRuns[1]).toEqual({
      configured: true, siteBarangaysFilled: 2, siteBarangaysLeft: 1,
      deliveryBarangaysRespelled: 1, businessCitiesRespelled: 1, businessProvincesRespelled: 1,
    });
    const { rows } = await db.query<{ id: string; site_barangay: string | null }>(
      'select id, site_barangay from applications');
    const byId = new Map(rows.map((row) => [row.id, row.site_barangay]));
    expect(byId.get(MARKED)).toBe('Lumil');
    expect(byId.get(PART)).toBe('Taysan');
    expect(byId.get(STREET)).toBeNull();
    expect(byId.get(AMOUNT)).toBeNull();
  });

  it('spells a delivery barangay, and a business\'s city and province, as the LGU\'s own', async () => {
    const delivery = await db.query<{ barangay: string }>('select barangay from permit_deliveries');
    expect(delivery.rows[0]?.barangay).toBe('Lumil');
    const business = await db.query<{ city: string; province: string }>('select city, province from businesses');
    expect(business.rows[0]).toEqual({ city: 'San Jose', province: 'Batangas' });
  });

  it('changes nothing on a second run', () => {
    expect(placeRuns[2]).toEqual({
      configured: true, siteBarangaysFilled: 0, siteBarangaysLeft: 1,
      deliveryBarangaysRespelled: 0, businessCitiesRespelled: 0, businessProvincesRespelled: 0,
    });
  });
});

describe('082: the owner decisions, schema side', () => {
  it('prints the official name and the 0917 phone shape on a NEW permit only', async () => {
    const { rows } = await db.query<{ owner_name: string; owner_contact: string | null }>(
      'select owner_name, owner_contact from permit_owner($1)', [MARKED]);
    expect(rows[0]).toEqual({ owner_name: 'JUAN SANTOS DELA CRUZ JR.', owner_contact: '0917 123 4567' });
  });

  it('writes "Barangay X" once, also for a barangay the national list spells with the word', async () => {
    const address = async (barangay: string): Promise<string | undefined> => {
      await db.query(
        `update applicants set street = '5 Mabini St.', barangay = $2, city = 'San Jose', province = 'Batangas'
          where id = $1`, [JUAN, barangay]);
      return (await db.query<{ owner_address: string }>(
        'select owner_address from permit_owner($1)', [MARKED])).rows[0]?.owner_address;
    };
    try {
      expect(await address('Lumil')).toBe('5 Mabini St., Barangay Lumil, San Jose, Batangas');
      expect(await address('Barangay 1 (Pob.)')).toBe('5 Mabini St., Barangay 1 (Pob.), San Jose, Batangas');
      expect(await address('Poblacion Barangay I')).toBe('5 Mabini St., Poblacion Barangay I, San Jose, Batangas');
      expect(await address('Bgy. 10 - Cabugao')).toBe('5 Mabini St., Bgy. 10 - Cabugao, San Jose, Batangas');
    } finally {
      await db.query(
        'update applicants set street = null, barangay = null, city = null, province = null where id = $1', [JUAN]);
    }
  });

  it('accepts Live-in and Annulled as civil status', async () => {
    await db.query(`update applicants set civil_status = 'Live-in' where id = $1`, [JUAN]);
    await db.query(`update applicants set civil_status = 'Annulled' where id = $1`, [JUAN]);
    await expect(db.query(`update applicants set civil_status = 'Complicated' where id = $1`, [JUAN])).rejects.toThrow();
  });

  it('keys a bank reference however it was spaced', async () => {
    const { rows } = await db.query<{ key: string }>(
      `select nullif(upper(regexp_replace('bpi 2026-0001 23', '[^A-Za-z0-9]', '', 'g')), '') as key`);
    expect(rows[0]?.key).toBe('BPI2026000123');
    const column = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_name = 'payments' and column_name in ('paid_on', 'bank_reference', 'bank_reference_key')`);
    expect(column.rows[0]?.n).toBe(3);
  });
});

describe('083: names in capitals written in normal case (owner, ED-03)', () => {
  it('never reopens a verification: 081 moved suffixes and 083 re-cased names, the same legal names', async () => {
    expect(await verifications()).toBe(verificationBefore);
    const { rows } = await db.query<{ id: string; verification_status: string }>(
      'select id, verification_status from applicants');
    const byId = new Map(rows.map((row) => [row.id, row.verification_status]));
    expect([byId.get(JUAN), byId.get(HOLDER), byId.get(DOUBT)]).toEqual(['verified', 'verified', 'pending']);
  });

  it('re-cases a name surely in capitals, keeping roman numerals, n-tilde safe', async () => {
    const { rows } = await db.query<{ id: string; first_name: string; middle_name: string | null; last_name: string }>(
      'select id, first_name, middle_name, last_name from applicants');
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(HOLDER)).toMatchObject({ first_name: 'Pedro', last_name: 'Santos' });
  });

  it('leaves a part that is not surely a name, and a single initial, as they are', async () => {
    const { rows } = await db.query<{ first_name: string; middle_name: string | null; last_name: string }>(
      'select first_name, middle_name, last_name from applicants where id = $1', [DOUBT]);
    expect(rows[0]).toEqual({ first_name: 'José Ma.', middle_name: 'B', last_name: 'DELA CRUZ/REYES' });
  });

  it('writes Ñ and roman numerals the way the API normaliser does, and rewrites nothing on a second run', async () => {
    await db.transaction(async (tx) => {
      await tx.query(`update applicants set first_name = 'NIÑO', last_name = 'PEÑA III' where id = $1`, [HOLDER]);
      await tx.exec(RECASE_SQL);
    });
    const { rows } = await db.query<{ first_name: string; last_name: string }>(
      'select first_name, last_name from applicants where id = $1', [HOLDER]);
    expect(rows[0]).toEqual({ first_name: 'Niño', last_name: 'Peña III' });

    // A part that re-cases to itself ("III" alone) is not even rewritten:
    // rows written by a transaction carry its id (xmin).
    const rewrittenBy = async (sql: string): Promise<number | undefined> => db.transaction(async (tx) => {
      await tx.exec(sql);
      return (await tx.query<{ n: number }>(
        'select count(*)::int as n from applicants where xmin::text = pg_current_xact_id()::text')).rows[0]?.n;
    });
    await db.query(`update applicants set middle_name = 'III' where id = $1`, [HOLDER]);
    try {
      expect(await rewrittenBy(`update applicants set middle_name = middle_name where id = '${HOLDER}'`)).toBe(1);
      expect(await rewrittenBy(RECASE_SQL)).toBe(0);
    } finally {
      await db.query('update applicants set middle_name = null where id = $1', [HOLDER]);
    }
  });
});
