/**
 * What has to be true after adoption and provisioning, checked against a real
 * PostgreSQL server.
 *
 * The last test is the reason this file exists. PGlite runs one in-process
 * connection, so it can prove the search path is scoped but cannot prove it
 * does not LEAK between two requests that happen to share a pooled connection
 * — which is the failure mode that makes schema-per-tenant dangerous when it
 * is done casually, and the one that would show up in production as one
 * municipality reading another's permits.
 */
import { PostgresClient } from '../src/persistence/postgres-client';
import { SqlClient } from '../src/persistence/sql-client';
import { pinnedToSchema, platformScoped } from '../src/modules/tenancy/tenant-sql-client';
import { backfillLguPlaces } from '../src/modules/lgu-settings/application/lgu-place-backfill';
import { loadMigrations } from '../src/persistence/migrator';
import { RERUNNABLE_BACKFILLS, SAMPLE_PSGC, STANDARDS_ROWS, snapshot } from './live-test-fixture';
import { join } from 'node:path';

const LATEST = Math.max(...loadMigrations(join(__dirname, '../db/migrations')).map((migration) => migration.version));

let failures = 0;

function check(name: string, ok: boolean, detail = ''): void {
  process.stdout.write(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failures += 1;
}

// What may remain in `public` after adoption. `platform_migrations` is the
// platform's own ledger -- deliberately not `schema_migrations`, which is the
// TENANT's and travels with the tenant's tables.
const PLATFORM_TABLES = [
  'tenants', 'platform_accounts', 'platform_audit_events', 'platform_migrations',
];

async function tablesIn(db: SqlClient, schema: string): Promise<string[]> {
  const result = await db.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = $1 order by tablename`,
    [schema],
  );
  return result.rows.map((row) => row.tablename);
}

/** A settings row, so the two tenants hold distinguishable data. */
async function seedSettings(db: SqlClient, psgc: string, systemName: string): Promise<void> {
  await db.query(
    `insert into lgu_settings
       (id, psgc_code, system_name, tagline, short_code,
        colours, contact, offices, signatories, number_formats)
     values (1, $1, $2, '', 'TST', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)
     on conflict (id) do update set psgc_code = excluded.psgc_code,
                                    system_name = excluded.system_name`,
    [psgc, systemName],
  );
}

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    process.stderr.write('DATABASE_URL is not set\n');
    return 2;
  }

  // A real pool with room for several connections. `max: 1` would hide the
  // very bug the last test is looking for.
  const db = PostgresClient.fromUrl(url, {
    max: 5,
    connectionTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
  });
  const plain = platformScoped(db);

  try {
    process.stdout.write('\nadoption\n');
    const publicTables = await tablesIn(plain, 'public');
    const strays = publicTables.filter((t) => !PLATFORM_TABLES.includes(t));
    check('public holds only the platform tables', strays.length === 0,
      strays.length ? `found ${strays.slice(0, 5).join(', ')}` : `${publicTables.length} tables`);

    const adopted = await tablesIn(plain, 'lgu_san_jose');
    check('lgu_san_jose received the tenant tables', adopted.length > 50,
      `${adopted.length} tables`);
    check('lgu_san_jose carries its own migration ledger',
      adopted.includes('schema_migrations'));
    check('the applications table moved, not copied',
      adopted.includes('applications') && !publicTables.includes('applications'));

    process.stdout.write('\nprovisioning\n');
    const naga = await tablesIn(plain, 'lgu_naga');
    check('lgu_naga was built from nothing', naga.length > 50, `${naga.length} tables`);
    check('both tenants ended up the same shape', adopted.length === naga.length,
      `san-jose ${adopted.length}, naga ${naga.length}`);

    const registry = await plain.query<{ slug: string; status: string }>(
      `select slug, status from public.tenants order by slug`,
    );
    check('both tenants are registered and active',
      registry.rows.length === 2 && registry.rows.every((r) => r.status === 'active'),
      registry.rows.map((r) => `${r.slug}=${r.status}`).join(' '));

    const a = pinnedToSchema(db, 'lgu_san_jose');
    const b = pinnedToSchema(db, 'lgu_naga');

    process.stdout.write('\nthe standards round (080-083) on the adopted tenant\'s own data\n');
    for (const [name, tenant] of [['san-jose', a], ['naga', b]] as const) {
      const ledger = await tenant.query<{ latest: number }>('select max(version)::int as latest from schema_migrations');
      check(`${name} is current at ${LATEST}`, ledger.rows[0]?.latest === LATEST, `${ledger.rows[0]?.latest ?? 'none'}`);
    }
    const ids = STANDARDS_ROWS;
    const person = await a.query<{ first_name: string; middle_name: string | null; last_name: string; suffix: string | null;
      dob: string | null; typed: string | null }>(
      `select first_name, middle_name, last_name, suffix, to_char(date_of_birth, 'YYYY-MM-DD') as dob,
              date_of_birth_as_typed as typed from applicants where id = $1`, [ids.applicant]);
    const p = person.rows[0];
    check('a name is tidied, its suffix split off and its capitals written in normal case',
      p?.first_name === 'Juan' && p.middle_name === 'Santos' && p.last_name === 'Dela Cruz' && p.suffix === 'Jr.',
      JSON.stringify(p));
    check('a date of birth that is not a real day is kept as typed', p?.dob === null && p.typed === '1990-02-30');
    const account = await a.query<{ email: string; mobile_number: string }>(
      'select email, mobile_number from accounts where id = $1', [ids.account]);
    check('the mobile is stored 09XXXXXXXXX and the email lower-cased',
      account.rows[0]?.mobile_number === '09171234567' && account.rows[0]?.email === 'juan.delacruz@example.ph',
      JSON.stringify(account.rows[0]));
    const business = await a.query<{ name: string; street: string | null; city: string; province: string }>(
      'select name, street, city, province from businesses where id = $1', [ids.business]);
    check('a business is tidied, and its city/province spelled as the tenant\'s LGU',
      JSON.stringify(business.rows[0])
        === JSON.stringify({ name: 'Aling Nena Store', street: null, city: 'San Jose', province: 'Batangas' }),
      JSON.stringify(business.rows[0]));
    const sites = await a.query<{ id: string; site_barangay: string | null }>(
      'select id, site_barangay from applications where id = any($1::uuid[])', [[ids.marked, ids.street, ids.part]]);
    const site = new Map(sites.rows.map((row) => [row.id, row.site_barangay]));
    check('site barangays come from the tenant\'s own list, only where the location is sure',
      site.get(ids.marked) === 'Lumil' && site.get(ids.part) === 'Taysan' && site.get(ids.street) === null,
      JSON.stringify(Object.fromEntries(site)));
    const delivery = await a.query<{ barangay: string; recipient_mobile: string }>(
      'select barangay, recipient_mobile from permit_deliveries where application_id = $1', [ids.marked]);
    check('a delivery inside the LGU uses its list\'s spelling and the one mobile shape',
      delivery.rows[0]?.barangay === 'Lumil' && delivery.rows[0]?.recipient_mobile === '09171234567',
      JSON.stringify(delivery.rows[0]));

    process.stdout.write('\nthe backfills run again, in every schema\n');
    for (const [name, tenant] of [['san-jose', a], ['naga', b]] as const) {
      const before = await snapshot(tenant);
      for (const backfill of RERUNNABLE_BACKFILLS) {
        await tenant.transaction(async (tx) => { await tx.exec(backfill.sql); });
      }
      const places = await backfillLguPlaces(tenant);
      check(`${name}: a second run of ${RERUNNABLE_BACKFILLS.map((b) => b.file.slice(0, 3)).join(' and ')} `
        + 'and of the place backfill changes nothing', await snapshot(tenant) === before
        && places.siteBarangaysFilled + places.deliveryBarangaysRespelled + places.businessCitiesRespelled
          + places.businessProvincesRespelled === 0,
      JSON.stringify(places));
    }
    let leftover: string[] = [];
    const helpers = await plain.query<{ name: string }>(
      `select n.nspname || '.' || p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.proname like 'standards\\_%'`);
    leftover = helpers.rows.map((row) => row.name);
    check('no backfill helper function is left behind in any schema', leftover.length === 0, leftover.join(', '));

    process.stdout.write('\nisolation\n');
    await seedSettings(a, SAMPLE_PSGC, 'SAN-JOSE-ONLY');
    await seedSettings(b, '051724000', 'NAGA-ONLY');

    const readA = await a.query<{ system_name: string }>('select system_name from lgu_settings');
    const readB = await b.query<{ system_name: string }>('select system_name from lgu_settings');
    check('each tenant reads its own row', readA.rows[0]?.system_name === 'SAN-JOSE-ONLY'
      && readB.rows[0]?.system_name === 'NAGA-ONLY',
      `${readA.rows[0]?.system_name ?? 'none'} / ${readB.rows[0]?.system_name ?? 'none'}`);
    check('each tenant sees exactly one settings row',
      readA.rowCount === 1 && readB.rowCount === 1);

    // The unscoped client has no tenant on its path, so an unqualified name
    // must not resolve at all. A silent fallback would be the real danger.
    let unscopedFailed = false;
    try {
      await plain.query('select system_name from lgu_settings');
    } catch {
      unscopedFailed = true;
    }
    check('an unscoped query cannot see any tenant table', unscopedFailed);

    process.stdout.write('\nthe pooled-connection leak (what PGlite cannot test)\n');
    // Interleave many reads across both tenants on a 5-connection pool. If the
    // search path were set at session level, a connection returned to the pool
    // would carry it, and some of these would read the other municipality.
    const rounds = 60;
    const work: Promise<string>[] = [];
    for (let i = 0; i < rounds; i += 1) {
      const client = i % 2 === 0 ? a : b;
      work.push(
        client
          .query<{ system_name: string }>('select system_name from lgu_settings')
          .then((r) => `${i % 2 === 0 ? 'san-jose' : 'naga'}:${r.rows[0]?.system_name ?? 'none'}`),
      );
    }
    const seen = await Promise.all(work);
    const wrong = seen.filter(
      (s) => s !== 'san-jose:SAN-JOSE-ONLY' && s !== 'naga:NAGA-ONLY',
    );
    check(`${rounds} interleaved reads on a 5-connection pool stayed scoped`,
      wrong.length === 0, wrong.length ? `${wrong.length} wrong: ${wrong[0]}` : 'no crossover');

    // And the pool itself must be clean afterwards.
    const after = await plain.query<{ search_path: string }>('show search_path');
    const path = after.rows[0]?.search_path ?? '';
    check('no tenant schema left on the pool\'s search path',
      !path.includes('lgu_'), path);

    process.stdout.write(
      failures === 0
        ? '\n✓ all live checks passed\n'
        : `\n✗ ${failures} live check(s) FAILED\n`,
    );
    return failures === 0 ? 0 : 1;
  } finally {
    await db.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
