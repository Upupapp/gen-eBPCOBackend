import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { paymentDisplayStatus } from '../domain/payment-status';
import { displayNameSql, sortedNameSql } from '../../../common/standards/person-name';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { SQL_CLIENT } from '../../../persistence/persistence.module';
import { SqlClient } from '../../../persistence/sql-client';
import { exactInteger } from '../../../persistence/numeric-parsing';
import { RequireScopes } from '../../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { Caller } from '../../applications/domain/application';
import { PaymentService } from '../application/payment.service';
import { officialReceiptProblem } from '../domain/official-receipt';
import { LifecycleService } from '../../applications/application/lifecycle.service';
import { StepGuard } from '../../applications/application/step-guard';
import { StructuredLogger } from '../../../common/logging/logger';
import { refuseStep } from './step-refusal';
import { refusalToProblem } from '../../applications/transport/refusal-to-problem';

/**
 * The cashier's queue, and the two decisions made from it.
 *
 * A payment is verified against an Official Receipt number, and rejected with a
 * reason the applicant can act on. Neither is a status the client may set: the
 * service holds the separation-of-duty rule that the officer who recorded a
 * payment may not confirm it, and a client-side status update would route
 * around it.
 */

// Checked here, so the cashier hears what is wrong with the number they typed
// (TC-03, TC-08) instead of a generic refusal.
const receiptNumber = z.string().superRefine((value, ctx) => {
  const problem = officialReceiptProblem(value);
  if (problem !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

const verifyShape = z.object({
  officialReceiptNumber: receiptNumber,
});

const undoShape = z.object({
  reason: z.string().min(10, 'state a reason an applicant can be told').max(2000),
}).strict();

const receiptShape = z.object({
  officialReceiptNumber: receiptNumber,
  reason: z.string().min(10, 'state why the number is being corrected').max(2000),
}).strict();

const rejectShape = z.object({
  reason: z.string().min(10, 'state a reason the applicant can act on').max(2000),
});

const queueShape = z.object({
  status: z.enum(['Pending Verification', 'Paid', 'Not Yet Available', 'Overdue']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw ProblemException.validation(
      result.error.issues.map((issue) => ({ pointer: `/${issue.path.join('/')}`, message: issue.message })),
    );
  }
  return result.data;
}

function callerOf(request: AuthenticatedRequest): Caller {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  return { accountId: claims.sub, kind: claims.kind, scopes: claims.scopes };
}

const parseCentavos = exactInteger('amount');

@Controller('staff/payments')
export class StaffPaymentsController {
  constructor(
    private readonly payments: PaymentService,
    // Injected by token: SqlClient is an interface, and an interface cannot be
    // a runtime DI key. Used for the queue read only — see the module comment.
    @Inject(SQL_CLIENT) private readonly db: SqlClient,
    // From LifecycleModule (@Global()), not an import of ApplicationsModule —
    // that module already imports this one (PaymentsModule), so the reverse
    // import would be circular. See lifecycle.module.ts's own doc comment.
    private readonly lifecycle: LifecycleService,
    private readonly logger: StructuredLogger,
    private readonly steps: StepGuard,
  ) {}

  /**
   * Whether the application this payment belongs to is at the Cashier team's
   * step, and this officer's within it (the owner's rule of 2026-09-29, which
   * every other stage action already follows): once a cashier has taken an
   * application, another member may not verify or reject its payment, though
   * the team lead may. A super admin stands above the teams.
   *
   * Verifying and rejecting only. Voiding, reversing, refunding and correcting
   * a receipt are corrections made after the application has moved on to
   * another team's step, the way a Records Officer corrects a record, and stay
   * with `staff:verify-payment` alone. (A reversal or refund that moves the
   * application back is also judged as a lifecycle move, which applies the
   * officer's permit-type assignment like every other move: migration 076.)
   */
  private async mayDecide(caller: Caller, paymentId: string): Promise<void> {
    const applicationId = await this.payments.applicationOf(paymentId);
    if (applicationId === null) throw ProblemException.notFound('no such payment');
    const may = await this.steps.check(caller, applicationId, 'act');
    if (!may.ok) refuseStep(may);
  }

  /**
   * The payments queue, optionally narrowed to one status.
   *
   * Returns every status by default. A payment recorded Onsite is inserted
   * already 'Paid' (the cashier witnessed the cash in person, so there is
   * nothing left to verify) and never passes through 'Pending Verification'
   * at all — a default that silently filtered to that one status made such a
   * payment look missing rather than merely elsewhere. Pass `status` to get
   * the cashier's narrower worklist or an archive view.
   *
   * The order (finding of 18 Nov 2026): payments waiting for verification
   * first, oldest first, because that is the cashier's worklist and the
   * longest-waiting applicant is served first; then everything else newest
   * first. It used to be every payment oldest first, so once more than `limit`
   * payments were on record the default view and the Paid archive showed the
   * first ones ever recorded and never a new one. The Admin Portal asks for
   * one page of 100 and does not page further, so the order decides what it
   * can show at all.
   *
   * Reading it takes `payments:read`, which every staff position holds: all
   * staff see every application and its payments, and only the cashier acts
   * on them (the routes below).
   */
  @Get()
  @RequireScopes('payments:read')
  async queue(@Query() query: unknown): Promise<Record<string, unknown>> {
    const input = parse(queueShape, query ?? {});
    const status = input.status ?? null;
    const limit = input.limit ?? 50;

    const result = await this.db.query<{
      id: string; application_id: string; reference_number: string; application_reference: string;
      amount_centavos: string; method: string; status: string; submitted_at: Date;
      applicant_name: string; applicant_name_sort: string; official_receipt_number: string | null; proof_document_id: string | null;
      business_name: string | null; applicant_has_photo: boolean;
      verified_at: Date | null; verified_by_name: string | null; rejected_at: Date | null;
      paid_on: string | null; bank_reference: string | null;
    }>(
      `select p.id, p.application_id, p.reference_number, a.reference_number as application_reference,
              p.amount_centavos, p.method, p.status, p.submitted_at,
              ${displayNameSql('ap')} as applicant_name, ${sortedNameSql('ap')} as applicant_name_sort,
              p.official_receipt_number,
              p.proof_document_id, b.name as business_name,
              (acc.photo_key is not null) as applicant_has_photo,
              p.verified_at, coalesce(nullif(trim(v.full_name), ''), v.email) as verified_by_name,
              p.rejected_at, to_char(p.paid_on, 'YYYY-MM-DD') as paid_on, p.bank_reference
         from payments p
         join applications a on a.id = p.application_id
         join applicants ap on ap.id = a.applicant_id
         join accounts acc on acc.id = ap.account_id
         left join businesses b on b.id = a.business_id
         left join accounts v on v.id = p.verified_by
        where $1::text is null or p.status = $1
        order by (p.status = 'Pending Verification') desc,
                 case when p.status = 'Pending Verification' then p.submitted_at end,
                 p.submitted_at desc,
                 p.id
        limit $2`,
      [status, limit],
    );

    return {
      items: result.rows.map((row) => ({
        id: row.id,
        applicationId: row.application_id,
        applicationReference: row.application_reference,
        referenceNumber: row.reference_number,
        applicantName: row.applicant_name,
        applicantNameSort: row.applicant_name_sort,
        // Carried on the row itself so the queue can name who paid and for
        // what without joining it to the application list client-side. That
        // join failed for every payment whose application a cashier cannot
        // see any more (Completed ones), and showed "—" / "Not provided".
        applicantHasPhoto: row.applicant_has_photo,
        businessName: row.business_name,
        amountCentavos: parseCentavos(String(row.amount_centavos)),
        method: row.method,
        status: row.status,
        // ED-34: a rejected proof reads Rejected, not Not Yet Available.
        displayStatus: paymentDisplayStatus(row.status, row.rejected_at),
        // The day the citizen said they paid, and the bank's reference (owner, ED-25/ED-30).
        paidOn: row.paid_on,
        bankReference: row.bank_reference,
        submittedAt: new Date(row.submitted_at).toISOString(),
        officialReceiptNumber: row.official_receipt_number,
        proofDocumentId: row.proof_document_id,
        // The collecting officer the Official Receipt names (TC-09).
        verifiedAt: row.verified_at === null ? null : new Date(row.verified_at).toISOString(),
        verifiedByName: row.verified_by_name,
      })),
    };
  }

  @Post(':paymentId/verify')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async verify(
    @Req() request: AuthenticatedRequest,
    @Param('paymentId') paymentId: string,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const input = parse(verifyShape, body);
    const officer = callerOf(request);
    await this.mayDecide(officer, paymentId);
    const result = await this.payments.verify({
      paymentId, officer, officialReceiptNumber: input.officialReceiptNumber,
    });

    if (result.ok) {
      // The moves this route exists to cause, same gap and same reasoning as
      // `StaffActionsController.recordOnsite`'s own follow-on: confirming a
      // payment only ever wrote the `payments` row, so a verified payment
      // left the application sitting at `Payment Submitted` (or earlier)
      // forever — no queue, board or timeline ever showed it moving, even
      // though the money was confirmed. All three hops are staff-actor moves
      // under `staff:verify-payment`, so `officer` drives them.
      //
      // `followOn` is tolerant of an officer having already clicked "Send to
      // Payment Verification" by hand before verifying — the old nested
      // version was refused on that first hop and then never made the
      // second, so the application stayed at Payment Under Verification
      // with a verified payment. The third hop is new: nothing happens
      // between Payment Verified and the building official's queue, and
      // leaving it there meant a "Send to Approval" click nobody knew they
      // owed. Best-effort and logged, not thrown — the payment is already
      // committed, and a refused status move must not read as "that failed."
      const chain = await this.lifecycle.followOn({
        applicationId: result.applicationId,
        hops: [
          { caller: officer, to: 'Payment Under Verification' },
          { caller: officer, to: 'Payment Verified' },
          { caller: officer, to: 'For Approval' },
        ],
      });
      if (chain.stoppedAt !== null) {
        this.logger.warn(`payment verified but the application did not advance to ${chain.stoppedAt.to}`, {
          applicationId: result.applicationId, paymentId: result.paymentId,
          status: chain.status, refusal: chain.stoppedAt.refusal,
        });
      }
      return { paymentId: result.paymentId, verified: true, lifecycleStatus: chain.status };
    }

    // Self-verification is 403 and not 409: the caller is not permitted, and
    // telling them the payment is in the wrong state would send them to fix
    // something that is not wrong.
    if (result.reason === 'self-verification') {
      throw new ProblemException(
        ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, result.detail,
      );
    }
    if (result.reason === 'not-found') throw ProblemException.notFound(result.detail);
    throw new ProblemException(
      ProblemType.conflict, 'The resource is not in a state that permits this',
      HttpStatus.CONFLICT, result.detail,
    );
  }

  /**
   * The three ways a payment is undone, and one correction.
   *
   * Separate routes rather than one carrying a `kind`, because they are not
   * variations of one act: a void says the record was a mistake, a reversal
   * says the money never came, a refund says it came and is going back. A
   * client that could get the enum wrong would be asserting the opposite of
   * what it meant about who is out of pocket.
   */
  @Post(':paymentId/void')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async void(
    @Req() request: AuthenticatedRequest, @Param('paymentId') paymentId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    return this.undo(request, paymentId, body, 'Voided');
  }

  @Post(':paymentId/reverse')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async reverse(
    @Req() request: AuthenticatedRequest, @Param('paymentId') paymentId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    return this.undo(request, paymentId, body, 'Reversed');
  }

  @Post(':paymentId/refund')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async refund(
    @Req() request: AuthenticatedRequest, @Param('paymentId') paymentId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    return this.undo(request, paymentId, body, 'Refunded');
  }

  /**
   * A reversal or refund before the permit also puts the application back to
   * awaiting payment, in the same transaction (migration 076; see
   * `PaymentService.undo`). `lifecycleStatus` is where the application stands
   * once it committed, added beside the two fields the Admin Portal already
   * reads, as verify and reject report theirs. When the move back is refused,
   * nothing was changed, and the answer is the lifecycle's own refusal with
   * that said first.
   */
  private async undo(
    request: AuthenticatedRequest, paymentId: string, body: unknown,
    kind: 'Voided' | 'Reversed' | 'Refunded',
  ): Promise<Record<string, unknown>> {
    const input = parse(undoShape, body);
    const result = await this.payments.undo({
      paymentId, kind, officer: callerOf(request), reason: input.reason,
    });
    if (result.ok) {
      return { paymentId: result.paymentId, status: kind, lifecycleStatus: result.lifecycleStatus };
    }
    if (result.reason === 'move-refused') {
      const refused = refusalToProblem(result.refusal);
      throw new ProblemException(
        refused.problemType, refused.title, refused.getStatus(),
        `${result.detail} ${refused.detail ?? ''}`.trim(),
      );
    }
    if (result.reason === 'not-found') throw ProblemException.notFound(result.detail);
    if (result.reason === 'not-permitted') {
      throw new ProblemException(
        ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, result.detail,
      );
    }
    throw new ProblemException(
      ProblemType.conflict, 'The resource is not in a state that permits this',
      HttpStatus.CONFLICT, result.detail,
    );
  }

  @Post(':paymentId/receipt')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async receipt(
    @Req() request: AuthenticatedRequest, @Param('paymentId') paymentId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const input = parse(receiptShape, body);
    const result = await this.payments.correctReceipt({
      paymentId, officer: callerOf(request),
      officialReceiptNumber: input.officialReceiptNumber, reason: input.reason,
    });
    if (result.ok) return { paymentId: result.paymentId, officialReceiptNumber: input.officialReceiptNumber };
    if (result.reason === 'not-found') throw ProblemException.notFound(result.detail);
    throw new ProblemException(
      ProblemType.conflict, 'The resource is not in a state that permits this',
      HttpStatus.CONFLICT, result.detail,
    );
  }

  @Post(':paymentId/reject')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:verify-payment')
  async reject(
    @Req() request: AuthenticatedRequest,
    @Param('paymentId') paymentId: string,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    // The reason travels to the applicant verbatim. "Payment rejected" with no
    // explanation leaves them unable to fix it, and the money may genuinely
    // have left their account.
    const input = parse(rejectShape, body);
    const officer = callerOf(request);
    await this.mayDecide(officer, paymentId);
    const result = await this.payments.reject({ paymentId, officer, reason: input.reason });
    if (!result.ok) {
      if (result.reason === 'not-found') throw ProblemException.notFound(result.detail);
      // 409, as verify answers the same states: the payment exists and has
      // already been decided (rejected, verified or undone).
      throw new ProblemException(
        ProblemType.conflict, 'The resource is not in a state that permits this',
        HttpStatus.CONFLICT, result.detail,
      );
    }

    // Back to awaiting payment, where it stood before this payment was sent,
    // so the applicant's own page, the cashier's queue and the next payment
    // all agree with the rejection (2026-10-01). Through Payment Submitted
    // when an officer had already taken the payment into verification. Not
    // while another payment on it is still being checked or is settled: the
    // application is not waiting on the applicant then. Best-effort and
    // logged, the same as verify's own moves: the rejection is committed.
    if (result.anotherPaymentOpen) {
      return { paymentId: result.paymentId, rejected: true };
    }
    const chain = await this.lifecycle.followOn({
      applicationId: result.applicationId,
      hops: [
        { caller: officer, to: 'Payment Submitted' },
        { caller: officer, to: 'Assessed' },
      ],
    });
    if (chain.stoppedAt !== null) {
      this.logger.warn(`payment rejected but the application did not return to ${chain.stoppedAt.to}`, {
        applicationId: result.applicationId, paymentId: result.paymentId,
        status: chain.status, refusal: chain.stoppedAt.refusal,
      });
    }
    return { paymentId: result.paymentId, rejected: true, lifecycleStatus: chain.status };
  }
}
