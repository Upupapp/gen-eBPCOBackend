import { SqlClient } from '../../../persistence/sql-client';
import { lookup, remember, requestDigest } from '../../../persistence/idempotency';
import { AuditService } from '../../compliance/application/audit.service';
import { deepLinkFor, entryFor } from '../../notifications/domain/catalog';
import { ApplicationSnapshot, Caller } from '../domain/application';
import { DomainEvent, decide } from '../domain/lifecycle-engine';
import { LifecycleStatus } from '../domain/lifecycle';
import { Refusal } from '../domain/lifecycle-errors';
import { loadTransitions } from '../domain/transition-repository';
import { StaffNotificationService } from '../../notifications/application/staff-notification.service';
import { evaluationStagesOf, holdsStage, nextStageOf } from '../domain/evaluation-stages';
import { scopesForPermit, stagesForPermit } from '../domain/issuing-office';
import { isDraftReference } from '../domain/references';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { nextApplicationReference } from '../../lgu-settings/application/numbers';

/**
 * Moves an application, and records everything that follows, atomically.
 *
 * The decision is made by the pure engine; this class does the two things the
 * engine deliberately cannot: read the snapshot, and commit the consequences.
 *
 * Everything happens in ONE transaction — the status change, the audit event,
 * and the notifications. That is what makes "a committed transition always
 * notifies, and a rolled-back one never does" true rather than aspirational. A
 * notification sent outside the transaction can be sent for a transition that
 * then fails, which tells an applicant their permit is ready when it is not.
 */

export type TransitionResult =
  | {
      readonly ok: true;
      readonly status: LifecycleStatus;
      readonly version: number;
      /** True when this call did nothing because the same key already had. */
      readonly replayed?: boolean;
    }
  | { readonly ok: false; readonly refusal: Refusal }
  /** The same idempotency key was used for a different request. */
  | { readonly ok: false; readonly reused: true };

/** One move in a `followOn` chain: who makes it, and to where. */
export interface FollowOnHop {
  readonly caller: Caller;
  readonly to: LifecycleStatus;
}

export interface FollowOnResult {
  /** Where the application stands after the chain, whether or not every hop landed. `null` only if it does not exist. */
  readonly status: LifecycleStatus | null;
  /** The first hop that was refused, if any. Hops before it landed; hops after it were not attempted. */
  readonly stoppedAt: { readonly to: LifecycleStatus; readonly refusal: Refusal | { readonly kind: 'reused' } } | null;
}

interface SnapshotRow {
  id: string;
  applicant_account_id: string;
  lifecycle_status: LifecycleStatus;
  permit_type: string;
  version: number;
  identity_document_verified: boolean;
  required_documents_present: boolean;
  open_instruction_count: number;
  returned_documents_outstanding: number;
  evaluations_complete: boolean;
  order_of_payment_issued: boolean;
  payment_proof_submitted: boolean;
  payment_verified: boolean;
  permit_generated: boolean;
  permit_released: boolean;
  delivery_status: string | null;
}

/**
 * One query assembles every fact a transition decision depends on.
 *
 * Deliberately one round trip rather than eight: the snapshot must be
 * internally consistent, and eight separate reads can straddle another
 * officer's commit and produce a decision about a state that never existed.
 */
const SNAPSHOT_SQL = `
  select
    a.id,
    acc.id as applicant_account_id,
    a.lifecycle_status,
    a.permit_type,
    a.version,
    exists (
      -- Not '%identity%' — no permit type's real checklist has ever used
      -- that word (checked against both portals' full requirements-catalog.ts,
      -- 19 permit types plus the generic fallback): "Valid Government-Issued
      -- ID of Applicant/Owner", "Valid ID of Applicant and Owner of Lot",
      -- "Valid Government ID". This precondition could never once have been
      -- satisfied — every application has been stuck at Document
      -- Verification since the day this rule shipped, first caught live
      -- while walking a real citizen's Fencing Permit application through
      -- the real transition. 'valid%id' is the substring every real variant
      -- actually shares.
      select 1 from documents d
       where d.application_id = a.id and d.label ilike '%valid%id%'
         and d.status = 'Approved' and d.scan_cleared
    ) as identity_document_verified,
    not exists (
      select 1 from documents d
       where d.application_id = a.id and d.status in ('Missing', 'Rejected')
    ) as required_documents_present,
    (
      select count(*)::int from instruction_items ii
        join letters_of_instruction l on l.id = ii.letter_id
       where l.application_id = a.id and ii.resolved_at is null
    ) as open_instruction_count,
    (
      -- Returned by the office and not yet superseded by a replacement.
      select count(*)::int from documents d
       where d.application_id = a.id and d.deleted_at is null
         and d.review_status in ('Revision Required', 'Rejected')
         and not exists (
           select 1 from documents n
            where n.supersedes_document_id = d.id and n.deleted_at is null
         )
    ) as returned_documents_outstanding,
    -- Every stage THIS application goes through has passed (migration 060:
    -- a stage with nothing on its checklist to check is not one of them).
    not exists (
      select 1 from unnest(application_evaluation_stages(a.required_documents)) as s(stage)
       where not exists (
         select 1 from evaluations e
          where e.application_id = a.id and e.stage = s.stage and e.result = 'Passed')
    ) as evaluations_complete,
    exists (
      select 1 from orders_of_payment o
       where o.application_id = a.id and o.superseded_at is null
    ) as order_of_payment_issued,
    exists (select 1 from payments p where p.application_id = a.id) as payment_proof_submitted,
    -- Paid, not "ever verified" (finding of 18 Nov 2026): a Reversed or
    -- Refunded payment keeps its verified_at as evidence (migration 020), and
    -- counting it let an application whose money never arrived be approved
    -- and its permit generated.
    exists (
      select 1 from payments p where p.application_id = a.id and p.status = 'Paid'
    ) as payment_verified,
    exists (select 1 from generated_permits g where g.application_id = a.id) as permit_generated,
    exists (
      select 1 from permit_releases r
       where r.application_id = a.id and r.released_at is not null
    ) as permit_released,
    (select d.status from permit_deliveries d where d.application_id = a.id) as delivery_status
  from applications a
  join applicants ap on ap.id = a.applicant_id
  join accounts acc on acc.id = ap.account_id
  where a.id = $1
`;

export class LifecycleService {
  private readonly audit: AuditService;
  private readonly staffNotices: StaffNotificationService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    staffNotices?: StaffNotificationService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    // Constructed by default rather than left optional. A collaborator that is
    // allowed to be absent does nothing quietly when it is, and "no officer was
    // told" is not a state this should be able to reach by omission.
    this.staffNotices = staffNotices ?? new StaffNotificationService(db);
  }

  async snapshot(applicationId: string, client: SqlClient = this.db): Promise<ApplicationSnapshot | null> {
    if (!/^[0-9a-fA-F-]{36}$/.test(applicationId)) return null;
    const result = await client.query<SnapshotRow>(SNAPSHOT_SQL, [applicationId]);
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      applicantAccountId: row.applicant_account_id,
      status: row.lifecycle_status,
      permitType: row.permit_type,
      version: row.version,
      identityDocumentVerified: row.identity_document_verified,
      requiredDocumentsPresent: row.required_documents_present,
      openInstructionCount: row.open_instruction_count,
      returnedDocumentsOutstanding: row.returned_documents_outstanding,
      evaluationsComplete: row.evaluations_complete,
      orderOfPaymentIssued: row.order_of_payment_issued,
      paymentProofSubmitted: row.payment_proof_submitted,
      paymentVerified: row.payment_verified,
      permitGenerated: row.permit_generated,
      permitReleased: row.permit_released,
      deliveryStatus: row.delivery_status,
    };
  }

  async transition(options: {
    applicationId: string;
    caller: Caller;
    to: LifecycleStatus;
    expectedVersion?: number;
    remarks?: string;
    /**
     * Optional here and required by the transport. The domain accepts a move
     * without one so a test or a background job can make it; a human clicking
     * a button always has one, and the transport is where that is enforced.
     */
    idempotencyKey?: string;
    /**
     * The applicant is sending a returned application back
     * (POST /applications/:id/resubmit), and doing so IS their answer to the
     * Letter of Instruction the return issued. The open letter must not
     * refuse its own answer, so `all-instructions-resolved` is judged as met
     * and the items are closed -- but only once the move has succeeded, in
     * the same transaction, so a refused send-back leaves the letter open.
     * Every other precondition (returned-documents-replaced included) applies.
     */
    answersOpenInstructions?: boolean;
    /**
     * A transaction the caller already holds, for a move that is part of a
     * larger act and must commit or roll back with it: a payment reversed or
     * refunded moves its application back to awaiting payment in the same
     * transaction (migration 076). Both clients run a nested `transaction()`
     * flat inside the outer one, so every write below joins it. A refused
     * move writes nothing, and the caller decides whether to roll back.
     */
    within?: SqlClient;
  }): Promise<TransitionResult> {
    const { applicationId, caller, to, expectedVersion, remarks, idempotencyKey } = options;
    const answering = options.answersOpenInstructions === true && caller.kind === 'applicant'
      && to === 'Under Evaluation';
    const digest = requestDigest({ applicationId, to, remarks: remarks ?? null });

    return (options.within ?? this.db).transaction(async (tx) => {
      if (idempotencyKey !== undefined) {
        const seen = await lookup<{ status: LifecycleStatus; version: number }>(tx, {
          accountId: caller.accountId, key: idempotencyKey,
          operation: 'application.transition', digest,
        });
        if (seen.kind === 'mismatch') return { ok: false, reused: true };
        if (seen.kind === 'replay') {
          // The officer's first attempt did happen; only its answer was lost.
          // Telling them so is the whole point -- the alternative is a 412 that
          // blames a colleague for their own click.
          return { ok: true, ...seen.previous.body, replayed: true };
        }
      }

      // Locked for the duration. Without this, two officers reading the same
      // version both decide "allowed" and the second overwrites the first --
      // the version column would catch it, but only after both had already
      // written their audit events and notifications.
      const locked = await tx.query<{ id: string }>(
        'select id from applications where id = $1 for update',
        [applicationId],
      );
      if (locked.rows.length === 0) {
        return { ok: false, refusal: { kind: 'stale-version', expected: expectedVersion ?? 0, actual: -1 } };
      }

      const read = await this.snapshot(applicationId, tx);
      const snapshot = read !== null && answering && read.status === 'Revision Required'
        ? { ...read, openInstructionCount: 0 }
        : read;
      if (snapshot === null) {
        return { ok: false, refusal: { kind: 'stale-version', expected: expectedVersion ?? 0, actual: -1 } };
      }

      // Read inside the transaction, so a decision is made against the rules
      // as they stand at that moment. Not cached: an LGU that edits the
      // lifecycle and finds the next transition still refused by the old table
      // would reasonably conclude the edit did not work, and a cache invalidated
      // by hand is a cache that is wrong on the day it matters.
      // THE FORMS ALLOW-LIST, on the write path.
      //
      // Checked here rather than in the transport: this is inside the
      // transaction and after the row lock, so the permit type being judged is
      // the one the move will actually apply to. It refuses identically whether
      // the application exists or not — an officer probing outside their forms
      // learns nothing from the shape of the answer, which is why it reuses
      // `not-permitted` rather than introducing a refusal only they would see.
      if (caller.kind === 'staff') {
        const allowed = await tx.query<{ permit_type: string }>(
          `select p.permit_type from staff_permit_access p
            where p.account_id = $1 and p.permit_type = $2`,
          [caller.accountId, snapshot.permitType],
        );
        if (allowed.rows.length === 0) {
          return {
            ok: false,
            refusal: {
              kind: 'not-permitted' as const,
              from: snapshot.status,
              to,
              reason: 'wrong-actor' as const,
              requiredScope: `forms:${snapshot.permitType}`,
            },
          };
        }
      }

      const rules = await loadTransitions(tx);

      // THE ISSUING OFFICE (issuing-office.ts): a zoning clearance's issuing
      // moves are the Zoning team's, so `staff:approve` and the Final Approval
      // stage are judged as they apply to this permit type -- held by its
      // Zoning officers, not by the Building Official.
      const heldStages = caller.kind === 'staff' ? await evaluationStagesOf(tx, caller.accountId) : [];
      const actor: Caller = caller.kind === 'staff'
        ? { ...caller, scopes: scopesForPermit(caller.scopes, heldStages, snapshot.permitType) }
        : caller;

      // THE STAGE ASSIGNMENT, on the write path (migration 057). A move that
      // needs `staff:evaluate` belongs to whoever holds the stage the
      // application is on: out of Document Verification, the Initial
      // evaluator's; out of Under Evaluation, the officer of the stage it is
      // waiting on — so a Fire Safety evaluator cannot send an application
      // back for revision while it sits at Zoning. Checked only when the rule
      // would otherwise apply; everything else is the engine's to decide.
      const rule = rules.find((candidate) => candidate.from === snapshot.status && candidate.to === to);
      if (caller.kind === 'staff' && rule?.requires === 'staff:evaluate') {
        const stage = snapshot.status === 'Document Verification'
          ? 'Initial'
          : snapshot.status === 'Under Evaluation' ? await nextStageOf(tx, applicationId) : null;
        if (stage !== null && !holdsStage(stagesForPermit(heldStages, snapshot.permitType), stage)) {
          return {
            ok: false,
            refusal: {
              kind: 'not-permitted' as const,
              from: snapshot.status,
              to,
              reason: 'wrong-stage' as const,
              requiredScope: `evaluation-stage:${stage}`,
              stage,
            },
          };
        }
      }

      const decision = decide({
        rules,
        snapshot,
        caller: actor,
        to,
        now: this.clock(),
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        ...(remarks === undefined ? {} : { remarks }),
      });

      if (!decision.ok) {
        // A refused move must leave no trace of having happened, beyond the
        // security audit the transport layer writes for the attempt itself.
        return { ok: false, refusal: decision.refusal };
      }

      // The database trigger writes the timeline row and bumps the version, so
      // this update is the single source of both. Guarding on the version we
      // decided against closes the window between the read and the write.
      // The trigger has no column on `applications` to read the remarks
      // from, so they are staged here as a transaction-local setting it
      // reads while building the `application_transitions` row.
      await tx.query('select set_config($1, $2, true)', ['app.transition_remarks', remarks ?? '']);
      // A Draft leaving Draft is being filed for the first time --
      // submitted_at_matches_status (migration 003) requires submitted_at
      // non-null the instant lifecycle_status isn't 'Draft', and nothing
      // else on this row ever sets it. "submitted_at is null" rather than
      // "to <> 'Draft'"/"from = 'Draft'" so this is a no-op for every OTHER
      // transition, where it is already set and must stay the original
      // filing date, not move.
      const filedAt = this.clock();
      const updated = await tx.query<{ reference_number: string }>(
        `update applications
            set lifecycle_status = $1,
                updated_by = $2,
                pledge_suspended_since = case when $3 then now() else null end,
                submitted_at = case when submitted_at is null then $6 else submitted_at end
          where id = $4 and version = $5
          returning reference_number`,
        [to, caller.accountId, decision.outcome.pledgeSuspended, applicationId, snapshot.version, filedAt],
      );

      if (updated.rowCount === 0) {
        return {
          ok: false,
          refusal: { kind: 'stale-version', expected: snapshot.version, actual: -1 },
        };
      }

      // A draft takes its official number as it is filed (TC-37,
      // references.ts), only once the move above has actually happened, so a
      // refused or stale move issues none. The number is the LGU's application
      // format (lgu-settings/application/numbers.ts).
      if (to === 'Submitted' && isDraftReference(updated.rows[0]?.reference_number)) {
        const settings = await new LguSettingsService(this.db).current(tx);
        await tx.query('update applications set reference_number = $2 where id = $1',
          [applicationId, await nextApplicationReference(tx, settings, filedAt)]);
      }

      if (answering && snapshot.status === 'Revision Required') {
        await tx.query(
          `update instruction_items set resolved_at = $2, response = coalesce(response, 'Sent back to the office.')
            where resolved_at is null
              and letter_id in (select id from letters_of_instruction where application_id = $1)`,
          [applicationId, this.clock()],
        );
      }

      await this.recordEvents(tx, decision.outcome.events, caller, snapshot);

      // TAB 14 / D-7. Told with the SAME rules the move was decided under, so a
      // workflow edit landing between the two cannot make the notice and the
      // transition disagree about who is waiting. Inside the transaction for
      // the same reason the applicant's notice is: an officer sent to an
      // application that rolled back is worse than not being told.
      {
        const reference = await tx.query<{ reference_number: string }>(
          'select reference_number from applications where id = $1', [applicationId],
        );
        await this.staffNotices.announceArrival({
          tx,
          applicationId,
          reference: reference.rows[0]?.reference_number ?? applicationId,
          status: to,
          rules,
          // Never told about their own act. An officer who has just moved an
          // application knows where it is.
          actingAccountId: caller.accountId,
          permitType: snapshot.permitType,
        });
      }

      // Returning an application for revision IS issuing a Letter of
      // Instruction: the letter is what the applicant answers, and answering it
      // (`InstructionResponseService`, POST .../instructions/:id/resubmit) is
      // the ONLY move out of Revision Required an applicant can make. Until
      // 2026-09-27 nothing in production wrote a letter, so every application
      // an officer returned was stuck -- found live: the citizen was told to
      // "open the Letter of Instruction", had none to open, and no officer
      // could move the application on either.
      if (to === 'Revision Required' && caller.kind === 'staff') {
        await this.issueLetter(tx, applicationId, caller.accountId, remarks);
      }

      const result = { status: to, version: decision.outcome.nextVersion };
      if (idempotencyKey !== undefined) {
        // Inside the same transaction as the move. Recorded outside one, a
        // rolled-back transition leaves a key that replays a result nothing
        // produced.
        await remember(tx, {
          accountId: caller.accountId, key: idempotencyKey,
          operation: 'application.transition', digest, status: 200, body: result,
        });
      }

      return { ok: true, ...result };
    });
  }

  /**
   * One letter, one item: the officer's remarks are what the applicant must
   * address. An earlier letter still open on this application is closed
   * first -- a second return supersedes the first, and leaving its items open
   * would count them against the applicant forever.
   */
  private async issueLetter(
    tx: SqlClient, applicationId: string, officerId: string, remarks: string | undefined,
  ): Promise<void> {
    const now = this.clock();
    await tx.query(
      `update instruction_items set resolved_at = $2, response = coalesce(response, 'Superseded by a later return.')
        where resolved_at is null
          and letter_id in (select id from letters_of_instruction where application_id = $1 and closed_at is null)`,
      [applicationId, now],
    );
    await tx.query(
      'update letters_of_instruction set closed_at = $2 where application_id = $1 and closed_at is null',
      [applicationId, now],
    );
    const letter = await tx.query<{ id: string }>(
      `insert into letters_of_instruction (application_id, issued_at, issued_by)
       values ($1, $2, $3) returning id`,
      [applicationId, now, officerId],
    );
    const obo = (await new LguSettingsService(this.db).current(tx)).offices.obo.name;
    const remark = (remarks ?? '').trim()
      || `The office returned this application for revision. Contact the ${obo} for what to change.`;
    await tx.query(
      `insert into instruction_items (letter_id, subject, remark) values ($1, $2, $3)`,
      [letter.rows[0]!.id, 'What the office needs', remark],
    );
  }

  /**
   * The moves an act IMPLIES, made right after it.
   *
   * Issuing an Order of Payment is what "Assessed" means; verifying a payment
   * is what "Payment Verified" means; generating a permit is what "Permit
   * Generated" means. Until 2026-09-20 each of those acts wrote its own row
   * and left `lifecycle_status` where it was, so an officer had to find the
   * matching entry in a status menu and click it — and when they did not,
   * the application sat one invisible step behind what had actually
   * happened to it. Found live: every evaluation stage passed and the Order
   * of Payment issued, and the application still read "Under Evaluation".
   *
   * Semantics, so every route uses this the same way:
   *
   * - Best-effort, never thrown. The act itself is already committed by the
   *   time this runs; a refused status move must not turn a receipted
   *   payment or an issued permit into an error the officer reads as "that
   *   failed". The caller logs `stoppedAt` and reports `status`.
   * - Tolerant of a move already made. If the application is already AT one
   *   of the hops — an officer clicked "Send to Payment Verification" by
   *   hand a moment earlier — the chain resumes from the hop after it
   *   rather than being refused for repeating it.
   * - In order, stopping at the first refusal. Every hop after a refused one
   *   depends on it, so attempting them would only produce more refusals.
   * - No idempotency key: the act that triggered this carries its own, and
   *   a replay of that act does not call this (see each route).
   */
  async followOn(options: {
    applicationId: string;
    hops: readonly FollowOnHop[];
  }): Promise<FollowOnResult> {
    const { applicationId, hops } = options;
    let current = (await this.snapshot(applicationId))?.status ?? null;
    if (current === null) return { status: null, stoppedAt: null };

    // Resume after the hop the application already stands at, if any.
    const alreadyAt = hops.findIndex((hop) => hop.to === current);
    for (const hop of hops.slice(alreadyAt + 1)) {
      const moved = await this.transition({ applicationId, caller: hop.caller, to: hop.to });
      if (!moved.ok) {
        return {
          status: current,
          stoppedAt: { to: hop.to, refusal: 'refusal' in moved ? moved.refusal : { kind: 'reused' } },
        };
      }
      current = moved.status;
    }
    return { status: current, stoppedAt: null };
  }

  /**
   * Writes the audit event and queues the notifications, inside the caller's
   * transaction.
   *
   * The notification rows are the transactional outbox: committed with the
   * status change, delivered afterwards by a separate reader (TAB 08). That is
   * the only arrangement in which "exactly once, and only if it happened" holds
   * across a process crash.
   */
  private async recordEvents(
    tx: SqlClient,
    events: readonly DomainEvent[],
    caller: Caller,
    snapshot: ApplicationSnapshot,
  ): Promise<void> {
    for (const event of events) {
      if (event.type === 'application.transitioned') {
        // Chained, so removing this row later breaks every row after it.
        await this.audit.append(
          {
            action: 'application.transitioned',
            subjectType: 'application',
            subjectId: snapshot.id,
            outcome: 'allowed',
            actorAccountId: caller.accountId,
            actorRole: caller.kind,
            beforeState: { status: event.payload.from },
            afterState: { status: event.payload.to, remarks: event.payload.remarks ?? null },
          },
          tx,
        );
        continue;
      }

      // The copy comes from the catalog, which is the closed list of things the
      // LGU says to an applicant. A type with no catalog entry writes nothing
      // rather than an improvised message — the LGU must be able to account for
      // exactly what it told someone.
      const catalogEntry = entryFor(event.type);
      if (catalogEntry === undefined) continue;

      await tx.query(
        `insert into notifications (account_id, type, application_id, title, body, deep_link)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          snapshot.applicantAccountId,
          event.type,
          snapshot.id,
          catalogEntry.title,
          catalogEntry.body,
          deepLinkFor(catalogEntry, snapshot.id),
        ],
      );
    }
  }
}
