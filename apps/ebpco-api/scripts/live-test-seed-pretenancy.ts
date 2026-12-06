/**
 * Builds a database that looks like a deployment from BEFORE tenancy existed.
 *
 * This is the starting state `adopt-existing-tenant` was written for and the
 * one thing the unit suite cannot produce: every table migrations 001-079
 * create, sitting in `public`, with a ledger to match. Only 001-079: a
 * deployment from before tenancy never ran a later migration; those run per
 * tenant after adoption (the live test's step 5). With rows typed the way the
 * standards round (080-083) found them and the sample LGU's settings
 * (live-test-fixture.ts), so what those migrations and the per-tenant place
 * backfill do to an adopted tenant's data is checked on a real server.
 *
 * ── Safety ──────────────────────────────────────────────────────────────
 *
 * Refuses any database whose name does not look like a throwaway. The script
 * drops schemas; pointed at a real deployment it would destroy it, and "be
 * careful" is not a control. The name check is.
 */
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { PostgresClient } from '../src/persistence/postgres-client';
import { platformScoped } from '../src/modules/tenancy/tenant-sql-client';
import { PRE_TENANCY_LAST, seedStandardsRows } from './live-test-fixture';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');

/** Only these may be touched. Anything else is somebody's real data. */
const THROWAWAY = /(livetest|_test$|scratch|sandbox)/i;

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    process.stderr.write('DATABASE_URL is not set\n');
    return 2;
  }

  const target = new URL(url);
  const name = target.pathname.replace(/^\//, '');
  if (!THROWAWAY.test(name)) {
    process.stderr.write(
      `refusing to run against "${name}".\n` +
      'This script DROPS SCHEMAS. It only runs against a database whose name\n' +
      'contains livetest, scratch, sandbox, or ends in _test.\n',
    );
    return 2;
  }

  const db = PostgresClient.fromUrl(url, {
    max: 1,
    connectionTimeoutMs: 10_000,
    statementTimeoutMs: 0,
  });

  process.stdout.write(`seeding a pre-tenancy database on ${target.hostname}/${name}\n`);

  try {
    const plain = platformScoped(db);

    // Clean slate, so the run is repeatable.
    const schemas = await plain.query<{ nspname: string }>(
      `select nspname from pg_namespace
        where nspname not in ('information_schema', 'pg_catalog', 'public')
          and nspname not like 'pg_%'`,
    );
    for (const row of schemas.rows) {
      await plain.exec(`drop schema if exists "${row.nspname}" cascade`);
    }
    await plain.exec('drop schema public cascade; create schema public;');
    process.stdout.write(`  reset (dropped ${schemas.rows.length} extra schema(s))\n`);

    // pgcrypto for gen_random_uuid(), which the migrations assume exists.
    await plain.exec('create extension if not exists pgcrypto');

    const migrations = loadMigrations(MIGRATIONS_DIR).filter((migration) => migration.version <= PRE_TENANCY_LAST);
    const result = await migrate(plain, migrations);
    process.stdout.write(`  applied ${result.applied} tenant migration(s) into public\n`);

    const tables = await plain.query<{ n: number }>(
      `select count(*)::int as n from pg_tables where schemaname = 'public'`,
    );
    process.stdout.write(`  public now holds ${tables.rows[0]?.n ?? 0} table(s)\n`);

    await seedStandardsRows(plain);
    process.stdout.write('  seeded the standards-round rows and the sample LGU\'s settings\n');
    return 0;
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
