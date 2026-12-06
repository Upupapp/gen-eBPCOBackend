import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Req } from '@nestjs/common';
import { RECEIVE_BY } from '../../../common/standards/status-map';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { StructuredLogger } from '../../../common/logging/logger';
import { RequireScopes } from '../../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { Caller } from '../domain/application';
import { FollowOnResult, LifecycleService } from '../application/lifecycle.service';
import { StaffQueueService } from '../application/staff-queue.service';
import { StepGuard } from '../application/step-guard';
import { stepRefused } from './staff-teams.controller';
import { DeliveryRefusal, DeliveryService, DeliveryView } from '../../permits/application/delivery.service';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { LguWording, wordingOf } from '../../lgu-settings/domain/lgu';
import { sitePlacesOf } from '../../businesses/site-address';

/**
 * Permit delivery (migration 070), over HTTP.
 *
 * Citizen: `/applications/:id/delivery` -- how they will receive the permit
 * (pick up, or delivery to an address, changeable until it is sent), and the
 * confirmation that it arrived, which closes the application.
 *
 * Staff: `/staff/applications/:id/delivery/*` -- the releasing officer hands
 * it to a courier (courier and tracking number), records that it was
 * delivered or came back, and closes one the citizen never confirmed.
 */

/** What the citizen is told about the cost, everywhere the choice is offered. */
export function deliveryFeeNote(lgu: LguWording): string {
  return `Delivery is at your expense: you pay the courier when the permit arrives. ${lgu.TheLgu} collects nothing for it.`;
}

const addressShape = z.object({
  recipientName: z.string().trim().min(2).max(160),
  // Judged by the service, which says what a courier needs in the citizen's words.
  recipientMobile: z.string().trim().min(1).max(20),
  addressLine: z.string().trim().min(3).max(300),
  barangay: z.string().trim().min(1).max(120),
  city: z.string().trim().min(1).max(120),
  province: z.string().trim().min(1).max(120),
  postalCode: z.string().trim().max(4).nullable().optional(),
  landmark: z.string().trim().max(300).nullable().optional(),
}).strict();

const chooseShape = z.object({
  receiveBy: z.enum(RECEIVE_BY),
  address: addressShape.nullable().optional(),
}).strict();

const dateShape = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'write the date as YYYY-MM-DD');
const dispatchShape = z.object({
  courier: z.string().trim().min(2).max(80),
  trackingNumber: z.string().trim().min(3).max(80),
  sentOn: dateShape.nullable().optional(),
}).strict();
const deliveredShape = z.object({
  deliveredOn: dateShape.nullable().optional(),
  proofReference: z.string().trim().max(200).nullable().optional(),
}).strict();
const closeShape = z.object({ note: z.string().trim().min(5).max(500) }).strict();
const returnedShape = z.object({
  reason: z.string().trim().min(5).max(500),
  claimLocation: z.string().trim().min(1).max(400),
  officeHours: z.string().trim().min(1).max(200),
  bringWithYou: z.array(z.string().max(300)).max(20).optional(),
}).strict();

function parse<T>(shape: z.ZodType<T>, value: unknown): T {
  const result = shape.safeParse(value);
  if (!result.success) {
    throw ProblemException.validation(
      result.error.issues.map((issue) => ({ pointer: `/${issue.path.join('/')}`, message: issue.message })),
    );
  }
  return result.data;
}

function callerOf(request: AuthenticatedRequest, kind: 'applicant' | 'staff'): Caller {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  if (claims.kind !== kind) {
    throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
      kind === 'staff' ? 'This route serves LGU staff.' : 'This route serves citizens.');
  }
  return { accountId: claims.sub, kind: claims.kind, scopes: claims.scopes };
}

function refuse(refusal: DeliveryRefusal): never {
  if (refusal.reason === 'not-found') throw ProblemException.notFound(refusal.detail);
  if (refusal.reason === 'too-late' || refusal.reason === 'wrong-step') {
    throw new ProblemException(ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT, refusal.detail);
  }
  throw new ProblemException(ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY, refusal.detail);
}

/** The citizen-facing summary: the choice, where the delivery stands, and what they may do now. */
function citizenView(lifecycleStatus: string, delivery: DeliveryView | null, lgu: LguWording): Record<string, unknown> {
  const before = !['Out for Delivery', 'Released', 'Completed', 'Rejected', 'Cancelled', 'Expired'].includes(lifecycleStatus);
  return {
    receiveBy: delivery === null ? 'pickup' : 'delivery',
    delivery,
    canChange: before && (delivery === null || delivery.status === 'requested' || delivery.status === 'returned'),
    canConfirmReceipt: delivery !== null && (delivery.status === 'out-for-delivery' || delivery.status === 'delivered'),
    feeNote: deliveryFeeNote(lgu),
  };
}

@Controller('applications/:applicationId/delivery')
export class CitizenDeliveryController {
  constructor(
    private readonly deliveries: DeliveryService,
    private readonly lifecycle: LifecycleService,
    private readonly logger: StructuredLogger,
    private readonly lgu: LguSettingsService,
  ) {}

  private async wording(): Promise<LguWording> {
    return wordingOf(await this.lgu.current());
  }

  private async statusOf(caller: Caller, applicationId: string): Promise<string> {
    const snapshot = await this.lifecycle.snapshot(applicationId);
    if (snapshot === null || snapshot.applicantAccountId !== caller.accountId) {
      throw ProblemException.notFound('No such application.');
    }
    return snapshot.status;
  }

  @Get()
  @RequireScopes('applications:read')
  async get(@Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'applicant');
    const status = await this.statusOf(caller, parse(z.string().uuid(), applicationId));
    return citizenView(status, await this.deliveries.of(applicationId), await this.wording());
  }

  /** Pick up, or delivery to this address. */
  @Put()
  @RequireScopes('applications:write')
  async choose(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'applicant');
    const id = parse(z.string().uuid(), applicationId);
    const input = parse(chooseShape, body);
    const outcome = await this.deliveries.choose({
      applicationId: id, actor: caller, receiveBy: input.receiveBy, address: input.address ?? null,
      places: sitePlacesOf(await this.lgu.current()),
    });
    if (!outcome.ok) refuse(outcome);
    return citizenView(await this.statusOf(caller, id), outcome.delivery, await this.wording());
  }

  /** "I received my permit": the delivery, and the application, are closed. */
  @Post('received')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:write')
  async received(@Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'applicant');
    const id = parse(z.string().uuid(), applicationId);
    const outcome = await this.deliveries.confirmReceived({ applicationId: id, accountId: caller.accountId });
    if (!outcome.ok) refuse(outcome);
    const chain = await this.lifecycle.followOn({ applicationId: id, hops: [{ caller, to: 'Completed' }] });
    if (chain.stoppedAt !== null) {
      this.logger.warn('delivery confirmed but the application did not close', { applicationId: id, refusal: chain.stoppedAt.refusal });
    }
    return { ...citizenView(chain.status ?? 'Completed', outcome.delivery, await this.wording()), lifecycleStatus: chain.status };
  }
}

@Controller('staff/applications/:applicationId/delivery')
export class StaffDeliveryController {
  constructor(
    private readonly deliveries: DeliveryService,
    private readonly lifecycle: LifecycleService,
    private readonly queue: StaffQueueService,
    private readonly steps: StepGuard,
    private readonly logger: StructuredLogger,
    private readonly lgu: LguSettingsService,
  ) {}

  private async visible(caller: Caller, applicationId: string): Promise<void> {
    if (await this.queue.detail(caller, applicationId) === null) throw ProblemException.notFound('No such application.');
  }

  private async mayWork(caller: Caller, applicationId: string): Promise<void> {
    const may = await this.steps.check(caller, applicationId, 'act');
    if (!may.ok) stepRefused(may);
  }

  private note(what: string, applicationId: string, chain: FollowOnResult): void {
    if (chain.stoppedAt === null) return;
    this.logger.warn(`${what} recorded but the application did not advance to ${chain.stoppedAt.to}`, {
      applicationId, status: chain.status, refusal: chain.stoppedAt.refusal,
    });
  }

  /** The choice made on the citizen's behalf (a call, or a visit to the counter). */
  @Put()
  @RequireScopes('applications:read')
  async choose(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'staff');
    if (!caller.scopes.includes('staff:release') && !caller.scopes.includes('applications:write')) {
      throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
        'Setting how a permit is received is for Records Officers and Releasing Officers.');
    }
    const id = parse(z.string().uuid(), applicationId);
    await this.visible(caller, id);
    const input = parse(chooseShape, body);
    const outcome = await this.deliveries.choose({
      applicationId: id, actor: caller, receiveBy: input.receiveBy, address: input.address ?? null,
      places: sitePlacesOf(await this.lgu.current()),
    });
    if (!outcome.ok) refuse(outcome);
    return { receiveBy: outcome.delivery === null ? 'pickup' : 'delivery', delivery: outcome.delivery };
  }

  /** Step 2: handed to the courier. The citizen is told, with the courier and tracking number. */
  @Post('dispatch')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:release')
  async dispatch(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'staff');
    const id = parse(z.string().uuid(), applicationId);
    const input = parse(dispatchShape, body);
    await this.visible(caller, id);
    await this.mayWork(caller, id);
    const outcome = await this.deliveries.dispatch({
      applicationId: id, officer: caller, courier: input.courier, trackingNumber: input.trackingNumber,
      sentOn: input.sentOn ?? null,
    });
    if (!outcome.ok) refuse(outcome);
    const chain = await this.lifecycle.followOn({ applicationId: id, hops: [{ caller, to: 'Out for Delivery' }] });
    if (chain.stoppedAt !== null) {
      await outcome.undo();
      this.note('dispatch', id, chain);
      throw new ProblemException(ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY,
        'The application could not move to Out for Delivery, so nothing was recorded. Check that you hold this permit type and the release step.');
    }
    await this.deliveries.notifyDispatched(id, outcome.delivery);
    return { delivery: outcome.delivery, lifecycleStatus: chain.status };
  }

  /** The courier says it arrived: the citizen is asked to confirm. */
  @Post('delivered')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:release')
  async delivered(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'staff');
    const id = parse(z.string().uuid(), applicationId);
    const input = parse(deliveredShape, body ?? {});
    await this.visible(caller, id);
    await this.mayWork(caller, id);
    const outcome = await this.deliveries.markDelivered({
      applicationId: id, officer: caller, deliveredOn: input.deliveredOn ?? null, proofReference: input.proofReference ?? null,
    });
    if (!outcome.ok) refuse(outcome);
    return { delivery: outcome.delivery };
  }

  /** Never confirmed after seven days: closed from the courier's proof of delivery. */
  @Post('close')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:release')
  async close(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'staff');
    const id = parse(z.string().uuid(), applicationId);
    const { note } = parse(closeShape, body);
    await this.visible(caller, id);
    await this.mayWork(caller, id);
    const outcome = await this.deliveries.close({ applicationId: id, officer: caller, note });
    if (!outcome.ok) refuse(outcome);
    const chain = await this.lifecycle.followOn({
      applicationId: id, hops: [{ caller, to: 'Released' }, { caller, to: 'Completed' }],
    });
    this.note('delivery close', id, chain);
    return { delivery: outcome.delivery, lifecycleStatus: chain.status };
  }

  /** The courier brought it back: claimable at the office, or sent again on request. */
  @Post('returned')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('staff:release')
  async returned(
    @Req() request: AuthenticatedRequest, @Param('applicationId') applicationId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const caller = callerOf(request, 'staff');
    const id = parse(z.string().uuid(), applicationId);
    const input = parse(returnedShape, body);
    await this.visible(caller, id);
    await this.mayWork(caller, id);
    const outcome = await this.deliveries.returned({
      applicationId: id, officer: caller, reason: input.reason, claimLocation: input.claimLocation,
      officeHours: input.officeHours, bringWithYou: input.bringWithYou ?? [],
    });
    if (!outcome.ok) refuse(outcome);
    const chain = await this.lifecycle.followOn({ applicationId: id, hops: [{ caller, to: 'Ready for Release' }] });
    this.note('delivery return', id, chain);
    return { delivery: outcome.delivery, lifecycleStatus: chain.status };
  }
}
