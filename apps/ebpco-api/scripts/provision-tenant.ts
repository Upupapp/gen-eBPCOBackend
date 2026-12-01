/**
 * Creates a new, empty municipality.
 *
 * `adopt-existing-tenant` turns the one pre-tenancy database into tenant
 * number one. This is the other direction: a municipality that has no data
 * yet, built from nothing by running the same migrations every other tenant
 * ran, so a provisioned tenant and an adopted one end up the same shape.
 *
 * ── Not one transaction, and why ────────────────────────────────────────
 *
 * The migrator runs each migration in its own transaction, deliberately: that
 * is what makes a half-applied migration impossible. The consequence is that
 * provisioning CANNOT be one atomic unit the way the design sketch assumed --
 * by the time migration 40 fails, migrations 1-39 are committed.
 *
 * So atomicity is replaced with a compensating cleanup and an honest state
 * machine. The tenant row is written FIRST, as `provisioning`, so a crash
 * leaves evidence rather than an orphaned schema nothing points at. On failure
 * the schema is dropped and the row moves to `failed`, which the migrator
 * skips and which a retry may overwrite.
 *
 * The state nobody can reach: a row saying `active` whose schema is not fully
 * migrated. That is the only one that would be dangerous, because the API
 * would start serving it.
 */
import { loadConfig } from '../src/config/app-config';
import { PostgresClient } from '../src/persistence/postgres-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { schemaFor } from '../src/modules/tenancy/tenant-context';
import { pinnedToSchema, platformScoped } from '../src/modules/tenancy/tenant-sql-client';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');

function quoteIdent(name: string): string {
  if (name.includes('"')) throw new Error(`refusing ${JSON.stringify(name)} as an identifier`);
  return `"${name}"`;
}

async function provision(
  db: SqlClient,
  slug: string,
  psgc: string,
  displayName: string,
): Promise<void> {
  const schema = schemaFor(slug);
  const platform = platformScoped(db);
  const migrations = loadMigrations(MIGRATIONS_DIR);

  // ── Claim the name before building anything ──────────────────────────────
  // The unique constraints on slug and psgc_code are what make two concurrent
  // provisions of the same municipality impossible; doing this first means the
  // loser fails here rather than after building a schema it has to tear down.
  const claimed = await platform.query<{ id: string }>(
    `insert into public.tenants (slug, schema_name, psgc_code, display_name, status)
     values ($1, $2, $3, $4, 'provisioning')
     returning id`,
    [slug, schema, psgc, displayName],
  );
  const tenantId = claimed.rows[0]?.id;
  if (tenantId === undefined) throw new Error('tenant row was not created');
  process.stdout.write(`  registered ${slug} as ${tenantId}\n`);

  try {
    await platform.exec(`create schema ${quoteIdent(schema)}`);
    process.stdout.write(`  created schema ${schema}\n`);

    const result = await migrate(pinnedToSchema(db, schema), migrations, (migration) => {
      if (migration.version % 20 === 0) {
        process.stdout.write(`    ... ${migration.version}/${migrations.length}\n`);
      }
    });
    process.stdout.write(`  applied ${result.applied} migration(s)\n`);

    // Only now is it safe to serve. `lgu_settings` is deliberately left empty:
    // migration 078 inserts no row, so a fresh tenant is "not configured" and
    // the API refuses writes needing an address until an administrator picks
    // the LGU on the Settings page. That is the designed starting state, not an
    // omission -- and it means the provider never fills in details on an LGU's
    // behalf and never guesses at its offices or signatories.
    await platform.query(
      `update public.tenants set status = 'active', updated_at = now() where id = $1`,
      [tenantId],
    );
    await platform.query(
      `insert into public.platform_audit_events (action, tenant_id, detail)
       values ('tenant.provisioned', $1, jsonb_build_object('schema', $2::text, 'migrations', $3::int))`,
      [tenantId, schema, result.applied],
    );
  } catch (error) {
    // Compensating cleanup. Both statements are allowed to fail without
    // replacing the original error: whatever went wrong building the schema is
    // what the operator needs to read, not a second failure while tidying up.
    process.stderr.write('  provisioning failed; rolling back\n');
    try {
      await platform.exec(`drop schema if exists ${quoteIdent(schema)} cascade`);
    } catch { /* the original error is what matters */ }
    try {
      await platform.query(
        `update public.tenants set status = 'failed', updated_at = now() where id = $1`,
        [tenantId],
      );
    } catch { /* likewise */ }
    throw error;
  }
}

function usage(): never {
  process.stderr.write(
    'usage: npm run provision:tenant -- <slug> <psgc-code> <display name>\n' +
    '  e.g. npm run provision:tenant -- naga 051724000 "City of Naga"\n',
  );
  process.exit(2);
}

async function main(): Promise<number> {
  const [slug, psgc, ...rest] = process.argv.slice(2);
  const displayName = rest.join(' ').trim();
  if (slug === undefined || psgc === undefined || displayName === '') usage();
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(slug)) {
    process.stderr.write(
      `slug must be a DNS label that is also a legal identifier, got ${JSON.stringify(slug)}\n`,
    );
    return 2;
  }
  if (!/^[0-9]{9}$/.test(psgc)) {
    process.stderr.write(`psgc code must be 9 digits, got ${JSON.stringify(psgc)}\n`);
    return 2;
  }

  const config = loadConfig(process.env);
  const url = new URL(config.DATABASE_URL);
  const db = PostgresClient.fromUrl(config.DATABASE_URL, {
    max: 1,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: 0,
  });

  process.stdout.write(
    `provisioning on ${url.hostname}:${url.port || '5432'}${url.pathname}\n` +
    `  ${displayName} -> ${schemaFor(slug)}\n`,
  );

  try {
    await provision(db, slug, psgc, displayName);
    process.stdout.write(
      '\nprovisioned and active.\n' +
      'Next: an administrator opens Settings and chooses the LGU -- until then the\n' +
      'tenant answers, but refuses writes that need an address.\n',
    );
    return 0;
  } finally {
    await db.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
