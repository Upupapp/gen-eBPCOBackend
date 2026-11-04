import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { StructuredLogger } from '../../../common/logging/logger';
import { Public, RequireScopes } from '../../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { PaymentService } from '../../payments/application/payment.service';
import { GcashService } from '../../payments/application/gcash.service';
import { ApplicantQueryService } from '../application/applicant-query.service';
import { LifecycleService } from '../application/lifecycle.service';
import { lodgeCitizenPayment } from '../application/citizen-payment';
import { Caller } from '../domain/application';

/**
 * Choosing how to pay, and paying through GCash (migration 071).
 *
 * The two checkout routes are PUBLIC, the way a payment gateway's hosted page
 * is: the applicant may open the link in a browser they are not signed in to
 * (the app sends them to the system browser). The link's one-time token is
 * what opens it, the page shows nothing about the person, and the global
 * rate limit applies as on every other route.
 */

const simulateShape = z.object({
  outcome: z.enum(['paid', 'failed', 'cancelled']),
}).strict();

function applicantCaller(request: AuthenticatedRequest): Caller {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  if (claims.kind !== 'applicant') {
    throw new ProblemException(
      ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
      'Officers record payments through the staff surface.',
    );
  }
  return { accountId: claims.sub, kind: claims.kind, scopes: claims.scopes };
}

@Controller()
export class GcashController {
  constructor(
    private readonly gcash: GcashService,
    private readonly payments: PaymentService,
    private readonly lifecycle: LifecycleService,
    private readonly applications: ApplicantQueryService,
    private readonly logger: StructuredLogger,
  ) {}

  /** The ways an applicant may pay today: every open method, GCash with its mode. */
  @Get('payment-methods')
  @RequireScopes('payments:read')
  async methods(): Promise<ReadonlyArray<Record<string, unknown>>> {
    return this.gcash.methods();
  }

  /** A GCash checkout for the Order of Payment in force; the applicant is sent to `checkoutUrl`. */
  @Post('applications/:applicationId/payments/gcash')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('payments:write')
  async start(
    @Req() request: AuthenticatedRequest,
    @Param('applicationId') applicationId: string,
  ): Promise<Record<string, unknown>> {
    const caller = applicantCaller(request);
    // Yours to pay against, or 404 -- as for every applicant route.
    if (await this.applications.byId(caller.accountId, applicationId) === null) {
      throw ProblemException.notFound('No such application.');
    }
    const result = await this.gcash.start({ applicationId, caller });
    if (result.ok) {
      return {
        checkoutId: result.checkoutId, reference: result.reference, amount: result.amount,
        amountCentavos: result.amountCentavos, expiresAt: result.expiresAt, mode: result.mode,
        checkoutUrl: result.checkoutUrl,
      };
    }
    if (result.reason === 'already-paid') {
      throw new ProblemException(
        ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT, result.detail,
      );
    }
    throw new ProblemException(
      ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY, result.detail,
    );
  }

  /** The checkout page: amount, reference, status and which application, for whoever holds the link. */
  @Public()
  @Get('payments/gcash/checkouts/:checkoutId')
  async checkout(
    @Param('checkoutId') checkoutId: string,
    @Query('t') token?: string,
  ): Promise<Record<string, unknown>> {
    const view = await this.gcash.view(checkoutId, token);
    if (view === null) throw ProblemException.notFound('No such checkout.');
    return { ...view };
  }

  /**
   * The test checkout's outcome. Paid lodges the payment through the same
   * path as a payment the applicant reports: Pending Verification, the
   * application at Payment Submitted, and the usual notices.
   */
  @Public()
  @Post('payments/gcash/checkouts/:checkoutId/simulate')
  @HttpCode(HttpStatus.OK)
  async simulate(
    @Param('checkoutId') checkoutId: string,
    @Body() body: unknown,
    @Query('t') token?: string,
  ): Promise<Record<string, unknown>> {
    const parsed = simulateShape.safeParse(body);
    if (!parsed.success) {
      throw ProblemException.validation(parsed.error.issues.map((issue) => ({
        pointer: `/${issue.path.join('/')}`, message: issue.message,
      })));
    }
    const services = { payments: this.payments, lifecycle: this.lifecycle, logger: this.logger };
    const result = await this.gcash.settle({
      checkoutId, token, outcome: parsed.data.outcome,
      lodge: (paid) => lodgeCitizenPayment(services, {
        applicationId: paid.applicationId, caller: paid.caller,
        // One payment per checkout, however often its outcome is reported.
        idempotencyKey: paid.checkoutId, proof: paid.proof,
      }),
    });
    if (result.ok) return { ...result.checkout, paymentId: result.paymentId, replayed: result.replayed };
    if (result.reason === 'not-found') throw ProblemException.notFound(result.detail);
    throw new ProblemException(
      ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT, result.detail,
    );
  }
}
