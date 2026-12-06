import { SqlClient } from '../../../persistence/sql-client';
import { identifierKey } from '../../../common/standards/identifier';
import { displayNameSql, sortedNameSql } from '../../../common/standards/person-name';
import { personSearchCondition } from '../../../common/standards/search';
import { manilaDateOf, paperDate } from '../../../common/standards/manila-date';
import { paymentDisplayStatus } from '../../payments/domain/payment-status';
import { ApplyingAs, applyingAsOf, propertyOwnerOf } from '../domain/applying-as';
import { exactInteger } from '../../../persistence/numeric-parsing';
import { EvaluationService } from './evaluation.service';
import { hardCopiesOf } from './requirements.service';
import { CalendarRepository } from '../../compliance/application/calendar.repository';
import { Classification, HolidayCalendar, Pledge, Suspension, computePledge } from '../../compliance/domain/pledge-clock';
import { LifecycleStatus } from '../domain/lifecycle';
import { Caller } from '../domain/application';
import { DeliveryService, DeliveryView } from '../../permits/application/delivery.service';
import { readableStatusesFor, visibleStatusesFor } from '../domain/visibility';
import { FormFilter, formFilterFor, formFilterSql } from '../domain/form-access';
import { holdsSuperAdmin } from '../../identity/application/super-admin-guard';
import { EvaluationStage, isEvaluationStage } from '../domain/evaluation-stages';
import { positionOf } from '../domain/teams';
import {
  ASSIGNMENTS_COLUMN, Assignments, Responsibility, RosterEntry, responsibilityFor, rosterOf,
} from './responsibility';

const stageOrNull = (value: unknown): EvaluationStage | null =>
  typeof value === 'string' && isEvaluationStage(value) ? value : null;

/**
 * What an officer sees, and what an officer is allowed to count.
 *
 * The web admin has until now held every application in the browser and
 * filtered the array to produce its queues and its dashboard numbers. That is
 * two defects wearing one coat. It does not scale -- forty records is fine and
 * forty thousand is not -- and, more seriously, it means every officer's
 * browser is sent every applicant's business name, address and permit history
 * regardless of what their role needs. Aggregation belongs in SQL because that
 * is where the row can be counted without being disclosed.
 *
 * So this service returns two shapes and never the whole table: a paginated
 * page of summaries for a queue, and scalar counts for a dashboard.
 */

export interface QueueFilters {
  readonly statuses?: readonly LifecycleStatus[];
  readonly permitType?: string;
  /** Matches reference number, business name, or applicant name. */
  readonly search?: string;
  readonly submittedFrom?: Date;
  readonly submittedTo?: Date;
  readonly limit?: number;
  readonly cursor?: string;
  /**
   * Live applications (the default), records imported from before eBPCO
   * (migration 069), or both. Imported records are finished history: in the
   * working queue they would only bury the work.
   */
  readonly source?: 'live' | 'imported' | 'all';
}

/** What marks a record imported from before eBPCO (migration 069), on every row that is one. */
export interface ImportedMark {
  readonly importRef: string | null;
  /** The permit number in the LGU's register, as issued. */
  readonly permitNumber: string | null;
  readonly dateIssued: string | null;
  /** The person the register names, as it writes them. */
  readonly holderName: string | null;
  readonly holderId: string;
  /** The register's own page or logbook reference. */
  readonly registerRef: string | null;
  /** Whether an officer has linked the record to a citizen's account. */
  readonly linked: boolean;
}

export interface QueueRow {
  readonly id: string;
  readonly referenceNumber: string;
  readonly permitType: string;
  /**
   * The published name for `permitType` -- now always equal to it.
   *
   * There used to be two vocabularies: short internal keys here ('Fencing',
   * 'Civil/Structural') against the longer names the admin and public portals
   * published, bridged by a lookup table. D-10 ended that -- since migration
   * 033 the office's published name IS the key -- so there is nothing to
   * translate and no null, and the type is narrowed to `string`.
   *
   * Kept because the admin portal and both citizen clients read it today. See
   * the same field on ApplicationRecord in applicant-view.ts.
   */
  readonly permitTypeName: string;
  /**
   * 'Construction Permit' for the office's own permit types, 'Business Permit'
   * for the one legacy extra. The durable way to tell them apart -- see the
   * note on the value.
   */
  readonly serviceDomain: string;
  readonly applicationAction: string;
  readonly lifecycleStatus: LifecycleStatus;
  readonly classification: string | null;
  readonly businessName: string | null;
  /** Migration 067: residential (a private individual's property) or for a business. */
  readonly applyingAs: ApplyingAs;
  /** The lot owner a residential application names, when the applicant is not the owner. */
  readonly propertyOwner: string | null;
  readonly applicantName: string;
  /** "Dela Cruz, Juan S. Jr.": the name in sorted form, for lists (ED-05). */
  readonly applicantNameSort: string;
  /**
   * Whether the applicant's account has a profile photo on file. The FLAG,
   * never the bytes or a URL: the Admin Portal fetches the photo through
   * `GET /staff/applications/:id/applicant-photo` only when this is true,
   * instead of trying every row and reading 404s for the ones without.
   */
  readonly applicantHasPhoto: boolean;
  readonly location: string | null;
  /** The site's barangay (one of the LGU's) and street; null on older filings. */
  readonly siteBarangay: string | null;
  readonly siteStreet: string | null;
  readonly submittedAt: string | null;
  readonly updatedAt: string;
  readonly version: number;
  readonly openInstructionCount: number;
  readonly assessedAmountCentavos: number | null;
  readonly paymentVerified: boolean;
  /**
   * The RA 11032 pledge, computed by the compliance module's clock — the same
   * one the compliance report uses. Null where the charter has no entry for
   * this permit type, which is shown as "awaiting classification" rather than
   * as a deadline nobody promised.
   */
  readonly pledge: Pledge | null;
  /**
   * When this application last reached Released, Completed, or Rejected —
   * the same `completed_at` the pledge above is computed from (see
   * `QUEUE_SQL`), just not previously surfaced on its own. Null while the
   * application hasn't reached any of those yet. Added so a caller can
   * measure real elapsed processing time (`completedAt - submittedAt`)
   * without re-deriving it from a pledge object that exists for a different
   * purpose and returns null once no charter classification applies.
   */
  readonly completedAt: string | null;
  /**
   * The stage this application is waiting on, or null once all of its stages are
   * passed (see `QUEUE_SQL`'s own comment on the subquery this comes
   * from). Was entirely absent from the queue before — the Admin
   * Portal's own client-side ApplicationRecord mapper defaulted it to
   * null for every server row and said, in its own words, that the
   * honest fix was "a widened type or a queue row that carries them."
   * This is that.
   */
  readonly evaluationStage: string | null;
  /** The stages this application goes through (migration 060) — Initial and Final Approval always, the others when its checklist needs them. */
  readonly evaluationStages: readonly string[];
  /**
   * The permit number a Renewal or Amendment names, when it resolved to a
   * real permit eBPCO itself issued (`applications.renews_permit_id`, see
   * migration 024). Null for a New application, and also null on the
   * unverified path — see `priorPermitClaim`, its counterpart.
   */
  readonly renewsPermitNumber: string | null;
  /**
   * The permit number a Renewal or Amendment names, self-reported by the
   * applicant, when it predates eBPCO and so has no `generated_permits` row
   * to link (`applications.prior_permit_claim`, migration 053). NEVER
   * verified — shown to staff as a claim to judge from the attached proof
   * document, not a fact the system confirmed. Mutually exclusive with
   * `renewsPermitNumber`: an application carries at most one of the two.
   */
  readonly priorPermitClaim: string | null;
  /**
   * Who this application is waiting on: the step, the position that takes it,
   * and the officers who hold that position for this permit type
   * (responsibility.ts, migration 057). Derived on every read, never stored.
   */
  readonly responsibility: Responsibility;
  /** Set on a record imported from before eBPCO; null on everything filed in eBPCO. */
  readonly imported: ImportedMark | null;
  /**
   * How the applicant receives the permit (migration 070): picked up at the
   * office, or delivered by courier -- and, for a delivery, where it stands.
   */
  readonly receiveBy: 'pickup' | 'delivery';
  readonly delivery: {
    readonly status: string; readonly courier: string | null; readonly trackingNumber: string | null;
    readonly city: string; readonly province: string;
  } | null;
}

export interface QueuePage {
  readonly rows: readonly QueueRow[];
  readonly nextCursor: string | null;
}

/**
 * The scalars a dashboard needs. Every one is a `count`, computed by the
 * database over the whole table, so a total always equals the sum of its
 * visible breakdown -- which a client-side count over a paginated list cannot
 * guarantee and will silently get wrong.
 */
/** Last thirty days against the thirty before. Raw counts, never a percentage. */
export interface TrendPair {
  readonly recent: number;
  readonly previous: number;
}

export interface QueueTrend {
  readonly total: TrendPair;
  readonly pendingUnderReview: TrendPair;
  readonly paymentsAwaitingVerification: TrendPair;
  readonly approved: TrendPair;
  readonly readyForRelease: TrendPair;
}

const ZERO: TrendPair = { recent: 0, previous: 0 };
const EMPTY_TREND: QueueTrend = {
  total: ZERO, pendingUnderReview: ZERO, paymentsAwaitingVerification: ZERO,
  approved: ZERO, readyForRelease: ZERO,
};

export interface QueueMetrics {
  readonly total: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly awaitingAction: number;
  /**
   * Applications past their pledged working days, computed with the compliance
   * module's clock over the open set only.
   *
   * Only the open set, for two reasons. It is bounded, so the figure does not
   * require loading every application ever filed to produce one number. And it
   * is the only set where the answer is actionable — whether a permit released
   * last March met its pledge is a question for the compliance report, which
   * measures a period rather than a moment.
   */
  readonly overduePledge: number;
  /**
   * Applications whose pledged days have run out on the calendar as it stands,
   * but where a year the period spans has not been proclaimed in full — so a
   * holiday still to be declared could move the deadline.
   *
   * A separate number rather than a flag, because the pledge clock will not
   * call an application overdue on an approximate calendar (M-12), and rightly:
   * accusing an LGU of missing a statutory deadline on a date that could still
   * move is the one error this must not make. These are the ones an officer
   * should look at anyway.
   */
  readonly pledgeIndeterminate: number;
  /** Movement, for the dashboard's month-over-month cards. */
  readonly trend: QueueTrend;
}


const parseCount = exactInteger('count');
const parseCentavos = exactInteger('amount');

/**
 * A whole number out of a column, whichever adapter returned it.
 *
 * `pg` hands back NUMERIC and BIGINT as strings and INTEGER as a number, and
 * PGlite does not always agree. Coercing through `String()` blindly would turn
 * an unexpected object into "[object Object]" and then into a parse failure
 * three frames away from the cause, so the two shapes that can legitimately
 * arrive are named and anything else fails here, where the column is known.
 */
function wholeFrom(label: string, value: unknown, parse: (raw: string) => number): number {
  if (typeof value === 'number') return parse(String(value));
  if (typeof value === 'string') return parse(value);
  if (typeof value === 'bigint') return parse(value.toString());
  throw new Error(`${label} came back as ${typeof value}, which is not a number this can read`);
}

/**
 * One query per page, joining only what a queue row displays.
 *
 * The counts that gate a decision -- open instructions, whether payment is
 * verified -- are lateral subqueries rather than joins, because a join to a
 * one-to-many table multiplies the row and a reader has to notice the
 * `distinct` to know it was handled. A subquery cannot be got wrong that way.
 */
const QUEUE_SQL = `
  select
    a.id,
    a.reference_number,
    a.permit_type,
    pt.service_domain,
    a.application_action,
    a.lifecycle_status,
    a.classification,
    b.name as business_name,
    a.business_id as applying_business_id,
    ${displayNameSql('ap')} as applicant_name,
    ${sortedNameSql('ap')} as applicant_name_sort,
    (acc.photo_key is not null) as applicant_has_photo,
    a.location,
    a.site_barangay,
    a.site_street,
    a.submitted_at,
    a.updated_at,
    -- The paging cursor's timestamp, to the microsecond PostgreSQL keeps. The
    -- Date that pg hands back for updated_at keeps only milliseconds, so a
    -- cursor built from it sat BEFORE rows sharing that millisecond: a whole
    -- records-import batch carries one now(), and every row after the first
    -- page of it was skipped for good.
    to_char(a.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
    a.version,
    (select count(*) from instruction_items ii
       join letters_of_instruction l on l.id = ii.letter_id
      where l.application_id = a.id and ii.resolved_at is null) as open_instruction_count,
    (select o.total_centavos from orders_of_payment o
      where o.application_id = a.id and o.superseded_at is null
      order by o.assessed_at desc limit 1) as assessed_amount_centavos,
    -- Paid, not "ever verified": a Reversed or Refunded payment keeps its
    -- verified_at (migration 020) and is not a settled fee.
    exists (select 1 from payments p
             where p.application_id = a.id and p.status = 'Paid') as payment_verified,
    a.classification as charter_classification,
    a.form,
    a.form_validated_against,
    a.pledge_suspended_since,
    ce.pledged_working_days,
    (select min(t.occurred_at) from application_transitions t
      where t.application_id = a.id and t.to_status = 'Revision Required') as suspended_from,
    (select min(t.occurred_at) from application_transitions t
      where t.application_id = a.id and t.from_status = 'Revision Required'
        and t.to_status = 'Under Evaluation') as suspended_to,
    -- The LGU's part ends when the permit is released, handed to a courier
    -- (migration 070: the courier's days are not processing time), or refused.
    (select min(t.occurred_at) from application_transitions t
      where t.application_id = a.id
        and t.to_status in ('Out for Delivery', 'Released', 'Completed', 'Rejected')) as completed_at,
    -- The stage this application is waiting on, or null once all of its stages are
    -- passed — the same "first undecided stage, in order" rule
    -- EvaluationService.of()'s own caller applies client-side for one
    -- application at a time (see its ORDER.find(...) there). Replicated
    -- here as a correlated subquery so the QUEUE carries it too, not only
    -- the detail endpoint: this list never sent it at all before, so
    -- every caller that filters or displays by stage from the queue
    -- (the Admin Portal's Business Application Stages board) had nothing
    -- to filter on and treated every row as stageless.
    (select stage
       from unnest(application_evaluation_stages(a.required_documents)) with ordinality as s(stage, ord)
      where not exists (
        select 1 from evaluations e
         where e.application_id = a.id and e.stage = s.stage and e.result = 'Passed'
      )
      order by s.ord
      limit 1) as evaluation_stage,
    -- The stages it goes through at all (migration 060), so a screen can say
    -- "Fire Safety: not needed" rather than draw a stage that never comes.
    application_evaluation_stages(a.required_documents) as evaluation_stages,
    ${ASSIGNMENTS_COLUMN},
    a.prior_permit_claim,
    (select g.permit_number from generated_permits g where g.application_id = a.renews_permit_id)
      as renews_permit_number,
    a.import_id,
    a.source_ref,
    a.record_holder_id,
    a.applicant_id,
    (select i.ref from record_imports i where i.id = a.import_id) as import_ref,
    case when a.import_id is not null
      then (select g.permit_number from generated_permits g where g.application_id = a.id) end as imported_permit_number,
    (select json_build_object('status', d.status, 'courier', d.courier, 'trackingNumber', d.tracking_number,
                              'city', d.city, 'province', d.province)
       from permit_deliveries d where d.application_id = a.id) as delivery_summary
  from applications a
  join applicants ap on ap.id = a.applicant_id
  join accounts acc on acc.id = ap.account_id
  join permit_types pt on pt.permit_type = a.permit_type
  left join businesses b on b.id = a.business_id
  left join charter_entries ce on ce.id = a.charter_entry_id
`;

export class StaffQueueService {
  constructor(
    private readonly db: SqlClient,
    private readonly calendars: CalendarRepository,
    private readonly evaluations: EvaluationService,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Which permit types this caller's rows may be drawn from.
   *
   * Read per request rather than carried in the token, deliberately. Scopes
   * stay global and coarse — `account.ts` argues why — and an allow-list in the
   * token would have to be reissued whenever a super admin changed it, so an
   * officer's access would lag their assignment by up to the token lifetime.
   * One indexed read is the cost of the assignment taking effect immediately.
   *
   * An applicant is not governed by the list at all: they read their own
   * records through ownership.
   */
  private async formsFor(caller: Caller): Promise<ReturnType<typeof formFilterFor>> {
    if (caller.kind !== 'staff') return formFilterFor(caller, null);
    // A super admin reads every permit type whatever their own assignment says
    // (owner rule: the super admin can do everything). Stated here, now that
    // detail() applies the list as well, so a super admin's grant missing a
    // type can never lock them out of opening one.
    if (await holdsSuperAdmin(this.db, caller.accountId)) return { kind: 'all' };

    const { rows } = await this.db.query<{ permit_type: string }>(
      `select p.permit_type from staff_permit_access p
         join permit_types t on t.permit_type = p.permit_type and t.retired_at is null
        where p.account_id = $1`,
      [caller.accountId],
    );
    const level = await this.db.query<{ level: string }>(
      'select level from staff_access where account_id = $1', [caller.accountId]);

    // No assignment row means no access, never all access.
    if (level.rows.length === 0) return formFilterFor(caller, null);
    return formFilterFor(caller, {
      level: level.rows[0]!.level === 'view-edit' ? 'view-edit' : 'view',
      permitTypes: rows.map((row) => row.permit_type),
    });
  }


  async page(caller: Caller, filters: QueueFilters = {}): Promise<QueuePage> {
    const visible = readableStatusesFor(caller);
    if (Array.isArray(visible) && visible.length === 0) return { rows: [], nextCursor: null };

    // Archived applications are out of the working queue by default -- that is
    // what archiving IS. Without this the act is cosmetic and an officer who
    // tidied their queue would watch it refill on the next refresh.
    //
    // A citizen's own draft stays invisible to staff exactly as before -- but
    // a draft an officer started on a walk-in's behalf (created_by is a staff
    // account) is real queue work and must be visible to any officer, not
    // just the one who typed it in.
    const where: string[] = [
      "(a.lifecycle_status <> 'Draft' or exists(select 1 from accounts c where c.id = a.created_by and c.kind = 'staff'))",
      'a.archived_at is null',
    ];
    const source = filters.source ?? 'live';
    if (source === 'live') where.push('a.import_id is null');
    if (source === 'imported') where.push('a.import_id is not null');
    const values: unknown[] = [];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    if (visible !== 'all') where.push(`a.lifecycle_status = any(${bind(visible)})`);

    // The forms allow-list, ANDed into the query rather than applied to the
    // rows afterwards. Filtering after the fact would still have COUNTED the
    // rows, and an officer who can see the queue holds 412 applications when 38
    // are theirs has learned the size of every other office's workload.
    const forms = formFilterSql(await this.formsFor(caller), 'a.permit_type', values.length + 1);
    if (forms.sql === 'false') return { rows: [], nextCursor: null };
    if (forms.sql !== 'true') {
      where.push(forms.sql);
      values.push(...forms.params);
    }

    // An explicit status filter narrows what the caller may see; it can never
    // widen it, because the visibility clause above is still ANDed in.
    if (filters.statuses !== undefined && filters.statuses.length > 0) {
      where.push(`a.lifecycle_status = any(${bind(filters.statuses)})`);
    }
    if (filters.permitType !== undefined) where.push(`a.permit_type = ${bind(filters.permitType)}`);
    if (filters.submittedFrom !== undefined) where.push(`a.submitted_at >= ${bind(filters.submittedFrom)}`);
    if (filters.submittedTo !== undefined) where.push(`a.submitted_at <= ${bind(filters.submittedTo)}`);
    if (filters.search !== undefined && filters.search.trim() !== '') {
      // Standards round (6 Dec 2026, ED-07): every word must match the
      // applicant's full name, the reference number or the business name
      // ("Juan Dela Cruz", "Dela Cruz, Juan", "juan s. dela cruz" all find
      // Juan Santos Dela Cruz Jr.). An imported record is also looked up by
      // the number on the paper permit, compared by key (ED-29).
      const words = personSearchCondition(filters.search, {
        nameParts: ['ap.first_name', 'ap.middle_name', 'ap.last_name', 'ap.suffix'],
        otherText: ['a.reference_number', 'b.name'],
      }, bind);
      const key = identifierKey(filters.search);
      const permitNumber = key === null ? 'false' : `(a.import_id is not null and exists (
                         select 1 from generated_permits g where g.application_id = a.id
                            and g.permit_number_key like ${bind(`%${key}%`)}))`;
      where.push(`(${words ?? 'false'} or ${permitNumber})`);
    }

    // Keyset, not offset. An officer working a queue is changing the very rows
    // that order it, so an OFFSET page silently skips or repeats records as
    // they move -- which in a permit queue means an application nobody opens.
    if (filters.cursor !== undefined) {
      const decoded = decodeCursor(filters.cursor);
      if (decoded === null) return { rows: [], nextCursor: null };
      where.push(`(a.updated_at, a.id) < (${bind(decoded.updatedAt)}::timestamptz, ${bind(decoded.id)})`);
    }

    const limit = Math.min(Math.max(filters.limit ?? 25, 1), 100);
    const sql = `${QUEUE_SQL} where ${where.join(' and ')}
                 order by a.updated_at desc, a.id desc limit ${bind(limit + 1)}`;

    const result = await this.db.query<Record<string, never>>(sql, values);
    const raw = result.rows as unknown as ReadonlyArray<Record<string, unknown>>;
    const hasMore = raw.length > limit;
    const page = hasMore ? raw.slice(0, limit) : raw;
    const calendar = await this.calendars.load();
    const roster = await rosterOf(this.db);
    const rows = page.map((row) => this.toQueueRow(row, calendar, roster));
    const last = page[page.length - 1];

    return {
      rows,
      nextCursor: hasMore && last !== undefined
        ? encodeCursor(last['cursor_at'] as string, last['id'] as string)
        : null,
    };
  }

  /**
   * One application in full, or null.
   *
   * Null for "no such application" and for "not one you may read" alike. The
   * distinction is deliberately not exposed: telling a cashier that reference
   * BP-2026-000412 exists but is not theirs to open confirms a neighbour has
   * applied for a permit, which is precisely what the row filter is for.
   */
  /**
   * The account behind an application's applicant — what the profile-photo
   * store is keyed by. Visibility is the caller's business (see the route):
   * this answers only "whose photo", for an application the caller may see.
   */
  async applicantAccountId(applicationId: string): Promise<string | null> {
    // Same malformed-id guard as detail(): a non-uuid must answer null, not throw.
    if (!/^[0-9a-fA-F-]{36}$/.test(applicationId)) return null;
    const result = await this.db.query<{ account_id: string }>(
      `select ap.account_id from applications a join applicants ap on ap.id = a.applicant_id where a.id = $1`,
      [applicationId],
    );
    return result.rows[0]?.account_id ?? null;
  }

  async detail(caller: Caller, applicationId: string): Promise<StaffApplicationDetail | null> {
    if (!/^[0-9a-fA-F-]{36}$/.test(applicationId)) return null;
    const visible = readableStatusesFor(caller);
    if (Array.isArray(visible) && visible.length === 0) return null;

    const values: unknown[] = [applicationId];
    let clause = visible === 'all' ? '' : ' and a.lifecycle_status = any($2)';
    if (visible !== 'all') values.push(visible);

    // The same permit-type allow-list the queue, metrics, trend and overdue
    // reads apply. Without it an officer kept off Building Permits could not
    // see one in the queue yet read its applicant's address, documents and
    // payments by id (from a link, a notice or the changes feed) -- and every
    // route that gates on detail() (photo, notes) let them through too.
    const forms = formFilterSql(await this.formsFor(caller), 'a.permit_type', values.length + 1);
    if (forms.sql === 'false') return null;
    if (forms.sql !== 'true') {
      clause += ` and ${forms.sql}`;
      values.push(...forms.params);
    }

    // Deliberately NOT filtered by `archived_at`. Archiving takes an
    // application out of the working QUEUE; it does not take it away from an
    // officer who follows a link to it, and a record the LGU holds must stay
    // readable by the people accountable for it. The asymmetry is the point.
    const head = await this.db.query<Record<string, never>>(
      `${QUEUE_SQL} where a.id = $1 and (a.lifecycle_status <> 'Draft' or exists(select 1 from accounts c where c.id = a.created_by and c.kind = 'staff'))${clause}`,
      values,
    );
    const row = (head.rows as unknown as ReadonlyArray<Record<string, unknown>>)[0];
    if (row === undefined) return null;

    const calendar = await this.calendars.load();
    const [account, business, documents, evaluations, payments, oop, permit, release, instructions, timeline, checklist] =
      await Promise.all([
        this.db.query<{
          email: string; mobile_number: string | null; email_verified_at: Date | null;
          street: string | null; barangay: string | null; city: string | null;
          province: string | null; postal_code: string | null;
          first_name: string; middle_name: string | null; last_name: string;
        }>(
          `select acc.email, acc.mobile_number, acc.email_verified_at,
                  ap.street, ap.barangay, ap.city, ap.province, ap.postal_code,
                  ap.first_name, ap.middle_name, ap.last_name
             from applications a
             join applicants ap on ap.id = a.applicant_id
             join accounts acc on acc.id = ap.account_id
            where a.id = $1`, [applicationId]),
        // Named columns, never `b.*`. A select-star sends whatever the next
        // migration adds -- owner ids, audit columns, a field added for an
        // unrelated feature -- to every officer's browser, and nobody reviews a
        // disclosure that happened by default.
        this.db.query(
          `select b.id, b.name, b.category, b.street, b.barangay, b.city, b.province,
                  b.registration_number, to_char(b.date_registered, 'YYYY-MM-DD') as date_registered,
                  b.status
             from applications a join businesses b on b.id = a.business_id where a.id = $1`,
          [applicationId]),
        this.db.query(
          // `certified_on` is here because the Municipal ruling of 2026-09-03
          // puts it at the point of decision: the officer must see that a
          // document is reused AND the date it was certified, on the row they
          // approve or reject from — not behind a preview button, which is what
          // would have defeated the ruling.
          //
          // An expiry cannot answer "when was this certified", and an upload
          // date is when the file reached this service. Null means NOT
          // RECORDED, and the admin surface renders it as that rather than as
          // an absence of certification.
          `select id, label, file_name, content_type, byte_size, status, scan_cleared,
                  requirement_code, review_status, review_remark,
                  to_char(expires_on, 'YYYY-MM-DD') as expires_on,
                  to_char(certified_on, 'YYYY-MM-DD') as certified_on,
                  to_char(issued_on, 'YYYY-MM-DD') as issued_on, issuing_office,
                  uploaded_at, reviewed_at
             from documents where application_id = $1 and deleted_at is null
            order by uploaded_at`, [applicationId]),
        // Not a query of its own. Reading evaluations belongs to the
        // evaluations module, and this view asking the same question a second
        // way is how the two answers start disagreeing.
        this.evaluations.of(applicationId),
        // `verified_by_name`: the Official Receipt names its collecting
        // officer (TC-09), and the cashier who verified it is that officer.
        this.db.query(
          `select p.id, p.reference_number, p.amount_centavos, p.method, p.status, p.submitted_at,
                  p.verified_at, p.official_receipt_number, p.proof_document_id,
                  coalesce(nullif(trim(v.full_name), ''), v.email) as verified_by_name,
                  p.rejected_at, to_char(p.paid_on, 'YYYY-MM-DD') as paid_on, p.bank_reference
             from payments p
             left join accounts v on v.id = p.verified_by
            where p.application_id = $1 order by p.submitted_at`, [applicationId]),
        this.db.query(
          `select id, number, total_centavos, filing_centavos, processing_centavos,
                  architectural_centavos, structural_centavos, electrical_centavos,
                  others_centavos, fee_schedule_version, assessed_at,
                  to_char(due_date, 'YYYY-MM-DD') as due_date
             from orders_of_payment
            where application_id = $1 and superseded_at is null
            order by assessed_at desc limit 1`, [applicationId]),
        // `owner_*`: the Owner / Applicant block as the permit printed it when
        // it was generated (migration 073), not the profile as it is now.
        this.db.query(
          `select permit_number, to_char(issued_date, 'YYYY-MM-DD') as issued_date, issued_date as issued_at,
                  scope, conditions,
                  to_char(expires_on, 'YYYY-MM-DD') as expires_on, approving_official, approving_office,
                  owner_name, owner_address, owner_contact
             from generated_permits where application_id = $1`, [applicationId]),
        this.db.query(
          `select status, method, claimant_name, id_presented, authorization_reference, released_at,
                  claim_location, office_hours, bring_with_you
             from permit_releases where application_id = $1`, [applicationId]),
        this.db.query(
          `select ii.id, ii.subject, ii.remark, l.issued_at
             from instruction_items ii
             join letters_of_instruction l on l.id = ii.letter_id
            where l.application_id = $1 and ii.resolved_at is null
            order by l.issued_at`, [applicationId]),
        // The timeline the database trigger writes on every committed
        // transition. Read from there rather than from the audit chain because
        // this is the record's own history, not the security log -- which also
        // records refused attempts, a different question and in some hands a
        // disclosure.
        //
        // `actorName` names the specific person, not just their office —
        // Archive's own "Archived By" column used to read this timeline and
        // find no such field, so it always showed blank on real data.
        // `accounts.full_name` (migration 034) is set for staff; an applicant
        // acting on their own application (a self-cancel, say) has none there,
        // so this falls through to their name on `applicants`, and only to
        // their email if even that is missing.
        //
        // `actor_kind`/`actor_roles`/`actor_stages` give the position beside
        // the name (TC-02): an auditor asks who did it AND in what capacity.
        this.db.query(
          `select t.from_status, t.to_status, t.occurred_at, t.office, t.remarks,
                  coalesce(nullif(trim(acc.full_name), ''), nullif(${displayNameSql('ap2')}, ''), acc.email) as actor_name,
                  acc.kind as actor_kind,
                  array(select r.role from account_roles r where r.account_id = acc.id) as actor_roles,
                  array(select s.stage from staff_evaluation_stages s where s.account_id = acc.id) as actor_stages
             from application_transitions t
             left join accounts acc on acc.id = t.actor_account_id
             left join applicants ap2 on ap2.account_id = acc.id
            where t.application_id = $1 order by t.occurred_at`, [applicationId]),
        // The checklist this application is judged against, snapshotted at
        // filing, with the stage that checks each document (TC-01). The
        // portal used to guess the stage from the document's code and guessed
        // wrong for the Building Permit's title and Unified Form, so the
        // Initial Evaluator was never offered Accept on them.
        this.db.query<{ required_documents: unknown }>(
          'select required_documents from applications where id = $1', [applicationId]),
      ]);

    const one = (r: { rows: unknown[] }): Readonly<Record<string, unknown>> | null => {
      const first = r.rows[0] as Record<string, unknown> | undefined;
      return first === undefined ? null : camelKeys(first);
    };
    const many = (r: { rows: unknown[] }): ReadonlyArray<Record<string, unknown>> =>
      (r.rows as Record<string, unknown>[]).map(camelKeys);

    return {
      summary: this.toQueueRow(row, calendar, await rosterOf(this.db)),
      delivery: await new DeliveryService(this.db).of(applicationId),
      applicantEmail: account.rows[0]?.email ?? '',
      applicantEmailVerifiedAt: account.rows[0]?.email_verified_at?.toISOString() ?? null,
      applicantMobile: account.rows[0]?.mobile_number ?? null,
      // The structured name `applicantName` (on `summary`, above) collapses
      // into one string -- fine to display, but a caller that needs to
      // refill an EDITABLE first/middle/last set of fields (resuming a
      // walk-in Draft) cannot recover them from it: a name with an internal
      // space is genuinely ambiguous once joined.
      applicantFirstName: account.rows[0]?.first_name ?? '',
      applicantMiddleName: account.rows[0]?.middle_name ?? null,
      applicantLastName: account.rows[0]?.last_name ?? '',
      // Migration 036's own reason for existing: "the office writes to about
      // a permit... a citizen who moves currently has to telephone the
      // Municipal Engineer". The columns have carried this since 3 Sep 2026;
      // nothing staff-facing ever read them until now. Every field nullable,
      // same as the column -- an applicant who registered before this
      // existed, or who has simply never been asked, has none of it on file.
      applicantAddress: {
        street: account.rows[0]?.street ?? null,
        barangay: account.rows[0]?.barangay ?? null,
        city: account.rows[0]?.city ?? null,
        province: account.rows[0]?.province ?? null,
        postalCode: account.rows[0]?.postal_code ?? null,
      },
      form: (row['form'] as Record<string, unknown> | null) ?? {},
      formValidatedAgainst: (row['form_validated_against'] as string | null) ?? null,
      business: one(business),
      documents: many(documents),
      // Already shaped by the reader; `many` exists to camel-case raw rows.
      evaluations,
      // As the citizen's rows read (ED-25/ED-30/ED-34): displayStatus to show
      // ("Rejected" for a rejected proof), the day paid, the bank's reference.
      payments: (payments.rows).map(({ rejected_at: rejectedAt, ...payment }) => ({
        ...camelKeys(payment),
        displayStatus: paymentDisplayStatus(payment['status'] as string, (rejectedAt as Date | null) ?? null),
      })),
      orderOfPayment: one(oop),
      // issuedOn: the Manila day (issuedDate is kept for older readers);
      // issuedOnText: as the paper prints it, "December 6, 2026" (EV-21).
      permit: (() => {
        const first = permit.rows[0];
        if (first === undefined) return null;
        const { issued_at: issuedAt, ...rest } = first;
        const issuedOn = manilaDateOf(issuedAt as Date | string | null);
        return { ...camelKeys(rest), issuedOn, issuedOnText: issuedOn === null ? null : paperDate(issuedOn) };
      })(),
      release: one(release),
      openInstructions: many(instructions),
      timeline: (timeline.rows).map((entry) => {
        const { actor_kind: kind, actor_roles: roles, actor_stages: stages, ...rest } = entry;
        return {
          ...camelKeys(rest),
          actorPosition: positionOf(
            kind as string | null, (roles as string[] | null) ?? [], (stages as string[] | null) ?? [],
          ),
        };
      }),
      checklist: checklistOf(checklist.rows[0]?.required_documents),
    };
  }

  /**
   * Counts, computed by the database over every row the caller may see.
   *
   * Never derived from `page()`: a dashboard built from the first page of a
   * queue reports the size of that page and calls it the size of the backlog.
   */
  async metrics(caller: Caller): Promise<QueueMetrics> {
    const visible = readableStatusesFor(caller);
    const forms = await this.formsFor(caller);
    // Every figure below is computed over the caller's VISIBLE SET, not over
    // the table. A dashboard that counts work an officer cannot open is worse
    // than one that shows nothing: it reports a backlog they are not permitted
    // to reduce, and the number moves when another office's queue does.
    const empty: QueueMetrics = {
      total: 0, byStatus: {}, awaitingAction: 0, overduePledge: 0, pledgeIndeterminate: 0,
      trend: EMPTY_TREND,
    };
    if (Array.isArray(visible) && visible.length === 0) return empty;
    if (formFilterSql(forms, 'a.permit_type', 1).sql === 'false') return empty;

    const values: unknown[] = [];
    const clause = visible === 'all' ? '' : ' and a.lifecycle_status = any($1)';
    if (visible !== 'all') values.push(visible);
    const formsHere = formFilterSql(forms, 'a.permit_type', values.length + 1);
    const formsClause = formsHere.sql === 'true' ? '' : ` and ${formsHere.sql}`;
    values.push(...formsHere.params);

    const result = await this.db.query<{ lifecycle_status: string; n: string }>(
      `select a.lifecycle_status, count(*) as n
         from applications a
        where (a.lifecycle_status <> 'Draft' or exists(select 1 from accounts c where c.id = a.created_by and c.kind = 'staff'))
          and a.archived_at is null and a.import_id is null${clause}${formsClause}
        group by a.lifecycle_status`,
      values,
    );

    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const row of result.rows) {
      const n = parseCount(row.n);
      byStatus[row.lifecycle_status] = n;
      total += n;
    }

    // "Awaiting action" is the officer's backlog: filed, not yet resolved, and
    // not waiting on the applicant. Revision Required is deliberately excluded
    // -- the ball is with the applicant, and counting it as officer backlog
    // makes an LGU look slower than it is and hides the queue that is real.
    const WAITING_ON_STAFF = [
      'Submitted', 'Received', 'Document Verification', 'Under Evaluation',
      'Assessed', 'Payment Submitted', 'Payment Under Verification',
      'Payment Verified', 'For Approval', 'Approved', 'Permit Generated',
      'Ready for Release',
    ];
    const awaitingAction = WAITING_ON_STAFF.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);

    const { overdue, indeterminate } = await this.overdue(visible, forms);
    const trend = await this.trend(visible, forms);

    return { total, byStatus, awaitingAction, overduePledge: overdue, pledgeIndeterminate: indeterminate, trend };
  }

  /**
   * The statutory figure, over the open set only.
   *
   * Computed row by row with the compliance module's clock rather than in SQL.
   * A `submitted_at + n days` comparison is a second, wrong implementation of
   * RA 11032: it counts weekends and proclaimed holidays as working days and
   * ignores the applicant's own suspension, so it reports breaches that did not
   * happen. Bounded to the open set, this is tens or hundreds of rows, not the
   * whole table.
   */
  /**
   * The last thirty days against the thirty before, per headline figure.
   *
   * RAW COUNTS, never a percentage. The portal's own store is explicit about
   * why: a card needs to tell "no change" from "no baseline to compare
   * against", and one number cannot say both. A server that helpfully computed
   * +0% would erase the difference between a quiet month and a first month.
   *
   * Counted on `submitted_at`, which is when the LGU received the application —
   * the same date the portal's store measures from. Counting on `updated_at`
   * would make a figure move because someone opened a record.
   *
   * The status predicates are the portal's, verbatim, because they are the
   * definitions its cards already carry. `paymentsAwaitingVerification` is the
   * single status 'Payment Under Verification', not the pair that sounds like
   * it: a payment merely submitted is waiting on nobody at the LGU yet.
   */
  private async trend(
    visible: readonly LifecycleStatus[] | 'all', forms: FormFilter,
  ): Promise<QueueTrend> {
    const now = this.clock();
    const day = 24 * 60 * 60 * 1000;
    const values: unknown[] = [new Date(now.getTime() - 60 * day), new Date(now.getTime() - 30 * day), now];
    const clause = visible === 'all' ? '' : ' and a.lifecycle_status = any($4)';
    if (visible !== 'all') values.push(visible);
    const formsHere = formFilterSql(forms, 'a.permit_type', values.length + 1);
    const formsClause = formsHere.sql === 'true' ? '' : ` and ${formsHere.sql}`;
    values.push(...formsHere.params);

    // `<> 'Draft'` is left un-widened here (unlike page()/detail()/metrics()'s
    // status breakdown): a Draft has no `submitted_at`, so the date-range
    // predicate below already excludes every draft, staff-authored or not.
    // Submission-volume trend is about what got filed, not what is pending.
    const rows = await this.db.query<{ lifecycle_status: string; bucket: string; n: string }>(
      `select a.lifecycle_status,
              -- Named bucket, not window: WINDOW is a reserved word in SQL,
              -- and the parse error names the token rather than the column.
              case when a.submitted_at >= $2 then 'recent' else 'previous' end as bucket,
              count(*) as n
         from applications a
        where a.lifecycle_status <> 'Draft' and a.archived_at is null and a.import_id is null
          and a.submitted_at >= $1 and a.submitted_at < $3${clause}${formsClause}
        group by a.lifecycle_status, bucket`,
      values,
    );

    const count = (statuses: readonly string[], window: string): number => rows.rows
      .filter((row) => row.bucket === window && statuses.includes(row.lifecycle_status))
      .reduce((sum, row) => sum + parseCount(row.n), 0);
    const all = rows.rows.map((row) => row.lifecycle_status);
    const pair = (statuses: readonly string[]): { recent: number; previous: number } => ({
      recent: count(statuses, 'recent'),
      previous: count(statuses, 'previous'),
    });

    return {
      total: { recent: count(all, 'recent'), previous: count(all, 'previous') },
      pendingUnderReview: pair(['Submitted', 'Received', 'Document Verification', 'Under Evaluation']),
      paymentsAwaitingVerification: pair(['Payment Under Verification']),
      approved: pair(['Approved', 'Permit Generated', 'Ready for Release', 'Out for Delivery', 'Released', 'Completed']),
      readyForRelease: pair(['Ready for Release']),
    };
  }

  private async overdue(
    visible: readonly LifecycleStatus[] | 'all',
    forms: FormFilter,
  ): Promise<{ overdue: number; indeterminate: number }> {
    const values: unknown[] = [];
    const clause = visible === 'all' ? '' : ' and a.lifecycle_status = any($1)';
    if (visible !== 'all') values.push(visible);
    // The statutory figure must be over the caller's own forms too: an officer
    // told they have 14 overdue applications, 11 of which belong to another
    // office, cannot act on the number and cannot correct it.
    const formsHere = formFilterSql(forms, 'a.permit_type', values.length + 1);
    const formsClause = formsHere.sql === 'true' ? '' : ` and ${formsHere.sql}`;
    values.push(...formsHere.params);

    const result = await this.db.query<Record<string, never>>(
      `select a.id, a.classification as charter_classification, a.submitted_at,
              ce.pledged_working_days,
              (select min(t.occurred_at) from application_transitions t
                where t.application_id = a.id and t.to_status = 'Revision Required') as suspended_from,
              (select min(t.occurred_at) from application_transitions t
                where t.application_id = a.id and t.from_status = 'Revision Required'
                  and t.to_status = 'Under Evaluation') as suspended_to
         from applications a
         left join charter_entries ce on ce.id = a.charter_entry_id
        where a.lifecycle_status not in
              ('Draft', 'Out for Delivery', 'Released', 'Completed', 'Rejected', 'Cancelled', 'Expired')${clause}${formsClause}`,
      values,
    );

    const calendar = await this.calendars.load();
    const now = this.clock();
    let overdue = 0;
    let indeterminate = 0;

    for (const row of result.rows as unknown as ReadonlyArray<Record<string, unknown>>) {
      const pledge = pledgeOf({ ...row, completed_at: null }, calendar, now);
      if (pledge === null) continue;
      if (pledge.overdue) overdue += 1;
      else if (pledge.approximate && pledge.workingDaysRemaining < 0) indeterminate += 1;
    }

    return { overdue, indeterminate };
  }

  private toQueueRow(
    row: Record<string, unknown>, calendar: HolidayCalendar, roster: readonly RosterEntry[],
  ): QueueRow {
    const submitted = row['submitted_at'];
    const completed = row['completed_at'];
    const amount = row['assessed_amount_centavos'];

    return {
      id: row['id'] as string,
      referenceNumber: row['reference_number'] as string,
      permitType: row['permit_type'] as string,
      // Kept, and now equal to `permitType`. Since migration 033 the stored key
      // IS the office's published name, so there is one vocabulary and nothing
      // to translate -- this field used to be the output of a lookup table that
      // the D-10 ruling abolished. Retained rather than removed because both
      // citizen clients and the admin portal read it today, and the ruling was
      // that the backend moves and the front ends do not. It is redundant, and
      // is the one thing here worth retiring once no client reads it.
      permitTypeName: row['permit_type'] as string,
      /**
       * Which service this permit belongs to: 'Construction Permit' for the
       * office's own permit types, 'Business Permit' for the one legacy extra.
       *
       * Added because the admin portal had to hard-code that 'Business Permit'
       * is not one of the office's permits in order to render it at all -- its
       * union holds only the office's own types, so the extra one failed
       * validation and every legacy application read "Not recorded", which was
       * false. The server already knew the answer and was not saying it.
       *
       * A hard-coded name in a client breaks the next time the LGU adds a
       * non-construction permit type; this does not.
       */
      serviceDomain: row['service_domain'] as string,
      applicationAction: row['application_action'] as string,
      lifecycleStatus: row['lifecycle_status'] as LifecycleStatus,
      classification: (row['classification'] as string | null) ?? null,
      businessName: (row['business_name'] as string | null) ?? null,
      applyingAs: applyingAsOf(row['form'], (row['applying_business_id'] as string | null) ?? null),
      propertyOwner: propertyOwnerOf(row['form']),
      applicantName: row['applicant_name'] as string,
      applicantNameSort: row['applicant_name_sort'] as string,
      applicantHasPhoto: row['applicant_has_photo'] === true,
      location: (row['location'] as string | null) ?? null,
      siteBarangay: (row['site_barangay'] as string | null) ?? null,
      siteStreet: (row['site_street'] as string | null) ?? null,
      submittedAt: submitted === null || submitted === undefined ? null : new Date(submitted as string).toISOString(),
      updatedAt: new Date(row['updated_at'] as string).toISOString(),
      version: wholeFrom('version', row['version'], parseCount),
      openInstructionCount: wholeFrom('open instruction count', row['open_instruction_count'], parseCount),
      assessedAmountCentavos: amount === null || amount === undefined
        ? null
        : wholeFrom('assessed amount', amount, parseCentavos),
      paymentVerified: row['payment_verified'] === true,
      pledge: pledgeOf(row, calendar, this.clock()),
      completedAt: completed === null || completed === undefined ? null : new Date(completed as string).toISOString(),
      evaluationStage: (row['evaluation_stage'] as string | null) ?? null,
      evaluationStages: (row['evaluation_stages'] as string[] | null) ?? [],
      renewsPermitNumber: (row['renews_permit_number'] as string | null) ?? null,
      priorPermitClaim: (row['prior_permit_claim'] as string | null) ?? null,
      responsibility: responsibilityFor(
        row['lifecycle_status'] as LifecycleStatus,
        stageOrNull(row['evaluation_stage']),
        row['permit_type'] as string,
        roster,
        (row['assignments'] as Assignments | null) ?? {},
        (row['delivery_summary'] as { status?: string } | null | undefined)?.status ?? null,
      ),
      imported: row['import_id'] === null || row['import_id'] === undefined ? null : {
        importRef: (row['import_ref'] as string | null) ?? null,
        permitNumber: (row['imported_permit_number'] as string | null) ?? null,
        dateIssued: submitted === null || submitted === undefined
          ? null : manilaDateOf(submitted as string),
        holderName: ((row['form'] as { imported?: { holderName?: string } } | null)?.imported?.holderName) ?? null,
        holderId: row['record_holder_id'] as string,
        registerRef: (row['source_ref'] as string | null) ?? null,
        linked: row['applicant_id'] !== row['record_holder_id'],
      },
      receiveBy: row['delivery_summary'] ? 'delivery' : 'pickup',
      delivery: (row['delivery_summary'] as QueueRow['delivery'] | null | undefined) ?? null,
    };
  }

}

/**
 * Database column names as the rest of this API spells them.
 *
 * Postgres answers in snake_case and every other response here is camelCase.
 * Letting the raw rows through made the officer's detail view the one endpoint
 * a client had to spell differently -- and the admin's mapper had already grown
 * `row['uploaded_at'] ?? row['uploadedAt']` hedges, written by someone who could
 * not tell which they would get. Converting here means there is one answer.
 */
function camelKeys(row: Record<string, unknown>): Record<string, unknown> {
  const converted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    converted[key.replace(/_([a-z0-9])/g, (_, character: string) => character.toUpperCase())] = value;
  }
  return converted;
}

/**
 * One row's pledge, from the facts the query already carried.
 *
 * Shared by the page and the overdue count so both answer the same question
 * the same way. The suspension span is the applicant's own time under RA
 * 11032 -- from the move into Revision Required to the resubmission -- and
 * omitting it makes an LGU look like it breached a deadline it in fact met.
 */
function pledgeOf(row: Record<string, unknown>, calendar: HolidayCalendar, now: Date): Pledge | null {
  const suspendedFrom = row['suspended_from'];
  const suspensions: Suspension[] =
    suspendedFrom === null || suspendedFrom === undefined
      ? []
      : [{
          from: new Date(suspendedFrom as string),
          to: row['suspended_to'] === null || row['suspended_to'] === undefined
            ? null
            : new Date(row['suspended_to'] as string),
        }];

  const pledged = row['pledged_working_days'];
  const submitted = row['submitted_at'];
  const completed = row['completed_at'];

  return computePledge({
    classification: (row['charter_classification'] as Classification | null) ?? null,
    pledgedWorkingDays: pledged === null || pledged === undefined ? null : Number(pledged),
    startedAt: submitted === null || submitted === undefined ? null : new Date(submitted as string),
    now,
    calendar,
    suspensions,
    completedAt: completed === null || completed === undefined ? null : new Date(completed as string),
  });
}

/**
 * Opaque only in the sense that a client has no business parsing it. It is not
 * signed, because it carries no authority: the visibility clause is applied
 * again on every request, so a forged cursor can only reposition a caller
 * inside rows they were already entitled to read.
 */
function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(`${updatedAt}|${id}`, 'utf8').toString('base64url');
}

/**
 * The timestamp stays a string, all six fractional digits of it, and is cast
 * by PostgreSQL: a JS Date would round it back to the millisecond and skip the
 * rows the cursor exists to reach. A cursor issued before the change (three
 * digits) still reads.
 */
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function decodeCursor(cursor: string): { updatedAt: string; id: string } | null {
  try {
    const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    if (at === undefined || id === undefined) return null;
    if (!CURSOR_AT.test(at) || Number.isNaN(new Date(at).getTime())) return null;
    if (!/^[0-9a-fA-F-]{36}$/.test(id)) return null;
    return { updatedAt: at, id };
  } catch {
    return null;
  }
}

/**
 * Everything an officer opens on one application.
 *
 * Assembled server-side and returned whole. The alternative — the client
 * fetching seven collections and stitching them — is what the in-memory admin
 * did with seven signals, and it produces a screen where the documents belong
 * to the application and the payment does not, because one request failed and
 * nothing noticed.
 */
export interface StaffApplicationDetail {
  readonly summary: QueueRow;
  /** Migration 070: the courier delivery in full (address, courier, tracking, dates), or null for a pick-up. */
  readonly delivery: DeliveryView | null;
  readonly applicantEmail: string;
  /**
   * When the applicant confirmed the code sent to that address — at sign-up
   * (`registration-verification.service.ts`) or later (`contact-verification
   * .service.ts`) — or `null` if they never have. The Admin Portal used to
   * show a "verified" state from its own local mock, with Confirm / Mark
   * Failed buttons that wrote nowhere; this is the account's own answer.
   * Mobile numbers are deliberately not covered: the LGU records them but
   * does not verify them (no SMS provider, and no intention to add one).
   */
  readonly applicantEmailVerifiedAt: string | null;
  /** From the applicant's account (`accounts.mobile_number`), the same source `applicantEmail` reads — `null` when the account has none on file, never fabricated. */
  readonly applicantMobile: string | null;
  /**
   * The structured name behind `summary.applicantName` — needed wherever a
   * caller must refill EDITABLE first/middle/last fields (resuming a
   * staff-authored Draft) rather than only display the name: a joined
   * "First Last" cannot be split back apart reliably, since either part may
   * itself contain a space.
   */
  readonly applicantFirstName: string;
  readonly applicantMiddleName: string | null;
  readonly applicantLastName: string;
  /**
   * Where to send correspondence ABOUT THIS APPLICATION — migration 036's
   * `applicants` columns, not `summary`'s `location` (the site the work
   * happens on) or `business`'s own address (where the business operates).
   * Every field independently nullable: most applicants have never been
   * asked, and there is nothing to fabricate a default from.
   */
  readonly applicantAddress: {
    readonly street: string | null;
    readonly barangay: string | null;
    readonly city: string | null;
    readonly province: string | null;
    readonly postalCode: string | null;
  };
  /**
   * The applicant's own answers, and what checked them.
   *
   * An officer evaluating an application needs this more than anyone. Storing
   * it and not showing it here would leave the evaluation exactly where it was
   * when the form was being discarded — a permit type, a location and a stack
   * of documents.
   *
   * `formValidatedAgainst` is null wherever no schema existed when the
   * application was filed, which is currently all of them. An officer reading
   * an unusual answer should know whether anything checked it.
   */
  readonly form: Readonly<Record<string, unknown>>;
  readonly formValidatedAgainst: string | null;
  readonly business: Readonly<Record<string, unknown>> | null;
  readonly documents: ReadonlyArray<Record<string, unknown>>;
  readonly evaluations: ReadonlyArray<Record<string, unknown>>;
  readonly payments: ReadonlyArray<Record<string, unknown>>;
  readonly orderOfPayment: Readonly<Record<string, unknown>> | null;
  readonly permit: Readonly<Record<string, unknown>> | null;
  readonly release: Readonly<Record<string, unknown>> | null;
  readonly openInstructions: ReadonlyArray<Record<string, unknown>>;
  readonly timeline: ReadonlyArray<Record<string, unknown>>;
  /** The checklist snapshotted at filing, each document with the stage that checks it (TC-01). */
  readonly checklist: ReadonlyArray<ChecklistEntry>;
}

export interface ChecklistEntry {
  readonly code: string;
  readonly label: string;
  readonly required: boolean;
  /** Null on a snapshot taken before stages existed (migration 060): the portal falls back to its own reading. */
  readonly stage: string | null;
  /** Paper copies the office wants (migration 071); 0 is online only. */
  readonly hardCopies: number;
  readonly hardCopyNote: string | null;
}

/** The snapshot as the portal reads it; anything malformed in it is skipped rather than guessed at. */
export function checklistOf(snapshot: unknown): ChecklistEntry[] {
  if (!Array.isArray(snapshot)) return [];
  return snapshot.flatMap((entry): ChecklistEntry[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record['code'] !== 'string') return [];
    return [{
      code: record['code'],
      label: typeof record['label'] === 'string' ? record['label'] : record['code'],
      required: record['required'] === true,
      stage: typeof record['stage'] === 'string' ? record['stage'] : null,
      ...hardCopiesOf(record),
    }];
  });
}

// Re-exported where it used to live. The rule moved to the domain (see
// `domain/visibility.ts`); callers that reached for it here are not wrong about
// wanting it, and a move is not a reason to break them.
export { visibleStatusesFor };
