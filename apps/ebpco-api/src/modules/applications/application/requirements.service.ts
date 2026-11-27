import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../domain/application';
import { ChecklistStage, isChecklistStage } from '../domain/evaluation-stages';

/**
 * The checklist each permit type asks an applicant for.
 *
 * ── Why a snapshot rather than a version pointer ────────────────────────
 *
 * The checklist changes; a filed application must not. Someone who submitted
 * everything asked of them in March cannot become non-compliant in April
 * because the LGU added a document, and an officer looking at an old
 * application needs the list it was actually judged against.
 *
 * The fee schedule solves the same problem with an effective-dated version,
 * because a fee is arithmetic that has to be reproducible and the schedule has
 * to stay resolvable forever. A checklist is a list. Storing the list on the
 * application is simpler than storing a key to a catalogue that then has to be
 * kept immutable to remain readable.
 *
 * ── What is deliberately not here ───────────────────────────────────────
 *
 * Departments. The portal's catalogue names a reviewing department per
 * document; this service does not — it names the evaluation STAGE that checks
 * each document (migration 060), a vocabulary the lifecycle already has. That
 * is what decides which stages an application goes through at all: a stage
 * with no required document on the checklist is skipped (see
 * `stagesForChecklist`).
 */

export interface RequirementDocument {
  readonly code: string;
  readonly label: string;
  readonly description: string;
  readonly required: boolean;
  /** The evaluation stage that checks it (migration 060). Absent from a caller that predates it: Initial. */
  readonly stage?: ChecklistStage | undefined;
  /** Asked only of a residential or a business application (migration 068); absent or null: of every one. */
  readonly applicantKind?: 'residential' | 'business' | null | undefined;
  /**
   * Paper copies the office wants (migration 071), 0-20; 0 is online only.
   * Absent from a caller that predates it: an existing row keeps its value, a
   * new one has none.
   */
  readonly hardCopies?: number | undefined;
  /** Where or why the copies go, at most 200 characters. Absent: kept, as above; null: none. */
  readonly hardCopyNote?: string | null | undefined;
}

/**
 * The BFP's note, which migration 071 set on every document checked at the
 * Fire Safety stage, as migration 079 reworded it for any LGU. The LGU edits
 * the stored note in its checklist; this is only for a snapshot older than 071.
 */
const BFP_HARD_COPY_NOTE = 'The BFP requires a hard copy. Submit it at the local BFP fire station.';

/**
 * The hard copies a checklist entry asks for (migration 071). A snapshot taken
 * before 071 has neither field, and at that time every document had what 071
 * then set: one copy for the BFP's (Fire Safety) documents, none for the rest.
 */
export function hardCopiesOf(entry: Readonly<Record<string, unknown>>): {
  hardCopies: number; hardCopyNote: string | null;
} {
  if (typeof entry['hardCopies'] === 'number') {
    return {
      hardCopies: entry['hardCopies'],
      hardCopyNote: typeof entry['hardCopyNote'] === 'string' ? entry['hardCopyNote'] : null,
    };
  }
  return entry['stage'] === 'Fire Safety'
    ? { hardCopies: 1, hardCopyNote: BFP_HARD_COPY_NOTE }
    : { hardCopies: 0, hardCopyNote: null };
}

/**
 * Which rows a caller sees (migration 068): the rows for one kind of applicant
 * plus the rows for everyone, every row ('all', the checklist editor), or --
 * left out -- the rows for everyone only.
 */
export type KindFilter = 'residential' | 'business' | 'all' | undefined;

const KIND_CLAUSE = (filter: KindFilter, param: string): string => (filter === 'all'
  ? ''
  : filter === undefined
    ? ' and applicant_kind is null'
    : ` and (applicant_kind is null or applicant_kind = ${param})`);

export type RequirementsResult =
  | { readonly ok: true; readonly documents: readonly RequirementDocument[] }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export class RequirementsService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
  }

  /**
   * `applicationAction`, when given, also returns every requirement that
   * applies regardless of action (`application_action is null` — every
   * permit type but Building Permit, unchanged since before 047). Omitted
   * entirely, only the action-independent rows come back — which is empty
   * for Building Permit, since 047 tagged all of its rows with an action:
   * a caller has to say which one it is filing to see its checklist, the
   * same way the wizard already has to know before it can show step 3.
   */
  /**
   * Who may apply for each active permit type (migration 068): residential,
   * business, or both. The portals read it to offer only the choices that are
   * open, and the filing check refuses the rest.
   */
  async permitTypes(): Promise<ReadonlyArray<{ permitType: string; applicantKinds: readonly string[] }>> {
    const { rows } = await this.db.query<{ permit_type: string; applicant_kinds: string[] }>(
      `select permit_type, applicant_kinds from permit_types where retired_at is null order by permit_type`,
    );
    return rows.map((row) => ({ permitType: row.permit_type, applicantKinds: row.applicant_kinds }));
  }

  async applicantKinds(permitType: string): Promise<readonly string[]> {
    const { rows } = await this.db.query<{ applicant_kinds: string[] }>(
      'select applicant_kinds from permit_types where permit_type = $1', [permitType],
    );
    return rows[0]?.applicant_kinds ?? ['residential', 'business'];
  }

  async forPermitType(
    permitType: string, applicationAction?: string, tx: SqlClient = this.db, kind?: KindFilter,
  ): Promise<readonly RequirementDocument[]> {
    type Row = {
      code: string; label: string; description: string; required: boolean; stage: ChecklistStage;
      applicant_kind: 'residential' | 'business' | null; hard_copies: number; hard_copy_note: string | null;
    };
    const kinded = kind !== undefined && kind !== 'all';
    const columns = 'code, label, description, required, stage, applicant_kind, hard_copies, hard_copy_note';
    const result = applicationAction === undefined
      ? await tx.query<Row>(
          `select ${columns} from document_requirements
            where permit_type = $1 and application_action is null and archived_at is null${KIND_CLAUSE(kind, '$2')}
            order by position, code`,
          kinded ? [permitType, kind] : [permitType],
        )
      : await tx.query<Row>(
          `select ${columns} from document_requirements
            where permit_type = $1 and (application_action is null or application_action = $2)
              and archived_at is null${KIND_CLAUSE(kind, '$3')}
            order by position, code`,
          kinded ? [permitType, applicationAction, kind] : [permitType, applicationAction],
        );
    // `applicantKind` only on a row that has one, so a checklist snapshot of
    // rows for everyone reads exactly as it did before 068. The hard copies
    // (071) on every row, so a snapshot carries what was asked when it was filed.
    return result.rows.map(({
      applicant_kind: applicantKind, hard_copies: hardCopies, hard_copy_note: hardCopyNote, ...row
    }) => ({
      ...row,
      ...(applicantKind === null ? {} : { applicantKind }),
      hardCopies: Number(hardCopies),
      hardCopyNote,
    }));
  }

  /** Sets who may apply for a permit type (migration 068), for an LGU whose ordinance restricts one. */
  async setApplicantKinds(options: {
    permitType: string; applicantKinds: readonly ('residential' | 'business')[]; officer: Caller;
  }): Promise<RequirementsResult | { readonly ok: true; readonly applicantKinds: readonly string[] }> {
    const kinds = [...new Set(options.applicantKinds)].sort();
    if (kinds.length === 0) {
      return { ok: false, reason: 'no-kind', detail: 'At least one kind of applicant must be able to apply.' };
    }
    return this.db.transaction(async (tx) => {
      const before = await tx.query<{ applicant_kinds: string[] }>(
        'select applicant_kinds from permit_types where permit_type = $1 for update', [options.permitType],
      );
      if (before.rows.length === 0) {
        return { ok: false, reason: 'unknown-permit-type', detail: `The LGU does not issue a "${options.permitType}" permit.` };
      }
      await tx.query('update permit_types set applicant_kinds = $2 where permit_type = $1', [options.permitType, kinds]);
      await this.audit.append({
        action: 'permit-type.applicant-kinds-changed',
        subjectType: 'application',
        subjectId: null,
        outcome: 'allowed',
        actorAccountId: options.officer.accountId,
        actorRole: options.officer.kind,
        beforeState: { permitType: options.permitType, applicantKinds: before.rows[0]!.applicant_kinds },
        afterState: { permitType: options.permitType, applicantKinds: kinds },
      }, tx);
      return { ok: true as const, applicantKinds: kinds };
    });
  }

  /**
   * Replaces the whole checklist for one permit type (and, for Building
   * Permit, one application action — the other two actions' rows are left
   * untouched; see the partial-unique-index design in 047).
   *
   * Wholesale, not per-document. An LGU revising a checklist is publishing a
   * list, and a diff API would let a client drop one document by forgetting to
   * mention it — the same reason `save` replaces an account's roles rather than
   * merging them.
   */
  async replace(options: {
    permitType: string; applicationAction?: string; documents: readonly RequirementDocument[]; officer: Caller;
  }): Promise<RequirementsResult> {
    const { permitType, applicationAction, documents, officer } = options;

    const codes = documents.map((document) => document.code.trim());
    const duplicates = codes.filter((code, index) => codes.indexOf(code) !== index);
    if (duplicates.length > 0) {
      // The primary key would refuse it, but as a constraint violation three
      // frames from the cause. A code is what survives a rename, so two
      // documents sharing one is a checklist that cannot be edited afterwards.
      return {
        ok: false, reason: 'duplicate-code',
        detail: `Two documents share the code "${duplicates[0]}". Codes identify a requirement across `
          + 'renames, so they have to be distinct.',
      };
    }

    const badStage = documents.find((document) => document.stage !== undefined && !isChecklistStage(document.stage));
    if (badStage !== undefined) {
      return {
        ok: false, reason: 'unknown-stage',
        detail: `"${badStage.label}" names the stage "${String(badStage.stage)}". A document is checked at `
          + 'Initial, Zoning, Fire Safety or OBO.',
      };
    }

    const badCopies = documents.find((document) => document.hardCopies !== undefined
      && (!Number.isInteger(document.hardCopies) || document.hardCopies < 0 || document.hardCopies > 20));
    if (badCopies !== undefined) {
      return {
        ok: false, reason: 'hard-copies',
        detail: `"${badCopies.label}" asks for ${String(badCopies.hardCopies)} hard copies. Give a whole number from 0 to 20.`,
      };
    }
    const badNote = documents.find((document) => typeof document.hardCopyNote === 'string'
      && (document.hardCopyNote.trim().length === 0 || document.hardCopyNote.length > 200));
    if (badNote !== undefined) {
      return {
        ok: false, reason: 'hard-copy-note',
        detail: `The note on hard copies for "${badNote.label}" must be 1 to 200 characters, or left out.`,
      };
    }

    return this.db.transaction(async (tx) => {
      const known = await tx.query('select permit_type from permit_types where permit_type = $1', [permitType]);
      if (known.rows.length === 0) {
        return {
          ok: false, reason: 'unknown-permit-type',
          detail: `The LGU does not issue a "${permitType}" permit.`,
        };
      }

      const before = await this.forPermitType(permitType, applicationAction, tx, 'all');

      // Archive, never delete (2026-09-29): a document the new list leaves out
      // is set aside, visible in the Archive and restorable there; one saved
      // back in under the same code comes back as the same row.
      const now = this.clock();
      const action = applicationAction ?? null;
      await tx.query(
        `update document_requirements set archived_at = $4, archived_by = $5, updated_at = $4, updated_by = $5
          where permit_type = $1 and application_action is not distinct from $2::text
            and archived_at is null and not (code = any($3::text[]))`,
        [permitType, action, documents.map((document) => document.code.trim()), now, officer.accountId],
      );
      for (const [position, document] of documents.entries()) {
        // Hard copies (071): a client that predates them sends neither field,
        // and an existing row then keeps what it had (the BFP's one copy)
        // rather than being reset by an editor that never showed it.
        const values = [permitType, document.code.trim(), document.label.trim(), document.description ?? '',
          document.required, position, action, now, officer.accountId, document.stage ?? 'Initial',
          document.applicantKind ?? null, document.hardCopies ?? null,
          document.hardCopyNote === undefined ? null : document.hardCopyNote?.trim() ?? null,
          document.hardCopyNote !== undefined];
        const kept = await tx.query(
          `update document_requirements
              set label = $3, description = $4, required = $5, position = $6, updated_at = $8, updated_by = $9,
                  stage = $10, applicant_kind = $11, archived_at = null, archived_by = null,
                  hard_copies = coalesce($12::smallint, hard_copies),
                  hard_copy_note = case when $14::boolean then $13::text else hard_copy_note end
            where permit_type = $1 and code = $2 and application_action is not distinct from $7::text
            returning id`,
          values,
        );
        if (kept.rows.length > 0) continue;
        await tx.query(
          `insert into document_requirements
             (permit_type, code, label, description, required, position, application_action, updated_at, updated_by, stage,
              applicant_kind, hard_copies, hard_copy_note)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,coalesce($12::smallint, 0),$13::text)`,
          values.slice(0, 13),
        );
      }

      await this.audit.append({
        action: 'requirements.replaced',
        subjectType: 'application',
        subjectId: null,
        outcome: 'allowed',
        actorAccountId: officer.accountId,
        actorRole: officer.kind,
        beforeState: { permitType, applicationAction: applicationAction ?? null, documents: before },
        afterState: { permitType, applicationAction: applicationAction ?? null, documents },
      }, tx);

      return { ok: true, documents: await this.forPermitType(permitType, applicationAction, tx, 'all') };
    });
  }
}
