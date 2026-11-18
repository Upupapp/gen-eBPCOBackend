import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { APPLICANT_SCOPES, ROLE_SCOPES } from '../../identity/domain/account';
import { Caller } from '../../applications/domain/application';
import { LifecycleService } from '../../applications/application/lifecycle.service';
import { LifecycleStatus } from '../../applications/domain/lifecycle';
import { AssessmentService } from './assessment.service';
import { AssessmentWorkflowService } from './assessment-workflow.service';
import { GcashService } from './gcash.service';
import { TestGcashProvider } from './gcash-provider';
import { PaymentService } from './payment.service';

/**
 * The payment and assessment findings of 18 Nov 2026: what counts as paid,
 * paying again after a reversal or refund, verifying only what is still
 * waiting, payments against a superseded Order, the schedule an Order cites,
 * and withdrawing an assessment.
 *
 * One database for the file and a fresh application per test, rather than a
 * fresh database per test: every case here is about one application, and
 * migrating seventy-five files per test is most of a run's time and memory.
 */

const MIGRATIONS_DIR = join(__dirname, '../../../../db/migrations');
const TOTAL = 50_000 + 120_000 + 512_000;

let db: SqlClient;
let now = new Date('2026-08-19T12:00:00Z');
let assessments: AssessmentService;
let workflow: AssessmentWorkflowService;
let payments: PaymentService;

const APPLICANT_ACCOUNT = randomUUID();
const ASSESSOR_ACCOUNT = randomUUID();
const REVIEWER_ACCOUNT = randomUUID();
const CASHIER_ACCOUNT = randomUUID();
const OTHER_CASHIER_ACCOUNT = randomUUID();
let applicantId = '';

const applicant: Caller = { accountId: APPLICANT_ACCOUNT, kind: 'applicant', scopes: APPLICANT_SCOPES };
const assessor: Caller = { accountId: ASSESSOR_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES.assessor };
const reviewer: Caller = { accountId: REVIEWER_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES.assessor };
const cashier: Caller = { accountId: CASHIER_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES.cashier };
const otherCashier: Caller = { accountId: OTHER_CASHIER_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES.cashier };

let sequence = 0;
let receipts = 0;
const nextReceipt = (): string => `OR-2026-${String((receipts += 1)).padStart(6, '0')}`;

async function schedule(version: string, effectiveFrom: string, lines: ReadonlyArray<readonly [string, number]>): Promise<void> {
  await db.query(
    `insert into fee_schedules (version, effective_from, published_by) values ($1,$2,'City Ordinance')`,
    [version, effectiveFrom],
  );
  for (const [line, amount] of lines) {
    await db.query(
      `insert into fee_schedule_entries (version, permit_type, line, amount_centavos, basis)
       values ($1,'Fencing Permit',$2,$3,'City Ordinance s.3')`,
      [version, line, amount],
    );
  }
}

/** An application every evaluation stage has passed, ready to be assessed. */
async function newApplication(): Promise<string> {
  const id = randomUUID();
  sequence += 1;
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,$2,$3,'Fencing Permit','New','Submitted',now(),$4)`,
    [id, `BP-2026-${String(sequence).padStart(6, '0')}`, applicantId, APPLICANT_ACCOUNT],
  );
  // Walked one legal move at a time: the database refuses any other.
  for (const status of ['Received', 'Document Verification', 'Under Evaluation']) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [status, id]);
  }
  for (const stage of ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']) {
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       values ($1,$2,'Passed',$3,now())`,
      [id, stage, REVIEWER_ACCOUNT],
    );
  }
  return id;
}

/** Drafted by one assessor, approved by another, with the lines given (else the schedule's). */
async function approvedAssessment(
  applicationId: string, options: { revision?: boolean; filing?: number } = {},
): Promise<string> {
  const draft = await workflow.draft({
    applicationId, officer: assessor, ...(options.revision === true ? { revision: true } : {}),
  });
  if (!draft.ok) throw new Error(`draft: ${draft.detail}`);
  if (options.filing !== undefined) {
    const set = await workflow.setLine({
      assessmentId: draft.assessment.id, line: 'filing', officer: assessor, amountCentavos: options.filing,
    });
    if (!set.ok) throw new Error(`line: ${set.detail}`);
  }
  const submitted = await workflow.submit({ assessmentId: draft.assessment.id, officer: assessor });
  if (!submitted.ok) throw new Error(`submit: ${submitted.detail}`);
  const approved = await workflow.approve({ assessmentId: draft.assessment.id, officer: reviewer });
  if (!approved.ok) throw new Error(`approve: ${approved.detail}`);
  return draft.assessment.id;
}

async function issuedOrder(applicationId: string): Promise<{ orderId: string; number: string }> {
  await approvedAssessment(applicationId);
  const issued = await assessments.issue({ applicationId, officer: assessor });
  if (!issued.ok) throw new Error(`issue: ${issued.detail}`);
  return { orderId: issued.orderId, number: issued.number };
}

async function submitted(applicationId: string, amountCentavos = TOTAL): Promise<string> {
  const result = await payments.submitProof({
    applicationId,
    proof: {
      referenceNumber: `BDO-${randomUUID().slice(0, 8)}`, method: 'Bank Transfer', paidOn: '2026-08-20',
      amountCentavos, proofDocumentId: null,
    },
    caller: applicant,
    idempotencyKey: randomUUID(),
  });
  if (!result.ok) throw new Error(`submit proof: ${result.detail}`);
  return result.paymentId;
}

async function statusOf(paymentId: string): Promise<{ status: string; verified_at: Date | null; official_receipt_number: string | null; rejection_reason: string | null }> {
  const found = await db.query<{ status: string; verified_at: Date | null; official_receipt_number: string | null; rejection_reason: string | null }>(
    'select status, verified_at, official_receipt_number, rejection_reason from payments where id = $1', [paymentId],
  );
  return found.rows[0]!;
}

beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  // Migration 044 seeds a real schedule; these tests build their own, with
  // effective dates they control.
  await db.query('delete from fee_schedule_entries');
  await db.query('delete from fee_schedules');
  await schedule('2026.1', '2026-01-01', [['filing', 50_000], ['processing', 120_000], ['structural', 512_000]]);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','a@x.ph','a@x.ph','scrypt$1$1$1$a$b'),
            ($2,'staff','assessor@lgu.gov.ph','assessor@lgu.gov.ph','scrypt$1$1$1$a$b'),
            ($3,'staff','reviewer@lgu.gov.ph','reviewer@lgu.gov.ph','scrypt$1$1$1$a$b'),
            ($4,'staff','cashier@lgu.gov.ph','cashier@lgu.gov.ph','scrypt$1$1$1$a$b'),
            ($5,'staff','cashier2@lgu.gov.ph','cashier2@lgu.gov.ph','scrypt$1$1$1$a$b')`,
    [APPLICANT_ACCOUNT, ASSESSOR_ACCOUNT, REVIEWER_ACCOUNT, CASHIER_ACCOUNT, OTHER_CASHIER_ACCOUNT],
  );
  applicantId = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicantId, APPLICANT_ACCOUNT],
  );
});

beforeEach(() => {
  now = new Date('2026-08-19T12:00:00Z');
  assessments = new AssessmentService(db, () => now);
  workflow = new AssessmentWorkflowService(db, () => now, () => assessments.schedules());
  payments = new PaymentService(db, () => now);
});

afterAll(async () => {
  await db.close();
});

describe('a reversed or refunded payment no longer counts as paid, and the fee can be paid again', () => {
  it('after a reversal (the money never arrived) a new payment is accepted and verified', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    expect((await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() })).ok).toBe(true);
    expect((await payments.undo({
      paymentId: first, kind: 'Reversed', officer: otherCashier, reason: 'The cheque bounced; the bank returned it.',
    })).ok).toBe(true);

    const second = await submitted(applicationId);
    const verified = await payments.verify({ paymentId: second, officer: cashier, officialReceiptNumber: nextReceipt() });

    expect(verified.ok).toBe(true);
    expect((await statusOf(first)).status).toBe('Reversed');
    expect((await statusOf(second)).status).toBe('Paid');
  });

  it('no longer satisfies the lifecycle\'s payment-verified gate once reversed (Approved and permit hang on it)', async () => {
    const lifecycle = new LifecycleService(db, () => now);
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    await payments.verify({ paymentId, officer: cashier, officialReceiptNumber: nextReceipt() });
    expect((await lifecycle.snapshot(applicationId))?.paymentVerified).toBe(true);

    await payments.undo({
      paymentId, kind: 'Reversed', officer: otherCashier, reason: 'The transfer was returned unpaid by the bank.',
    });

    expect((await lifecycle.snapshot(applicationId))?.paymentVerified).toBe(false);
  });

  it('after a refund the cashier can receipt the fee again at the counter', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() });
    expect((await payments.undo({
      paymentId: first, kind: 'Refunded', officer: otherCashier, reason: 'Paid into the wrong account; returned to the applicant.',
    })).ok).toBe(true);

    const onsite = await payments.recordOnsite({
      applicationId, cashier, officialReceiptNumber: nextReceipt(), amountCentavos: TOTAL, idempotencyKey: randomUUID(),
    });

    expect(onsite.ok).toBe(true);
  });

  it('still refuses a new payment while one is Paid', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() });

    const again = await payments.submitProof({
      applicationId,
      proof: { referenceNumber: 'BDO-AGAIN', method: 'Bank Transfer', paidOn: '2026-08-21', amountCentavos: TOTAL, proofDocumentId: null },
      caller: applicant, idempotencyKey: randomUUID(),
    });
    const onsite = await payments.recordOnsite({
      applicationId, cashier, officialReceiptNumber: nextReceipt(), amountCentavos: TOTAL, idempotencyKey: randomUUID(),
    });

    expect(again).toMatchObject({ ok: false, reason: 'already-verified' });
    expect(onsite).toMatchObject({ ok: false, reason: 'already-paid' });
  });

  it('lets a GCash checkout start again after a reversal, and not while Paid', async () => {
    const gcash = new GcashService(db, new TestGcashProvider('https://citizen.example.ph'), () => now);
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() });
    await db.query(`update applications set lifecycle_status = 'Assessed' where id = $1`, [applicationId]);

    expect(await gcash.start({ applicationId, caller: applicant })).toMatchObject({ ok: false, reason: 'already-paid' });

    await payments.undo({
      paymentId: first, kind: 'Reversed', officer: otherCashier, reason: 'The transfer was recalled by the bank.',
    });
    expect((await gcash.start({ applicationId, caller: applicant })).ok).toBe(true);
  });

  it('the database still allows only one Paid payment per application (migration 075)', async () => {
    const applicationId = await newApplication();
    const { orderId } = await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() });

    await expect(db.query(
      `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method, status,
                             submitted_by, verified_at, verified_by, official_receipt_number)
       values ($1,$2,'BDO-X',$3,'Bank Transfer','Paid',$4,now(),$5,$6)`,
      [orderId, applicationId, TOTAL, APPLICANT_ACCOUNT, CASHIER_ACCOUNT, nextReceipt()],
    )).rejects.toThrow(/payments_one_paid_idx/);
  });
});

describe('a reversal or refund before the permit puts the application back to awaiting payment (076)', () => {
  const SUPER_ADMIN_ACCOUNT = randomUUID();
  const UNASSIGNED_CASHIER_ACCOUNT = randomUUID();
  const superAdmin: Caller = { accountId: SUPER_ADMIN_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES['super-admin'] };
  const unassignedCashier: Caller = { accountId: UNASSIGNED_CASHIER_ACCOUNT, kind: 'staff', scopes: ROLE_SCOPES.cashier };
  const PATH: readonly LifecycleStatus[] = [
    'Assessed', 'Payment Submitted', 'Payment Under Verification', 'Payment Verified', 'For Approval', 'Approved',
  ];

  beforeAll(async () => {
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','super@lgu.gov.ph','super@lgu.gov.ph','scrypt$1$1$1$a$b'),
              ($2,'staff','cashier3@lgu.gov.ph','cashier3@lgu.gov.ph','scrypt$1$1$1$a$b')`,
      [SUPER_ADMIN_ACCOUNT, UNASSIGNED_CASHIER_ACCOUNT],
    );
    // Every permit type, as a real officer's assignment gives them: the move
    // back is a lifecycle move, and the forms allow-list fails closed. The
    // third cashier is left without one, to see a refused move.
    for (const account of [CASHIER_ACCOUNT, OTHER_CASHIER_ACCOUNT, SUPER_ADMIN_ACCOUNT]) {
      await db.query(
        `insert into staff_permit_access (account_id, permit_type, granted_by)
         select $1, permit_type, $1 from permit_types`, [account]);
    }
  });

  /** An application at `status` with its fee Paid, verified by `verifier` and walked one legal move at a time. */
  async function paidAt(
    status: LifecycleStatus, verifier: Caller = cashier,
  ): Promise<{ applicationId: string; paymentId: string }> {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    const verified = await payments.verify({ paymentId, officer: verifier, officialReceiptNumber: nextReceipt() });
    if (!verified.ok) throw new Error(`verify: ${verified.detail}`);
    for (const next of PATH.slice(0, PATH.indexOf(status) + 1)) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [next, applicationId]);
    }
    return { applicationId, paymentId };
  }

  const lifecycleOf = async (applicationId: string): Promise<string> =>
    (await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    )).rows[0]!.lifecycle_status;

  const noticesOf = async (applicationId: string) =>
    (await db.query<{ account_id: string; type: string; title: string; body: string; deep_link: string }>(
      `select account_id, type, title, body, deep_link from notifications
        where application_id = $1 and type in ('payment-reversed', 'payment-refunded')`,
      [applicationId],
    )).rows;

  it('a reversal at For Approval sends it back to Assessed, on its timeline, audited, and the citizen is told', async () => {
    const { applicationId, paymentId } = await paidAt('For Approval');

    const result = await payments.undo({
      paymentId, kind: 'Reversed', officer: otherCashier, reason: 'The cheque bounced; the bank returned it.',
    });

    expect(result).toEqual({ ok: true, paymentId, applicationId, lifecycleStatus: 'Assessed' });
    expect(await lifecycleOf(applicationId)).toBe('Assessed');
    expect((await statusOf(paymentId)).status).toBe('Reversed');

    const moves = await db.query<{ actor_account_id: string; remarks: string }>(
      `select actor_account_id, remarks from application_transitions
        where application_id = $1 and from_status = 'For Approval' and to_status = 'Assessed'`,
      [applicationId],
    );
    expect(moves.rows).toEqual([{
      actor_account_id: OTHER_CASHIER_ACCOUNT,
      remarks: 'Payment reversed: The cheque bounced; the bank returned it.',
    }]);
    const audit = await db.query<{ actor_account_id: string }>(
      `select actor_account_id from audit_events
        where action = 'application.transitioned' and subject_id = $1
          and before_state->>'status' = 'For Approval' and after_state->>'status' = 'Assessed'`,
      [applicationId],
    );
    expect(audit.rows).toEqual([{ actor_account_id: OTHER_CASHIER_ACCOUNT }]);

    expect(await noticesOf(applicationId)).toEqual([{
      account_id: APPLICANT_ACCOUNT, type: 'payment-reversed', title: 'Payment reversed',
      body: 'Your payment was reversed, so the fee is still unpaid. Please pay again to continue your application.',
      deep_link: `/applications/${applicationId}/pay`,
    }]);
  });

  it.each(['Payment Verified', 'Approved'] as const)('a refund at %s sends it back to Assessed too', async (status) => {
    const { applicationId, paymentId } = await paidAt(status);

    const result = await payments.undo({
      paymentId, kind: 'Refunded', officer: otherCashier,
      reason: 'The revised assessment lowered the fee; the payment is being returned.',
    });

    expect(result).toMatchObject({ ok: true, lifecycleStatus: 'Assessed' });
    expect(await lifecycleOf(applicationId)).toBe('Assessed');
    expect((await noticesOf(applicationId)).map((notice) => [notice.type, notice.title]))
      .toEqual([['payment-refunded', 'Payment refunded']]);
  });

  it('from Payment Under Verification it goes back the way a rejection does, through Payment Submitted', async () => {
    const { applicationId, paymentId } = await paidAt('Payment Under Verification');

    await payments.undo({
      paymentId, kind: 'Reversed', officer: otherCashier, reason: 'The transfer was recalled by the bank.',
    });

    // Sorted: both rows carry the same transaction's now().
    const moves = await db.query<{ from_status: string; to_status: string }>(
      `select from_status, to_status from application_transitions
        where application_id = $1 and actor_account_id = $2`,
      [applicationId, OTHER_CASHIER_ACCOUNT],
    );
    expect(moves.rows.map((move) => `${move.from_status} -> ${move.to_status}`).sort())
      .toEqual(['Payment Submitted -> Assessed', 'Payment Under Verification -> Payment Submitted']);
    expect(await lifecycleOf(applicationId)).toBe('Assessed');
  });

  it('the citizen can pay again and the application goes on as before', async () => {
    const lifecycle = new LifecycleService(db, () => now);
    const { applicationId, paymentId } = await paidAt('For Approval');
    await payments.undo({
      paymentId, kind: 'Reversed', officer: otherCashier, reason: 'The transfer was returned unpaid by the bank.',
    });

    const second = await submitted(applicationId);
    expect(await lifecycle.transition({ applicationId, caller: applicant, to: 'Payment Submitted' }))
      .toMatchObject({ ok: true, status: 'Payment Submitted' });
    expect((await payments.verify({ paymentId: second, officer: cashier, officialReceiptNumber: nextReceipt() })).ok)
      .toBe(true);
    const chain = await lifecycle.followOn({
      applicationId,
      hops: [
        { caller: cashier, to: 'Payment Under Verification' },
        { caller: cashier, to: 'Payment Verified' },
        { caller: cashier, to: 'For Approval' },
      ],
    });

    expect(chain).toEqual({ status: 'For Approval', stoppedAt: null });
    expect((await lifecycle.snapshot(applicationId))?.paymentVerified).toBe(true);
  });

  it('lets Super Admin reverse a payment they verified themselves, and the application still goes back', async () => {
    const { applicationId, paymentId } = await paidAt('Approved', superAdmin);

    const result = await payments.undo({
      paymentId, kind: 'Reversed', officer: superAdmin, reason: 'The bank confirms this deposit never settled.',
    });

    expect(result).toMatchObject({ ok: true, lifecycleStatus: 'Assessed' });
    expect(await lifecycleOf(applicationId)).toBe('Assessed');
  });

  it('changes nothing, the payment included, when the application cannot be moved back', async () => {
    // A cashier with no assignment to this permit type: the lifecycle refuses
    // the move, and the reversal is refused with it rather than leaving a
    // reversed payment on an application that goes on as if paid.
    const { applicationId, paymentId } = await paidAt('For Approval');

    const result = await payments.undo({
      paymentId, kind: 'Reversed', officer: unassignedCashier, reason: 'The cheque bounced; the bank returned it.',
    });

    expect(result).toMatchObject({ ok: false, reason: 'move-refused', refusal: { kind: 'not-permitted' } });
    expect((await statusOf(paymentId)).status).toBe('Paid');
    expect(await lifecycleOf(applicationId)).toBe('For Approval');
    expect(await noticesOf(applicationId)).toEqual([]);
    const audit = await db.query(
      `select 1 from audit_events where action = 'payment.reversed' and subject_id = $1`, [paymentId],
    );
    expect(audit.rows).toEqual([]);
  });

  it('leaves it where it is while another payment on it is still being checked', async () => {
    const { applicationId, paymentId } = await paidAt('For Approval');
    await db.query(
      `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos, method,
                             status, submitted_by)
       select order_of_payment_id, application_id, 'BDO-SECOND', amount_centavos, 'Bank Transfer',
              'Pending Verification', submitted_by
         from payments where id = $1`,
      [paymentId],
    );

    const result = await payments.undo({
      paymentId, kind: 'Reversed', officer: otherCashier, reason: 'The cheque bounced; the bank returned it.',
    });

    expect(result).toMatchObject({ ok: true, lifecycleStatus: 'For Approval' });
    expect(await noticesOf(applicationId)).toEqual([]);
  });

  it('a refund after the application was rejected leaves it closed and asks nobody to pay', async () => {
    const { applicationId, paymentId } = await paidAt('For Approval');
    await db.query(`update applications set lifecycle_status = 'Rejected' where id = $1`, [applicationId]);

    const result = await payments.undo({
      paymentId, kind: 'Refunded', officer: otherCashier, reason: 'The application was rejected; the fee goes back.',
    });

    expect(result).toMatchObject({ ok: true, lifecycleStatus: 'Rejected' });
    expect(await noticesOf(applicationId)).toEqual([]);
  });

  it('still refuses once a permit is generated, and the application stays where it is', async () => {
    const { applicationId, paymentId } = await paidAt('Approved');
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
       values ($1,'FP-2026-000076', now(), $2)`,
      [applicationId, REVIEWER_ACCOUNT],
    );

    const result = await payments.undo({
      paymentId, kind: 'Refunded', officer: otherCashier, reason: 'The revised assessment lowered the fee.',
    });

    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await lifecycleOf(applicationId)).toBe('Approved');
    expect((await statusOf(paymentId)).status).toBe('Paid');
  });

  it('the move back is refused by hand while the payment is still Paid', async () => {
    const lifecycle = new LifecycleService(db, () => now);
    const { applicationId } = await paidAt('For Approval');

    const moved = await lifecycle.transition({ applicationId, caller: otherCashier, to: 'Assessed' });

    expect(moved).toMatchObject({ ok: false, refusal: { kind: 'precondition-unmet', unmet: ['no-paid-payment'] } });
  });
});

describe('verify and reject decide only a payment still waiting for a decision', () => {
  it('refuses to verify a payment a colleague has already rejected', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    await payments.reject({ paymentId, officer: otherCashier, reason: 'The reference number matches no deposit.' });

    const result = await payments.verify({ paymentId, officer: cashier, officialReceiptNumber: nextReceipt() });

    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await statusOf(paymentId)).toMatchObject({ status: 'Not Yet Available', verified_at: null });
  });

  it('refuses to verify or reject a voided payment, with an answer rather than a database error', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    expect((await payments.undo({
      paymentId, kind: 'Voided', officer: cashier, reason: 'Entered against the wrong application.',
    })).ok).toBe(true);

    expect(await payments.verify({ paymentId, officer: cashier, officialReceiptNumber: nextReceipt() }))
      .toMatchObject({ ok: false, reason: 'invalid' });
    expect(await payments.reject({ paymentId, officer: cashier, reason: 'Rejecting a voided payment.' }))
      .toMatchObject({ ok: false, reason: 'invalid' });
    expect((await statusOf(paymentId)).status).toBe('Voided');
  });

  it('refuses a second rejection, keeping the reason the applicant was given', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    await payments.reject({ paymentId, officer: cashier, reason: 'The slip is unreadable; upload a clearer photo.' });

    const again = await payments.reject({ paymentId, officer: otherCashier, reason: 'A different reason entirely.' });

    expect(again).toMatchObject({ ok: false, reason: 'invalid' });
    expect((await statusOf(paymentId)).rejection_reason).toContain('unreadable');
  });

  it('settles a payment once when two cashiers verify it at the same moment, keeping the first receipt', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const paymentId = await submitted(applicationId);
    const [a, b] = [nextReceipt(), nextReceipt()];

    const results = await Promise.all([
      payments.verify({ paymentId, officer: cashier, officialReceiptNumber: a }),
      payments.verify({ paymentId, officer: otherCashier, officialReceiptNumber: b }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ reason: 'already-verified' });
    expect((await statusOf(paymentId)).official_receipt_number).toBe(results[0].ok ? a : b);
  });

  it('refuses a second payment on an application another payment already settled', async () => {
    const applicationId = await newApplication();
    await issuedOrder(applicationId);
    const first = await submitted(applicationId);
    const second = await submitted(applicationId);
    await payments.verify({ paymentId: first, officer: cashier, officialReceiptNumber: nextReceipt() });

    const result = await payments.verify({ paymentId: second, officer: cashier, officialReceiptNumber: nextReceipt() });

    expect(result).toMatchObject({ ok: false, reason: 'already-verified' });
    if (!result.ok) expect(result.detail).toMatch(/Another payment/);
    expect((await statusOf(second)).status).toBe('Pending Verification');
  });
});

describe('verify refuses a payment made against a superseded Order of Payment', () => {
  it('refuses the old payment and verifies one against the Order in force', async () => {
    const applicationId = await newApplication();
    const original = await issuedOrder(applicationId);
    const old = await submitted(applicationId);

    await approvedAssessment(applicationId, { revision: true, filing: 100_000 });
    const replaced = await assessments.supersede({
      orderId: original.orderId, officer: assessor, reason: 'The filing fee was recomputed for the larger fence.',
    });
    if (!replaced.ok) throw new Error(replaced.detail);

    const refused = await payments.verify({ paymentId: old, officer: cashier, officialReceiptNumber: nextReceipt() });
    expect(refused).toMatchObject({ ok: false, reason: 'invalid' });
    if (!refused.ok) {
      expect(refused.detail).toContain(original.number);
      expect(refused.detail).toContain(replaced.number);
    }
    expect((await statusOf(old)).status).toBe('Pending Verification');

    await payments.reject({ paymentId: old, officer: cashier, reason: 'The Order of Payment was revised; pay the new one.' });
    const current = await submitted(applicationId, replaced.total);
    expect((await payments.verify({ paymentId: current, officer: cashier, officialReceiptNumber: nextReceipt() })).ok)
      .toBe(true);
  });
});

describe('an issued Order cites the schedule its figures were computed under', () => {
  it('names the drafted schedule, not one that took effect before it was issued', async () => {
    now = new Date('2026-12-20T02:00:00Z');
    const applicationId = await newApplication();
    const draft = await workflow.draft({ applicationId, officer: assessor });
    if (!draft.ok) throw new Error(draft.detail);
    expect(draft.assessment.feeScheduleVersion).toBe('2026.1');

    // A new ordinance takes effect on 1 January, while the draft awaits review.
    await db.query(`update fee_schedules set effective_to = '2027-01-01' where version = '2026.1'`);
    await schedule('2027.1', '2027-01-01', [['filing', 70_000], ['processing', 150_000], ['structural', 600_000]]);
    now = new Date('2027-01-05T02:00:00Z');

    await workflow.submit({ assessmentId: draft.assessment.id, officer: assessor });
    await workflow.approve({ assessmentId: draft.assessment.id, officer: reviewer });
    const issued = await assessments.issue({ applicationId, officer: assessor });
    if (!issued.ok) throw new Error(issued.detail);

    const order = await db.query<{ fee_schedule_version: string; total_centavos: string | number }>(
      'select fee_schedule_version, total_centavos from orders_of_payment where id = $1', [issued.orderId],
    );
    expect(order.rows[0]?.fee_schedule_version).toBe('2026.1');
    expect(Number(order.rows[0]?.total_centavos)).toBe(TOTAL);
  });
});

describe('an open assessment can be withdrawn, as the refusal to draft another says', () => {
  it('withdraws a submitted assessment with a wrong figure, so a corrected one can be drafted', async () => {
    const applicationId = await newApplication();
    const draft = await workflow.draft({ applicationId, officer: assessor });
    if (!draft.ok) throw new Error(draft.detail);
    await workflow.submit({ assessmentId: draft.assessment.id, officer: assessor });

    const blocked = await workflow.draft({ applicationId, officer: assessor });
    expect(blocked).toMatchObject({ ok: false, reason: 'already-open' });
    if (!blocked.ok) expect(blocked.detail).toMatch(/Withdraw it/);

    const withdrawn = await workflow.withdraw({
      assessmentId: draft.assessment.id, officer: reviewer, reason: 'The structural fee was keyed for the wrong floor area.',
    });
    expect(withdrawn).toMatchObject({ ok: true, assessment: { status: 'Withdrawn' } });

    expect((await workflow.draft({ applicationId, officer: assessor })).ok).toBe(true);
    const audit = await db.query<{ actor_account_id: string; after_state: { reason: string } }>(
      `select actor_account_id, after_state from audit_events
        where action = 'assessment.withdrawn' and subject_id = $1`, [draft.assessment.id],
    );
    expect(audit.rows[0]?.actor_account_id).toBe(REVIEWER_ACCOUNT);
    expect(audit.rows[0]?.after_state.reason).toContain('wrong floor area');
  });

  it('withdraws an approved assessment before it is issued, and then nothing can be issued from it', async () => {
    const applicationId = await newApplication();
    const assessmentId = await approvedAssessment(applicationId);

    expect((await workflow.withdraw({
      assessmentId, officer: assessor, reason: 'Approved with the wrong permit type in mind.',
    })).ok).toBe(true);

    expect(await assessments.issue({ applicationId, officer: assessor })).toMatchObject({ ok: false, reason: 'not-approved' });
  });

  it('refuses an issued assessment, and a withdrawal with no reason', async () => {
    const applicationId = await newApplication();
    const assessmentId = await approvedAssessment(applicationId);
    expect(await workflow.withdraw({ assessmentId, officer: assessor, reason: 'wrong' }))
      .toMatchObject({ ok: false, reason: 'reason-required' });
    await assessments.issue({ applicationId, officer: assessor });

    const result = await workflow.withdraw({ assessmentId, officer: assessor, reason: 'Too late: it was already issued.' });

    expect(result).toMatchObject({ ok: false, reason: 'not-open' });
    if (!result.ok) expect(result.detail).toMatch(/revision/);
  });
});
