import { randomUUID } from 'node:crypto';
import { identifierKey } from '../../../common/standards/identifier';
import { manilaToday } from '../../../common/standards/manila-date';
import { barangayOfLocation, siteLocation, sitePlacesOf } from '../../businesses/site-address';

import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { unusablePasswordHash } from '../../identity/application/staff-directory.service';
import { PERMIT_NUMBER_PREFIXES, permitOwnerOf } from '../../permits/application/permit.service';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { ConfiguredLgu } from '../../lgu-settings/domain/lgu';
import { numberReader } from '../../lgu-settings/domain/number-format';
import { Caller } from '../domain/application';
import { middleCompatible, nameKey } from '../domain/name-key';
import {
  BusinessRow, CheckedBusiness, CheckedPermit, ImportKind, PermitRow, RegisterPlace, RowPerson,
  checkBusinessRow, checkPermitRow, nameAsWritten,
} from '../domain/record-rows';

/**
 * Records before eBPCO (migration 069): the permits the LGU issued
 * and the businesses it registered before eBPCO, imported from its registers.
 *
 * The officer's browser reads the file and sends its rows; this service checks
 * them (a dry run that writes nothing), then imports them in batches into an
 * import that keeps one answer per row, so a batch sent twice gets the same
 * answers and never a second record. Every record names the person the
 * register names -- a record holder, never a citizen's account: an officer
 * links holder and citizen later (RecordHolderService), never this service.
 *
 * An imported permit is history: created Completed, dated the day it was
 * issued, under a PRE-… reference with the register's own permit number on its
 * generated_permits row. It never enters a queue, a deadline or a KPI.
 */

export type RowOutcome = 'imported' | 'skipped' | 'error';

export interface RowAnswer {
  readonly rowNumber: number;
  readonly outcome: RowOutcome | 'ready';
  readonly message: string | null;
  /** Who the record would belong to, or does: a new holder, one already on file, or a citizen already linked. */
  readonly holder?: { readonly kind: 'new' | 'existing' | 'linked'; readonly name: string };
  readonly applicationId?: string | null;
  readonly businessId?: string | null;
}

export type RecordImportRefusal =
  | { readonly ok: false; readonly reason: 'not-found'; readonly detail: string }
  | { readonly ok: false; readonly reason: 'finished' | 'undone' | 'in-use' | 'wrong-kind'; readonly detail: string };

export const IMPORT_BATCH_LIMIT = 250;
export const CHECK_BATCH_LIMIT = 500;

const HOLDER_EMAIL_DOMAIN = 'records.ebpco.invalid';
const HOLDER_DISABLED_REASON = 'Named in a register imported from before eBPCO; this record has no sign-in.';

/** Midnight in the Philippines on a register's date, so a permit issued on the 3rd reads the 3rd everywhere. */
const manilaMidnight = (date: string): string => `${date}T00:00:00+08:00`;

interface HolderMatch { readonly holderId: string; readonly ownerId: string; readonly kind: 'existing' | 'linked' }

/**
 * The register's LGU: every record is in the configured city or municipality,
 * so an import waits (409) until an administrator has set one.
 */
const placeOf = (lgu: ConfiguredLgu): RegisterPlace => ({ name: lgu.lgu.name, barangays: lgu.barangays });

export class RecordImportService {
  private readonly audit: AuditService;
  private readonly lgu: LguSettingsService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lgu = new LguSettingsService(db, { audit: this.audit, clock });
  }

  private today(): string {
    // The Philippine date, not UTC's: a permit issued this morning is not "in the future".
    return manilaToday(this.clock);
  }

  private async activePermitTypes(tx: SqlClient): Promise<string[]> {
    const { rows } = await tx.query<{ permit_type: string }>(
      'select permit_type from permit_types where retired_at is null order by permit_type',
    );
    return rows.map((r) => r.permit_type);
  }

  // ── Check: a dry run ───────────────────────────────────────────────────────

  /** What importing these rows would do, row by row. Writes nothing. */
  async check(kind: 'permits', rows: readonly PermitRow[]): Promise<RowAnswer[]>;
  async check(kind: 'businesses', rows: readonly BusinessRow[]): Promise<RowAnswer[]>;
  async check(kind: ImportKind, rows: readonly (PermitRow | BusinessRow)[]): Promise<RowAnswer[]> {
    const place = placeOf(await this.lgu.configured());
    const today = this.today();
    const types = kind === 'permits' ? await this.activePermitTypes(this.db) : [];
    const seen = new Map<string, number>();
    const answers: RowAnswer[] = [];
    for (const row of rows) {
      const checked = kind === 'permits'
        ? checkPermitRow(row as PermitRow, types, today, place)
        : checkBusinessRow(row as BusinessRow, today, place);
      if (!checked.ok) {
        answers.push({ rowNumber: row.rowNumber, outcome: 'error', message: checked.message });
        continue;
      }
      const key = kind === 'permits'
        ? (checked.value as CheckedPermit).permitNumber.toLowerCase()
        : (checked.value as CheckedBusiness).registrationNumber.toLowerCase();
      const earlier = seen.get(key);
      if (earlier !== undefined) {
        answers.push({
          rowNumber: row.rowNumber, outcome: 'error',
          message: `Row ${earlier} of this file has the same ${kind === 'permits' ? 'permit number' : 'registration number'}.`,
        });
        continue;
      }
      seen.set(key, row.rowNumber);
      const already = kind === 'permits'
        ? await this.permitOnFile(this.db, (checked.value as CheckedPermit).permitNumber, null)
        : await this.businessOnFile(this.db, (checked.value as CheckedBusiness).registrationNumber, null);
      if (already !== null) {
        answers.push({ rowNumber: row.rowNumber, outcome: already.outcome, message: already.message });
        continue;
      }
      const person = checked.value.person;
      const holder = await this.findHolder(this.db, person);
      answers.push({
        rowNumber: row.rowNumber, outcome: 'ready', message: null,
        holder: { kind: holder === null ? 'new' : holder.kind, name: nameAsWritten(person) },
      });
    }
    return answers;
  }

  // ── Import ─────────────────────────────────────────────────────────────────

  async start(options: {
    officer: Caller; kind: ImportKind; fileName: string; fileSha256: string | null;
    columns: Record<string, unknown>; rowCount: number;
  }): Promise<{ id: string; ref: string }> {
    await this.lgu.configured();
    return this.db.transaction(async (tx) => {
      const year = this.today().slice(0, 4);
      const { rows } = await tx.query<{ id: string; ref: string }>(
        `insert into record_imports (ref, kind, file_name, file_sha256, columns, row_count, created_by, created_at)
         values ('IMP-' || $1 || '-' || lpad(nextval('record_import_ref_seq')::text, 4, '0'), $2, $3, $4, $5, $6, $7, $8)
         returning id, ref`,
        [year, options.kind, options.fileName, options.fileSha256, JSON.stringify(options.columns),
         options.rowCount, options.officer.accountId, this.clock()],
      );
      const created = rows[0]!;
      await this.audit.append({
        action: 'records.import-started', subjectType: 'record-import', subjectId: created.id,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { ref: created.ref, kind: options.kind, fileName: options.fileName, rowCount: options.rowCount },
      }, tx);
      return created;
    });
  }

  /**
   * Imports one batch. A row already answered in this import gets its stored
   * answer back untouched, so a batch re-sent after a dropped connection is
   * harmless.
   */
  async importRows(options: {
    importId: string; officer: Caller; rows: readonly (PermitRow | BusinessRow)[];
  }): Promise<{ ok: true; answers: RowAnswer[] } | RecordImportRefusal> {
    // Read before the transaction opens (PGlite is one connection).
    const lgu = await this.lgu.configured();
    return this.db.transaction(async (tx) => {
      const found = await tx.query<{ kind: ImportKind; finished_at: Date | null; undone_at: Date | null; ref: string }>(
        'select kind, finished_at, undone_at, ref from record_imports where id = $1 for update', [options.importId],
      );
      const record = found.rows[0];
      if (record === undefined) return { ok: false, reason: 'not-found', detail: 'No such import.' };
      if (record.undone_at !== null) return { ok: false, reason: 'undone', detail: `${record.ref} was undone.` };
      if (record.finished_at !== null) {
        return { ok: false, reason: 'finished', detail: `${record.ref} is finished; start a new import for more rows.` };
      }

      const today = this.today();
      const types = record.kind === 'permits' ? await this.activePermitTypes(tx) : [];
      const answers: RowAnswer[] = [];
      for (const row of options.rows) {
        const stored = await tx.query<{
          outcome: RowOutcome; message: string | null; application_id: string | null; business_id: string | null;
        }>(
          'select outcome, message, application_id, business_id from record_import_rows where import_id = $1 and row_number = $2',
          [options.importId, row.rowNumber],
        );
        if (stored.rows[0] !== undefined) {
          const s = stored.rows[0];
          answers.push({
            rowNumber: row.rowNumber, outcome: s.outcome, message: s.message,
            applicationId: s.application_id, businessId: s.business_id,
          });
          continue;
        }
        // One savepoint per row: a row the database refuses for a reason the
        // checks did not foresee becomes that row's error, not the batch's.
        await tx.query('savepoint import_row');
        let answer: RowAnswer;
        try {
          answer = record.kind === 'permits'
            ? await this.importPermit(tx, options.importId, options.officer, row as PermitRow, types, today, lgu)
            : await this.importBusiness(tx, options.importId, options.officer, row as BusinessRow, today, lgu);
          await tx.query('release savepoint import_row');
        } catch (error) {
          await tx.query('rollback to savepoint import_row');
          answer = {
            rowNumber: row.rowNumber, outcome: 'error',
            message: `The database refused this row: ${(error as Error).message}`,
          };
        }
        await tx.query(
          `insert into record_import_rows (import_id, row_number, outcome, message, application_id, business_id, payload)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [options.importId, row.rowNumber, answer.outcome, answer.message,
           answer.applicationId ?? null, answer.businessId ?? null,
           JSON.stringify(answer.outcome === 'imported' ? { holder: answer.holder ?? null } : { row })],
        );
        answers.push(answer);
      }
      return { ok: true, answers };
    });
  }

  private async importPermit(
    tx: SqlClient, importId: string, officer: Caller, row: PermitRow, types: readonly string[], today: string,
    lgu: ConfiguredLgu,
  ): Promise<RowAnswer> {
    const checked = checkPermitRow(row, types, today, placeOf(lgu));
    if (!checked.ok) return { rowNumber: row.rowNumber, outcome: 'error', message: checked.message };
    const permit = checked.value;
    const already = await this.permitOnFile(tx, permit.permitNumber, importId);
    if (already !== null) return { rowNumber: row.rowNumber, outcome: already.outcome, message: already.message };

    const { holderId, ownerId, kind } = await this.holderFor(tx, permit.person, importId, officer, lgu);
    const business = permit.businessRegNo === null ? null : await tx.query<{ id: string }>(
      `select id from businesses where registration_number_key = $1 and owner_applicant_id = $2
        order by created_at limit 1`,
      [identifierKey(permit.businessRegNo), ownerId],
    );
    const businessId = business?.rows[0]?.id ?? null;

    const imported = {
      importId, row: row.rowNumber, registerRef: permit.registerRef,
      holderName: nameAsWritten(permit.person),
      businessName: permit.businessName, businessRegNo: permit.businessRegNo,
      orNumber: permit.orNumber, amountPaid: permit.amountPaid, amountPaidCentavos: permit.amountPaidCentavos,
      lotTct: permit.lotTct, relatedPermitNo: permit.relatedPermitNo, remarks: permit.remarks,
    };
    const year = permit.dateIssued.slice(0, 4);
    const inserted = await tx.query<{ id: string; reference_number: string }>(
      `insert into applications
         (reference_number, applicant_id, business_id, permit_type, application_action, location,
          lifecycle_status, submitted_at, created_by, form, import_id, source_ref, record_holder_id, site_barangay)
       values ('PRE-' || $1 || '-' || lpad(nextval('pre_ebpco_reference_seq')::text, 6, '0'),
               $2, $3, $4, 'New', $5, 'Completed', $6, $7, $8, $9, $10, $11, $12)
       returning id, reference_number`,
      [year, ownerId, businessId, permit.permitType,
       permit.location ?? siteLocation(null, permit.person.barangay, sitePlacesOf(lgu)),
       manilaMidnight(permit.dateIssued), officer.accountId, JSON.stringify({ imported }),
       importId, permit.registerRef, holderId,
       // ED-12: the site's barangay -- the register's own location when it
       // names one for sure, else the holder's barangay the location falls back to.
       permit.location === null ? permit.person.barangay : barangayOfLocation(permit.location, lgu.barangays)],
    );
    const applicationId = inserted.rows[0]!.id;
    // The owner as the register names them, kept on the permit (migration 073).
    const owner = await permitOwnerOf(tx, applicationId);
    await tx.query(
      `insert into generated_permits (application_id, permit_number, issued_date, scope, generated_by,
                                      expires_on, approving_official, owner_name, owner_address, owner_contact)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [applicationId, permit.permitNumber, manilaMidnight(permit.dateIssued), permit.scopeOfWork,
       officer.accountId, permit.validUntil, permit.issuedBy, owner.ownerName, owner.ownerAddress, owner.ownerContact],
    );
    await this.keepSeriesAhead(tx, permit.permitNumber, lgu);
    return {
      rowNumber: row.rowNumber, outcome: 'imported', message: null, applicationId,
      holder: { kind: kind ?? 'new', name: nameAsWritten(permit.person) },
    };
  }

  private async importBusiness(
    tx: SqlClient, importId: string, officer: Caller, row: BusinessRow, today: string, lgu: ConfiguredLgu,
  ): Promise<RowAnswer> {
    const checked = checkBusinessRow(row, today, placeOf(lgu));
    if (!checked.ok) return { rowNumber: row.rowNumber, outcome: 'error', message: checked.message };
    const business = checked.value;
    const already = await this.businessOnFile(tx, business.registrationNumber, importId);
    if (already !== null) return { rowNumber: row.rowNumber, outcome: already.outcome, message: already.message };

    const { holderId, ownerId, kind } = await this.holderFor(tx, business.person, importId, officer, lgu);
    const businessId = randomUUID();
    await tx.query(
      `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city, province,
                               registration_number, date_registered, status, import_id, source_ref, record_holder_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      // No street in the register is no street (null, shown "—"), never a
      // placeholder stored as data (ED-37; migration 080 dropped NOT NULL).
      [businessId, ownerId, business.businessName, business.category, business.street,
       business.person.barangay, lgu.lgu.name, lgu.lgu.province.name, business.registrationNumber,
       business.dateRegistered, business.status, importId, business.registerRef, holderId],
    );
    return {
      rowNumber: row.rowNumber, outcome: 'imported',
      message: business.categoryAsWritten === null ? null : `Category "${business.categoryAsWritten}" filed under Other.`,
      businessId, holder: { kind: kind ?? 'new', name: nameAsWritten(business.person) },
    };
  }

  /** Whether a permit number is already on file, and what that makes this row. */
  private async permitOnFile(
    tx: SqlClient, permitNumber: string, importId: string | null,
  ): Promise<{ outcome: 'skipped' | 'error'; message: string } | null> {
    const { rows } = await tx.query<{
      import_id: string | null; reference_number: string; ref: string | null; row_number: number | null;
    }>(
      `select a.import_id, a.reference_number, i.ref, r.row_number
         from generated_permits g
         join applications a on a.id = g.application_id
         left join record_imports i on i.id = a.import_id
         left join record_import_rows r on r.application_id = a.id
        where g.permit_number_key = $1
          -- An undone import's permits are archived and free the number (074).
          and g.archived_at is null
        limit 1`,
      [identifierKey(permitNumber)],
    );
    const on = rows[0];
    if (on === undefined) return null;
    if (on.import_id === null) {
      return { outcome: 'error', message: `eBPCO itself issued ${permitNumber} (application ${on.reference_number}); a register record cannot reuse the number.` };
    }
    if (on.import_id === importId) {
      return { outcome: 'error', message: `Row ${on.row_number ?? '?'} of this file has the same permit number.` };
    }
    return { outcome: 'skipped', message: `Already imported (${on.ref}, row ${on.row_number ?? '?'}).` };
  }

  private async businessOnFile(
    tx: SqlClient, registrationNumber: string, importId: string | null,
  ): Promise<{ outcome: 'skipped' | 'error'; message: string } | null> {
    const { rows } = await tx.query<{ import_id: string | null; name: string; ref: string | null; row_number: number | null }>(
      `select b.import_id, b.name, i.ref, r.row_number
         from businesses b
         left join record_imports i on i.id = b.import_id
         left join record_import_rows r on r.business_id = b.id
        where b.registration_number_key = $1
          and (b.import_id is null or b.archived_at is null)
        order by b.import_id nulls first
        limit 1`,
      [identifierKey(registrationNumber)],
    );
    const on = rows[0];
    if (on === undefined) return null;
    if (on.import_id === null) return { outcome: 'skipped', message: `Already registered in eBPCO as ${on.name}.` };
    if (on.import_id === importId) {
      return { outcome: 'error', message: `Row ${on.row_number ?? '?'} of this file has the same registration number.` };
    }
    return { outcome: 'skipped', message: `Already imported (${on.ref}, row ${on.row_number ?? '?'}).` };
  }

  /**
   * The holder already on file for this person: the same name (folded) in the
   * same barangay, a compatible middle name, and the same birth date or none on
   * either side. A birth date on one side only is NOT the same person -- two
   * holders for one person are joined by an officer later; one holder for two
   * people would hand one of them the other's records.
   */
  private async findHolder(tx: SqlClient, person: RowPerson): Promise<HolderMatch | null> {
    const { rows } = await tx.query<{ id: string; middle_name: string | null; date_of_birth: string | null; merged_into: string | null }>(
      `select id, middle_name, to_char(date_of_birth, 'YYYY-MM-DD') as date_of_birth, merged_into from applicants
        where record_holder and name_key = $1 and barangay = $2
        order by created_at`,
      [nameKey({ surname: person.surname, given: person.given }), person.barangay],
    );
    const match = rows.find((r) => middleCompatible(r.middle_name, person.middle)
      && (r.date_of_birth ?? null) === (person.birthDate ?? null));
    if (match === undefined) return null;
    return match.merged_into === null
      ? { holderId: match.id, ownerId: match.id, kind: 'existing' }
      : { holderId: match.id, ownerId: match.merged_into, kind: 'linked' };
  }

  private async holderFor(
    tx: SqlClient, person: RowPerson, importId: string, officer: Caller, lgu: ConfiguredLgu,
  ): Promise<HolderMatch | { holderId: string; ownerId: string; kind: null }> {
    const found = await this.findHolder(tx, person);
    if (found !== null) return found;
    const accountId = randomUUID();
    const applicantId = randomUUID();
    const email = `holder-${applicantId}@${HOLDER_EMAIL_DOMAIN}`;
    const now = this.clock();
    await tx.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash, disabled_at, disabled_reason, created_at, created_by)
       values ($1,'applicant',$2,$2,$3,$4,$5,$4,$6)`,
      [accountId, email, unusablePasswordHash(), now, HOLDER_DISABLED_REASON, officer.accountId],
    );
    await tx.query(
      `insert into applicants (id, account_id, first_name, middle_name, last_name, barangay, city, province,
                               date_of_birth, verification_status, record_holder, name_key, holder_facts, created_by_import,
                               suffix)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,'unsubmitted',true,$10,$11,$12,$13)`,
      [applicantId, accountId, person.given, person.middle, person.surname, person.barangay,
       lgu.lgu.name, lgu.lgu.province.name, person.birthDate,
       nameKey({ surname: person.surname, given: person.given }),
       // The suffix has its own column now (migration 080); holder_facts
       // keeps the register's copy beside the mobile and email.
       JSON.stringify({ suffix: person.suffix, mobile: person.mobile, email: person.email }), importId,
       person.suffix],
    );
    return { holderId: applicantId, ownerId: applicantId, kind: null };
  }

  /**
   * A register number written in eBPCO's own pattern -- the LGU's permit
   * number format, BP-2024-000123 by default -- moves that series' counter
   * past it, so eBPCO never issues the same number again.
   */
  private async keepSeriesAhead(tx: SqlClient, permitNumber: string, lgu: ConfiguredLgu): Promise<void> {
    const read = numberReader(lgu.numberFormats.permit, lgu.shortCode)(permitNumber);
    if (read === null || read.prefix === null) return;
    const { prefix: series, year, seq: serial } = read;
    if (!Object.values(PERMIT_NUMBER_PREFIXES).includes(series) || year < 2020 || year > 2100) return;
    await tx.query(
      `insert into document_number_sequences (series, year, last_issued) values ($1, $2, $3)
       on conflict (series, year)
         do update set last_issued = greatest(document_number_sequences.last_issued, excluded.last_issued)`,
      [series, year, serial],
    );
  }

  /** Closes an import: its counts are final and it takes no more rows. */
  async finish(options: { importId: string; officer: Caller }): Promise<{ ok: true; import: ImportSummary } | RecordImportRefusal> {
    const outcome = await this.db.transaction(async (tx): Promise<{ ok: true } | RecordImportRefusal> => {
      const found = await tx.query<{ finished_at: Date | null; undone_at: Date | null; ref: string; kind: ImportKind }>(
        'select finished_at, undone_at, ref, kind from record_imports where id = $1 for update', [options.importId],
      );
      const record = found.rows[0];
      if (record === undefined) return { ok: false, reason: 'not-found', detail: 'No such import.' };
      if (record.undone_at !== null) return { ok: false, reason: 'undone', detail: `${record.ref} was undone.` };
      if (record.finished_at !== null) return { ok: true };
      const counts = await this.countsOf(tx, options.importId, record.kind);
      await tx.query(
        'update record_imports set counts = $2, finished_at = $3 where id = $1',
        [options.importId, JSON.stringify(counts), this.clock()],
      );
      await this.audit.append({
        action: 'records.imported', subjectType: 'record-import', subjectId: options.importId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { ref: record.ref, kind: record.kind, counts },
      }, tx);
      return { ok: true };
    });
    if (!outcome.ok) return outcome;
    return { ok: true, import: (await this.summary(options.importId))! };
  }

  private async countsOf(tx: SqlClient, importId: string, kind: ImportKind): Promise<ImportCounts> {
    const outcomes = await tx.query<{ outcome: RowOutcome; n: number }>(
      'select outcome, count(*)::int as n from record_import_rows where import_id = $1 group by outcome', [importId],
    );
    const by = (o: RowOutcome): number => outcomes.rows.find((r) => r.outcome === o)?.n ?? 0;
    const byType = kind === 'permits'
      ? (await tx.query<{ key: string; n: number }>(
          `select a.permit_type as key, count(*)::int as n from applications a
            where a.import_id = $1 group by a.permit_type order by 1`, [importId])).rows
      : [];
    const byYear = kind === 'permits'
      ? (await tx.query<{ key: string; n: number }>(
          `select to_char(g.issued_date at time zone 'Asia/Manila', 'YYYY') as key, count(*)::int as n
             from applications a join generated_permits g on g.application_id = a.id
            where a.import_id = $1 group by 1 order by 1`, [importId])).rows
      : (await tx.query<{ key: string; n: number }>(
          `select to_char(date_registered, 'YYYY') as key, count(*)::int as n from businesses
            where import_id = $1 group by 1 order by 1`, [importId])).rows;
    return {
      imported: by('imported'), skipped: by('skipped'), error: by('error'),
      byType: Object.fromEntries(byType.map((r) => [r.key, r.n])),
      byYear: Object.fromEntries(byYear.map((r) => [r.key, r.n])),
    };
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  async list(kind?: ImportKind): Promise<ImportSummary[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `select id from record_imports where ($1::text is null or kind = $1) order by created_at desc limit 200`,
      [kind ?? null],
    );
    const out: ImportSummary[] = [];
    for (const r of rows) out.push((await this.summary(r.id))!);
    return out;
  }

  async summary(importId: string): Promise<ImportSummary | null> {
    const { rows } = await this.db.query<{
      id: string; ref: string; kind: ImportKind; file_name: string; file_sha256: string | null; row_count: number;
      counts: ImportCounts | Record<string, never>; created_at: Date; finished_at: Date | null;
      undone_at: Date | null; undo_reason: string | null; created_by_name: string; undone_by_name: string | null;
    }>(
      `select i.id, i.ref, i.kind, i.file_name, i.file_sha256, i.row_count, i.counts, i.created_at, i.finished_at,
              i.undone_at, i.undo_reason,
              coalesce(c.full_name, c.email) as created_by_name, coalesce(u.full_name, u.email) as undone_by_name
         from record_imports i
         join accounts c on c.id = i.created_by
         left join accounts u on u.id = i.undone_by
        where i.id = $1`,
      [importId],
    );
    const r = rows[0];
    if (r === undefined) return null;
    const counts = r.finished_at === null ? await this.countsOf(this.db, r.id, r.kind) : r.counts as ImportCounts;
    const blockers = r.undone_at === null ? await this.undoBlockers(this.db, r.id) : null;
    const linked = await this.db.query<{ n: number }>(
      `select (select count(*) from applications where import_id = $1 and applicant_id <> record_holder_id)
            + (select count(*) from businesses where import_id = $1 and owner_applicant_id <> record_holder_id) as n`,
      [r.id],
    );
    return {
      id: r.id, ref: r.ref, kind: r.kind, fileName: r.file_name, fileSha256: r.file_sha256, rowCount: r.row_count,
      counts, createdBy: r.created_by_name, createdAt: r.created_at.toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      undoneAt: r.undone_at?.toISOString() ?? null, undoneBy: r.undone_by_name, undoReason: r.undo_reason,
      linkedRecords: Number(linked.rows[0]?.n ?? 0),
      canUndo: blockers !== null && blockers.length === 0,
      undoBlockedBecause: blockers !== null && blockers.length > 0 ? blockers.join(' ') : null,
    };
  }

  /** The rows held back (errors) and left out (already on file), with the row as sent, for the officer's download. */
  async heldBackRows(importId: string): Promise<{ rowNumber: number; outcome: RowOutcome; message: string | null; row: unknown }[]> {
    const { rows } = await this.db.query<{ row_number: number; outcome: RowOutcome; message: string | null; payload: { row?: unknown } }>(
      `select row_number, outcome, message, payload from record_import_rows
        where import_id = $1 and outcome in ('error', 'skipped') order by row_number`,
      [importId],
    );
    return rows.map((r) => ({ rowNumber: r.row_number, outcome: r.outcome, message: r.message, row: r.payload.row ?? null }));
  }

  // ── Undo ───────────────────────────────────────────────────────────────────

  /** Why this import's records can no longer be taken back, in sentences; empty when they can. */
  private async undoBlockers(tx: SqlClient, importId: string): Promise<string[]> {
    const { rows } = await tx.query<{ linked: number; renewed: number; used_business: number; claimed: number }>(
      `select
         (select count(*) from applications where import_id = $1 and applicant_id <> record_holder_id)
           + (select count(*) from businesses where import_id = $1 and owner_applicant_id <> record_holder_id) as linked,
         (select count(*) from applications r join applications a on a.id = r.renews_permit_id
           where a.import_id = $1) as renewed,
         (select count(*) from applications r join businesses b on b.id = r.business_id
           where b.import_id = $1 and r.import_id is distinct from $1) as used_business,
         (select count(*) from record_claims c join applications a on a.id = c.application_id
           where a.import_id = $1 and c.status <> 'rejected') as claimed`,
      [importId],
    );
    const r = rows[0]!;
    const reasons: string[] = [];
    if (Number(r.linked) > 0) reasons.push(`${r.linked} of its records ${Number(r.linked) === 1 ? 'is' : 'are'} linked to a citizen's account; unlink ${Number(r.linked) === 1 ? 'it' : 'them'} first.`);
    if (Number(r.renewed) > 0) reasons.push(`${r.renewed} application${Number(r.renewed) === 1 ? '' : 's'} filed in eBPCO renew${Number(r.renewed) === 1 ? 's' : ''} one of its permits.`);
    if (Number(r.used_business) > 0) reasons.push(`${r.used_business} application${Number(r.used_business) === 1 ? ' was' : 's were'} filed for one of its businesses.`);
    if (Number(r.claimed) > 0) reasons.push(`A citizen has claimed one of its records.`);
    return reasons;
  }

  /**
   * Takes a whole import back while none of its records has been used: its
   * permits and businesses are ARCHIVED, never deleted (owner, 2026-11-14:
   * "archives only, no delete"). They leave every list and count, a QR scan
   * stops verifying them, their numbers are free for a corrected file, and
   * they wait in the Archive. The holders stay: with no live records they are
   * shown and suggested to no one, and a corrected file finds the same person
   * again. The import itself, its rows and the audit trail stay, marked undone.
   */
  async undo(options: { importId: string; officer: Caller; reason: string }): Promise<{ ok: true; import: ImportSummary } | RecordImportRefusal> {
    const outcome = await this.db.transaction(async (tx): Promise<{ ok: true } | RecordImportRefusal> => {
      const found = await tx.query<{ ref: string; undone_at: Date | null; kind: ImportKind }>(
        'select ref, undone_at, kind from record_imports where id = $1 for update', [options.importId],
      );
      const record = found.rows[0];
      if (record === undefined) return { ok: false, reason: 'not-found', detail: 'No such import.' };
      if (record.undone_at !== null) return { ok: false, reason: 'undone', detail: `${record.ref} was already undone.` };
      const blockers = await this.undoBlockers(tx, options.importId);
      if (blockers.length > 0) return { ok: false, reason: 'in-use', detail: `${record.ref} cannot be undone: ${blockers.join(' ')}` };

      const now = this.clock();
      const reason = options.reason.trim();
      const remarks = `Import ${record.ref} undone: ${reason}`;
      const permits = await tx.query(
        `update applications set archived_at = $2, archived_by = $3, archive_remarks = $4, updated_at = $2, updated_by = $3
          where import_id = $1 and archived_at is null`,
        [options.importId, now, options.officer.accountId, remarks],
      );
      // The permit leaves its number free for a corrected file (074).
      await tx.query(
        `update generated_permits set archived_at = $2
          where application_id in (select id from applications where import_id = $1) and archived_at is null`,
        [options.importId, now],
      );
      const businesses = await tx.query(
        `update businesses set archived_at = $2, archived_by = $3, archive_reason = $4, updated_at = $2
          where import_id = $1 and archived_at is null`,
        [options.importId, now, options.officer.accountId, remarks],
      );
      await tx.query(
        'update record_imports set undone_at = $2, undone_by = $3, undo_reason = $4 where id = $1',
        [options.importId, now, options.officer.accountId, reason],
      );
      await this.audit.append({
        action: 'records.import-undone', subjectType: 'record-import', subjectId: options.importId,
        outcome: 'allowed', actorAccountId: options.officer.accountId, actorRole: 'staff',
        afterState: { ref: record.ref, reason, archivedPermits: permits.rowCount, archivedBusinesses: businesses.rowCount },
      }, tx);
      return { ok: true };
    });
    if (!outcome.ok) return outcome;
    return { ok: true, import: (await this.summary(options.importId))! };
  }
}

export interface ImportCounts {
  readonly imported: number;
  readonly skipped: number;
  readonly error: number;
  readonly byType: Readonly<Record<string, number>>;
  readonly byYear: Readonly<Record<string, number>>;
}

export interface ImportSummary {
  readonly id: string;
  readonly ref: string;
  readonly kind: ImportKind;
  readonly fileName: string;
  readonly fileSha256: string | null;
  readonly rowCount: number;
  readonly counts: ImportCounts;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly undoneAt: string | null;
  readonly undoneBy: string | null;
  readonly undoReason: string | null;
  readonly linkedRecords: number;
  readonly canUndo: boolean;
  readonly undoBlockedBecause: string | null;
}
