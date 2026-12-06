/**
 * Applies pending migrations, then exits.
 *
 * The service deliberately does NOT migrate on boot -- N replicas racing to
 * alter one schema, and a rollback that has to guess what was applied. The
 * design has always said migrations run in the deployment pipeline, BEFORE the
 * new version rolls out. Until 2026-08-30 nothing existed for that pipeline to
 * run, which is one of the three things blocking B-1.
 *
 * ── What it will not do ─────────────────────────────────────────────────
 *
 * It does not roll back, and there is no `down`. A down-migration is a second,
 * far less tested path that runs at the worst possible moment, and it cannot
 * restore data a forward migration dropped. Recovery is a restore plus a fixed
 * forward migration, which is the path that gets exercised.
 *
 * It does not create the database. A pipeline that can create databases can
 * also create one by typo and route production at it.
 *
 * ── Exit codes, because a pipeline reads them ───────────────────────────
 *
 * 0 applied or already current; 1 anything else. Prints every version it
 * applies as it applies it, so a run that dies halfway names the last one that
 * landed rather than leaving an operator to diff the ledger by hand.
 *
 * It does no checking of its own. `migrate` already refuses a migration edited
 * since it was applied, and a database holding a version this build does not
 * contain -- and duplicating either here would give the rule two owners that
 * can disagree. This prints what it says and returns a code.
 *
 * ── Two ledgers, since tenancy ──────────────────────────────────────────
 *
 * `db/platform` builds the registry of who exists, in `public`. `db/migrations`
 * builds a municipality, and runs once per tenant schema with its own ledger
 * inside that schema.
 *
 * Platform first, always: the tenant list cannot be read before the table that
 * holds it exists. Then every tenant in turn, each in its own transaction, so a
 * tenant whose migration fails does not stop the others from being brought
 * current -- it is named in the output and the run exits non-zero.
 *
 * ── Then each tenant's own places ───────────────────────────────────────
 *
 * After a tenant's migrations, the part of the standards backfill that needs
 * ITS barangay list (081 cannot: the list is the configured LGU's, in the
 * national list beside the code) runs for that tenant: lgu-place-backfill.ts.
 * It changes only what it can settle for sure and nothing on a second run, so
 * it runs on every migrate, and a tenant whose LGU is set up later is filled
 * then. Its counts are printed beside the tenant.
 */
import { join } from 'node:path';

import { loadConfig } from '../src/config/app-config';
import { PostgresClient } from '../src/persistence/postgres-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';

import { TenantRegistry } from '../src/modules/tenancy/tenant-registry';
import { pinnedToSchema, platformScoped } from '../src/modules/tenancy/tenant-sql-client';
import { backfillLguPlaces, describeLguPlaceBackfill } from '../src/modules/lgu-settings/application/lgu-place-backfill';
import { PLATFORM_LEDGER } from '../src/persistence/persistence.module';

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');
const PLATFORM_MIGRATIONS_DIR = join(__dirname, '../db/platform');

async function main(): Promise<number> {
  const config = loadConfig(process.env);
  const tenantMigrations = loadMigrations(MIGRATIONS_DIR);
  const platformMigrations = loadMigrations(PLATFORM_MIGRATIONS_DIR);
  const client = PostgresClient.fromUrl(config.DATABASE_URL, {
    // One connection, and a generous statement timeout. A migration that adds
    // an index to a large table legitimately takes minutes, and the service's
    // 30-second statement timeout would abort it halfway.
    max: 1,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: 0,
  });

  // WHICH database, said out loud before anything is applied.
  //
  // Migrating the wrong one is not a loud failure: if something else answers
  // the port with a similar schema, the run succeeds, touches records nobody
  // meant to touch, and reports no error. Parsed rather than printed raw,
  // because a DATABASE_URL carries a password and this goes into CI logs.
  const target = new URL(config.DATABASE_URL);
  process.stdout.write(
    `migrating ${target.hostname}:${target.port || '5432'}${target.pathname}\n`
    + `  platform: ${platformMigrations.length} on disk   `
    + `tenant: ${tenantMigrations.length} on disk\n`,
  );

  try {
    // ── The registry itself, in `public` ───────────────────────────────────
    const platform = platformScoped(client);
    const platformResult = await migrate(platform, platformMigrations, (migration) => {
      process.stdout.write(`  platform  applied ${migration.version} ${migration.name}\n`);
    },
    // Not `schema_migrations`: before adoption, `public` still holds the
    // TENANT ledger under that name, with its own version 1 and a different
    // checksum. Sharing the name made this refuse to run at all.
    PLATFORM_LEDGER);
    process.stdout.write(
      platformResult.applied === 0
        ? `  platform  already current at ${platformMigrations.length}\n`
        : `  platform  applied ${platformResult.applied}\n`,
    );

    // ── Every municipality, each in its own schema ─────────────────────────
    const tenants = await new TenantRegistry(client).all();
    if (tenants.length === 0) {
      process.stdout.write('  no tenants registered yet; nothing further to migrate\n');
      return 0;
    }

    let failed = 0;
    for (const tenant of tenants) {
      // 'failed' is a tenant whose provisioning rolled back. Its schema may be
      // half-built or absent, and migrating it would either error or, worse,
      // quietly finish building something nobody successfully provisioned.
      if (tenant.status === 'failed') {
        process.stdout.write(`  ${tenant.slug}  skipped (status: failed)\n`);
        continue;
      }
      try {
        const result = await migrate(
          pinnedToSchema(client, tenant.schema),
          tenantMigrations,
          (migration) => {
            process.stdout.write(`  ${tenant.slug}  applied ${migration.version} ${migration.name}\n`);
          },
        );
        process.stdout.write(
          result.applied === 0
            ? `  ${tenant.slug}  already current at ${tenantMigrations.length}\n`
            : `  ${tenant.slug}  applied ${result.applied}\n`,
        );
        const places = await backfillLguPlaces(pinnedToSchema(client, tenant.schema));
        process.stdout.write(`  ${tenant.slug}  ${describeLguPlaceBackfill(places)}\n`);
      } catch (error) {
        // Named and counted, not rethrown. One tenant with a broken schema must
        // not leave every other tenant un-migrated behind it, because the deploy
        // that follows is about to roll out code expecting the new shape for all
        // of them. The run still exits non-zero.
        failed += 1;
        process.stderr.write(
          `  ${tenant.slug}  FAILED: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }

    if (failed > 0) {
      process.stderr.write(`\n${failed} tenant(s) failed to migrate\n`);
      return 1;
    }
    process.stdout.write(`\n${tenants.length} tenant(s) current\n`);
    return 0;
  } finally {
    await client.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
