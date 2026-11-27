import { LguSettingsWithFiles, StoredFile } from '../application/lgu-settings.service';
import { FORM_KEYS } from '../domain/settings';

/**
 * `GET /lgu` and `GET /staff/settings/lgu`, as docs/LGU-SETTINGS.md shapes
 * them. A file is a URL whose `v` is the first characters of its SHA-256, so a
 * client may keep it forever: a new file is a new URL.
 */

const version = (file: StoredFile): string => file.sha256.slice(0, 16);

const fileUrl = (path: string, file: StoredFile | null): { url: string } | null =>
  file === null ? null : { url: `${path}?v=${version(file)}` };

export function publicLguView(settings: LguSettingsWithFiles): Record<string, unknown> {
  const forms: Record<string, { url: string }> = {};
  for (const key of FORM_KEYS) {
    const file = settings.files.forms[key];
    if (file !== undefined) forms[key] = { url: `/lgu/forms/${encodeURIComponent(key)}?v=${version(file)}` };
  }
  return {
    configured: settings.configured,
    systemName: settings.systemName,
    tagline: settings.tagline,
    shortCode: settings.shortCode,
    lgu: settings.lgu,
    colours: settings.colours,
    seal: fileUrl('/lgu/seal', settings.files.seal),
    photo: fileUrl('/lgu/photo', settings.files.photo),
    contact: settings.contact,
    offices: settings.offices,
    signatories: settings.signatories,
    numberFormats: settings.numberFormats,
    forms,
  };
}

export function staffLguView(settings: LguSettingsWithFiles): Record<string, unknown> {
  return {
    ...publicLguView(settings),
    updatedAt: settings.updatedAt?.toISOString() ?? null,
    updatedBy: settings.updatedByName,
  };
}

/** Whether a request's `v` names the file being served, so the answer may be kept for good. */
export function isCurrentVersion(file: StoredFile, v: string | undefined): boolean {
  return v === version(file);
}
