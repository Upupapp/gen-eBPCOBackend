import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { ROLE_SCOPES, StaffRole } from '../../identity/domain/account';
import { LifecycleStatus } from '../../applications/domain/lifecycle';
import { EvaluationStage } from '../../applications/domain/evaluation-stages';
import { loadTransitions } from '../../applications/domain/transition-repository';
import { ZONING_CLEARANCE } from '../../applications/domain/teams';
import { EvaluationService } from '../../applications/application/evaluation.service';
import { StaffNotificationService } from './staff-notification.service';

/**
 * Worklist notices at the evaluation stages (migration 057).
 *
 * By role alone, Document Verification told every evaluator -- the Zoning,
 * Fire Safety and OBO teams too, though only the Initial stage's holder can
 * move it -- and Under Evaluation told the assessors, whose move waits on
 * every stage passing. The team whose stage it was heard nothing, and passing
 * a stage told nobody at all.
 */

const MIGRATIONS_DIR = join(__dirname, '../../../../db/migrations');

let db: SqlClient;
let notices: StaffNotificationService;
let nobody: Array<{ status: string; roles: readonly string[] }>;
let applicantId: string;
let applicantAccount: string;

async function officer(role: StaffRole, stages: readonly EvaluationStage[] = []): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`, [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`]);
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  for (const stage of stages) {
    await db.query(
      'insert into staff_evaluation_stages (account_id, stage, granted_by) values ($1,$2,$1)', [id, stage]);
  }
  return id;
}

const WALK: readonly LifecycleStatus[] = ['Received', 'Document Verification', 'Under Evaluation'];

async function application(status: LifecycleStatus, permitType = 'Fencing Permit'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,$2,$3,$4,'New','Submitted',now(),$5)`,
    [id, `E-BPCO-2026-${id.slice(0, 6)}`, applicantId, permitType, applicantAccount]);
  for (const step of WALK.slice(0, WALK.indexOf(status) + 1)) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [step, id]);
  }
  return id;
}

async function passed(applicationId: string, stages: readonly EvaluationStage[], by: string): Promise<void> {
  for (const stage of stages) {
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       values ($1,$2,'Passed',$3,now())`, [applicationId, stage, by]);
  }
}

async function arrive(applicationId: string, status: LifecycleStatus, permitType = 'Fencing Permit'): Promise<number> {
  return db.transaction(async (tx) => notices.announceArrival({
    tx, applicationId, reference: 'E-BPCO-2026-000001', status,
    rules: await loadTransitions(tx), actingAccountId: null, permitType,
  }));
}

const told = async (accountId: string): Promise<Array<{ routed_to_role: string; body: string }>> =>
  (await db.query<{ routed_to_role: string; body: string }>(
    'select routed_to_role, body from staff_notifications where account_id = $1', [accountId])).rows;

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  nobody = [];
  notices = new StaffNotificationService(db, (status, roles) => nobody.push({ status, roles }));
  applicantAccount = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','a@x.ph','a@x.ph','scrypt$1$1$1$a$b')`, [applicantAccount]);
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, applicantAccount]);
});

afterEach(async () => {
  await db.close();
});

describe('an application waiting on an evaluation stage', () => {
  it('at Document Verification tells the Initial stage\'s evaluators, not every evaluator', async () => {
    const initial = await officer('evaluator', ['Initial']);
    const zoning = await officer('evaluator', ['Zoning']);
    const assessor = await officer('assessor');
    // A stage assigned to an account that cannot decide stages is not a queue.
    const cashier = await officer('cashier', ['Initial']);
    const id = await application('Document Verification');

    expect(await arrive(id, 'Document Verification')).toBe(1);

    expect(await told(initial)).toEqual([{
      routed_to_role: 'evaluation-stage:Initial', body: expect.stringContaining('at the Initial stage'),
    }]);
    expect(await told(zoning)).toEqual([]);
    expect(await told(assessor)).toEqual([]);
    expect(await told(cashier)).toEqual([]);
  });

  it('at Under Evaluation tells the team of the stage it waits on, not the assessors', async () => {
    const initial = await officer('evaluator', ['Initial']);
    const zoning = await officer('evaluator', ['Zoning']);
    const assessor = await officer('assessor');
    const id = await application('Under Evaluation');
    await passed(id, ['Initial'], initial);

    await arrive(id, 'Under Evaluation');

    expect((await told(zoning)).map((n) => n.routed_to_role)).toEqual(['evaluation-stage:Zoning']);
    expect(await told(initial)).toEqual([]);
    expect(await told(assessor)).toEqual([]);
  });

  it('tells the assessors once every stage has passed', async () => {
    const evaluator = await officer('evaluator', ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']);
    const assessor = await officer('assessor');
    const id = await application('Under Evaluation');
    await passed(id, ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval'], evaluator);

    await arrive(id, 'Under Evaluation');

    expect((await told(assessor)).map((n) => n.routed_to_role)).toEqual(['assessor']);
    expect(await told(evaluator)).toEqual([]);
  });

  it('sends a zoning clearance\'s Final Approval to its Zoning officers', async () => {
    const evaluator = await officer('evaluator', ['Initial', 'Fire Safety', 'OBO']);
    const zoning = await officer('evaluator', ['Zoning']);
    const finalApproval = await officer('evaluator', ['Final Approval']);
    const id = await application('Under Evaluation', ZONING_CLEARANCE);
    await passed(id, ['Initial', 'Zoning', 'Fire Safety', 'OBO'], evaluator);

    await arrive(id, 'Under Evaluation', ZONING_CLEARANCE);

    expect((await told(zoning)).map((n) => n.body)).toEqual([expect.stringContaining('Final Approval stage')]);
    expect(await told(finalApproval)).toEqual([]);
  });

  it('says so when nobody is assigned the stage', async () => {
    await officer('evaluator', ['Initial']);
    const id = await application('Under Evaluation');
    await passed(id, ['Initial'], await officer('evaluator'));

    expect(await arrive(id, 'Under Evaluation')).toBe(0);

    expect(nobody).toEqual([{ status: 'Under Evaluation', roles: ['evaluation-stage:Zoning'] }]);
  });
});

describe('passing a stage tells the next team', () => {
  it('tells the Fire Safety team when Zoning passes, and nobody told the Zoning officer about their own act', async () => {
    const initial = await officer('evaluator', ['Initial']);
    const zoning = await officer('evaluator', ['Zoning']);
    const fire = await officer('evaluator', ['Fire Safety']);
    const id = await application('Under Evaluation');
    await passed(id, ['Initial'], initial);
    const evaluations = new EvaluationService(db, () => new Date(), undefined, notices);

    const recorded = await evaluations.record({
      applicationId: id, stage: 'Zoning', result: 'Passed',
      evaluator: { accountId: zoning, kind: 'staff', scopes: ROLE_SCOPES['evaluator'] },
    });

    expect(recorded.ok).toBe(true);
    expect((await told(fire)).map((n) => n.routed_to_role)).toEqual(['evaluation-stage:Fire Safety']);
    expect(await told(zoning)).toEqual([]);
  });

  it('tells nobody when the stage passed while the application is still at Document Verification', async () => {
    // Passing Initial there is followed by the move to Under Evaluation, which announces it.
    const initial = await officer('evaluator', ['Initial']);
    const zoning = await officer('evaluator', ['Zoning']);
    const id = await application('Document Verification');
    const evaluations = new EvaluationService(db, () => new Date(), undefined, notices);

    await evaluations.record({
      applicationId: id, stage: 'Initial', result: 'Passed',
      evaluator: { accountId: initial, kind: 'staff', scopes: ROLE_SCOPES['evaluator'] },
    });

    expect(await told(zoning)).toEqual([]);
  });
});
