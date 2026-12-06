import { createHash } from 'node:crypto';
import { manilaDate } from '../../../common/standards/manila-date';

import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../../applications/domain/application';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { nextOrderOfPaymentNumber } from '../../lgu-settings/application/numbers';
import { Centavos, centavos, parseCentavos } from '../domain/money';
import {
  AssessmentError,
  FeeLine,
  FeeLineItem,
  assertIssuable,
  buildLineItems,
} from '../domain/order-of-payment';
import { FeeSchedule, FeeScheduleUnavailable } from '../domain/fee-schedule';
import { AssessmentWorkflowService } from './assessment-workflow.service';

/**
 * Issuing and correcting Orders of Payment.
 *
 * An issued Order is immutable — the database refuses an amendment (migration
 * 004) — so a correction is a new Order that supersedes the old one, with a
 * stated reason. Amending one after an applicant has been told what to pay is,
 * from their side, indistinguishable from being charged a different amount than
 * they were quoted.
 */

export type IssueResult =
  | { readonly ok: true; readonly orderId: string; readonly number: string; readonly total: Centavos }
  | {
      readonly ok: false;
      readonly reason: 'no-schedule' | 'already-assessed' | 'invalid' | 'not-approved' | 'evaluations-incomplete';
      readonly detail: string;
    };

export class AssessmentService {
  private readonly audit: AuditService;
  private readonly workflow: AssessmentWorkflowService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    workflow?: AssessmentWorkflowService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    // Constructed with this service's own `schedules()` so both read the same
    // published schedule through the same code path -- two readings of the fee
    // schedule is how a draft and the Order it becomes start disagreeing.
    this.workflow = workflow
      ?? new AssessmentWorkflowService(db, clock, () => this.schedules(), this.audit);
  }

  async schedules(): Promise<FeeSchedule[]> {
    const versions = await this.db.query<{ version: string; effective_from: Date; effective_to: Date | null }>(
      'select version, effective_from, effective_to from fee_schedules order by effective_from desc',
    );
    const entries = await this.db.query<{
      version: string; permit_type: string; line: FeeLine; amount_centavos: number; basis: string;
    }>('select version, permit_type, line, amount_centavos, basis from fee_schedule_entries');

    return versions.rows.map((row) => ({
      version: row.version,
      effectiveFrom: isoDate(row.effective_from),
      effectiveTo: row.effective_to === null ? null : isoDate(row.effective_to),
      entries: entries.rows
        .filter((entry) => entry.version === row.version)
        .map((entry) => ({
          permitType: entry.permit_type,
          line: entry.line,
          amountCentavos: parseCentavos(entry.amount_centavos),
          basis: entry.basis,
        })),
    }));
  }

  async issue(options: {
    applicationId: string;
    officer: Caller;
    dueDate?: string;
  }): Promise<IssueResult> {
    const { applicationId, officer, dueDate } = options;

    const application = await this.db.query<{ permit_type: string }>(
      'select permit_type from applications where id = $1',
      [applicationId],
    );
    const permitType = application.rows[0]?.permit_type;
    if (permitType === undefined) {
      return { ok: false, reason: 'invalid', detail: 'no such application' };
    }

    const existing = await this.db.query<{ id: string }>(
      'select id from orders_of_payment where application_id = $1 and superseded_at is null',
      [applicationId],
    );
    if (existing.rows.length > 0) {
      // Correcting one is `supersede`, deliberately a different operation with
      // a different name and a required reason.
      return { ok: false, reason: 'already-assessed', detail: 'an Order of Payment is already in force' };
    }

    // An Order of Payment quotes what the application owes for what it was
    // found to require — which is not known until every evaluation stage has
    // actually passed. Before this, an officer could issue one (and an
    // applicant could see and be quoted a fee) while the application was
    // still mid-evaluation, e.g. with Zoning still pending: a real fee, on an
    // application that had not yet cleared the checks that fee was for.
    // "Every stage" is THIS application's stages (migration 060): a Fencing
    // Permit has no Fire Safety stage, and counting to five would have held
    // its Order of Payment back forever.
    const evaluated = await this.db.query<{ complete: boolean }>(
      `select not exists (
         select 1 from applications a, unnest(application_evaluation_stages(a.required_documents)) as s(stage)
          where a.id = $1
            and not exists (select 1 from evaluations e
                             where e.application_id = a.id and e.stage = s.stage and e.result = 'Passed')
       ) as complete`,
      [applicationId],
    );
    if (evaluated.rows[0]?.complete !== true) {
      return {
        ok: false,
        reason: 'evaluations-incomplete',
        detail: 'Not every evaluation stage has been completed. Finish evaluating this application before issuing an Order of Payment.',
      };
    }

    // ── THE SECOND SIGNATURE ────────────────────────────────────────────
    //
    // An Order is issued FROM an approved assessment and from nothing else.
    // This used to read the schedule, compute six figures and write the Order
    // in one act under one officer's authority — which is the control weakness
    // TAB 05 exists to close, and the one this codebase already refuses
    // elsewhere: an evaluator may not evaluate their own application, and the
    // officer who records a payment may not confirm it.
    //
    // The figures now come from the approved assessment rather than from a
    // fresh read of the schedule, deliberately: re-computing here would let an
    // Order differ from the figures a second officer actually approved.
    const approved = await this.workflow.approvedFor(applicationId);
    if (approved === null) {
      return {
        ok: false,
        reason: 'not-approved',
        detail: 'No approved assessment exists for this application. Prepare one, submit it, '
          + 'and have another officer approve it before issuing an Order of Payment.',
      };
    }

    // The Order cites the schedule its figures were computed under: the
    // version the assessment captured when it was drafted (finding of 18 Nov
    // 2026), exactly as `supersede()` cites its revision's. Citing the
    // schedule in force on the day of issue instead meant that a new schedule
    // taking effect between drafting and issuing — a 1 January ordinance
    // while a December draft awaits approval — produced an Order naming 2027.1
    // and carrying 2026.1 figures: an instrument citing a schedule its own
    // amounts do not match. M-08 is held where the figures are made: `draft()`
    // refuses to open an assessment when no schedule is in force.
    const schedule: FeeSchedule = {
      version: approved.feeScheduleVersion, effectiveFrom: '', effectiveTo: null, entries: [],
    };

    let items: FeeLineItem[];
    let total: Centavos;
    try {
      // An excluded line is a zero on the instrument, never a missing one: the
      // contract requires all six, so an applicant sees that architectural fees
      // were considered and were nil rather than wondering whether they were
      // forgotten.
      items = buildLineItems(
        Object.fromEntries(approved.lines.map((line) => [
          line.line, line.included ? line.amountCentavos : 0,
        ])),
        Object.fromEntries(approved.lines.map((line) => [line.line, line.basis])),
      );
      total = assertIssuable(items);
    } catch (error) {
      if (error instanceof FeeScheduleUnavailable || error instanceof AssessmentError) {
        return { ok: false, reason: 'no-schedule', detail: error.message };
      }
      throw error;
    }

    const issued = await this.insertOrder({
      applicationId, officer, items, total, schedule,
      dueDate: dueDate ?? approved.dueDate,
      assessmentId: approved.id,
    });

    // The assessment is spent once an Order exists. Leaving it Approved would
    // keep it occupying the one-open-assessment slot, so a corrected assessment
    // could never be drafted — and would make "approved" mean two different
    // things: awaiting issue, and already issued.
    if (issued.ok) await this.workflow.markIssued(approved.id, issued.orderId, this.db);
    return issued;
  }

  /**
   * Corrects an Order by superseding it.
   *
   * The reason is required, not optional: an applicant whose bill changed is
   * owed an explanation, and "the assessment was revised" recorded against the
   * new Order is the only place that explanation can live.
   */
  async supersede(options: {
    orderId: string;
    reason: string;
    officer: Caller;
  }): Promise<IssueResult> {
    const { orderId, reason, officer } = options;

    if (reason.trim().length < 10) {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'superseding an Order of Payment requires a stated reason the applicant can read',
      };
    }

    const previous = await this.db.query<{ application_id: string; fee_schedule_version: string }>(
      'select application_id, fee_schedule_version from orders_of_payment where id = $1 and superseded_at is null',
      [orderId],
    );
    const row = previous.rows[0];
    if (row === undefined) {
      return { ok: false, reason: 'invalid', detail: 'no Order of Payment in force with that id' };
    }

    // ── THE SAME SECOND SIGNATURE ───────────────────────────────────────
    //
    // The figures come from an approved REVISION, not from the caller. This
    // method used to take `items` straight from its caller, which would have
    // been a hole straight through TAB 05 the moment it was routed: an officer
    // could replace an approved bill with any figures they liked, alone, and
    // the correction would carry more authority than the original.
    //
    // A revision is drafted the same way a first assessment is, and approved by
    // someone other than whoever prepared it.
    const revision = await this.workflow.approvedFor(row.application_id);
    if (revision === null) {
      return {
        ok: false,
        reason: 'not-approved',
        detail: 'No approved revision exists for this application. Draft one, submit it, and have '
          + 'another officer approve it before superseding the Order of Payment.',
      };
    }

    let items: FeeLineItem[];
    let total: Centavos;
    try {
      items = buildLineItems(
        Object.fromEntries(revision.lines.map((line) => [
          line.line, line.included ? line.amountCentavos : 0,
        ])),
        Object.fromEntries(revision.lines.map((line) => [line.line, line.basis])),
      );
      total = assertIssuable(items);
    } catch (error) {
      return { ok: false, reason: 'invalid', detail: (error as Error).message };
    }

    return this.db.transaction(async (tx) => {
      await tx.query(
        'update orders_of_payment set superseded_at = $1 where id = $2',
        [this.clock(), orderId],
      );
      const replacement = await new AssessmentService(tx, this.clock).insertOrder({
        applicationId: row.application_id,
        officer,
        items,
        total,
        // The version the REVISION was computed under, not the superseded
        // Order's. They are usually the same and need not be: a schedule can be
        // republished between the original assessment and its correction, and
        // the replacement has to be explainable against the one it used.
        schedule: { version: revision.feeScheduleVersion, effectiveFrom: '', effectiveTo: null, entries: [] },
        dueDate: revision.dueDate,
        supersedes: { id: orderId, reason },
        assessmentId: revision.id,
      });
      if (replacement.ok) await this.workflow.markIssued(revision.id, replacement.orderId, tx);
      return replacement;
    });
  }

  private async insertOrder(options: {
    applicationId: string;
    officer: Caller;
    items: readonly FeeLineItem[];
    total: Centavos;
    schedule: FeeSchedule;
    dueDate: string | null;
    supersedes?: { id: string; reason: string };
    assessmentId?: string;
  }): Promise<IssueResult> {
    const { applicationId, officer, items, total, schedule, dueDate, supersedes } = options;

    // From the same atomic counter the permit numbers use (migration 010), not
    // a slice of a random UUID.
    //
    // An applicant reads this number to a cashier and writes it on a form.
    // `OP-2026-C92477BE` is materially harder to say, hear and transcribe than
    // `OP-2026-000019` — every character is one of thirty-six rather than one
    // of ten, and B/8, 0/O and 1/I are all in play at a counter. The randomness
    // also bought nothing: 32 bits is small enough to collide, and the number
    // is not a secret.
    // The year in the Philippines, whatever time zone the server runs in, and
    // the LGU's Order of Payment format (lgu-settings/application/numbers.ts).
    // `this.db` is the open transaction when a correction calls this, so the
    // settings are read through it.
    const settings = await new LguSettingsService(this.db).current(this.db);
    const number = await nextOrderOfPaymentNumber(this.db, settings, this.clock());
    const by = (line: FeeLine): number => items.find((item) => item.line === line)?.amount ?? 0;

    const inserted = await this.db.query<{ id: string }>(
      `insert into orders_of_payment
         (application_id, number, filing_centavos, processing_centavos, architectural_centavos,
          structural_centavos, electrical_centavos, others_centavos, total_centavos,
          fee_schedule_version, assessed_at, assessed_by, due_date, supersedes_id, superseded_reason,
          assessment_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       returning id`,
      [
        applicationId, number,
        by('filing'), by('processing'), by('architectural'),
        by('structural'), by('electrical'), by('others'), total,
        schedule.version, this.clock(), officer.accountId, dueDate,
        supersedes?.id ?? null, supersedes?.reason ?? null,
        options.assessmentId ?? null,
      ],
    );

    // The bases are stored alongside so an applicant can see what each line
    // rests on. Kept as a separate row set rather than columns, because the
    // number of lines is fixed but the citation for each is free text.
    for (const item of items) {
      if (item.amount === 0) continue;
      await this.audit.append({
        action: 'assessment.line-issued',
        subjectType: 'order-of-payment',
        subjectId: inserted.rows[0]?.id ?? '',
        outcome: 'allowed',
        actorAccountId: officer.accountId,
        actorRole: officer.kind,
        afterState: { line: item.line, basis: item.basis },
      });
    }

    return { ok: true, orderId: inserted.rows[0]?.id ?? '', number, total };
  }
}

// A DATE column read back as a Date (midnight in the server's zone): its
// Manila day is the day stored whether the server runs in UTC or in Manila.
function isoDate(value: Date): string {
  return manilaDate(value);
}

/** A stable digest of a request body, for idempotency replay detection. */
export function requestDigest(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body) ?? '', 'utf8').digest('hex');
}

export { centavos };
