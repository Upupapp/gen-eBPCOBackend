import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';

import { FieldError, ProblemException, ProblemType } from '../../../common/problem/problem';
import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { inspect } from '../../documents/domain/content-inspection';
import { LocalSignatureScanner, MalwareScanner } from '../../documents/domain/malware-scanner';
import { scrub } from '../../documents/domain/metadata-scrubber';
import { ObjectStore, newObjectKey, sha256 } from '../../documents/domain/object-store';
import { NationalList, nationalList } from '../../places/national-list';
import { canonicalName, foldName } from '../domain/address';
import {
  ConfiguredLgu, EmailBrand, LguSettings, UNCONFIGURED, emailBrandOf, identify, isConfigured,
} from '../domain/lgu';
import { EditableSettings, FormKey, settingsBody, settingsProblems } from '../domain/settings';

/**
 * The LGU's settings: read by nearly everything, written by an administrator
 * (docs/LGU-SETTINGS.md).
 *
 * ── Reading ─────────────────────────────────────────────────────────────
 *
 * Kept for a few seconds per database client, and SHARED by every instance
 * of this service on that client: most services construct their own (the
 * same way they construct an AuditService), and a write through one instance
 * has to be seen by all of them at once, not when each one's copy lapses.
 * Keyed by the client object, so two test databases in one process never see
 * each other's settings.
 *
 * Inside a transaction, pass it (`current(tx)`). PGlite is a single
 * connection: a read through the outer client while a transaction is open on
 * it waits forever (fee-config.service.ts says the same at more length).
 *
 * ── Writing ─────────────────────────────────────────────────────────────
 *
 * One row (migration 078), replaced whole by PUT, and one row per file. A new
 * database has no settings row: the LGU is "not configured", every group
 * reads its default, and anything that needs an address is refused with 409
 * until an administrator sets the LGU.
 */

export const LGU_NOT_CONFIGURED = '/problems/lgu-not-configured';

/** How long one read serves. Short: an administrator's change shows within this on every other container. */
const KEEP_MS = 5_000;

const cache = new WeakMap<SqlClient, { readonly until: number; readonly value: Promise<LguSettings> }>();

/** Drops what is kept for `db`, so the next read goes to the table. */
export function forgetLguSettings(db: SqlClient): void {
  cache.delete(db);
}

export type FileSlot = 'seal' | 'photo' | `form:${FormKey}`;

export interface StoredFile {
  readonly contentType: string;
  readonly sha256: string;
}

export interface LguFiles {
  readonly seal: StoredFile | null;
  readonly photo: StoredFile | null;
  readonly forms: Readonly<Record<string, StoredFile>>;
}

/** The settings in force, with the files beside them. */
export interface LguSettingsWithFiles extends LguSettings {
  readonly files: LguFiles;
  /** Who last saved the settings, by name, for the administrator's screen. */
  readonly updatedByName: string | null;
}

/** Decoded-byte limits (docs/LGU-SETTINGS.md). */
export const FILE_LIMITS = { seal: 1 * 1024 * 1024, photo: 4 * 1024 * 1024, form: 10 * 1024 * 1024 } as const;

export type FileOutcome =
  | { readonly ok: true; readonly contentType: string; readonly sha256: string }
  | { readonly ok: false; readonly reason: 'invalid' | 'infected'; readonly detail: string };

/** The 409 every address-carrying write answers before an LGU is set. */
export function lguNotConfigured(): ProblemException {
  return new ProblemException(
    LGU_NOT_CONFIGURED, 'The LGU is not set up yet', HttpStatus.CONFLICT,
    'An administrator has not yet chosen the city or municipality this system serves, so no address can be '
      + 'checked. Ask an administrator to set it under Settings.',
  );
}

interface SettingsRow {
  psgc_code: string;
  system_name: string;
  tagline: string;
  short_code: string;
  colours: EditableSettings['colours'];
  contact: EditableSettings['contact'];
  offices: EditableSettings['offices'];
  signatories: EditableSettings['signatories'];
  number_formats: EditableSettings['numberFormats'];
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
}

export class LguSettingsService {
  private readonly places: NationalList;
  private readonly audit: AuditService;
  private readonly store: ObjectStore | null;
  private readonly scanner: MalwareScanner;

  constructor(
    private readonly db: SqlClient,
    options: {
      readonly store?: ObjectStore;
      readonly scanner?: MalwareScanner;
      readonly places?: NationalList;
      readonly audit?: AuditService;
      readonly clock?: () => Date;
    } = {},
  ) {
    this.places = options.places ?? nationalList();
    this.audit = options.audit ?? new AuditService(db, options.clock);
    this.store = options.store ?? null;
    this.scanner = options.scanner ?? new LocalSignatureScanner();
  }

  // ── Reading ────────────────────────────────────────────────────────────

  /** The settings in force. `via`: the open transaction, when there is one. */
  current(via?: SqlClient): Promise<LguSettingsWithFiles> {
    const kept = cache.get(this.db);
    if (kept !== undefined && kept.until > Date.now()) return kept.value as Promise<LguSettingsWithFiles>;
    const value = this.read(via ?? this.db);
    const entry = { until: Date.now() + KEEP_MS, value };
    cache.set(this.db, entry);
    value.catch(() => {
      if (cache.get(this.db) === entry) cache.delete(this.db);
    });
    return value;
  }

  /** The configured LGU, or the 409 that says there is none yet. */
  async configured(via?: SqlClient): Promise<ConfiguredLgu & LguSettingsWithFiles> {
    const settings = await this.current(via);
    if (!isConfigured(settings)) throw lguNotConfigured();
    return settings;
  }

  /** What the account and notice emails carry. */
  async emailBrand(): Promise<EmailBrand> {
    return emailBrandOf(await this.current());
  }

  get nationalList(): NationalList {
    return this.places;
  }

  /**
   * An address checked against the configured LGU, in its canonical spelling.
   *
   * The barangay must be one of the LGU's (case and spacing aside, stored as
   * the PSGC spells it); the city and the province must be the LGU's own.
   * Each field is optional, as it is on the forms that send it: absent stays
   * absent, null stays null. Refused with field pointers (`pointerPrefix` +
   * field name), or with 409 when there is an address to check and no LGU to
   * check it against.
   */
  async checkAddress<T extends { barangay?: string | null | undefined; city?: string | null | undefined; province?: string | null | undefined }>(
    address: T, pointerPrefix = '', via?: SqlClient,
  ): Promise<T> {
    const given = (['barangay', 'city', 'province'] as const).filter((field) => typeof address[field] === 'string');
    if (given.length === 0) return address;
    const settings = await this.configured(via);
    const lgu = settings.lgu;
    const problems: FieldError[] = [];
    const out: Record<string, unknown> = { ...address };
    if (typeof address.barangay === 'string') {
      const barangay = canonicalName(settings.barangays, address.barangay);
      if (barangay === null) {
        problems.push({
          pointer: `${pointerPrefix}/barangay`,
          message: `"${address.barangay.trim()}" is not a barangay of ${lgu.name}`,
        });
      } else out['barangay'] = barangay;
    }
    if (typeof address.city === 'string') {
      if (foldName(address.city) !== foldName(lgu.name)) {
        problems.push({ pointer: `${pointerPrefix}/city`, message: `must be ${lgu.name}` });
      } else out['city'] = lgu.name;
    }
    // Two cities lie in no province (Cotabato City, Isabela City): nothing to compare against.
    if (typeof address.province === 'string' && lgu.province.name !== '') {
      if (foldName(address.province) !== foldName(lgu.province.name)) {
        problems.push({ pointer: `${pointerPrefix}/province`, message: `must be ${lgu.province.name}` });
      } else out['province'] = lgu.province.name;
    }
    if (problems.length > 0) throw ProblemException.validation(problems);
    return out as T;
  }

  /**
   * A business's address: only its barangay is the configured LGU's to check
   * (its city and province have always been the owner's own words), so only
   * the barangay is checked and put in its canonical spelling.
   */
  async withBarangay<T extends { barangay: string }>(value: T, pointerPrefix = ''): Promise<T> {
    const checked = await this.checkAddress({ barangay: value.barangay }, pointerPrefix);
    return { ...value, barangay: checked.barangay };
  }

  private async read(db: SqlClient): Promise<LguSettingsWithFiles> {
    const found = await db.query<SettingsRow>(
      `select s.psgc_code, s.system_name, s.tagline, s.short_code, s.colours, s.contact, s.offices,
              s.signatories, s.number_formats, s.updated_at, s.updated_by,
              coalesce(nullif(trim(a.full_name), ''), a.email) as updated_by_name
         from lgu_settings s left join accounts a on a.id = s.updated_by
        where s.id = 1`,
    );
    const files = await db.query<{ slot: string; content_type: string; sha256: string }>(
      'select slot, content_type, sha256 from lgu_files order by slot',
    );
    const stored = (slot: string): StoredFile | null => {
      const row = files.rows.find((file) => file.slot === slot);
      return row === undefined ? null : { contentType: row.content_type, sha256: row.sha256 };
    };
    const forms: Record<string, StoredFile> = {};
    for (const row of files.rows) {
      if (row.slot.startsWith('form:')) forms[row.slot.slice(5)] = { contentType: row.content_type, sha256: row.sha256 };
    }
    const lguFiles: LguFiles = { seal: stored('seal'), photo: stored('photo'), forms };

    const row = found.rows[0];
    if (row === undefined) return { ...UNCONFIGURED, files: lguFiles, updatedByName: null };
    const lgu = identify(row.psgc_code, this.places);
    return {
      configured: lgu !== null,
      lgu,
      barangays: lgu === null ? [] : this.places.barangays(lgu.psgcCode).map((barangay) => barangay.name),
      systemName: row.system_name,
      tagline: row.tagline,
      shortCode: row.short_code,
      colours: row.colours,
      contact: row.contact,
      offices: row.offices,
      signatories: row.signatories,
      numberFormats: row.number_formats,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      updatedByName: row.updated_by_name,
      files: lguFiles,
    };
  }

  // ── Writing the settings ───────────────────────────────────────────────

  /**
   * Checks a `PUT /staff/settings/lgu` body without saving it: the parsed
   * settings, or every refusal with a pointer to its field. Refusals are 422,
   * shape and meaning alike, so a form shows them all the same way.
   */
  validate(body: unknown): EditableSettings {
    const parsed = settingsBody.safeParse(body);
    if (!parsed.success) {
      throw refused(parsed.error.issues.map((issue) => ({
        pointer: `/${issue.path.join('/')}`, message: issue.message,
      })));
    }
    const settings = parsed.data as EditableSettings;
    const problems = settingsProblems(settings, this.places);
    if (problems.length > 0) throw refused(problems);
    return settings;
  }

  /** Replaces every editable field at once, audited, and answers with the settings now in force. */
  async replace(body: unknown, actorAccountId: string | null): Promise<LguSettingsWithFiles> {
    const settings = this.validate(body);
    await this.db.transaction(async (tx) => {
      const before = await tx.query<Record<string, unknown>>(
        `select psgc_code, system_name, tagline, short_code, colours, contact, offices, signatories, number_formats
           from lgu_settings where id = 1 for update`,
      );
      await writeSettingsRow(tx, settings, actorAccountId);
      await this.audit.append({
        action: before.rows[0] === undefined ? 'lgu-settings.configured' : 'lgu-settings.changed',
        subjectType: 'lgu-settings',
        subjectId: null,
        outcome: 'allowed',
        actorAccountId,
        actorRole: actorAccountId === null ? 'system' : 'staff',
        beforeState: before.rows[0] ?? null,
        afterState: settings,
      }, tx);
    });
    // After the commit, through the outer client (see the class comment).
    forgetLguSettings(this.db);
    return this.current();
  }

  // ── The files ──────────────────────────────────────────────────────────

  /** Stores the seal, the photo or one form, replacing what was there. */
  async putFile(slot: FileSlot, bytes: Buffer, fileName: string, actorAccountId: string | null): Promise<FileOutcome> {
    const store = this.requireStore();
    const isForm = slot.startsWith('form:');
    const limit = isForm ? FILE_LIMITS.form : FILE_LIMITS[slot as 'seal' | 'photo'];
    const inspection = inspect(bytes, fileName, limit);
    if (!inspection.ok) return { ok: false, reason: 'invalid', detail: inspection.failure.detail };
    const format = inspection.inspection.format;
    if (isForm && format !== 'application/pdf') {
      return { ok: false, reason: 'invalid', detail: 'A form must be a PDF.' };
    }
    if (!isForm && format === 'application/pdf') {
      return { ok: false, reason: 'invalid', detail: `The ${slot} must be a PNG or JPEG image, not a PDF.` };
    }

    // Scrubbed before it is scanned and stored, as every upload is: what is
    // kept, and what its checksum describes, is the image without its EXIF.
    const scrubbed = scrub(bytes, format).bytes;
    const verdict = await this.scanner.scan(scrubbed);
    if (verdict.verdict === 'infected') {
      return { ok: false, reason: 'infected', detail: 'This file was rejected because it failed a malware check.' };
    }

    const digest = sha256(scrubbed);
    const key = newObjectKey();
    await store.put(key, scrubbed, format);
    const previous = await this.db.transaction(async (tx) => {
      const old = await tx.query<{ object_key: string }>(
        'select object_key from lgu_files where slot = $1 for update', [slot],
      );
      await tx.query(
        `insert into lgu_files (slot, object_key, content_type, byte_size, sha256, updated_at, updated_by)
         values ($1,$2,$3,$4,$5, now(), $6)
         on conflict (slot) do update
           set object_key = excluded.object_key, content_type = excluded.content_type,
               byte_size = excluded.byte_size, sha256 = excluded.sha256,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [slot, key, format, scrubbed.length, digest, actorAccountId],
      );
      await this.audit.append({
        action: 'lgu-settings.file-changed',
        subjectType: 'lgu-settings',
        subjectId: null,
        outcome: 'allowed',
        actorAccountId,
        actorRole: actorAccountId === null ? 'system' : 'staff',
        afterState: { slot, contentType: format, sha256: digest, bytes: scrubbed.length },
      }, tx);
      return old.rows[0]?.object_key ?? null;
    });
    forgetLguSettings(this.db);
    // Best effort, as for a profile photo: the new file is already in force.
    if (previous !== null) await store.delete(previous).catch(() => undefined);
    return { ok: true, contentType: format, sha256: digest };
  }

  /** Removes the seal, the photo or one form. Removing what is not there is not an error. */
  async removeFile(slot: FileSlot, actorAccountId: string | null): Promise<void> {
    const removed = await this.db.transaction(async (tx) => {
      const old = await tx.query<{ object_key: string }>(
        'delete from lgu_files where slot = $1 returning object_key', [slot],
      );
      const key = old.rows[0]?.object_key ?? null;
      if (key !== null) {
        await this.audit.append({
          action: 'lgu-settings.file-removed',
          subjectType: 'lgu-settings',
          subjectId: null,
          outcome: 'allowed',
          actorAccountId,
          actorRole: actorAccountId === null ? 'system' : 'staff',
          beforeState: { slot },
        }, tx);
      }
      return key;
    });
    forgetLguSettings(this.db);
    if (removed !== null && this.store !== null) await this.store.delete(removed).catch(() => undefined);
  }

  /** A file's bytes, for the public routes. Null when none is set, or the store has lost it. */
  async fileBytes(slot: FileSlot): Promise<{ contentType: string; sha256: string; bytes: Buffer } | null> {
    const found = await this.db.query<{ object_key: string; content_type: string; sha256: string }>(
      'select object_key, content_type, sha256 from lgu_files where slot = $1', [slot],
    );
    const row = found.rows[0];
    if (row === undefined || this.store === null) return null;
    const bytes = await this.store.get(row.object_key);
    return bytes === null ? null : { contentType: row.content_type, sha256: row.sha256, bytes };
  }

  private requireStore(): ObjectStore {
    if (this.store === null) throw new Error('LguSettingsService was constructed without an object store');
    return this.store;
  }
}

function refused(errors: readonly FieldError[]): ProblemException {
  return new ProblemException(
    ProblemType.validationFailed, 'The settings were not saved', HttpStatus.UNPROCESSABLE_ENTITY,
    errors.map((error) => `${error.pointer}: ${error.message}`).join(' '), errors,
  );
}

/**
 * Writes the one settings row, already validated. Used by `replace` and by
 * the test helper that seeds a preset without an audit entry.
 */
export async function writeSettingsRow(
  db: SqlClient, settings: EditableSettings, actorAccountId: string | null,
): Promise<void> {
  await db.query(
    `insert into lgu_settings (id, psgc_code, system_name, tagline, short_code, colours, contact, offices,
                               signatories, number_formats, updated_at, updated_by)
     values (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10)
     on conflict (id) do update
       set psgc_code = excluded.psgc_code, system_name = excluded.system_name, tagline = excluded.tagline,
           short_code = excluded.short_code, colours = excluded.colours, contact = excluded.contact,
           offices = excluded.offices, signatories = excluded.signatories,
           number_formats = excluded.number_formats, updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
    [settings.psgcCode, settings.systemName, settings.tagline, settings.shortCode,
     JSON.stringify(settings.colours), JSON.stringify(settings.contact), JSON.stringify(settings.offices),
     JSON.stringify(settings.signatories), JSON.stringify(settings.numberFormats), actorAccountId],
  );
  forgetLguSettings(db);
}

/** The settings a parsed body holds, for a caller that already has the data (the seed). */
export type SettingsBody = z.input<typeof settingsBody>;
