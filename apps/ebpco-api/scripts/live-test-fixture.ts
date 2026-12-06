/**
 * The rows the live test seeds BEFORE tenancy and checks AFTER adoption: data
 * typed the way the standards round (migrations 080-083) found it, in the
 * sample LGU (lgu-presets/sample: San Jose, Batangas). Synthetic people only.
 *
 * Shared by live-test-seed-pretenancy.ts (writes them into `public` at 079)
 * and live-test-assert.ts (reads them in the adopted tenant's schema, after
 * `npm run migrate` applied 080-083 there and ran the per-tenant place
 * backfill).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SqlClient } from '../src/persistence/sql-client';

/** The last migration a deployment from before tenancy ran. */
export const PRE_TENANCY_LAST = 79;

/** The sample LGU: San Jose, Batangas. */
export const SAMPLE_PSGC = '041022000';

/**
 * Fixed ids, so the assertions can find each row after adoption. The
 * locations name a barangay of the sample LGU in a "Brgy." part (marked), in
 * a bare part (part), and only inside a street name (street).
 */
export const STANDARDS_ROWS = {
  account: '5a000000-0000-4000-8000-000000000001',
  applicant: '5a000000-0000-4000-8000-000000000002',
  business: '5a000000-0000-4000-8000-000000000003',
  marked: '5a000000-0000-4000-8000-000000000004',
  street: '5a000000-0000-4000-8000-000000000005',
  part: '5a000000-0000-4000-8000-000000000006',
} as const;

/** The backfill migrations a second run of must change nothing. */
export const RERUNNABLE_BACKFILLS = ['081_standards_backfill.sql', '083_recase_all_caps_names.sql']
  .map((file) => ({ file, sql: readFileSync(join(__dirname, '../db/migrations', file), 'utf8') }));

export async function seedStandardsRows(db: SqlClient): Promise<void> {
  const ids = STANDARDS_ROWS;
  await db.query(
    `insert into lgu_settings (id, psgc_code, system_name, tagline, short_code,
                               colours, contact, offices, signatories, number_formats)
     values (1, $1, 'eBPCO', '', 'SJB', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)`,
    [SAMPLE_PSGC]);
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number)
     values ($1, 'applicant', ' Juan.DelaCruz@Example.PH ', 'juan.delacruz@example.ph', 'scrypt$1$1$1$a$b',
             '+63 917 123 4567')`,
    [ids.account]);
  await db.query(
    `insert into applicants (id, account_id, first_name, middle_name, last_name, date_of_birth)
     values ($1, $2, '  Juan  ', ' Santos ', 'DELA  CRUZ JR.', '1990-02-30')`,
    [ids.applicant, ids.account]);
  await db.query(
    `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city, province,
                             registration_number, date_registered)
     values ($1, $2, '  Aling   Nena  Store ', 'Retail', 'Not in the register', 'Lumil', 'SAN JOSE', 'batangas',
             'dti 1234-5678', '2020-01-01')`,
    [ids.business, ids.applicant]);
  const locations: [string, string][] = [
    [ids.marked, '12 Rizal St., Brgy. Lumil, San Jose, Batangas'],
    [ids.street, 'Taysan Road, San Jose, Batangas'],
    [ids.part, 'Purok 2, Taysan, San Jose'],
  ];
  for (const [id, location] of locations) {
    await db.query(
      `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                 lifecycle_status, submitted_at, created_by, location)
       values ($1, $2, $3, 'Fencing Permit', 'New', 'Submitted', now(), $4, $5)`,
      [id, `LT-${id.slice(-4)}`, ids.applicant, ids.account, location]);
  }
  await db.query(
    `insert into permit_deliveries (application_id, recipient_name, recipient_mobile, address_line, barangay,
                                    city, province)
     values ($1, 'Maria Santos', '+639171234567', '12 Rizal St.', 'brgy. lumil', 'San Jose', 'Batangas')`,
    [ids.marked]);
}

/** Every row of the tables the backfills touch, as text: equal before and after a second run. */
export async function snapshot(db: SqlClient): Promise<string> {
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
