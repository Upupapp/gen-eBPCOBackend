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

    const castilla = await tablesIn(plain, 'lgu_castilla');
    check('lgu_castilla received the tenant tables', castilla.length > 50,
      `${castilla.length} tables`);
    check('lgu_castilla carries its own migration ledger',
      castilla.includes('schema_migrations'));
    check('the applications table moved, not copied',
      castilla.includes('applications') && !publicTables.includes('applications'));

    process.stdout.write('\nprovisioning\n');
    const naga = await tablesIn(plain, 'lgu_naga');
    check('lgu_naga was built from nothing', naga.length > 50, `${naga.length} tables`);
    check('both tenants ended up the same shape', castilla.length === naga.length,
      `castilla ${castilla.length}, naga ${naga.length}`);

    const registry = await plain.query<{ slug: string; status: string }>(
      `select slug, status from public.tenants order by slug`,
    );
    check('both tenants are registered and active',
      registry.rows.length === 2 && registry.rows.every((r) => r.status === 'active'),
      registry.rows.map((r) => `${r.slug}=${r.status}`).join(' '));

    process.stdout.write('\nisolation\n');
    const a = pinnedToSchema(db, 'lgu_castilla');
    const b = pinnedToSchema(db, 'lgu_naga');
    await seedSettings(a, '056212000', 'CASTILLA-ONLY');
    await seedSettings(b, '051724000', 'NAGA-ONLY');

    const readA = await a.query<{ system_name: string }>('select system_name from lgu_settings');
    const readB = await b.query<{ system_name: string }>('select system_name from lgu_settings');
    check('each tenant reads its own row', readA.rows[0]?.system_name === 'CASTILLA-ONLY'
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
          .then((r) => `${i % 2 === 0 ? 'castilla' : 'naga'}:${r.rows[0]?.system_name ?? 'none'}`),
      );
    }
    const seen = await Promise.all(work);
    const wrong = seen.filter(
      (s) => s !== 'castilla:CASTILLA-ONLY' && s !== 'naga:NAGA-ONLY',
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
