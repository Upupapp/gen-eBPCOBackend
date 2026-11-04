import { Body, Controller, Get, Param, Put, Query, Req } from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { RequireScopes } from '../../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { Caller } from '../domain/application';
import { RequirementsService } from '../application/requirements.service';

/**
 * The checklist a permit type asks for.
 *
 * Two routes over one list, because two populations need it for opposite
 * reasons: an applicant needs to know what to bring BEFORE they file, and an
 * administrator needs to change it. A checklist only the LGU can read is a
 * checklist an applicant discovers by being turned away at a counter.
 */

const documentShape = z.object({
  code: z.string().min(1).max(60),
  label: z.string().min(1).max(200),
  description: z.string().max(1000).default(''),
  required: z.boolean(),
  // The evaluation stage that checks it (migration 060). Omitted: Initial.
  stage: z.enum(['Initial', 'Zoning', 'Fire Safety', 'OBO']).optional(),
  // Asked only of a residential or a business application (migration 068). Omitted: of every one.
  applicantKind: z.enum(['residential', 'business']).nullable().optional(),
  // Paper copies the office wants (migration 071); 0 is online only. Omitted: an existing row keeps its own.
  hardCopies: z.number().int().min(0).max(20).optional(),
  // Where or why they go. Blank is none; omitted keeps the row's own.
  hardCopyNote: z.string().max(200).nullable().optional()
    .transform((value) => (typeof value === 'string' && value.trim() === '' ? null : value)),
}).strict();

/** Who may apply for a permit type (migration 068). */
const applicantKindsShape = z.object({
  applicantKinds: z.array(z.enum(['residential', 'business'])).min(1).max(2),
}).strict();

const replaceShape = z.object({
  documents: z.array(documentShape).max(60),
}).strict();

/**
 * Which action's checklist. Optional everywhere: every permit type but
 * Building Permit has never distinguished by action, and omitting this
 * still returns their (action-independent) checklist unchanged — see
 * `RequirementsService.forPermitType`'s own doc comment for what omitting
 * it means for Building Permit itself.
 */
const applicationActionShape = z.enum(['New', 'Renewal', 'Amendment']).optional();

function parseApplicationAction(value: unknown): 'New' | 'Renewal' | 'Amendment' | undefined {
  const result = applicationActionShape.safeParse(value === '' ? undefined : value);
  if (!result.success) {
    throw ProblemException.validation([{
      pointer: '/applicationAction',
      message: 'Must be "New", "Renewal", or "Amendment" if given.',
    }]);
  }
  return result.data;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw ProblemException.validation(
      result.error.issues.map((issue) => ({
        pointer: `/${issue.path.join('/')}`, message: issue.message,
      })),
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

@Controller()
export class RequirementsController {
  constructor(private readonly requirements: RequirementsService) {}

  /**
   * The applicant's copy. `applications:read`, which every applicant holds —
   * not public, because it is the LGU's operational reference data and nothing
   * about it needs to be readable by someone with no account.
   */
  @Get('requirements/:permitType')
  @RequireScopes('applications:read')
  async forApplicant(
    @Param('permitType') permitType: string,
    @Query('applicationAction') applicationActionParam?: string,
    @Query('applyingAs') applyingAsParam?: string,
  ): Promise<Record<string, unknown>> {
    const applicationAction = parseApplicationAction(applicationActionParam);
    // Migration 068: the rows for this kind of applicant as well, when the
    // caller says which (the business signatory's authority, for a business).
    const applyingAs = applyingAsParam === 'residential' || applyingAsParam === 'business' ? applyingAsParam : undefined;
    return {
      permitType, applicationAction: applicationAction ?? null, applyingAs: applyingAs ?? null,
      // Who may apply -- 'residential', 'business', or both.
      applicantKinds: await this.requirements.applicantKinds(permitType),
      documents: await this.requirements.forPermitType(permitType, applicationAction, undefined, applyingAs),
    };
  }

  /**
   * Every permit type filed today and who may apply for it (migration 068), so
   * a catalog can say "Business only" before anyone opens a form.
   */
  @Get('permit-types')
  @RequireScopes('applications:read')
  async permitTypes(): Promise<Record<string, unknown>> {
    return { items: await this.requirements.permitTypes() };
  }

  @Get('staff/config/requirements/:permitType')
  @RequireScopes('applications:read')
  async forStaff(
    @Param('permitType') permitType: string,
    @Query('applicationAction') applicationActionParam?: string,
  ): Promise<Record<string, unknown>> {
    const applicationAction = parseApplicationAction(applicationActionParam);
    return {
      permitType, applicationAction: applicationAction ?? null,
      applicantKinds: await this.requirements.applicantKinds(permitType),
      // Every row, each with the kind of applicant it is asked of, for the editor.
      documents: await this.requirements.forPermitType(permitType, applicationAction, undefined, 'all'),
    };
  }

  /**
   * Who may apply for a permit type (migration 068). By law every type is open
   * to both; an LGU whose own ordinance restricts one sets it here.
   */
  @Put('staff/config/permit-types/:permitType/applicant-kinds')
  @RequireScopes('staff:administer')
  async setApplicantKinds(
    @Param('permitType') permitType: string,
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const parsed = applicantKindsShape.safeParse(body);
    if (!parsed.success) {
      throw ProblemException.validation(parsed.error.issues.map((issue) => ({
        pointer: `/${issue.path.join('/')}`, message: issue.message,
      })));
    }
    const result = await this.requirements.setApplicantKinds({
      permitType, applicantKinds: parsed.data.applicantKinds, officer: callerOf(request),
    });
    if (!result.ok) {
      if (result.reason === 'unknown-permit-type') throw ProblemException.notFound(result.detail);
      throw ProblemException.validation([{ pointer: '/applicantKinds', message: result.detail }]);
    }
    return { permitType, applicantKinds: 'applicantKinds' in result ? result.applicantKinds : [] };
  }

  /**
   * Replaces the whole checklist. `staff:administer`, not `applications:write`:
   * deciding what every future applicant must bring is a different job from
   * handling one application, and the officers who do the second should not be
   * able to change the rules of the first.
   */
  @Put('staff/config/requirements/:permitType')
  @RequireScopes('staff:administer')
  async replace(
    @Req() request: AuthenticatedRequest,
    @Param('permitType') permitType: string,
    @Body() body: unknown,
    @Query('applicationAction') applicationActionParam?: string,
  ): Promise<Record<string, unknown>> {
    const input = parse(replaceShape, body);
    const applicationAction = parseApplicationAction(applicationActionParam);
    const result = await this.requirements.replace({
      permitType,
      // Spread rather than `applicationAction: applicationAction` — under
      // `exactOptionalPropertyTypes`, an optional property may be ABSENT or
      // hold a value, never explicitly `undefined`; omitted here is not the
      // same as an omitted query param.
      ...(applicationAction === undefined ? {} : { applicationAction }),
      officer: callerOf(request),
      // `.default('')` leaves the type optional under exactOptionalPropertyTypes
      // even though a value is always produced, so the absent case is closed
      // here rather than widened in the domain.
      documents: input.documents.map((document) => ({ ...document, description: document.description ?? '' })),
    });
    if (!result.ok) {
      if (result.reason === 'unknown-permit-type') throw ProblemException.notFound(result.detail);
      throw new ProblemException(
        ProblemType.unprocessable, 'The checklist could not be saved',
        HttpStatus.UNPROCESSABLE_ENTITY, result.detail,
      );
    }
    return { permitType, applicationAction: applicationAction ?? null, documents: result.documents };
  }
}
