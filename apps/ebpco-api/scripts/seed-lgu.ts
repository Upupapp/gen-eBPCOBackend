import { resolve } from 'node:path';

import { loadConfig } from '../src/config/app-config';
import { ProblemException } from '../src/common/problem/problem';
import { PostgresClient } from '../src/persistence/postgres-client';
import { AuditService } from '../src/modules/compliance/application/audit.service';
import { malwareScannerFor, objectStoreFor } from '../src/modules/documents/documents.module';
import { LguSettingsService } from '../src/modules/lgu-settings/application/lgu-settings.service';
import { applyPreset } from './lgu-preset';

/**
 * Sets up the LGU this deployment serves from a prepared preset
 * (docs/LGU-SETTINGS.md):
 *
 *   npm run seed:lgu -- <presetDir> [--replace]
 *
 * <presetDir> is a real LGU's preset, kept outside this repository (e.g.
 * /presets/<lgu> mounted into the migrate container), or lgu-presets/sample
 * for development.
 *
 * Settings, seal, photo and forms in one step, through the same service the
 * Settings page uses, against the database and object store the service's own
 * configuration names (DATABASE_URL, OBJECT_STORE_*). Refuses to overwrite
 * settings that already exist unless --replace is given. Audited like an
 * administrator's change, with no account against it.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const replace = args.includes('--replace');
  const dirs = args.filter((arg) => !arg.startsWith('--'));
  if (dirs.length !== 1) {
    process.stderr.write('usage: npm run seed:lgu -- <presetDir> [--replace]\n');
    return 64;
  }
  const presetDir = resolve(process.cwd(), dirs[0]!);

  const config = loadConfig(process.env);
  const db = PostgresClient.fromUrl(config.DATABASE_URL, {
    max: 1,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  try {
    const service = new LguSettingsService(db, {
      store: objectStoreFor(config),
      scanner: malwareScannerFor(config),
      audit: new AuditService(db),
    });
    const outcome = await applyPreset(service, presetDir, { replace });
    if (!outcome.applied) {
      process.stderr.write(`Nothing changed: ${outcome.reason ?? 'refused'}.\n`);
      return 1;
    }
    const settings = await service.current();
    process.stdout.write(`The LGU is now ${settings.lgu?.officialName ?? '?'}, ${settings.lgu?.province.name ?? '?'} `
      + `(${settings.barangays.length} barangays).\n`);
    process.stdout.write(`Files stored: ${outcome.files.length === 0 ? 'none' : outcome.files.join(', ')}.\n`);
    return 0;
  } catch (error: unknown) {
    if (error instanceof ProblemException) {
      process.stderr.write(`The preset was refused: ${error.detail ?? error.title}\n`);
      return 1;
    }
    throw error;
  } finally {
    await db.close();
  }
}

main().then((code) => process.exit(code), (error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
