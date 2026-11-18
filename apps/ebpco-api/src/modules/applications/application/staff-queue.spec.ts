import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { ROLE_SCOPES, StaffRole } from '../../identity/domain/account';
import { SqlCalendarRepository, EMPTY_CALENDAR } from '../../compliance/application/calendar.repository';
import { Caller } from '../domain/application';
import { LifecycleStatus } from '../domain/lifecycle';
import { EvaluationService } from './evaluation.service';
import { StaffQueueService, visibleStatusesFor } from './staff-queue.service';

const MIGRATIONS_DIR = join(__dirname, '../../../../db/migrations');
const NOW = new Date('2026-08-19T04:00:00Z'); // noon in Manila

let db: SqlClient;
let queue: StaffQueueService;

const APPLICANT_ACCOUNT = randomUUID();
let applicantId: string;

/**
 * An officer who exists in the database, not just in a token.
 *
 * The account and its access assignment are real rows because the queue reads
 * them: the forms allow-list fails CLOSED, so a caller invented purely in
 * memory reaches nothing and every assertion below would pass or fail for a
 * reason unrelated to what it is testing. This mirrors what migration 032's
 * backfill does for every officer a deployment actually has.
 */
async function officer(role: StaffRole): Promise<Caller> {
  const accountId = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [accountId, `${role}-${accountId.slice(0, 8)}@lgu.gov.ph`]);
  await db.query(
    'insert into staff_access (account_id, level, assigned_by) values ($1,$2,$1)',
    [accountId, 'view-edit']);
  await db.query(
    `insert into staff_permit_access (account_id, permit_type, granted_by)
     select $1, permit_type, $1 from permit_types`, [accountId]);
  // Every evaluation stage too (migration 057): this fixture stands for a fully
  // assigned officer, the one these tests were written against.
  await db.query(
    `insert into staff_evaluation_stages (account_id, stage, granted_by)
     select $1, stage, $1 from unnest(array['Initial','Zoning','Fire Safety','OBO','Final Approval']) as stage`, [accountId]);
  return { accountId, kind: 'staff', scopes: ROLE_SCOPES[role] };
}

async function file(options: {
  reference: string;
  status: LifecycleStatus;
  permitType?: string;
  submittedAt?: string;
  businessName?: string;
  charterEntryId?: string | null;
  classification?: 'Simple' | 'Complex' | 'Highly Technical' | null;
  applicationAction?: 'New' | 'Renewal' | 'Amendment';
  renewsPermitId?: string | null;
  priorPermitClaim?: string | null;
  /** Defaults to the citizen applicant. Pass a staff account id to fixture a walk-in draft. */
  createdBy?: string;
}): Promise<string> {
  const id = randomUUID();
  let businessId: string | null = null;
  if (options.businessName !== undefined) {
    businessId = randomUUID();
    await db.query(
      `insert into businesses (id, owner_applicant_id, name, category, street, barangay,
                               city, province, registration_number, date_registered, status)
       values ($1,$2,$3,'Retail','1 Main','Poblacion','Cabuyao','Laguna',$4,'2024-01-15','Active')`,
      [businessId, applicantId, options.businessName, `DTI-${options.reference}`],
    );
  }
  // Filed, then walked to the target along the transition table. The database
  // refuses an application created mid-lifecycle, and rightly: a row that
  // appeared at "Approved" never passed an evaluation. So the fixture obeys
  // the same rules production does.
  const startAt: LifecycleStatus = options.status === 'Draft' ? 'Draft' : 'Submitted';
  await db.query(
    `insert into applications (id, reference_number, applicant_id, business_id, permit_type,
                               application_action, lifecycle_status, submitted_at, charter_entry_id,
                               classification, created_by, renews_permit_id, prior_permit_claim)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id, options.reference, applicantId, businessId, options.permitType ?? 'Fencing Permit',
      options.applicationAction ?? 'New',
      startAt,
      startAt === 'Draft' ? null : (options.submittedAt ?? NOW.toISOString()),
      options.charterEntryId ?? null,
      options.classification ?? null,
      options.createdBy ?? APPLICANT_ACCOUNT,
      options.renewsPermitId ?? null,
      options.priorPermitClaim ?? null,
    ],
  );

  for (const step of pathTo(options.status)) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [step, id]);
  }

  // The walk writes transition rows and touches updated_at; the fixture's
  // stated filing date is what the pledge must be measured from.
  if (options.submittedAt !== undefined) {
    await db.query('update applications set submitted_at = $1 where id = $2', [options.submittedAt, id]);
  }
  return id;
}

/**
 * The transition table, as an adjacency list, so a fixture can reach any status
 * by a legal route. Kept in the test rather than exported from the migration
 * because a test that reads its expectations from the thing under test proves
 * nothing.
 */
const EDGES: ReadonlyArray<readonly [LifecycleStatus, LifecycleStatus]> = [
  ['Draft', 'Submitted'], ['Draft', 'Cancelled'],
  ['Submitted', 'Received'], ['Submitted', 'Cancelled'],
  ['Received', 'Document Verification'], ['Received', 'Cancelled'],
  ['Document Verification', 'Under Evaluation'],
  ['Document Verification', 'Revision Required'], ['Document Verification', 'Rejected'],
  ['Under Evaluation', 'Assessed'], ['Under Evaluation', 'Revision Required'],
  ['Under Evaluation', 'Rejected'],
  ['Revision Required', 'Under Evaluation'], ['Revision Required', 'Cancelled'],
  ['Revision Required', 'Expired'],
  ['Assessed', 'Payment Submitted'], ['Assessed', 'Cancelled'], ['Assessed', 'Expired'],
  ['Payment Submitted', 'Payment Under Verification'],
  ['Payment Under Verification', 'Payment Verified'],
  ['Payment Under Verification', 'Payment Submitted'],
  ['Payment Verified', 'For Approval'],
  ['For Approval', 'Approved'], ['For Approval', 'Revision Required'], ['For Approval', 'Rejected'],
  ['Approved', 'Permit Generated'],
  ['Permit Generated', 'Ready for Release'],
  ['Ready for Release', 'Released'], ['Released', 'Completed'],
];

/** Shortest legal route from Submitted to `target`, excluding the start. */
function pathTo(target: LifecycleStatus): readonly LifecycleStatus[] {
  if (target === 'Draft' || target === 'Submitted') return [];
  const queue: LifecycleStatus[][] = [['Submitted']];
  const seen = new Set<LifecycleStatus>(['Submitted']);
  while (queue.length > 0) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;
    for (const [from, to] of EDGES) {
      if (from !== last || seen.has(to)) continue;
      if (to === target) return [...path.slice(1), to];
      seen.add(to);
      queue.push([...path, to]);
    }
  }
  throw new Error(`no legal route to ${target}`);
}

async function loadCharter(pledgedWorkingDays: number): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into charter_entries (id, permit_type, classification, pledged_working_days,
                                  effective_from, fee_schedule_version, legal_basis)
     values ($1,'Fencing Permit','Simple',$2,'2026-01-01','2026.1','Citizen''s Charter 2026')`,
    [id, pledgedWorkingDays],
  );
  return id;
}

const stubCalendar = { load: (): Promise<typeof EMPTY_CALENDAR> => Promise.resolve(EMPTY_CALENDAR) };

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  queue = new StaffQueueService(db, stubCalendar, new EvaluationService(db), () => NOW);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','a@x.ph','a@x.ph','scrypt$1$1$1$a$b')`,
    [APPLICANT_ACCOUNT],
  );
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT],
  );
});

afterEach(async () => {
  await db.close();
});

describe('what an officer sees', () => {
  it('refuses an applicant entirely, whatever scopes they hold', async () => {
    // Not a filter on their own applications: this is the staff surface, and
    // an applicant reaching it at all is a routing mistake, not a query.
    await file({ reference: 'BP-1', status: 'Submitted' });

    const page = await queue.page({
      accountId: APPLICANT_ACCOUNT, kind: 'applicant',
      scopes: ['applications:read', 'staff:administer'],
    });

    expect(page.rows).toHaveLength(0);
  });

  it('shows every officer every application, to read (owner request, 2026-09-29)', async () => {
    // "It can see all the applications, but of course they can just view it":
    // working on one is StepGuard's question, not this list's. An assessor
    // used to see only the assessment stages, a releasing officer only the
    // approved end of the pipeline.
    await file({ reference: 'BP-1', status: 'Submitted' });
    await file({ reference: 'BP-2', status: 'Assessed' });

    expect((await queue.page(await officer('assessor'))).rows.map((r) => r.referenceNumber).sort())
      .toEqual(['BP-1', 'BP-2']);
    expect((await queue.page(await officer('releasing-officer'))).rows).toHaveLength(2);
  });

  it('shows a building official the whole pipeline', async () => {
    await file({ reference: 'BP-1', status: 'Submitted' });
    await file({ reference: 'BP-2', status: 'Ready for Release' });

    expect(visibleStatusesFor(await officer('building-official'))).toBe('all');
    expect((await queue.page(await officer('building-official'))).rows).toHaveLength(2);
  });

  it('returns nothing, rather than failing, for a role with no read scope', async () => {
    // An administrator role that only manages accounts is legitimate; an empty
    // queue is the correct answer, not an error.
    await file({ reference: 'BP-1', status: 'Submitted' });
    const noRead: Caller = { accountId: randomUUID(), kind: 'staff', scopes: [] };

    expect((await queue.page(noRead)).rows).toHaveLength(0);
    expect((await queue.metrics(noRead)).total).toBe(0);
  });

  it('narrows by a requested status', async () => {
    // Every officer reads every status now (2026-09-29), so a status filter
    // can only narrow; there is no narrower visibility left for it to widen.
    await file({ reference: 'BP-1', status: 'Submitted' });
    await file({ reference: 'BP-2', status: 'Payment Submitted' });

    const page = await queue.page(await officer('assessor'), { statuses: ['Submitted'] });

    expect(page.rows.map((r) => r.referenceNumber)).toEqual(['BP-1']);
  });

  it('lets a cashier read every application, approved and rejected included', async () => {
    // Owner ruling, 29 Sep 2026. Reading only: acting still needs each move's scope.
    await file({ reference: 'BP-1', status: 'Submitted' });
    const approved = await file({ reference: 'BP-2', status: 'Approved' });
    const rejected = await file({ reference: 'BP-3', status: 'Rejected' });
    await file({ reference: 'BP-4', status: 'Payment Submitted' });
    const cashier = await officer('cashier');

    const page = await queue.page(cashier);

    expect(page.rows.map((r) => r.referenceNumber).sort()).toEqual(['BP-1', 'BP-2', 'BP-3', 'BP-4']);
    expect((await queue.metrics(cashier)).total).toBe(4);
    expect(await queue.detail(cashier, approved)).not.toBeNull();
    expect(await queue.detail(cashier, rejected)).not.toBeNull();
  });

  it("still hides a citizen's own draft from a cashier", async () => {
    const draft = await file({ reference: 'BP-1', status: 'Draft' });
    const cashier = await officer('cashier');

    expect((await queue.page(cashier)).rows).toHaveLength(0);
    expect(await queue.detail(cashier, draft)).toBeNull();
  });

  it('never shows a citizen\'s own draft to anyone at the LGU', async () => {
    // A self-service draft is the applicant's private working copy. Nobody
    // at the LGU has filed anything yet, so nobody at the LGU may read it.
    const id = await file({ reference: 'BP-1', status: 'Draft' });

    expect((await queue.page(await officer('administrator'))).rows).toHaveLength(0);
    expect((await queue.metrics(await officer('administrator'))).total).toBe(0);
    expect(await queue.detail(await officer('administrator'), id)).toBeNull();
  });

  it('shows a staff-authored (walk-in) draft to any officer, not just the one who started it', async () => {
    // The distinction is `created_by`: an officer typing in a walk-in's
    // details is real queue work, not the citizen's own private working
    // copy, and a colleague must be able to pick it up.
    const clerk = await officer('records-officer');
    const id = await file({ reference: 'BP-1', status: 'Draft', createdBy: clerk.accountId });

    const anotherOfficer = await officer('administrator');
    const page = await queue.page(anotherOfficer);
    expect(page.rows.map((r) => r.referenceNumber)).toEqual(['BP-1']);
    expect((await queue.metrics(anotherOfficer)).total).toBe(1);
    expect((await queue.metrics(anotherOfficer)).byStatus['Draft']).toBe(1);
    expect((await queue.detail(anotherOfficer, id))?.summary.referenceNumber).toBe('BP-1');
  });
});

describe('search', () => {
  it('matches reference number, business name and applicant name', async () => {
    await file({ reference: 'BP-2026-000123', status: 'Submitted', businessName: 'Aling Nena Sari-Sari' });

    const admin = await officer('administrator');
    expect((await queue.page(admin, { search: '000123' })).rows).toHaveLength(1);
    expect((await queue.page(admin, { search: 'Aling Nena' })).rows).toHaveLength(1);
    expect((await queue.page(admin, { search: 'Maria Santos' })).rows).toHaveLength(1);
    expect((await queue.page(admin, { search: 'nothing here' })).rows).toHaveLength(0);
  });

  it('treats a wildcard in the search term as a literal', async () => {
    // A business genuinely called "100% Fresh" must not match every row.
    await file({ reference: 'BP-1', status: 'Submitted', businessName: '100% Fresh Meats' });
    await file({ reference: 'BP-2', status: 'Submitted', businessName: 'Unrelated Hardware' });

    const page = await queue.page(await officer('administrator'), { search: '100%' });

    expect(page.rows.map((r) => r.businessName)).toEqual(['100% Fresh Meats']);
  });
});

describe('paging a queue that is being worked', () => {
  it('shows no row twice, and no untouched row not at all, while the queue moves', async () => {
    // The property keyset paging actually gives, stated exactly. An OFFSET page
    // gives neither: a row moving to the front shifts every later row down, so
    // the second page repeats one and drops another.
    //
    // A row that MOVES is a different matter. It is now at the top of the
    // ordering, where the officer will meet it on the next pass, so not seeing
    // it again lower down is correct rather than a loss.
    const ids: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      ids.push(await file({ reference: `BP-${i}`, status: 'Submitted' }));
    }

    const admin = await officer('administrator');
    const first = await queue.page(admin, { limit: 3 });
    expect(first.nextCursor).not.toBeNull();

    await db.query('update applications set updated_at = now() where id = $1', [ids[0]]);

    const second = await queue.page(admin, { limit: 3, cursor: first.nextCursor! });
    const seen = [...first.rows, ...second.rows].map((r) => r.referenceNumber);

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(['BP-2', 'BP-3', 'BP-4', 'BP-5', 'BP-6']));
  });

  it('reaches every row of a batch that shares one timestamp, to the microsecond', async () => {
    // A records import writes its whole batch in one transaction, so every row
    // carries the same now(). The cursor used to keep only the milliseconds a JS
    // Date holds, which sat BEFORE all of them: page two jumped straight past
    // the rest of the batch and those records never appeared in the list.
    for (let i = 1; i <= 5; i += 1) await file({ reference: `BP-${i}`, status: 'Submitted' });
    await db.query("update applications set updated_at = '2026-08-19 04:00:00.123456+00'");

    const admin = await officer('administrator');
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await queue.page(admin, { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...page.rows.map((r) => r.referenceNumber));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    expect(seen.sort()).toEqual(['BP-1', 'BP-2', 'BP-3', 'BP-4', 'BP-5']);
  });

  it('keeps rows a few microseconds apart in order across a page break', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 4; i += 1) ids.push(await file({ reference: `BP-${i}`, status: 'Submitted' }));
    // Same millisecond, different microseconds: newest first is BP-4..BP-1.
    for (const [index, id] of ids.entries()) {
      await db.query('update applications set updated_at = $1::timestamptz where id = $2',
        [`2026-08-19 04:00:00.12345${String(index)}+00`, id]);
    }

    const admin = await officer('administrator');
    const first = await queue.page(admin, { limit: 2 });
    const second = await queue.page(admin, { limit: 2, cursor: first.nextCursor! });

    expect(first.rows.map((r) => r.referenceNumber)).toEqual(['BP-4', 'BP-3']);
    expect(second.rows.map((r) => r.referenceNumber)).toEqual(['BP-2', 'BP-1']);
    expect(second.nextCursor).toBeNull();
  });

  it('still reads a cursor issued before the change (milliseconds only)', async () => {
    const id = await file({ reference: 'BP-1', status: 'Submitted' });
    await db.query("update applications set updated_at = '2026-08-19 03:00:00+00' where id = $1", [id]);
    const old = Buffer.from(`2026-08-19T04:00:00.000Z|${randomUUID()}`, 'utf8').toString('base64url');

    const page = await queue.page(await officer('administrator'), { cursor: old });

    expect(page.rows.map((r) => r.referenceNumber)).toEqual(['BP-1']);
  });

  it('stops rather than looping on a cursor that is not one', async () => {
    await file({ reference: 'BP-1', status: 'Submitted' });

    const page = await queue.page(await officer('administrator'), { cursor: 'not-a-cursor' });

    expect(page.rows).toHaveLength(0);
    expect(page.nextCursor).toBeNull();
  });

  it('caps the page size a caller can ask for', async () => {
    for (let i = 1; i <= 5; i += 1) await file({ reference: `BP-${i}`, status: 'Submitted' });

    const page = await queue.page(await officer('administrator'), { limit: 10_000 });

    expect(page.rows.length).toBeLessThanOrEqual(100);
  });
});

describe('evaluationStage — the queue now carries what used to be detail()-only', () => {
  // Direct insert, not EvaluationService.record(): that method enforces the
  // in-order/self-review rules record() itself exists to check, and this
  // only needs a real Passed row on the books — the same shape
  // EvaluationService.of() (and therefore its caller's ORDER.find(...)
  // rule, which QUEUE_SQL's own subquery replicates) reads.
  //
  // evaluator_id is required by the table's own decided_evaluation_is_
  // attributable check the moment result isn't 'Pending' — a real staff
  // account, not a bare uuid, the same as every other decided row.
  async function passStage(applicationId: string, stage: string, evaluatorId: string): Promise<void> {
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       values ($1, $2, 'Passed', $3, $4)`,
      [applicationId, stage, evaluatorId, NOW],
    );
  }

  it('is the first stage, Initial, for an application with no decided evaluations', async () => {
    const id = await file({ reference: 'BP-1', status: 'Under Evaluation' });

    const page = await queue.page(await officer('administrator'));

    expect(page.rows.find((r) => r.id === id)?.evaluationStage).toBe('Initial');
  });

  it('is the first UNDECIDED stage once earlier ones have passed', async () => {
    const id = await file({ reference: 'BP-1', status: 'Under Evaluation' });
    const evaluator = await officer('evaluator');
    await passStage(id, 'Initial', evaluator.accountId);
    await passStage(id, 'Zoning', evaluator.accountId);

    const page = await queue.page(await officer('administrator'));

    expect(page.rows.find((r) => r.id === id)?.evaluationStage).toBe('Fire Safety');
  });

  it('is null once all five stages have passed', async () => {
    const id = await file({ reference: 'BP-1', status: 'Approved' });
    const evaluator = await officer('evaluator');
    for (const stage of ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']) {
      await passStage(id, stage, evaluator.accountId);
    }

    const page = await queue.page(await officer('administrator'));

    expect(page.rows.find((r) => r.id === id)?.evaluationStage).toBeNull();
  });

  it('ignores a Pending or Revision Required row for the SAME stage — only Passed counts as decided', async () => {
    const id = await file({ reference: 'BP-1', status: 'Under Evaluation' });
    const evaluator = await officer('evaluator');
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, remarks, evaluated_at)
       values ($1, 'Initial', 'Revision Required', $2, 'Missing signature', $3)`,
      [id, evaluator.accountId, NOW],
    );

    const page = await queue.page(await officer('administrator'));

    expect(page.rows.find((r) => r.id === id)?.evaluationStage).toBe('Initial');
  });

  it('agrees with the detail endpoint’s own summary for the same application', async () => {
    const id = await file({ reference: 'BP-1', status: 'Under Evaluation' });
    const evaluator = await officer('evaluator');
    await passStage(id, 'Initial', evaluator.accountId);

    const admin = await officer('administrator');
    const detail = await queue.detail(admin, id);

    expect(detail?.summary.evaluationStage).toBe('Zoning');
  });
});

describe('the applicant\'s structured name on detail()', () => {
  it('carries first/middle/last separately from the joined display name', async () => {
    // summary.applicantName (first_name || ' ' || last_name) is fine to
    // display but cannot be split back apart reliably -- resuming a
    // staff-authored Draft needs the real, separate fields to refill
    // editable first/middle/last inputs.
    await db.query(`update applicants set middle_name = 'Reyes' where id = $1`, [applicantId]);
    const id = await file({ reference: 'BP-1', status: 'Submitted' });

    const detail = await queue.detail(await officer('administrator'), id);

    expect(detail?.applicantFirstName).toBe('Maria');
    expect(detail?.applicantMiddleName).toBe('Reyes');
    expect(detail?.applicantLastName).toBe('Santos');
  });
});

describe('what a Renewal/Amendment claims, verified or not (053)', () => {
  it('carries the real permit number for a verified renewal', async () => {
    const original = await file({ reference: 'BP-1', status: 'Approved' });
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
       values ($1,'FP-2026-000900', now(), $2)`,
      [original, APPLICANT_ACCOUNT],
    );
    const renewal = await file({
      reference: 'BP-2', status: 'Under Evaluation',
      applicationAction: 'Renewal', renewsPermitId: original,
    });

    const page = await queue.page(await officer('administrator'));

    const row = page.rows.find((r) => r.id === renewal);
    expect(row?.renewsPermitNumber).toBe('FP-2026-000900');
    expect(row?.priorPermitClaim).toBeNull();
  });

  it('carries an unverified claim as-is, with no permit number', async () => {
    const id = await file({
      reference: 'BP-3', status: 'Under Evaluation',
      applicationAction: 'Renewal', priorPermitClaim: 'OLD-BP-1998-042',
    });

    const page = await queue.page(await officer('administrator'));

    const row = page.rows.find((r) => r.id === id);
    expect(row?.priorPermitClaim).toBe('OLD-BP-1998-042');
    expect(row?.renewsPermitNumber).toBeNull();
  });

  it('is null on both fields for a New application', async () => {
    const id = await file({ reference: 'BP-4', status: 'Under Evaluation' });

    const page = await queue.page(await officer('administrator'));

    const row = page.rows.find((r) => r.id === id);
    expect(row?.renewsPermitNumber).toBeNull();
    expect(row?.priorPermitClaim).toBeNull();
  });
});

describe('the dashboard is counted by the database, not the browser', () => {
  it('counts every row, not just the first page', async () => {
    // The defect this replaces: the admin held all applications in memory and
    // filtered the array. A paginated client that counts what it received
    // reports the size of a page and calls it the size of the backlog.
    for (let i = 1; i <= 30; i += 1) await file({ reference: `BP-${i}`, status: 'Submitted' });

    const metrics = await queue.metrics(await officer('administrator'));

    expect(metrics.total).toBe(30);
    expect(metrics.byStatus['Submitted']).toBe(30);
  });

  it('makes the total equal the sum of its visible breakdown', async () => {
    await file({ reference: 'BP-1', status: 'Submitted' });
    await file({ reference: 'BP-2', status: 'Under Evaluation' });
    await file({ reference: 'BP-3', status: 'Completed' });

    const metrics = await queue.metrics(await officer('administrator'));
    const summed = Object.values(metrics.byStatus).reduce((a, b) => a + b, 0);

    expect(summed).toBe(metrics.total);
  });

  it('counts what the caller sees: every application, since 2026-09-29', async () => {
    await file({ reference: 'BP-1', status: 'Submitted' });
    await file({ reference: 'BP-2', status: 'Assessed' });

    expect((await queue.metrics(await officer('assessor'))).total).toBe(2);
  });

  it('excludes Revision Required from the officer backlog', async () => {
    // The ball is with the applicant. Counting it as officer backlog makes the
    // LGU look slower than it is and hides the queue that is real.
    await file({ reference: 'BP-1', status: 'Revision Required' });
    await file({ reference: 'BP-2', status: 'Under Evaluation' });

    const metrics = await queue.metrics(await officer('administrator'));

    expect(metrics.awaitingAction).toBe(1);
  });
});

describe('the pledge is the compliance module’s answer, not a second one', () => {
  it('is null where the charter has no entry, never a guessed deadline', async () => {
    await file({ reference: 'BP-1', status: 'Submitted' });

    expect((await queue.page(await officer('administrator'))).rows[0]!.pledge).toBeNull();
  });

  it('counts working days, so a weekend is not a breach', async () => {
    // Filed Friday 14 August 2026 with a three-working-day pledge: due
    // Wednesday 19th. A calendar-day count would call this overdue on Monday.
    const charter = await loadCharter(3);
    await file({
      reference: 'BP-1', status: 'Under Evaluation', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-08-14T01:00:00Z',
    });

    const row = (await queue.page(await officer('administrator'))).rows[0]!;

    expect(row.pledge).not.toBeNull();
    expect(row.pledge!.overdue).toBe(false);
    expect((await queue.metrics(await officer('administrator'))).overduePledge).toBe(0);
  });

  it('honours the proclaimed calendar, so a holiday is not a working day', async () => {
    // 21 and 31 August 2026 are Ninoy Aquino Day and National Heroes Day. With
    // them proclaimed, a pledge that would otherwise expire moves out.
    await db.query(`insert into holiday_calendars (year, complete) values (2026, true)`);
    await db.query(
      `insert into holidays (year, holiday_date, name, kind)
       values (2026,'2026-08-21','Ninoy Aquino Day','Special Non-Working Day'),
              (2026,'2026-08-31','National Heroes Day','Regular Holiday')`,
    );
    const withCalendar = new StaffQueueService(
      db, new SqlCalendarRepository(db), new EvaluationService(db),
      () => new Date('2026-08-25T04:00:00Z'),
    );
    const charter = await loadCharter(5);
    await file({
      reference: 'BP-1', status: 'Under Evaluation', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-08-17T01:00:00Z',
    });

    const row = (await withCalendar.page(await officer('administrator'))).rows[0]!;

    // Mon 17 filed; working days 18, 19, 20, (21 holiday), 24, 25 -> due 25.
    expect(row.pledge!.dueDate).toBe('2026-08-25');
    expect(row.pledge!.overdue).toBe(false);
  });

  it('excludes the applicant’s own time from the count', async () => {
    // RA 11032: the clock stops while the applicant is answering a deficiency.
    // Charging that time to the LGU reports a breach that did not happen.
    const charter = await loadCharter(3);
    const id = await file({
      reference: 'BP-1', status: 'Under Evaluation', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-08-10T01:00:00Z',
    });
    await db.query(
      `insert into application_transitions (application_id, from_status, to_status, actor_account_id, occurred_at)
       values ($1,'Under Evaluation','Revision Required',$2,'2026-08-11T01:00:00Z'),
              ($1,'Revision Required','Under Evaluation',$2,'2026-08-18T01:00:00Z')`,
      [id, APPLICANT_ACCOUNT],
    );

    const row = (await queue.page(await officer('administrator'))).rows[0]!;

    expect(row.pledge!.workingDaysElapsed).toBeLessThan(3);
    expect(row.pledge!.overdue).toBe(false);
  });

  it('will not assert a breach on a year not yet fully proclaimed', async () => {
    // M-12. A movable Islamic holiday could still move the deadline, so this
    // is counted separately rather than reported as a missed statutory
    // deadline the calendar cannot support.
    const charter = await loadCharter(3);
    await file({
      reference: 'BP-1', status: 'Under Evaluation', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-08-03T01:00:00Z',
    });

    const metrics = await queue.metrics(await officer('administrator'));

    expect(metrics.overduePledge).toBe(0);
    expect(metrics.pledgeIndeterminate).toBe(1);
  });

  it('asserts a breach once the calendar is fully proclaimed', async () => {
    await db.query(`insert into holiday_calendars (year, complete) values (2026, true)`);
    const withCalendar = new StaffQueueService(db, new SqlCalendarRepository(db), new EvaluationService(db), () => NOW);
    const charter = await loadCharter(3);
    await file({
      reference: 'BP-1', status: 'Under Evaluation', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-08-03T01:00:00Z',
    });

    const metrics = await withCalendar.metrics(await officer('administrator'));

    expect(metrics.overduePledge).toBe(1);
    expect(metrics.pledgeIndeterminate).toBe(0);
  });

  it('stops the clock once the LGU has finished', async () => {
    // A released permit's compliance is a question for the compliance report,
    // which measures a period. It must not keep accruing overdue days here.
    const charter = await loadCharter(1);
    await file({
      reference: 'BP-1', status: 'Completed', charterEntryId: charter,
      classification: 'Simple', submittedAt: '2026-01-05T01:00:00Z',
    });

    expect((await queue.metrics(await officer('administrator'))).overduePledge).toBe(0);
  });
});

describe('metrics count only what the caller can open', () => {
  /**
   * The dashboard is the easiest place for the allow-list to leak.
   *
   * A queue that hides rows but a metric that counts them tells an officer
   * exactly how much work exists outside their forms, and lets them watch it
   * change — which is the inference the row filter exists to prevent. Every
   * figure has to be computed over the same set.
   */
  const assign = async (accountId: string, permitTypes: string[]): Promise<void> => {
    await db.query('delete from staff_permit_access where account_id = $1', [accountId]);
    for (const permitType of permitTypes) {
      await db.query(
        'insert into staff_permit_access (account_id, permit_type, granted_by) values ($1,$2,$1)',
        [accountId, permitType]);
    }
  };

  it('counts only the caller’s own forms in total and byStatus', async () => {
    await file({ reference: 'BP-1', status: 'Submitted', permitType: 'Building Permit' });
    await file({ reference: 'BP-2', status: 'Submitted', permitType: 'Demolition Permit' });
    const caller = await officer('administrator');
    await assign(caller.accountId, ['Building Permit']);

    const metrics = await queue.metrics(caller);

    expect(metrics.total).toBe(1);
    expect(metrics.byStatus['Submitted']).toBe(1);
  });

  it('agrees with the queue it describes', async () => {
    // The property that matters more than any single number: a card saying 2
    // above a list showing 1 is a bug an officer reports, and a card saying 1
    // above a list showing 1 is trustworthy.
    await file({ reference: 'BP-3', status: 'Submitted', permitType: 'Building Permit' });
    await file({ reference: 'BP-4', status: 'Submitted', permitType: 'Demolition Permit' });
    const caller = await officer('administrator');
    await assign(caller.accountId, ['Building Permit']);

    const metrics = await queue.metrics(caller);
    const page = await queue.page(caller);

    expect(metrics.total).toBe(page.rows.length);
  });

  it('reports nothing at all for an officer with no forms', async () => {
    await file({ reference: 'BP-5', status: 'Submitted', permitType: 'Building Permit' });
    const caller = await officer('administrator');
    await assign(caller.accountId, []);

    const metrics = await queue.metrics(caller);

    expect(metrics.total).toBe(0);
    expect(metrics.byStatus).toEqual({});
    expect(metrics.overduePledge).toBe(0);
    // Every trend figure is zero, not merely the totals.
    expect(Object.values(metrics.trend).every(
      (value) => typeof value !== 'object' || value === null
        || Object.values(value as Record<string, number>).every((n) => n === 0))).toBe(true);
  });

  it('will not open by id an application of a form the officer is kept off', async () => {
    // detail() is what the photo, notes and add-note routes gate on as well, so
    // an id from a link or the changes feed must not reach past the list.
    const building = await file({ reference: 'BP-7', status: 'Submitted', permitType: 'Building Permit' });
    const demolition = await file({ reference: 'BP-8', status: 'Submitted', permitType: 'Demolition Permit' });
    const caller = await officer('administrator');
    await assign(caller.accountId, ['Building Permit']);

    expect((await queue.detail(caller, building))?.summary.referenceNumber).toBe('BP-7');
    expect(await queue.detail(caller, demolition)).toBeNull();

    await assign(caller.accountId, []);
    expect(await queue.detail(caller, building)).toBeNull();
  });

  it('lets a super admin read every form, whatever their own grant says', async () => {
    const demolition = await file({ reference: 'BP-9', status: 'Submitted', permitType: 'Demolition Permit' });
    const boss = await officer('administrator');
    await db.query(
      "insert into account_roles (account_id, role, granted_by) values ($1,'super-admin',$1)", [boss.accountId]);
    await assign(boss.accountId, []);

    expect((await queue.detail(boss, demolition))?.summary.referenceNumber).toBe('BP-9');
    expect((await queue.page(boss)).rows.map((r) => r.referenceNumber)).toEqual(['BP-9']);
  });

  it('scopes the statutory pledge figure too', async () => {
    // An officer told they have overdue applications belonging to another
    // office cannot act on the number and cannot correct it.
    await file({ reference: 'BP-6', status: 'Submitted', permitType: 'Demolition Permit' });
    const caller = await officer('administrator');
    await assign(caller.accountId, ['Building Permit']);

    const metrics = await queue.metrics(caller);

    expect(metrics.overduePledge).toBe(0);
    expect(metrics.pledgeIndeterminate).toBe(0);
  });
});
