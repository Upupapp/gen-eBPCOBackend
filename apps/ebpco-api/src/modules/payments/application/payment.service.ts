import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../../applications/domain/application';
import { centavos, formatPeso, parseCentavos } from '../domain/money';
import { SettlementCheck, checkSettles } from '../domain/order-of-payment';
import { requestDigest } from './assessment.service';
import { lookup, remember } from '../../../persistence/idempotency';
import { receiptAlreadyUsed, receiptInUseDetail } from '../domain/official-receipt';
import { LifecycleService } from '../../applications/application/lifecycle.service';
import { LifecycleStatus } from '../../applications/domain/lifecycle';
import { Refusal } from '../../applications/domain/lifecycle-errors';
import { deepLinkFor, entryFor } from '../../notifications/domain/catalog';

/**
 * Submitting proof of payment, and verifying it.
 *
 * The rule this class exists to hold: **submitting proof sets Payment
 * Submitted, never Paid.** Only an officer's verification reaches Paid, and the
 * database enforces both that (`paid_requires_verification`) and that the
 * officer verifying is not the one who submitted
 * (`verifier_is_not_the_submitter`). A client must never be able to declare
 * itself paid.
 */

export type PaymentMethod = 'Bank Transfer' | 'Onsite' | 'GCash';

export interface PaymentProof {
  readonly referenceNumber: string;
  readonly method: PaymentMethod;
  /** The day the citizen says they paid (YYYY-MM-DD), kept as `paid_on` (owner, ED-25). */
  readonly paidOn: string;
  readonly amountCentavos: number;
  readonly proofDocumentId: string | null;
  /** The bank's reference number on a bank transfer (owner, ED-30); null otherwise. */
  readonly bankReference?: string | null;
}

export type SubmitResult =
  | { readonly ok: true; readonly paymentId: string; readonly replayed: boolean; readonly settlement: SettlementCheck }
  | { readonly ok: false; readonly reason: 'no-order-of-payment' | 'already-verified' | 'conflict' | 'method-closed'; readonly detail: string };

export type RecordOnsiteResult =
  | {
      readonly ok: true;
      readonly paymentId: string;
      readonly replayed: boolean;
      // Empty on a replay: the caller only needs this to drive the lifecycle
      // transition that happens on the ORIGINAL call, and a replay does not
      // repeat it (see the controller). Fetching it again for a replay would
      // be a second query for a value nothing reads.
      readonly applicantAccountId: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'no-order-of-payment' | 'already-paid' | 'does-not-settle'
        | 'self-receipt' | 'conflict';
      readonly detail: string;
    };

export type VerifyResult =
  | { readonly ok: true; readonly paymentId: string }
  | { readonly ok: false; readonly reason: 'not-found' | 'self-verification' | 'already-verified' | 'invalid' | 'not-permitted'; readonly detail: string };

/**
 * Same shape as `VerifyResult`, plus the one field the lifecycle follow-on
 * needs. A separate type rather than widening `VerifyResult` itself:
 * `correctReceipt` shares that type and has no application to move.
 * `verify` advances `Payment Submitted -> Payment Under Verification ->
 * Payment Verified`; `reject` has its own `RejectOutcome`, below, since it
 * moves the application back, and `undo` its own `UndoOutcome`.
 */
export type VerifyOutcome =
  | { readonly ok: true; readonly paymentId: string; readonly applicationId: string }
  | { readonly ok: false; readonly reason: 'not-found' | 'self-verification' | 'already-verified' | 'invalid' | 'not-permitted'; readonly detail: string };

/**
 * A rejection, and whether the application should go back to awaiting
 * payment: not while another payment on it is still being checked or has
 * already been confirmed.
 */
export type RejectOutcome =
  | { readonly ok: true; readonly paymentId: string; readonly applicationId: string; readonly anotherPaymentOpen: boolean }
  | { readonly ok: false; readonly reason: 'not-found' | 'invalid'; readonly detail: string };

/**
 * A payment voided, reversed or refunded, and where its application stands
 * once that committed (`Assessed` when a reversal or refund sent it back to
 * awaiting payment). `move-refused`: the application could not be moved back,
 * so nothing was changed -- the payment included -- and `refusal` says why,
 * in the lifecycle's own terms.
 */
export type UndoOutcome =
  | {
      readonly ok: true;
      readonly paymentId: string;
      readonly applicationId: string;
      readonly lifecycleStatus: LifecycleStatus;
    }
  | { readonly ok: false; readonly reason: 'not-found' | 'invalid' | 'not-permitted'; readonly detail: string }
  | { readonly ok: false; readonly reason: 'move-refused'; readonly detail: string; readonly refusal: Refusal };

/**
 * The way back to awaiting payment, from each status a Paid payment can leave
 * an application at before its permit exists (migration 076).
 *
 * Payment Verified, For Approval and Approved go straight back (076's moves).
 * Payment Submitted and Payment Under Verification hold a Paid payment only
 * when verification's own moves stopped short of Payment Verified; they go
 * back the way a rejected payment takes them (063). Assessed is already
 * there. Any other status -- a closed one, or one an officer has since
 * returned the application to -- is not waiting on a payment and is left
 * where it is.
 */
const WAY_BACK: Partial<Readonly<Record<LifecycleStatus, readonly LifecycleStatus[]>>> = {
  Assessed: [],
  'Payment Submitted': ['Assessed'],
  'Payment Under Verification': ['Payment Submitted', 'Assessed'],
  'Payment Verified': ['Assessed'],
  'For Approval': ['Assessed'],
  Approved: ['Assessed'],
};

/** Thrown inside `undo`'s transaction so a refused move back rolls the undo back with it. */
class MoveBackRefused extends Error {
  constructor(readonly refusal: Refusal) {
    super('the application could not go back to awaiting payment');
  }
}

/** Why a payment in `status` can no longer be verified or rejected, in the cashier's terms. */
function notAwaitingDecision(status: string, act: 'verified' | 'rejected'): string {
  switch (status) {
    case 'Not Yet Available':
      return `This payment was already rejected, so it cannot be ${act} now. The applicant pays again with a new payment.`;
    case 'Paid':
      return 'This payment has already been verified as Paid.';
    case 'Voided':
    case 'Reversed':
    case 'Refunded':
      return `This payment was ${status.toLowerCase()}, so it cannot be ${act} now.`;
    default:
      return `This payment is ${status}. Only a payment Pending Verification can be ${act}.`;
  }
}

export class PaymentService {
  private readonly audit: AuditService;
  private readonly lifecycle: LifecycleService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    // Constructed by default rather than left optional, as LifecycleService
    // does with its own collaborators: a reversal that quietly could not move
    // its application back is the state migration 076 exists to end.
    lifecycle?: LifecycleService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lifecycle = lifecycle ?? new LifecycleService(db, clock, this.audit);
  }

  /**
   * Records proof of payment, exactly once per idempotency key.
   *
   * The case this exists for is a submission whose response was lost on a
   * dropped mobile connection. Replaying must return the original result, not
   * post a second payment against the same Order — which would look, to
   * reconciliation, like the applicant paid twice.
   */
  async submitProof(options: {
    applicationId: string;
    proof: PaymentProof;
    caller: Caller;
    idempotencyKey: string;
  }): Promise<SubmitResult> {
    const { applicationId, proof, caller, idempotencyKey } = options;
    const digest = requestDigest({ applicationId, ...proof });

    // Checked here rather than only in the UI. An LGU that closes a method has
    // closed it — a client with a stale form, or one that never asked, must not
    // be able to lodge a payment through a channel nobody is watching.
    const open = await this.db.query<{ active: boolean }>(
      'select active from payment_methods where method = $1', [proof.method],
    );
    if (open.rows[0]?.active !== true) {
      return {
        ok: false, reason: 'method-closed',
        detail: `The LGU is not accepting ${proof.method} payments at the moment.`,
      };
    }

    const replay = await this.db.query<{ response_body: { paymentId: string }; request_digest: string }>(
      `select response_body, request_digest from idempotency_keys
        where account_id = $1 and key = $2 and operation = 'payment.submit'`,
      [caller.accountId, idempotencyKey],
    );
    const previous = replay.rows[0];
    if (previous !== undefined) {
      if (previous.request_digest !== digest) {
        // The same key with a different body is a client bug, and honouring it
        // would either post a payment the caller thinks was already made or
        // return a result for a different request.
        return {
          ok: false,
          reason: 'conflict',
          detail: 'this idempotency key was used for a different request',
        };
      }
      return {
        ok: true,
        paymentId: previous.response_body.paymentId,
        replayed: true,
        settlement: { settles: true },
      };
    }

    const order = await this.db.query<{ id: string; total_centavos: number }>(
      `select id, total_centavos from orders_of_payment
        where application_id = $1 and superseded_at is null`,
      [applicationId],
    );
    const inForce = order.rows[0];
    if (inForce === undefined) {
      // No Order means no figure and no way to pay. The applicant is not
      // refused for something they did; there is simply nothing owed yet.
      return {
        ok: false,
        reason: 'no-order-of-payment',
        detail: 'No Order of Payment has been issued for this application, so there is nothing to pay.',
      };
    }

    // Paid, not "ever verified": a Reversed or Refunded payment keeps its
    // verified_at as evidence (migration 020), and the fee is owed again after
    // either, so neither may stand in the way of paying it (migration 075).
    const alreadyVerified = await this.db.query<{ id: string }>(
      `select id from payments where application_id = $1 and status = 'Paid'`,
      [applicationId],
    );
    if (alreadyVerified.rows.length > 0) {
      return { ok: false, reason: 'already-verified', detail: 'this application has already been paid' };
    }

    const amount = centavos(proof.amountCentavos);
    const settlement = checkSettles(parseCentavos(inForce.total_centavos), amount);

    return this.db.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos,
                               method, status, proof_document_id, submitted_at, submitted_by,
                               paid_on, bank_reference)
         values ($1,$2,$3,$4,$5,'Pending Verification',$6,$7,$8,$9::date,$10)
         returning id`,
        [inForce.id, applicationId, proof.referenceNumber, amount, proof.method,
         proof.proofDocumentId, this.clock(), caller.accountId,
         proof.paidOn, proof.bankReference ?? null],
      );
      const paymentId = inserted.rows[0]?.id ?? '';

      await tx.query(
        `insert into idempotency_keys (key, account_id, operation, request_digest, response_status, response_body)
         values ($1,$2,'payment.submit',$3,200,$4)`,
        [idempotencyKey, caller.accountId, digest, JSON.stringify({ paymentId })],
      );

      return { ok: true, paymentId, replayed: false, settlement };
    });
  }

  /**
   * Cash across a counter.
   *
   * The applicant hands over money and the cashier issues an Official Receipt.
   * That is one act, not two, and modelling it as "record, then have somebody
   * else verify" would ask an officer to confirm money they never handled.
   *
   * **The submitter is the APPLICANT, not the cashier.** That is not a
   * workaround for `verifier_is_not_the_submitter` — it is what happened. The
   * applicant paid; the cashier received it and receipted it. Recording the
   * cashier as submitter would be recording them as having paid their own
   * LGU's fee, which is both false and would collapse the two roles the
   * constraint exists to keep apart.
   *
   * The constraint then does something useful for free: where the cashier IS
   * the applicant — staff do apply for permits on their own houses — the two
   * account ids are equal and the insert is refused. A cashier must not
   * receipt their own permit fee, and nobody had to write that rule.
   *
   * Who recorded it is not lost: the audit entry names the cashier, and that is
   * the right place for it, since it is a fact about the LGU's handling rather
   * than about the payment.
   */
  async recordOnsite(options: {
    applicationId: string;
    cashier: Caller;
    officialReceiptNumber: string;
    amountCentavos: number;
    idempotencyKey: string;
  }): Promise<RecordOnsiteResult> {
    const { applicationId, cashier, officialReceiptNumber, amountCentavos, idempotencyKey } = options;
    const digest = requestDigest({ applicationId, officialReceiptNumber, amountCentavos });

    return this.db.transaction(async (tx) => {
      const replay = await lookup<{ paymentId: string }>(tx, {
        accountId: cashier.accountId, key: idempotencyKey,
        operation: 'payment.record-onsite', digest,
      });
      if (replay.kind === 'mismatch') {
        return {
          ok: false, reason: 'conflict',
          detail: 'This Idempotency-Key was already used for a different receipt. Use a new key.',
        };
      }
      if (replay.kind === 'replay') {
        return { ok: true, paymentId: replay.previous.body.paymentId, replayed: true, applicantAccountId: '' };
      }

      const context = await tx.query<{
        order_id: string; total_centavos: string; applicant_account_id: string; already_paid: boolean;
      }>(
        `select o.id as order_id, o.total_centavos, acc.id as applicant_account_id,
                -- Paid, not "ever verified": see submitProof.
                exists (select 1 from payments p
                         where p.application_id = a.id and p.status = 'Paid') as already_paid
           from applications a
           join applicants ap on ap.id = a.applicant_id
           join accounts acc on acc.id = ap.account_id
           join orders_of_payment o
             on o.application_id = a.id and o.superseded_at is null
          where a.id = $1
          for update of a`,
        [applicationId],
      );
      const row = context.rows[0];
      const inUse = await receiptAlreadyUsed(tx, officialReceiptNumber, null);
      if (inUse !== null) {
        return { ok: false, reason: 'conflict', detail: receiptInUseDetail(officialReceiptNumber, inUse) };
      }
      if (row === undefined) {
        // No Order of Payment means nothing to receipt. Saying that
        // specifically is the difference between the cashier waiting and the
        // cashier telephoning the assessor.
        return {
          ok: false, reason: 'no-order-of-payment',
          detail: 'No Order of Payment has been issued for this application, so there is nothing to pay.',
        };
      }
      if (row.already_paid) {
        return {
          ok: false, reason: 'already-paid',
          detail: 'A verified payment is already recorded against this application.',
        };
      }
      if (row.applicant_account_id === cashier.accountId) {
        // The database would refuse this anyway. Answering here says why.
        return {
          ok: false, reason: 'self-receipt',
          detail: 'You cannot receipt a payment on your own application. Ask a colleague.',
        };
      }

      const total = parseCentavos(row.total_centavos);
      const settlement = checkSettles(total, centavos(amountCentavos));
      if (!settlement.settles) {
        // ADR 0010: no partial payments. An LGU that accepts part of a fee has
        // to track a balance, chase it, and decide what a half-paid permit is —
        // and none of that is built or decided.
        return {
          ok: false, reason: 'does-not-settle',
          detail: `The Order of Payment is for ${total} centavos and this receipt is for `
            + `${amountCentavos}. Partial payments are not accepted.`,
        };
      }

      const now = this.clock();
      const inserted = await tx.query<{ id: string }>(
        `insert into payments
           (order_of_payment_id, application_id, reference_number, amount_centavos, method, status,
            submitted_at, submitted_by, verified_at, verified_by, official_receipt_number)
         values ($1,$2,$3,$4,'Onsite','Paid',$5,$6,$5,$7,$8)
         returning id`,
        [row.order_id, applicationId, officialReceiptNumber, total, now,
         row.applicant_account_id, cashier.accountId, officialReceiptNumber],
      );
      const paymentId = inserted.rows[0]?.id ?? '';

      await this.audit.append({
        action: 'payment.recorded-onsite',
        subjectType: 'payment',
        subjectId: paymentId,
        outcome: 'allowed',
        // The cashier, not the applicant. Who handled the money is a fact about
        // the LGU's handling, and this is where it belongs.
        actorAccountId: cashier.accountId,
        afterState: { applicationId, officialReceiptNumber, amountCentavos: total },
      }, tx);

      await remember(tx, {
        accountId: cashier.accountId, key: idempotencyKey,
        operation: 'payment.record-onsite', digest, status: 201, body: { paymentId },
      });

      return { ok: true, paymentId, replayed: false, applicantAccountId: row.applicant_account_id };
    });
  }

  /**
   * An officer confirms the money arrived.
   *
   * Separation of duty is enforced by the database, not here — but it is
   * checked here too so the caller gets an explanation rather than a constraint
   * violation.
   *
   * Only a payment still waiting for a decision is verified, and the row is
   * locked while it is decided (finding of 18 Nov 2026). Reading it, checking
   * it and then updating it unconditionally let a payment a colleague had just
   * rejected (or voided) become Paid, and let two cashiers verifying at once
   * both pass, the second overwriting the first one's receipt number.
   *
   * A payment made against an Order of Payment that has since been superseded
   * is refused: it paid a bill that no longer stands, and verifying it would
   * mark the application paid at the old figure. The cashier rejects it with a
   * reason and the applicant pays the Order in force — the same answer the
   * GCash checkout gives when the Order changes under it. An amount that
   * differs from the Order it was made against is NOT refused here: ADR 0010
   * leaves that to the officer, who has the figures in front of them.
   */
  async verify(options: {
    paymentId: string;
    officer: Caller;
    officialReceiptNumber: string;
  }): Promise<VerifyOutcome> {
    const { paymentId, officer, officialReceiptNumber } = options;
    if (!/^[0-9a-fA-F-]{36}$/.test(paymentId)) return { ok: false, reason: 'not-found', detail: 'no such payment' };

    return this.db.transaction(async (tx) => {
      // The application is locked as well as the payment: two different
      // payments on one application verified at once must not both pass the
      // "another one is already Paid" check below.
      const payment = await tx.query<{
        submitted_by: string; status: string; application_id: string;
        order_number: string; order_superseded: boolean;
        in_force_number: string | null; in_force_total: string | null;
        another_paid: boolean;
      }>(
        `select p.submitted_by, p.status, p.application_id,
                o.number as order_number, (o.superseded_at is not null) as order_superseded,
                f.number as in_force_number, f.total_centavos as in_force_total,
                exists (select 1 from payments q
                         where q.application_id = p.application_id and q.id <> p.id and q.status = 'Paid')
                  as another_paid
           from payments p
           join applications a on a.id = p.application_id
           join orders_of_payment o on o.id = p.order_of_payment_id
           left join orders_of_payment f on f.application_id = p.application_id and f.superseded_at is null
          where p.id = $1
          for update of p, a`,
        [paymentId],
      );
      const row = payment.rows[0];
      if (row === undefined) return { ok: false, reason: 'not-found', detail: 'no such payment' };
      if (row.status === 'Paid') {
        return { ok: false, reason: 'already-verified', detail: 'this payment has already been verified' };
      }
      if (row.status !== 'Pending Verification') {
        return { ok: false, reason: 'invalid', detail: notAwaitingDecision(row.status, 'verified') };
      }
      if (row.another_paid) {
        return {
          ok: false, reason: 'already-verified',
          detail: 'Another payment on this application has already been verified, so this one cannot settle it '
            + 'as well. Reject this one with a reason the applicant can act on.',
        };
      }
      if (row.submitted_by === officer.accountId) {
        // The officer who recorded an onsite payment must not also confirm it.
        return {
          ok: false,
          reason: 'self-verification',
          detail: 'the officer who submitted a payment may not verify it',
        };
      }
      if (row.order_superseded) {
        const replacement = row.in_force_number === null || row.in_force_total === null
          ? ''
          : ` by ${row.in_force_number} for ${formatPeso(parseCentavos(row.in_force_total))}`;
        return {
          ok: false, reason: 'invalid',
          detail: `This payment was made against Order of Payment ${row.order_number}, which has since been `
            + `replaced${replacement}. Reject it with a reason, so the applicant pays the Order of Payment in force.`,
        };
      }

      const inUse = await receiptAlreadyUsed(tx, officialReceiptNumber, paymentId);
      if (inUse !== null) {
        return { ok: false, reason: 'invalid', detail: receiptInUseDetail(officialReceiptNumber, inUse) };
      }

      const updated = await tx.query<{ id: string }>(
        `update payments
            set status = 'Paid', verified_at = $1, verified_by = $2, official_receipt_number = $3
          where id = $4 and status = 'Pending Verification' and verified_at is null
          returning id`,
        [this.clock(), officer.accountId, officialReceiptNumber.trim(), paymentId],
      );
      if (updated.rows.length === 0) {
        // Unreachable while the row is locked; answered rather than assumed.
        return { ok: false, reason: 'already-verified', detail: 'this payment has already been verified' };
      }

      return { ok: true, paymentId, applicationId: row.application_id };
    });
  }

  /**
   * Whether this cashier already used this Idempotency-Key to receipt a
   * payment. A replay is answered with the original result, whatever step the
   * application has moved on to since (the receipt moved it to For Approval),
   * so the route's team/step check is not asked of it: the original request
   * already passed it.
   */
  async isOnsiteReplay(cashierAccountId: string, idempotencyKey: string): Promise<boolean> {
    const found = await this.db.query(
      `select 1 from idempotency_keys
        where account_id = $1 and key = $2 and operation = 'payment.record-onsite'`,
      [cashierAccountId, idempotencyKey],
    );
    return found.rows.length > 0;
  }

  /** The application a payment belongs to, or null for no such payment. */
  async applicationOf(paymentId: string): Promise<string | null> {
    if (!/^[0-9a-fA-F-]{36}$/.test(paymentId)) return null;
    const found = await this.db.query<{ application_id: string }>(
      'select application_id from payments where id = $1', [paymentId],
    );
    return found.rows[0]?.application_id ?? null;
  }

  /**
   * An officer rejects proof.
   *
   * The reason is required and travels to the applicant verbatim: "payment
   * rejected" with no explanation leaves them unable to fix it, and the money
   * may genuinely have left their account.
   */
  /**
   * Undoing a payment, in one of three ways that mean different things.
   *
   * ── Which one, and why it matters ───────────────────────────────────────
   *
   * VOID is for a record that should never have existed — entered against the
   * wrong application, or twice. Nothing was confirmed, so nothing about money
   * is being asserted. Only a payment that has NOT been verified can be voided:
   * once an officer has confirmed money arrived, saying the record was a
   * clerical slip is a different claim, and a false one.
   *
   * REVERSE is for a payment confirmed as Paid whose money never actually
   * arrived — a bounced cheque, a transfer that failed after the officer saw
   * the proof. The LGU holds nothing and is still owed the fee.
   *
   * REFUND is for money that DID arrive and is being returned: a superseded
   * assessment reduced the fee, the application was withdrawn. The LGU held it
   * and no longer should.
   *
   * Reverse and refund look alike in a list and mean opposite things about who
   * is out of pocket, which is why they are separate acts with separate names
   * rather than one flag.
   *
   * ── The application goes back to awaiting payment (migration 076) ──────
   *
   * A reversal or refund leaves the fee unpaid, so the application goes back
   * to Assessed, where the Order of Payment is still in force and paying again
   * is the citizen's own move -- in this same transaction, so a payment is
   * never undone while its application goes on as if it were paid. Until
   * 076 an application reversed at Payment Verified, For Approval or Approved
   * stayed there, unable to be approved or issued, and nobody asked the
   * citizen to pay again.
   *
   * The move is the lifecycle's, made through `LifecycleService.transition`
   * by this officer and judged against the transition table like any other
   * (precondition 'no-paid-payment'), never written here: the table is the
   * only thing that knows which moves are legal from where. It writes the
   * timeline row and the audit entry. If the move is refused, the undo is
   * refused with it and nothing changes. The citizen is told, in the same
   * transaction, whenever the application ends up awaiting their payment.
   *
   * Not while another payment on the application is still Pending
   * Verification: it is waiting on the cashier then, not on the citizen, and
   * verifying that payment carries it on (the same rule as `reject`'s).
   * Not from a closed status (a refund after a rejection or cancellation is
   * the common case) or one an officer has since returned it to: see WAY_BACK.
   * A void moves nothing, as before: it is made on a payment never verified,
   * which never carried the application past the cashier's step.
   *
   * A permit already generated is refused outright, as before. Money for an
   * instrument the applicant is holding is a different problem -- a cashier
   * and records matter -- and one this route quietly resolving would be worse
   * than one it declines.
   */
  async undo(options: {
    paymentId: string;
    kind: 'Voided' | 'Reversed' | 'Refunded';
    officer: Caller;
    reason: string;
  }): Promise<UndoOutcome> {
    const { paymentId, kind, officer, reason } = options;

    if (reason.trim().length < 10) {
      return {
        ok: false, reason: 'invalid',
        detail: 'Undoing a payment requires a stated reason an applicant can be told.',
      };
    }
    if (!/^[0-9a-fA-F-]{36}$/.test(paymentId)) {
      return { ok: false, reason: 'not-found', detail: 'No such payment.' };
    }

    try {
      return await this.db.transaction((tx) => this.undoWithin(tx, { paymentId, kind, officer, reason }));
    } catch (error) {
      if (!(error instanceof MoveBackRefused)) throw error;
      // Rolled back, the payment with it: undoing the money while the
      // application went on as if paid is the state this exists to end.
      return {
        ok: false, reason: 'move-refused', refusal: error.refusal,
        detail: `The payment was not ${kind.toLowerCase()}: its application could not go back to awaiting `
          + 'payment, so nothing was changed.',
      };
    }
  }

  private async undoWithin(tx: SqlClient, options: {
    paymentId: string;
    kind: 'Voided' | 'Reversed' | 'Refunded';
    officer: Caller;
    reason: string;
  }): Promise<UndoOutcome> {
    const { paymentId, kind, officer, reason } = options;
    // The application locked with the payment, as verify() locks them, so
    // the status the way back is chosen from is the one it moves from.
    const found = await tx.query<{
      id: string; status: string; application_id: string; verified_by: string | null;
      has_permit: boolean; lifecycle_status: LifecycleStatus;
    }>(
      `select p.id, p.status, p.application_id, p.verified_by, a.lifecycle_status,
              exists (select 1 from generated_permits g where g.application_id = p.application_id)
                as has_permit
         from payments p
         join applications a on a.id = p.application_id
        where p.id = $1
        for update of p, a`,
      [paymentId],
    );
    const payment = found.rows[0];
    if (payment === undefined) {
      return { ok: false, reason: 'not-found', detail: 'No such payment.' };
    }

    if (payment.has_permit) {
      return {
        ok: false, reason: 'invalid',
        detail: 'A permit has already been generated from this application. Undoing its payment '
          + 'here would leave an issued instrument with no settled fee behind it.',
      };
    }

    const settled = payment.status === 'Paid';
    if (kind === 'Voided' && settled) {
      return {
        ok: false, reason: 'invalid',
        detail: 'This payment has been verified as Paid, so it cannot be voided as a clerical '
          + 'error. Reverse it if the money never arrived, or refund it if it did.',
      };
    }
    if (kind !== 'Voided' && !settled) {
      return {
        ok: false, reason: 'invalid',
        detail: `This payment is ${payment.status}, not Paid. Void it instead — there is no `
          + 'settlement to reverse or refund.',
      };
    }
    // Super Admin is exempt, the same deliberate reversal as the acting
    // scopes themselves (account.ts's own doc comment on
    // SUPER_ADMIN_SCOPES: "Nothing enforces separation of duty for this
    // role from here on", owner's explicit request, 2026-09-13). Every
    // OTHER role reaching here already holds staff:verify-payment, which
    // auditor does not, so audit:read on a caller who does is Super Admin
    // and nothing else -- not a new field, the same scope-based identity
    // the rest of this codebase already reads a role from.
    const isSuperAdmin = officer.scopes.includes('audit:read');
    if (kind !== 'Voided' && payment.verified_by === officer.accountId && !isSuperAdmin) {
      // The officer who confirmed the money arrived may not be the one who
      // says it did not, or who sends it back. Undoing your own confirmation
      // alone is the same weakness the verifier/submitter rule already
      // refuses one step earlier.
      return {
        ok: false, reason: 'not-permitted',
        detail: 'An officer may not reverse or refund a payment they verified. '
          + 'Ask another officer.',
      };
    }

    await tx.query(
      `update payments set status = $1, exception_reason = $2, exception_at = $3, exception_by = $4
        where id = $5`,
      [kind, reason.trim(), this.clock(), officer.accountId, paymentId],
    );

    await this.audit.append({
      action: `payment.${kind.toLowerCase()}`,
      subjectType: 'payment',
      subjectId: paymentId,
      outcome: 'allowed',
      actorAccountId: officer.accountId,
      beforeState: { status: payment.status, verifiedBy: payment.verified_by },
      afterState: { status: kind, reason: reason.trim() },
    }, tx);

    const lifecycleStatus = kind === 'Voided'
      ? payment.lifecycle_status
      : await this.backToAwaitingPayment(tx, {
        applicationId: payment.application_id, paymentId, from: payment.lifecycle_status,
        kind, officer, reason: reason.trim(),
      });

    return { ok: true, paymentId, applicationId: payment.application_id, lifecycleStatus };
  }

  /**
   * After a reversal or refund, inside its transaction: the application back
   * to Assessed along WAY_BACK, and the citizen told to pay again. Returns
   * where the application stands; throws `MoveBackRefused` when a move is
   * refused, which rolls the whole undo back.
   */
  private async backToAwaitingPayment(tx: SqlClient, options: {
    applicationId: string; paymentId: string; from: LifecycleStatus;
    kind: 'Reversed' | 'Refunded'; officer: Caller; reason: string;
  }): Promise<LifecycleStatus> {
    const { applicationId, paymentId, from, kind, officer, reason } = options;
    const hops = WAY_BACK[from];
    if (hops === undefined) return from;

    const pending = await tx.query(
      `select 1 from payments
        where application_id = $1 and id <> $2 and status = 'Pending Verification'
        limit 1`,
      [applicationId, paymentId],
    );
    if (pending.rows.length > 0) return from;

    // On the citizen's own timeline, verbatim, as every move's remarks are:
    // the reason was required to be one an applicant can be told.
    const remarks = `Payment ${kind.toLowerCase()}: ${reason}`;
    let status = from;
    for (const to of hops) {
      const moved = await this.lifecycle.transition({
        applicationId, caller: officer, to, remarks, within: tx,
      });
      if (!moved.ok) {
        // `reused` needs an idempotency key, and none is passed here.
        if ('refusal' in moved) throw new MoveBackRefused(moved.refusal);
        throw new Error('a lifecycle move without an idempotency key reported one reused');
      }
      status = moved.status;
    }

    await this.notifyPayAgain(tx, applicationId, kind === 'Reversed' ? 'payment-reversed' : 'payment-refunded');
    return status;
  }

  /**
   * The notice, from the closed catalog, written to the outbox in the caller's
   * transaction like every lifecycle notice: committed with the move, or not
   * at all.
   */
  private async notifyPayAgain(
    tx: SqlClient, applicationId: string, type: 'payment-reversed' | 'payment-refunded',
  ): Promise<void> {
    const entry = entryFor(type);
    if (entry === undefined) return;
    await tx.query(
      `insert into notifications (account_id, type, application_id, title, body, deep_link)
       select ap.account_id, $2, a.id, $3, $4, $5
         from applications a join applicants ap on ap.id = a.applicant_id where a.id = $1`,
      [applicationId, type, entry.title, entry.body, deepLinkFor(entry, applicationId)],
    );
  }

  /**
   * Corrects the Official Receipt number on a settled payment.
   *
   * Not a second way to verify: the payment is already Paid and already carries
   * a number, because `settled_requires_verification` refuses a settled payment
   * without one. This is for the number being WRONG — transposed at a counter,
   * read off the wrong stub — which is a correction to the LGU's own record of
   * a receipt the applicant is holding, so it needs a reason and an audit entry
   * naming the officer, exactly as any other correction does.
   */
  async correctReceipt(options: {
    paymentId: string; officer: Caller; officialReceiptNumber: string; reason: string;
  }): Promise<VerifyResult> {
    const { paymentId, officer, officialReceiptNumber, reason } = options;

    if (reason.trim().length < 10) {
      return {
        ok: false, reason: 'invalid',
        detail: 'Correcting a receipt number requires a stated reason.',
      };
    }
    if (!/^[0-9a-fA-F-]{36}$/.test(paymentId)) {
      return { ok: false, reason: 'not-found', detail: 'No such payment.' };
    }

    return this.db.transaction(async (tx) => {
      const found = await tx.query<{ status: string; official_receipt_number: string | null }>(
        'select status, official_receipt_number from payments where id = $1 for update',
        [paymentId],
      );
      const payment = found.rows[0];
      if (payment === undefined) {
        return { ok: false, reason: 'not-found', detail: 'No such payment.' };
      }
      if (payment.status !== 'Paid') {
        return {
          ok: false, reason: 'invalid',
          detail: `This payment is ${payment.status}. A receipt number belongs to a settled payment; `
            + 'verify it first.',
        };
      }
      if (payment.official_receipt_number === officialReceiptNumber.trim()) {
        return { ok: true, paymentId };
      }
      const inUse = await receiptAlreadyUsed(tx, officialReceiptNumber, paymentId);
      if (inUse !== null) {
        return { ok: false, reason: 'invalid', detail: receiptInUseDetail(officialReceiptNumber, inUse) };
      }

      await tx.query(
        'update payments set official_receipt_number = $1 where id = $2',
        [officialReceiptNumber.trim(), paymentId],
      );
      await this.audit.append({
        action: 'payment.receipt-corrected',
        subjectType: 'payment',
        subjectId: paymentId,
        outcome: 'allowed',
        actorAccountId: officer.accountId,
        beforeState: { officialReceiptNumber: payment.official_receipt_number },
        afterState: { officialReceiptNumber: officialReceiptNumber.trim(), reason: reason.trim() },
      }, tx);

      return { ok: true, paymentId };
    });
  }

  async reject(options: { paymentId: string; officer: Caller; reason: string }): Promise<RejectOutcome> {
    const { paymentId, officer, reason } = options;
    if (reason.trim().length < 10) {
      return { ok: false, reason: 'not-found', detail: 'a rejection must state a reason the applicant can act on' };
    }
    if (!/^[0-9a-fA-F-]{36}$/.test(paymentId)) {
      return { ok: false, reason: 'not-found', detail: 'no unverified payment with that id' };
    }

    // Only a payment still waiting for a decision. `verified_at is null` alone
    // also matched a Voided row (whose exception columns then broke
    // `exception_is_attributable`, a 500) and an already rejected one, whose
    // reason a second rejection silently replaced.
    const updated = await this.db.query<{ application_id: string }>(
      `update payments set status = 'Not Yet Available', rejection_reason = $2, rejected_at = $3
        where id = $1 and status = 'Pending Verification' and verified_at is null
        returning application_id`,
      [paymentId, reason, this.clock()],
    );
    const applicationId = updated.rows[0]?.application_id;
    if (applicationId === undefined) {
      const found = await this.db.query<{ status: string }>('select status from payments where id = $1', [paymentId]);
      const status = found.rows[0]?.status;
      if (status === undefined) return { ok: false, reason: 'not-found', detail: 'no unverified payment with that id' };
      return { ok: false, reason: 'invalid', detail: notAwaitingDecision(status, 'rejected') };
    }

    const open = await this.db.query(
      `select 1 from payments
        where application_id = $1 and id <> $2 and status in ('Pending Verification', 'Paid')
        limit 1`,
      [applicationId, paymentId],
    );

    await this.audit.append({
      action: 'payment.rejected',
      subjectType: 'payment',
      subjectId: paymentId,
      outcome: 'allowed',
      actorAccountId: officer.accountId,
      actorRole: officer.kind,
      // Verbatim, and it travels to the applicant: the money may genuinely have
      // left their account and "rejected" with no reason is unactionable.
      afterState: { reason },
    });

    return { ok: true, paymentId, applicationId, anotherPaymentOpen: open.rows.length > 0 };
  }
}
