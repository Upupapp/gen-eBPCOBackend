import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { seedLguSettings } from '../../../../test/support/lgu-settings';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { pinnedToSchema } from '../../tenancy/tenant-sql-client';
import { backfillLguPlaces } from './lgu-place-backfill';

/**
 * The place backfill reads each tenant's OWN barangay list.
 *
 * Three municipalities in one database, one schema each, as scripts/migrate.ts
 * sees them: the sample LGU (San Jose, Batangas), another (Naga City, Camarines
 * Sur) and one not set up yet. The same location texts are written in all
 * three; a barangay is read out of a location only by the tenant whose list
 * holds it, and a tenant with no LGU is skipped and counted. So is a delivery
 * to "Naga City": respelled from Naga's list by Naga only.
 */
const MIGRATIONS = loadMigrations(join(__dirname, '../../../../db/migrations'));
const NAGA = '051724000';

let base: SqlClient;
const sample = (): SqlClient => pinnedToSchema(base, 'lgu_sample');
const other = (): SqlClient => pinnedToSchema(base, 'lgu_other');
const unset = (): SqlClient => pinnedToSchema(base, 'lgu_unset');

const LOCATIONS = {
  lumil: 'Purok 1, Brgy. Lumil',          // San Jose's only
  abella: 'Purok 1, Brgy. Abella',        // Naga's only
  sabang: '2 Mabini St., Sabang',         // a name both lists hold
  street: 'Abella Road, Lumil Avenue',    // barangay words inside street names only
} as const;

async function tenant(db: SqlClient): Promise<Record<keyof typeof LOCATIONS, string>> {
  const account = randomUUID();
  const applicant = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1, 'applicant', $2, $2, 'scrypt$1$1$1$a$b')`, [account, `${account}@example.test`]);
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1, $2, 'Ana', 'Reyes')`,
    [applicant, account]);
  const ids = {} as Record<keyof typeof LOCATIONS, string>;
  for (const [key, location] of Object.entries(LOCATIONS) as [keyof typeof LOCATIONS, string][]) {
    const id = randomUUID();
    ids[key] = id;
    await db.query(
      `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                 lifecycle_status, submitted_at, created_by, location)
       values ($1, $2, $3, 'Fencing Permit', 'New', 'Submitted', now(), $4, $5)`,
      [id, `T-${id.slice(0, 8)}`, applicant, account, location]);
  }
  await db.query(
    `insert into permit_deliveries (application_id, recipient_name, recipient_mobile, address_line, barangay,
                                    city, province)
     values ($1, 'Ana Reyes', '09171234567', '3 Mabini St.', 'brgy. abella', 'Naga City', 'Camarines Sur')`,
    [ids.abella]);
  return ids;
}

async function deliveryBarangay(db: SqlClient): Promise<string | undefined> {
  return (await db.query<{ barangay: string }>('select barangay from permit_deliveries')).rows[0]?.barangay;
}

async function siteBarangays(db: SqlClient): Promise<Record<string, string | null>> {
  const { rows } = await db.query<{ location: string; site_barangay: string | null }>(
    'select location, site_barangay from applications');
  return Object.fromEntries(rows.map((row) => [row.location, row.site_barangay]));
}

beforeAll(async () => {
  base = await PgliteClient.create();
  await base.exec('create schema lgu_sample; create schema lgu_other; create schema lgu_unset;');
  for (const db of [sample(), other(), unset()]) {
    await migrate(db, MIGRATIONS);
    await tenant(db);
  }
  await seedLguSettings(sample());
  await seedLguSettings(other(), { psgcCode: NAGA });
}, 120_000);

afterAll(async () => {
  await base.close();
});

describe('the place backfill uses each tenant\'s own barangay list', () => {
  it('reads a barangay out of a location only for the tenant whose list holds it', async () => {
    const first = await backfillLguPlaces(sample());
    const second = await backfillLguPlaces(other());
    expect(first).toMatchObject({ configured: true, siteBarangaysFilled: 2, siteBarangaysLeft: 2, deliveryBarangaysRespelled: 0 });
    expect(second).toMatchObject({ configured: true, siteBarangaysFilled: 2, siteBarangaysLeft: 2, deliveryBarangaysRespelled: 1 });
    expect(await deliveryBarangay(sample())).toBe('brgy. abella');
    expect(await deliveryBarangay(other())).toBe('Abella');

    expect(await siteBarangays(sample())).toEqual({
      [LOCATIONS.lumil]: 'Lumil', [LOCATIONS.abella]: null, [LOCATIONS.sabang]: 'Sabang', [LOCATIONS.street]: null,
    });
    expect(await siteBarangays(other())).toEqual({
      [LOCATIONS.lumil]: null, [LOCATIONS.abella]: 'Abella', [LOCATIONS.sabang]: 'Sabang', [LOCATIONS.street]: null,
    });
  });

  it('skips a tenant with no LGU set up and counts what is left for an officer', async () => {
    expect(await backfillLguPlaces(unset())).toEqual({
      configured: false, siteBarangaysFilled: 0, siteBarangaysLeft: 4,
      deliveryBarangaysRespelled: 0, businessCitiesRespelled: 0, businessProvincesRespelled: 0,
    });
    expect(Object.values(await siteBarangays(unset()))).toEqual([null, null, null, null]);
    expect(await deliveryBarangay(unset())).toBe('brgy. abella');
  });

  it('changes nothing on a second run, in any tenant', async () => {
    for (const db of [sample(), other(), unset()]) {
      const before = await siteBarangays(db);
      expect(await backfillLguPlaces(db)).toMatchObject({ siteBarangaysFilled: 0, deliveryBarangaysRespelled: 0 });
      expect(await siteBarangays(db)).toEqual(before);
    }
  });
});
