import { SqlClient } from '../../../persistence/sql-client';
import { displayNameSql } from '../../../common/standards/person-name';
import {
  currentCorrelationId, currentSourceAddress, normaliseSourceAddress,
} from '../../../common/correlation/correlation';
import { ChainVerdict, ChainableEvent, GENESIS, hashEntry, verifyChain } from '../domain/audit-chain';
import { positionOf } from '../../applications/domain/teams';

/**
 * Who an entry's actor is, for a reader (QA finding TC-02, 2026-10-03): the
 * System Logs said "staff" on every row, and an auditor could not tell which
 * officer received, assessed or approved anything. Joined at read time, never
 * written into the chain: the hashed entry keeps the account id, and a name
 * corrected later is the name shown.
 */
const ACTOR_COLUMNS = `
  coalesce(nullif(trim(acc.full_name), ''), nullif(${displayNameSql('ap')}, ''), acc.email) as actor_name,
  acc.kind as actor_kind,
  array(select r.role from account_roles r where r.account_id = acc.id) as actor_roles,
  array(select s.stage from staff_evaluation_stages s where s.account_id = acc.id) as actor_stages`;
const ACTOR_JOINS = `
  left join accounts acc on acc.id = e.actor_account_id
  left join applicants ap on ap.account_id = acc.id`;

interface ActorRow {
  actor_name: string | null;
  actor_kind: string | null;
  actor_roles: string[] | null;
  actor_stages: string[] | null;
}

function actorOf(row: ActorRow): { actorName: string | null; actorPosition: string | null } {
  return {
    actorName: row.actor_name,
    actorPosition: positionOf(row.actor_kind, row.actor_roles ?? [], row.actor_stages ?? []),
  };
}

/**
 * The append-only record of what this system did, and who to.
 *
 * Coverage is deliberately wider than mutations. NPC Circular 16-01 expects a
 * government agency to account for who VIEWED personal data, not only who
 * changed it, so a document read and a personal-data export are audited events
 * in their own right.
 *
 * ── One thing this comment used to claim and did not do ─────────────────
 *
 * It said a refused AUTHORISATION was audited -- "an attempt to reach another
 * applicant's record is exactly the thing anyone investigating an incident
 * wants to find". Nothing wrote one, and nothing had. Corrected here on
 * 2026-08-29 rather than left to read as a guarantee.
 *
 * D-6 shipped without it, because every append serialises on the chain head:
 * auditing every 403 would make audit volume REQUEST-scale and
 * attacker-controllable, letting a caller with one valid token queue appends
 * ahead of the ones inside real permit transactions.
 *
 * `appendOncePerWindow` is that bound, added 2026-08-30. See its own comment
 * for why a debounce is the right shape and what it deliberately gives up.
 */

export type AuditOutcome = 'allowed' | 'denied' | 'failed';

export interface AuditInput {
  readonly action: string;
  readonly subjectType:
    | 'application' | 'document' | 'payment' | 'order-of-payment' | 'account' | 'export'
    // A request to be granted staff access. Its own subject type because at the
    // moment it is raised there IS no account — recording it against one would
    // mean inventing a subject that does not exist, and a rejected request
    // never acquires one.
    | 'access-request'
    // A business registered at the counter (StaffBusinessRegistrationService).
    // Not `'account'`: the subject is the business, and its owner's account is
    // a side effect of creating it, not what the event is about.
    | 'business'
    // An import of the LGU's records from before eBPCO (RecordImportService).
    | 'record-import'
    // The LGU's settings, seal, photo and forms (LguSettingsService). There is
    // one LGU, so its entries carry no subject id.
    | 'lgu-settings';
  readonly subjectId: string | null;
  readonly outcome: AuditOutcome;
  readonly actorAccountId?: string | null;
  readonly actorRole?: string | null;
  readonly sourceAddress?: string | null;
  readonly beforeState?: unknown;
  readonly afterState?: unknown;
}

interface AuditRow {
  sequence: number;
  occurred_at: Date;
  actor_account_id: string | null;
  actor_role: string | null;
  action: string;
  subject_type: string;
  subject_id: string | null;
  outcome: AuditOutcome;
  correlation_id: string | null;
  before_state: unknown;
  after_state: unknown;
  entry_hash: string;
  previous_hash: string | null;
}

export class AuditService {
  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Appends one entry, chained to the last.
   *
   * Takes the chain head under a row lock, so two concurrent appends cannot
   * both claim the same predecessor. That serialises audit writes, which is a
   * real cost and the price of the chain meaning anything: two entries pointing
   * at one predecessor is indistinguishable from a forgery.
   *
   * Pass the caller's own transaction when one exists, so an audited act and
   * its record commit together or not at all. When none is passed, this opens
   * its OWN transaction rather than running the row lock as a standalone
   * statement, which is not the belt-and-braces it looks like -- `SELECT ...
   * FOR UPDATE` outside an explicit transaction auto-commits (and releases the
   * lock) the instant that one statement finishes, before the INSERT that was
   * supposed to be serialised behind it even runs. Two of the ~15 call sites
   * that never had a surrounding transaction to pass (identity.service.ts's
   * sign-in audit, profile-photo.service.ts's photo events) were making
   * exactly that unprotected call, silently, for as long as this method has
   * existed -- the unique index on `sequence` turns the resulting race into a
   * loud failure rather than a corrupted chain, but "loud failure under
   * concurrent sign-ins" is still the wrong answer for a codebase that treats
   * losing one audit entry as an acceptable outcome and colliding two as not.
   */
  async append(input: AuditInput, tx?: SqlClient): Promise<number> {
    if (tx === undefined) return this.db.transaction((inner) => this.append(input, inner));

    const head = await tx.query<{ last_hash: string; last_sequence: number }>(
      'select last_hash, last_sequence from audit_chain_head where id = 1 for update',
    );
    const previousHash = head.rows[0]?.last_hash ?? GENESIS;
    const sequence = Number(head.rows[0]?.last_sequence ?? 0) + 1;

    const event: ChainableEvent = {
      sequence,
      occurredAt: this.clock(),
      actorAccountId: input.actorAccountId ?? null,
      actorRole: input.actorRole ?? null,
      action: input.action,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      outcome: input.outcome,
      // Picked up from the request context rather than passed in, so an
      // audited act is tied to the request that caused it without every call
      // site having to remember.
      correlationId: currentCorrelationId() ?? null,
      beforeState: input.beforeState ?? null,
      afterState: input.afterState ?? null,
    };

    const entryHash = hashEntry(previousHash, event);

    await tx.query(
      `insert into audit_events
         (sequence, occurred_at, actor_account_id, actor_role, action, subject_type, subject_id,
          outcome, correlation_id, source_address, before_state, after_state, previous_hash, entry_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        sequence, event.occurredAt, event.actorAccountId, event.actorRole, event.action,
        event.subjectType, event.subjectId, event.outcome, event.correlationId,
        // Same reasoning as the correlation id above: taken from the request
        // context unless a caller states one, so an entry written deep in a
        // service still says where the act came from. The column has carried an
        // NPC Circular 16-01 basis since it was created and, until now, has
        // been null on every row in the table.
        normaliseSourceAddress(input.sourceAddress ?? currentSourceAddress() ?? undefined),
        event.beforeState === null ? null : JSON.stringify(event.beforeState),
        event.afterState === null ? null : JSON.stringify(event.afterState),
        previousHash, entryHash,
      ],
    );

    await tx.query(
      'update audit_chain_head set last_hash = $1, last_sequence = $2 where id = 1',
      [entryHash, sequence],
    );

    return sequence;
  }

  /** Walks the whole chain. Used by the integrity check and by an audit. */
  async verify(): Promise<ChainVerdict> {
    const rows = await this.db.query<AuditRow>(
      `select sequence, occurred_at, actor_account_id, actor_role, action, subject_type, subject_id,
              outcome, correlation_id, before_state, after_state, entry_hash, previous_hash
         from audit_events order by sequence`,
    );

    return verifyChain(
      rows.rows.map((row) => ({
        sequence: Number(row.sequence),
        occurredAt: row.occurred_at,
        actorAccountId: row.actor_account_id,
        actorRole: row.actor_role,
        action: row.action,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        outcome: row.outcome,
        correlationId: row.correlation_id,
        beforeState: row.before_state,
        afterState: row.after_state,
        entryHash: row.entry_hash,
        previousHash: row.previous_hash,
      })),
    );
  }

  /**
   * "What happened to this application", answerable without a database query.
   *
   * A product feature, not a DBA task: an officer asked by an applicant why
   * their permit took three weeks needs to be able to answer, and an answer
   * that requires a ticket to the IT unit is not one.
   */
  /**
   * The activity stream: what happened, across every subject.
   *
   * ── Metadata only, deliberately ─────────────────────────────────────────
   *
   * Like `historyOf`, this selects the WHO, WHAT and WHEN and never
   * `before_state` or `after_state`. Those columns carry whatever the act
   * changed — an application edit's before/after holds a street address, a
   * role change holds an officer's permissions — and an activity feed is the
   * wrong place to hand that out in bulk. Someone investigating one entry can
   * open the subject it names, where the existing authorisation applies.
   *
   * The protection is in the SELECT, not only in the mapping: a column that is
   * never fetched cannot be returned by a later edit that spreads the row.
   *
   * ── Paged on `sequence` ─────────────────────────────────────────────────
   *
   * The chain already has a strictly increasing key, which is what makes it a
   * chain. Paging on a timestamp would need a tiebreak for two events in the
   * same millisecond — the case this table was given `sequence` to solve.
   */
  /**
   * Appends at most one entry per actor per window.
   *
   * The bound `authorisation.refused` needed before it could be audited at all.
   * The problem it solves is not volume for its own sake: `append` takes the
   * chain head `for update`, so EVERY append is globally serialised, and an
   * unbounded one on the 403 path lets anyone with a single valid token queue
   * writes ahead of the appends inside real permit transactions. That is a
   * denial of service against the audit chain, reachable by an ordinary
   * applicant.
   *
   * A debounce rather than a counter, and the difference is worth stating. A
   * counter would need a row to increment per refusal -- a second write on the
   * same hot path, which is the problem again in a different table. This costs
   * ONE INDEXED READ per refusal, which takes no lock, and at most one chained
   * write per actor per window.
   *
   * What it gives up: the COUNT. An entry says "this account was being refused
   * around this time", not "it was refused 412 times". Sustained probing shows
   * as a run of entries one window apart, which is the shape an investigator
   * actually reads -- when it started and how long it went on. The exact number
   * is in the request logs, which is where request-scale facts belong.
   *
   * Keyed on the ACTOR alone, not the actor and the path. Keying on both would
   * let a sweep across fifty routes write fifty entries and hand the bound back.
   *
   * Two concurrent refusals can both find no recent entry and both append. That
   * race produces two rows instead of one, which is harmless -- the bound is
   * about orders of magnitude, and locking to prevent it would reintroduce the
   * serialisation this exists to avoid.
   */
  async appendOncePerWindow(
    input: AuditInput, windowSeconds: number, tx?: SqlClient,
  ): Promise<number | null> {
    if (input.actorAccountId === undefined || input.actorAccountId === null) {
      // Nothing to debounce on. An anonymous refusal cannot be attributed, so
      // it cannot be bounded per actor either -- and appending it unbounded is
      // exactly what this guards against.
      return null;
    }

    const since = new Date(this.clock().getTime() - windowSeconds * 1000);
    // The debounce READ never needs the caller's transaction -- the doc
    // comment above already accepts two concurrent refusals both finding
    // nothing and both appending, so there is nothing here worth serialising
    // against. Only `tx` (still possibly undefined) is forwarded to
    // `append()`, so its own internal locking still applies when no caller
    // transaction exists, exactly as an `append()` call without a debounce
    // in front of it now gets.
    const recent = await (tx ?? this.db).query<{ one: number }>(
      `select 1 as one from audit_events
        where action = $1 and actor_account_id = $2 and occurred_at >= $3
        limit 1`,
      [input.action, input.actorAccountId, since],
    );
    if (recent.rows.length > 0) return null;

    return this.append(input, tx);
  }

  async stream(filters: {
    action?: string;
    /** A named set of actions -- how D-6's access and security streams are read. */
    actions?: readonly string[];
    /** Everything EXCEPT these -- how the activity stream stays open-ended. */
    excludeActions?: readonly string[];
    subjectType?: string;
    actorAccountId?: string;
    from?: Date;
    to?: Date;
    limit?: number;
    before?: number;
  } = {}): Promise<{
    entries: ReadonlyArray<{
      sequence: number; occurredAt: Date; action: string; outcome: AuditOutcome;
      subjectType: string; subjectId: string | null;
      actorAccountId: string | null; actorRole: string | null;
      actorName: string | null; actorPosition: string | null;
      // Where the act came from. Null on everything written before D-6, and on
      // anything that reached the service outside a request context.
      sourceAddress: string | null;
    }>;
    nextCursor: number | null;
  }> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const values: unknown[] = [];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    const where: string[] = [];
    if (filters.action !== undefined) where.push(`e.action = ${bind(filters.action)}`);
    if (filters.actions !== undefined) {
      // An empty set must select NOTHING, not everything. `action = any('{}')`
      // is false for every row, which is the answer wanted; the guard is here
      // so a future caller passing [] cannot accidentally widen the query.
      where.push(`e.action = any(${bind([...filters.actions])})`);
    }
    if (filters.excludeActions !== undefined) {
      where.push(`e.action <> all(${bind([...filters.excludeActions])})`);
    }
    if (filters.subjectType !== undefined) where.push(`e.subject_type = ${bind(filters.subjectType)}`);
    if (filters.actorAccountId !== undefined) {
      where.push(`e.actor_account_id = ${bind(filters.actorAccountId)}`);
    }
    if (filters.from !== undefined) where.push(`e.occurred_at >= ${bind(filters.from)}`);
    if (filters.to !== undefined) where.push(`e.occurred_at < ${bind(filters.to)}`);
    if (filters.before !== undefined) where.push(`e.sequence < ${bind(filters.before)}`);

    const rows = await this.db.query<
      AuditRow & ActorRow & { subject_type: string; subject_id: string | null; source_address: string | null }
    >(
      `select e.sequence, e.occurred_at, e.action, e.outcome, e.subject_type, e.subject_id,
              e.actor_account_id, e.actor_role, host(e.source_address) as source_address, ${ACTOR_COLUMNS}
         from audit_events e ${ACTOR_JOINS}
        ${where.length > 0 ? `where ${where.join(' and ')}` : ''}
        order by e.sequence desc
        limit ${bind(limit + 1)}`,
      values,
    );

    const page = rows.rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page.map((row) => ({
        sequence: Number(row.sequence),
        occurredAt: row.occurred_at,
        action: row.action,
        outcome: row.outcome,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        actorAccountId: row.actor_account_id,
        actorRole: row.actor_role,
        ...actorOf(row),
        sourceAddress: row.source_address,
      })),
      nextCursor: rows.rows.length > limit && last !== undefined ? Number(last.sequence) : null,
    };
  }

  async historyOf(subjectType: string, subjectId: string): Promise<ReadonlyArray<{
    sequence: number; occurredAt: Date; action: string; outcome: AuditOutcome;
    actorAccountId: string | null; actorRole: string | null;
    actorName: string | null; actorPosition: string | null;
  }>> {
    const rows = await this.db.query<AuditRow & ActorRow>(
      `select e.sequence, e.occurred_at, e.action, e.outcome, e.actor_account_id, e.actor_role, ${ACTOR_COLUMNS}
         from audit_events e ${ACTOR_JOINS}
        where e.subject_type = $1 and e.subject_id = $2
        order by e.sequence`,
      [subjectType, subjectId],
    );
    return rows.rows.map((row) => ({
      sequence: Number(row.sequence),
      occurredAt: row.occurred_at,
      action: row.action,
      outcome: row.outcome,
      actorAccountId: row.actor_account_id,
      actorRole: row.actor_role,
      ...actorOf(row),
    }));
  }
}
