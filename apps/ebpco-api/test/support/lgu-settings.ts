import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SqlClient } from '../../src/persistence/sql-client';
import { LguSettingsService, writeSettingsRow } from '../../src/modules/lgu-settings/application/lgu-settings.service';

/**
 * The LGU the tests are written for, set up the way a deployment sets
 * it up: the sample preset's settings (lgu-presets/sample/preset.json, the
 * Municipality of San Jose, Batangas), validated by the same rules as
 * `PUT /staff/settings/lgu`.
 *
 * For a test whose database must hold an address. Since the LGU became a
 * setting (migration 078), a freshly migrated database has none, and every
 * write that carries an address is refused with 409 until one is set. No
 * files and no audit entry: a test counting audit rows sees only its own.
 */

export const SAMPLE_PRESET = join(__dirname, '../../lgu-presets/sample');

export function presetSettings(presetDir: string = SAMPLE_PRESET): Record<string, unknown> {
  const preset = JSON.parse(readFileSync(join(presetDir, 'preset.json'), 'utf8')) as { settings: Record<string, unknown> };
  return preset.settings;
}

/** Writes the preset's settings row, with any group replaced by `overrides`. */
export async function seedLguSettings(
  db: SqlClient, overrides: Record<string, unknown> = {}, presetDir: string = SAMPLE_PRESET,
): Promise<void> {
  const settings = new LguSettingsService(db).validate({ ...presetSettings(presetDir), ...overrides });
  await writeSettingsRow(db, settings, null);
}
