import {
  Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, Req,
} from '@nestjs/common';
import { resolveStaffName, staffNameParts } from '../../../common/standards/fields';
import { emailField } from '../../../common/standards/email';
import { phMobileField } from '../../../common/standards/phone';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { AccessRequestService, Refusal } from '../application/access-request.service';
import { ACCESS_LEVELS } from '../domain/staff-access';
import { StaffAccessService } from '../application/staff-access.service';
import { StaffDirectoryService, isStaffRole } from '../application/staff-directory.service';
import { actorOf as actingAs } from './staff-directory.controller';
import { RequireScopes, Public } from './guards/public.decorator';
import type { AuthenticatedRequest } from './guards/authentication.guard';

function parse<T>(shape: z.ZodType<T>, value: unknown): T {
  const result = shape.safeParse(value);
  if (!result.success) {
    throw ProblemException.validation(
      result.error.issues.map((issue) => ({
        pointer: `/${issue.path.join('/')}`, message: issue.message,
      })),
    );
  }
  return result.data;
}

// The domain's list, not a second copy. A level added there and forgotten here
// would be a level the API silently refuses.
const LEVELS = ACCESS_LEVELS as readonly ['view', 'view-edit'];

// Standards round (6 Dec 2026): the name normalised (or joined from its four
// parts) and never an email, the email lower-cased, the mobile stored
// 09XXXXXXXXX however it was typed.
const requestShape = z.object({
  fullName: z.string().max(200).optional(),
  ...staffNameParts,
  email: emailField,
  mobile: phMobileField,
  officePosition: z.string().min(2).max(200),
  permitTypes: z.array(z.string().min(1).max(120)).min(1).max(30),
  requestedLevel: z.enum(LEVELS),
  // Long enough to be a sentence. A one-word justification is not one, and a
  // super admin approving on "pls" has been given nothing to weigh.
  justification: z.string().min(20).max(2000),
}).strict();

const approvalShape = z.object({
  roles: z.array(z.string().refine(isStaffRole)).min(1).max(6),
  level: z.enum(LEVELS),
  permitTypes: z.array(z.string().min(1).max(120)).min(1).max(30),
  // The evaluation stages an evaluator decides (migration 057). Optional:
  // most positions decide none.
  stages: z.array(z.string().min(1).max(40)).max(10).optional(),
}).strict();

const rejectionShape = z.object({
  reason: z.string().min(3).max(1000),
}).strict();

// The acting account's REAL roles for the audit entry (`actingAs`, shared
// with the staff directory). This used to write 'super-admin' for every
// caller, which was false for every administrator who changed an officer's
// forms or level — and an audit trail is only worth what it says truthfully.

function refuse(refusal: Refusal): never {
  if (refusal.reason === 'not-pending') throw ProblemException.notFound(refusal.detail);
  if (refusal.reason === 'not-permitted') {
    throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, refusal.detail);
  }
  throw new ProblemException(
    ProblemType.conflict, 'Cannot approve this request', HttpStatus.CONFLICT, refusal.detail);
}

/**
 * Asking to become staff.
 *
 * The only unauthenticated write in the admin surface, and it cannot create an
 * account. `/auth/register` still mints an applicant with no roles; this
 * records that somebody asked, and a super admin decides. Both properties are
 * asserted rather than assumed — see test/staff-access-control.e2e-spec.ts.
 */
@Controller('auth')
export class AccessRequestController {
  constructor(private readonly requests: AccessRequestService) {}

  @Public()
  @Post('access-request')
  @HttpCode(HttpStatus.ACCEPTED)
  async raise(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<void> {
    const input = parse(requestShape, body);
    const named = resolveStaffName(input);
    if ('problem' in named) throw ProblemException.validation([named.problem]);
    if (named.name === undefined) {
      throw ProblemException.validation([{ pointer: '/fullName', message: 'Enter the full name.' }]);
    }

    // 202 on every path from here. A malformed body IS reported — that is the
    // caller's own input — but whether the address is known, already has an
    // open request, or is rate-limited is not, because an endpoint that answers
    // differently tells anyone who asks which addresses belong to LGU staff.
    // Same rule as /auth/register, for the same reason.
    await this.requests.raise({
      fullName: named.name,
      email: input.email,
      mobile: input.mobile,
      officePosition: input.officePosition,
      permitTypes: input.permitTypes,
      requestedLevel: input.requestedLevel,
      justification: input.justification,
    }, request.ip);
  }
}

/**
 * Working the queue. `staff:administer` throughout.
 *
 * A role that could grant itself authority is not access control, so every
 * route here requires the administration scope — including the read, because
 * the queue holds names, mobile numbers and written justifications from people
 * who may never become staff.
 */
@Controller('staff/access-requests')
export class StaffAccessRequestsController {
  constructor(
    private readonly requests: AccessRequestService,
    private readonly directory: StaffDirectoryService,
  ) {}

  @Get()
  @RequireScopes('staff:administer')
  async pending(@Query() query: unknown): Promise<Record<string, unknown>> {
    const filters = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        // Cursor, not offset: the queue changes while it is being worked, and
        // an offset silently skips a request when one ahead of it is decided.
        afterRaisedAt: z.string().datetime().optional(),
        afterId: z.string().uuid().optional(),
      }).strict(),
      query ?? {},
    );

    const after = filters.afterRaisedAt !== undefined && filters.afterId !== undefined
      ? { raisedAt: new Date(filters.afterRaisedAt), id: filters.afterId }
      : undefined;
    const data = await this.requests.pending(filters.limit ?? 25, after);
    const last = data[data.length - 1];

    return {
      data,
      // Absent when the page is not full: there is nothing after it.
      ...(last === undefined || data.length < (filters.limit ?? 25) ? {} : {
        next: { afterRaisedAt: last.raisedAt.toISOString(), afterId: last.id },
      }),
    };
  }

  @Post(':id/approve')
  @RequireScopes('staff:administer')
  async approve(
    @Param('id') id: string, @Req() request: AuthenticatedRequest, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const input = parse(approvalShape, body);
    const result = await this.requests.approve(id, {
      roles: input.roles,
      level: input.level,
      permitTypes: input.permitTypes,
      ...(input.stages === undefined ? {} : { stages: input.stages }),
    }, await actingAs(request, this.directory));

    if (!result.ok) refuse(result);
    return {
      accountId: result.value.accountId,
      nextStep: 'The officer must set a password through the account-recovery flow '
        + 'before they can sign in.',
    };
  }

  @Post(':id/reject')
  @RequireScopes('staff:administer')
  @HttpCode(HttpStatus.NO_CONTENT)
  async reject(
    @Param('id') id: string, @Req() request: AuthenticatedRequest, @Body() body: unknown,
  ): Promise<void> {
    const input = parse(rejectionShape, body);
    const result = await this.requests.reject(id, input.reason, await actingAs(request, this.directory));

    // The reason is recorded and is NOT sent to the requester. A rejection that
    // explained itself would disclose which addresses are known, which roles
    // exist, and what this LGU considers a good enough justification.
    if (!result.ok) refuse(result);
  }
}

const levelShape = z.object({ level: z.enum(LEVELS) }).strict();
const formsShape = z.object({
  permitTypes: z.array(z.string().min(1).max(120)).min(1).max(30),
}).strict();
const stagesShape = z.object({
  stages: z.array(z.string().min(1).max(40)).max(10),
}).strict();
const teamRoleShape = z.object({ teamRole: z.enum(['lead', 'member']) }).strict();

/**
 * A refused access change: 403 when the caller may not touch this account (a
 * super admin's, changed by an administrator — see super-admin-guard.ts), 409
 * when the change itself cannot be made (no forms, an unknown stage).
 */
function accessRefused(title: string, refusal: { reason: string; detail: string }): never {
  if (refusal.reason === 'not-permitted') {
    throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, refusal.detail);
  }
  throw new ProblemException(ProblemType.conflict, title, HttpStatus.CONFLICT, refusal.detail);
}

/**
 * Changing what an officer may work on, after they have an account.
 *
 * `staff:administer` on every route. A role that can grant itself authority is
 * not access control, and these are the two routes that grant it.
 */
@Controller('staff/users')
export class StaffAccessController {
  constructor(
    private readonly access: StaffAccessService,
    private readonly directory: StaffDirectoryService,
  ) {}

  @Get(':userId/access')
  @RequireScopes('staff:administer')
  async read(@Param('userId') userId: string): Promise<Record<string, unknown>> {
    // Both readings. `assigned` is what was granted and explains why an officer
    // had access; `live` is what it reaches today, once retired permit types
    // are excluded. Returning only one would either hide a grant or overstate
    // what it can do.
    const assigned = await this.access.accessFor(userId);
    const live = await this.access.liveAccessFor(userId);
    return {
      level: assigned.level,
      permitTypes: assigned.permitTypes,
      livePermitTypes: live.permitTypes,
      evaluationStages: await this.access.stagesFor(userId),
      teamRole: await this.access.teamRoleFor(userId),
    };
  }

  /** Team lead or team member (migration 062). */
  @Put(':userId/access/team-role')
  @RequireScopes('staff:administer')
  async setTeamRole(
    @Param('userId') userId: string, @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ teamRole: string }> {
    const input = parse(teamRoleShape, body);
    const result = await this.access.setTeamRole(userId, input.teamRole, await actingAs(request, this.directory));
    if (!result.ok) accessRefused('Cannot change the team role', result);
    return { teamRole: input.teamRole };
  }

  /**
   * The evaluation stages an officer may decide (migration 057). A whole
   * list, replacing the old one — an empty list takes every stage away.
   */
  @Put(':userId/access/stages')
  @RequireScopes('staff:administer')
  async setStages(
    @Param('userId') userId: string, @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ evaluationStages: readonly string[] }> {
    const input = parse(stagesShape, body);
    const result = await this.access.setStages(userId, input.stages, await actingAs(request, this.directory));
    if (!result.ok) accessRefused('Cannot change these stages', result);
    return { evaluationStages: await this.access.stagesFor(userId) };
  }

  @Put(':userId/access/level')
  @RequireScopes('staff:administer')
  async setLevel(
    @Param('userId') userId: string, @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ level: string }> {
    const input = parse(levelShape, body);
    const result = await this.access.setLevel(userId, input.level, await actingAs(request, this.directory));
    if (!result.ok) accessRefused('Cannot change this level', result);
    return { level: input.level };
  }

  @Put(':userId/access/forms')
  @RequireScopes('staff:administer')
  async setForms(
    @Param('userId') userId: string, @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ permitTypes: string[] }> {
    const input = parse(formsShape, body);
    const result = await this.access.setForms(userId, input.permitTypes, await actingAs(request, this.directory));
    if (!result.ok) accessRefused('Cannot change these forms', result);
    return { permitTypes: input.permitTypes };
  }
}
