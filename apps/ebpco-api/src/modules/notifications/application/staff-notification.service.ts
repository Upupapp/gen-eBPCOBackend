import { SqlClient } from '../../../persistence/sql-client';
import { ROLE_SCOPES, StaffRole } from '../../identity/domain/account';
import { LifecycleStatus, TransitionRule } from '../../applications/domain/lifecycle';
import { StaffNotice, awaitingYou, awaitingYourStage } from '../domain/staff-catalog';
import { RecipientDecision, recipientsFor, recipientsWhenApplicantStalls } from '../domain/staff-recipients';
import { ISSUING_SCOPE } from '../../applications/domain/issuing-office';
import { ZONING_CLEARANCE } from '../../applications/domain/teams';
import { EvaluationStage, nextStageOf } from '../../applications/domain/evaluation-stages';
import { loadTransitions } from '../../applications/domain/transition-repository';

/**
 * The roles that decide an evaluation stage at all: recording one needs
 * `staff:evaluate` (POST .../evaluations). A stage assignment on an account
 * without it -- a cashier given a stage by mistake -- is not a queue.
 */
const STAGE_DECIDING_ROLES: readonly StaffRole[] = (Object.keys(ROLE_SCOPES) as StaffRole[])
  .filter((role) => ROLE_SCOPES[role].includes('staff:evaluate'));

/** Whose assignment decides `stage`: a zoning clearance's Final Approval is its Zoning officers' (issuing-office.ts). */
function deciderStage(stage: EvaluationStage, permitType: string | undefined): EvaluationStage {
  return permitType === ZONING_CLEARANCE && stage === 'Final Approval' ? 'Zoning' : stage;
}

/**
 * Writing to an officer's worklist. TAB 14, owner decision D-7.
 *
 * Every write here takes the CALLER'S transaction. A notice that an application
 * is waiting, committed for a transition that then rolled back, sends an officer
 * to an application that is not where they were told it is — and the reverse,
 * a transition committed with the notice lost, leaves a queue nobody knows
 * about. The applicant pipeline settled this the same way.
 */

export interface StaffNotificationRow {
  readonly id: string;
  readonly type: string;
  readonly applicationId: string | null;
  readonly routedToRole: string;
  readonly title: string;
  readonly body: string;
  readonly deepLink: string | null;
  readonly createdAt: string;
  readonly readAt: string | null;
}

export class StaffNotificationService {
  constructor(
    private readonly db: SqlClient,
    /**
     * Called when a notice was routed to real roles and reached NO account.
     *
     * That is not a rare edge: an LGU that has not created a receiving officer,
     * or whose only one is disabled, gets applications arriving in a queue
     * nobody is told about. Nothing else in the system would say so -- the
     * transition succeeds, the routing is correct, and the inbox is simply
     * empty. Surfaced rather than counted, because a count nobody reads is the
     * same as no count.
     */
    private readonly onNobodyToTell:
      (status: string, roles: readonly string[]) => void = () => undefined,
  ) {}

  /**
   * Tells whoever is now waiting on this application that it is waiting.
   *
   * Called after a status change, with the rules the change was decided under —
   * passed in rather than re-read, so the notice and the transition cannot
   * disagree about what the workflow said at that moment.
   */
  async announceArrival(options: {
    tx: SqlClient;
    applicationId: string;
    reference: string;
    status: LifecycleStatus;
    rules: readonly TransitionRule[];
    /** The officer who made the move: never told about their own act. */
    actingAccountId: string | null;
    /** The application's permit type: a zoning clearance's issuing steps are its Zoning officers'. */
    permitType?: string;
  }): Promise<number> {
    const { tx, applicationId, reference, status, rules, actingAccountId } = options;

    const routed = recipientsFor(status, rules);

    // -- An application waiting on an evaluation stage (migration 057) --
    //
    // Routed to the officers assigned THAT stage, not to a whole role. By role
    // alone, Document Verification told every evaluator -- the Zoning, Fire
    // Safety and OBO teams included, though only the Initial stage's holder
    // can move it (LifecycleService refuses everyone else 'wrong-stage') --
    // and Under Evaluation told the assessors, whose move waits until every
    // stage has passed. The team whose stage it actually was heard nothing.
    const stage = await this.stageWaitedOn(tx, applicationId, status, routed);
    if (stage !== null) {
      const holders = deciderStage(stage, options.permitType);
      const written = await this.writeToStage(
        tx, holders, awaitingYourStage(reference, status, stage, applicationId), applicationId, actingAccountId);
      if (written === 0 && !await this.anyoneHoldsStage(tx, holders)) {
        this.onNobodyToTell(status, [`evaluation-stage:${holders}`]);
      }
      return written;
    }
    // A zoning clearance is issued by the Zoning team, not the Building
    // Official (issuing-office.ts): its approve-and-generate steps are told to
    // the evaluators who decide its Zoning stage instead.
    const zoningIssues = options.permitType === ZONING_CLEARANCE && routed.awaiting?.requires === ISSUING_SCOPE;
    const decision = zoningIssues
      ? { ...routed, roles: routed.roles.filter((role) => role !== 'building-official') }
      : routed;
    if (decision.roles.length === 0 && !zoningIssues) return 0;

    const notice = awaitingYou(reference, status, applicationId);
    let written = 0;
    for (const role of decision.roles) {
      written += await this.writeTo(tx, role, notice, applicationId, actingAccountId);
    }
    if (zoningIssues) written += await this.writeTo(tx, 'evaluator', notice, applicationId, actingAccountId, 'Zoning');

    // Zero is not automatically wrong -- the only holder may be the officer who
    // just made the move, and not telling them is deliberate. It is wrong when
    // the role has no enabled account at all, which is the case worth naming.
    if (written === 0 && !await this.anyoneHolds(tx, decision.roles)) {
      this.onNobodyToTell(status, decision.roles);
    }
    return written;
  }

  /**
   * Tells the next team once an evaluation stage has PASSED (EvaluationService).
   *
   * Passing a stage is not a status change, so nothing else announced it: the
   * Fire Safety team never heard that Zoning had cleared an application for
   * them, and nobody told the assessors when the last stage passed. Answered
   * exactly as an arrival at Under Evaluation would be now -- the next stage's
   * team, or, with every stage passed, whoever makes the next move (the
   * assessors) -- and only while the application is Under Evaluation: a stage
   * passed at Document Verification is followed by the move that announces it.
   */
  async announceStagePassed(options: {
    tx: SqlClient; applicationId: string; actingAccountId: string | null;
  }): Promise<number> {
    const found = await options.tx.query<{ reference_number: string; lifecycle_status: string; permit_type: string }>(
      'select reference_number, lifecycle_status, permit_type from applications where id = $1',
      [options.applicationId],
    );
    const row = found.rows[0];
    if (row === undefined || row.lifecycle_status !== 'Under Evaluation') return 0;
    return this.announceArrival({
      tx: options.tx,
      applicationId: options.applicationId,
      reference: row.reference_number,
      status: 'Under Evaluation',
      rules: await loadTransitions(options.tx),
      actingAccountId: options.actingAccountId,
      permitType: row.permit_type,
    });
  }

  /**
   * The evaluation stage an arrival waits on, or null when it waits on none.
   * The same reading LifecycleService's stage gate makes: out of Document
   * Verification (when that move needs `staff:evaluate`) the Initial stage; out
   * of Under Evaluation the first of its stages not yet passed -- null once all
   * have, when the next move (Assessed) is the assessors' again.
   */
  private async stageWaitedOn(
    tx: SqlClient, applicationId: string, status: LifecycleStatus, routed: RecipientDecision,
  ): Promise<EvaluationStage | null> {
    if (status === 'Document Verification') {
      return routed.awaiting?.requires === 'staff:evaluate' ? 'Initial' : null;
    }
    if (status === 'Under Evaluation') return nextStageOf(tx, applicationId);
    return null;
  }

  /** Whether any enabled officer who decides stages is assigned this one -- the actor included, as `anyoneHolds`. */
  private async anyoneHoldsStage(tx: SqlClient, stage: EvaluationStage): Promise<boolean> {
    const held = await tx.query<{ one: number }>(
      `select 1 as one from accounts a
         join staff_evaluation_stages s on s.account_id = a.id and s.stage = $1
        where a.kind = 'staff' and a.disabled_at is null
          and exists (select 1 from account_roles r where r.account_id = a.id and r.role = any($2))
        limit 1`,
      [stage, [...STAGE_DECIDING_ROLES]],
    );
    return held.rows.length > 0;
  }

  /**
   * Every enabled officer assigned `stage` who decides stages at all, once
   * each however many roles they hold. `routed_to_role` records the stage
   * (`evaluation-stage:Zoning`), the same spelling the lifecycle's own
   * 'wrong-stage' refusal uses for what was required.
   */
  private async writeToStage(
    tx: SqlClient, stage: EvaluationStage, notice: StaffNotice,
    applicationId: string, exceptAccountId: string | null,
  ): Promise<number> {
    const result = await tx.query<{ id: string }>(
      `insert into staff_notifications
         (account_id, type, application_id, routed_to_role, title, body, deep_link)
       select a.id, $1, $2, $3, $4, $5, $6
         from accounts a
         join staff_evaluation_stages s on s.account_id = a.id and s.stage = $7
        where a.kind = 'staff'
          and a.disabled_at is null
          and ($8::uuid is null or a.id <> $8)
          and exists (select 1 from account_roles r where r.account_id = a.id and r.role = any($9))
       on conflict do nothing
       returning id`,
      [notice.type, applicationId, `evaluation-stage:${stage}`, notice.title, notice.body, notice.deepLink,
       stage, exceptAccountId, [...STAGE_DECIDING_ROLES]],
    );
    return result.rows.length;
  }

  /**
   * Tells whoever must now decide, because the applicant has stopped.
   *
   * Routed by `recipientsWhenApplicantStalls` rather than `recipientsFor`: at
   * `Assessed` nobody is waiting in the ordinary course, and that is exactly
   * the status an overdue Order sits in.
   */
  async announceStall(options: {
    tx: SqlClient;
    applicationId: string;
    status: LifecycleStatus;
    rules: readonly TransitionRule[];
    notice: StaffNotice;
  }): Promise<number> {
    const decision = recipientsWhenApplicantStalls(options.status, options.rules);
    if (decision.roles.length === 0) {
      this.onNobodyToTell(options.status, decision.roles);
      return 0;
    }

    let written = 0;
    for (const role of decision.roles) {
      // No actor to exclude: a scheduled sweep is not an officer, and there is
      // nobody who already knows.
      written += await this.writeTo(options.tx, role, options.notice, options.applicationId, null);
    }
    if (written === 0 && !await this.anyoneHolds(options.tx, decision.roles)) {
      this.onNobodyToTell(options.status, decision.roles);
    }
    return written;
  }

  /**
   * A notice to every member of staff, addressed to nobody's queue in particular.
   *
   * One statement over accounts rather than a loop over roles: an officer who
   * holds two roles is one person, and looping would tell them twice. The
   * unique index cannot catch that, because it only covers notices about an
   * application and this kind has none.
   */
  async announceToAll(
    tx: SqlClient, notice: StaffNotice, exceptAccountId: string | null,
  ): Promise<number> {
    const result = await tx.query<{ id: string }>(
      `insert into staff_notifications
         (account_id, type, application_id, routed_to_role, title, body, deep_link)
       select distinct a.id, $1, null::uuid, 'all', $2, $3, $4
         from accounts a
        where a.kind = 'staff'
          and a.disabled_at is null
          and ($5::uuid is null or a.id <> $5)
       returning id`,
      [notice.type, notice.title, notice.body, notice.deepLink, exceptAccountId],
    );
    return result.rows.length;
  }

  /**
   * Whether ANY enabled staff account holds one of these roles -- the actor
   * included, deliberately.
   *
   * The question is "is there an officer for this work", not "was anyone
   * notified". An office with one receiving officer who has just moved the
   * application has an officer; they were not told because they already know.
   * Excluding the actor here made every such move warn, which would have
   * trained an operator to ignore the one warning that means an application is
   * stuck in a queue with nobody to work it.
   */
  private async anyoneHolds(tx: SqlClient, roles: readonly string[]): Promise<boolean> {
    const held = await tx.query<{ one: number }>(
      `select 1 as one from accounts a
         join account_roles r on r.account_id = a.id
        where r.role = any($1) and a.kind = 'staff' and a.disabled_at is null
        limit 1`,
      [[...roles]],
    );
    return held.rows.length > 0;
  }

  /** `stage`: only the holders of `role` who decide that evaluation stage. */
  private async writeTo(
    tx: SqlClient, role: StaffRole, notice: StaffNotice,
    applicationId: string | null, exceptAccountId: string | null, stage: string | null = null,
  ): Promise<number> {
    const result = await tx.query<{ id: string }>(
      `insert into staff_notifications
         (account_id, type, application_id, routed_to_role, title, body, deep_link)
       select a.id, $1, $2, $3, $4, $5, $6
         from accounts a
         join account_roles r on r.account_id = a.id
        where r.role = $7
          and a.kind = 'staff'
          -- Disabled and erased accounts are not queues. An application routed
          -- to a departed officer is an application nobody is told about, and
          -- the count returned here is what makes that visible.
          and a.disabled_at is null
          and ($8::uuid is null or a.id <> $8)
          and ($9::text is null or exists (select 1 from staff_evaluation_stages s
                                            where s.account_id = a.id and s.stage = $9))
       -- The partial unique index carries the rule: at most one UNREAD notice
       -- per officer per application. A re-arrival the officer has already read
       -- about is news and is written; a second copy of something still sitting
       -- unread is not.
       on conflict do nothing
       returning id`,
      [notice.type, applicationId, role, notice.title, notice.body, notice.deepLink,
       role, exceptAccountId, stage],
    );
    return result.rows.length;
  }

  async inboxFor(accountId: string, limit: number): Promise<readonly StaffNotificationRow[]> {
    const rows = await this.db.query<{
      id: string; type: string; application_id: string | null; routed_to_role: string;
      title: string; body: string; deep_link: string | null;
      created_at: Date; read_at: Date | null;
    }>(
      `select id, type, application_id, routed_to_role, title, body, deep_link,
              created_at, read_at
         from staff_notifications
        where account_id = $1
        order by read_at is not null, created_at desc
        limit $2`,
      [accountId, limit],
    );

    return rows.rows.map((row) => ({
      id: row.id,
      type: row.type,
      applicationId: row.application_id,
      routedToRole: row.routed_to_role,
      title: row.title,
      body: row.body,
      deepLink: row.deep_link,
      createdAt: row.created_at.toISOString(),
      readAt: row.read_at === null ? null : row.read_at.toISOString(),
    }));
  }

  /**
   * Marks one notice read, for THIS officer only.
   *
   * Scoped by account in the statement rather than checked first: a read that
   * decides and a write that acts are two moments, and between them the notice
   * could belong to someone else. Returns whether a row moved, so a caller
   * cannot report success for a notice it did not own.
   */
  async markRead(accountId: string, notificationId: string, now: Date): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `update staff_notifications set read_at = $1
        where id = $2 and account_id = $3 and read_at is null
        returning id`,
      [now, notificationId, accountId],
    );
    return result.rows.length > 0;
  }

  async unreadCount(accountId: string): Promise<number> {
    const result = await this.db.query<{ n: string }>(
      'select count(*) as n from staff_notifications where account_id = $1 and read_at is null',
      [accountId],
    );
    return Number(result.rows[0]?.n ?? 0);
  }
}
