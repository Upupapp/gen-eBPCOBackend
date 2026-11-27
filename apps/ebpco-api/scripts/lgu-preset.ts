import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { FileSlot, LguSettingsService } from '../src/modules/lgu-settings/application/lgu-settings.service';
import { isFormKey } from '../src/modules/lgu-settings/domain/settings';

/**
 * An LGU preset (docs/LGU-SETTINGS.md, "Setting up an LGU"): a folder holding
 * `preset.json` -- `{ settings, files }` -- and the files it names (`files`
 * may be left out: a preset with settings only, like lgu-presets/sample). Loaded
 * through the same service as `PUT /staff/settings/lgu` and the file routes,
 * so a preset is refused for exactly what the Settings page would refuse.
 *
 * Used by `npm run seed:lgu` and by the dev servers.
 */

/** The sample LGU (San Jose, Batangas) for development and tests; real presets live outside the repo. */
export const SAMPLE_PRESET = resolve(__dirname, '../lgu-presets/sample');

interface PresetFile {
  readonly settings: unknown;
  readonly files?: {
    readonly seal?: string;
    readonly photo?: string;
    readonly forms?: Readonly<Record<string, string>>;
  };
}

export interface AppliedPreset {
  readonly applied: boolean;
  readonly reason?: string;
  readonly files: readonly string[];
}

export function readPreset(presetDir: string): PresetFile {
  const path = join(presetDir, 'preset.json');
  if (!existsSync(path)) throw new Error(`${path} does not exist: a preset is a folder holding preset.json`);
  const preset = JSON.parse(readFileSync(path, 'utf8')) as PresetFile;
  if (typeof preset !== 'object' || preset === null || preset.settings === undefined) {
    throw new Error(`${path} has no "settings"`);
  }
  return preset;
}

/**
 * Writes a preset's settings, then its files. Refuses settings that already
 * exist unless `replace` (an administrator's changes are not overwritten by
 * accident). Every file named must exist before anything is written.
 */
export async function applyPreset(
  service: LguSettingsService,
  presetDir: string,
  options: { readonly replace: boolean; readonly withFiles?: boolean },
): Promise<AppliedPreset> {
  const preset = readPreset(presetDir);
  const current = await service.current();
  if (current.configured && !options.replace) {
    return {
      applied: false, files: [],
      reason: `the LGU is already set up (${current.lgu?.officialName ?? 'unknown'}); pass --replace to overwrite it`,
    };
  }

  const files: [FileSlot, string][] = [];
  if (options.withFiles !== false) {
    if (preset.files?.seal !== undefined) files.push(['seal', preset.files.seal]);
    if (preset.files?.photo !== undefined) files.push(['photo', preset.files.photo]);
    for (const [key, path] of Object.entries(preset.files?.forms ?? {})) {
      if (!isFormKey(key)) throw new Error(`"${key}" is not one of the forms an LGU uploads`);
      files.push([`form:${key}`, path]);
    }
    for (const [, path] of files) {
      if (!existsSync(join(presetDir, path))) throw new Error(`${join(presetDir, path)} does not exist`);
    }
  }

  // Validated in full before anything is written: a refusal names every field.
  service.validate(preset.settings);
  await service.replace(preset.settings, null);

  const stored: string[] = [];
  for (const [slot, path] of files) {
    const outcome = await service.putFile(slot, readFileSync(join(presetDir, path)), basename(path), null);
    if (!outcome.ok) throw new Error(`${path}: ${outcome.detail}`);
    stored.push(slot);
  }
  return { applied: true, files: stored };
}
