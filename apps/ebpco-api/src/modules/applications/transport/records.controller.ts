import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req } from '@nestjs/common';
import { cleanIdentifier } from '../../../common/standards/identifier';
import { isRealDay } from '../../../common/standards/manila-date';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../../common/problem/problem';
import { RequireScopes } from '../../identity/transport/guards/public.decorator';
import type { AuthenticatedRequest } from '../../identity/transport/guards/authentication.guard';
import { Caller } from '../domain/application';
import { BusinessRow, PermitRow } from '../domain/record-rows';
import {
  CHECK_BATCH_LIMIT, IMPORT_BATCH_LIMIT, RecordImportRefusal, RecordImportService,
} from '../application/record-import.service';
import { RecordHolderRefusal, RecordHolderService } from '../application/record-holder.service';

/**
 * Records before eBPCO (migration 069), over HTTP.
 *
 * Staff: `/staff/imports*` reads and imports a register; `/staff/records*`
 * links what was imported to the people it belongs to. Importing and linking
 * change whose record is whose, so they are for the Records Officer
 * (`applications:write`), the Administrator (`staff:administer`) and the Super
 * Admin; every officer may look.
 *
 * Citizen: `/me/earlier-permits` and `/me/record-claims`.
 */

/** A cell as a spreadsheet gives it: text, a number, or nothing. */
const cell = z.union([z.string().max(600), z.number(), z.null()]).optional()
  .transform((value) => (value === undefined || value === null ? null : String(value)));
const required = z.union([z.string().max(600), z.number()]).transform(String);

const permitRowShape = z.object({
  rowNumber: z.number().int().min(1).max(1_000_000),
  permitType: required, permitNumber: required, dateIssued: required,
  surname: required, givenName: required, middleName: cell, suffix: cell, barangay: required,
  businessName: cell, businessRegNo: cell, location: cell, scopeOfWork: cell, validUntil: cell,
  orNumber: cell, amountPaid: cell, issuedBy: cell, birthDate: cell, mobile: cell, email: cell,
  lotTct: cell, relatedPermitNo: cell, registerRef: cell, remarks: cell,
}).strict();

const businessRowShape = z.object({
  rowNumber: z.number().int().min(1).max(1_000_000),
  businessName: required, registrationNumber: required, dateRegistered: required,
  ownerSurname: required, ownerGivenName: required, ownerMiddleName: cell, suffix: cell, barangay: required,
  street: cell, category: cell, birthDate: cell, mobile: cell, email: cell, status: cell,
  registerRef: cell, remarks: cell,
}).strict();

const kindShape = z.enum(['permits', 'businesses']);

const checkShape = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('permits'), rows: z.array(permitRowShape).min(1).max(CHECK_BATCH_LIMIT) }).strict(),
  z.object({ kind: z.literal('businesses'), rows: z.array(businessRowShape).min(1).max(CHECK_BATCH_LIMIT) }).strict(),
]);

const startShape = z.object({
  kind: kindShape,
  fileName: z.string().trim().min(1).max(200),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  columns: z.record(z.string().max(80), z.unknown()).default({}),
  rowCount: z.number().int().min(1).max(1_000_000),
}).strict();

const rowsShape = z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(IMPORT_BATCH_LIMIT) }).strict();
const reasonShape = z.object({ reason: z.string().trim().min(5).max(500) }).strict();
const listShape = z.object({ kind: kindShape.optional() }).strict();

// The citizen by applicant id (a suggestion) or by account id (found in the Citizens list).
const linkShape = z.object({
  applicantId: z.string().uuid().optional(),
  accountId: z.string().uuid().optional(),
  applicationIds: z.array(z.string().uuid()).max(500).optional(),
  businessIds: z.array(z.string().uuid()).max(500).optional(),
}).strict().refine((value) => (value.applicantId === undefined) !== (value.accountId === undefined), {
  message: 'name the citizen by applicantId or by accountId, not both',
});
const unlinkShape = z.object({
  reason: z.string().trim().min(5).max(500),
  applicationIds: z.array(z.string().uuid()).max(500).optional(),
  businessIds: z.array(z.string().uuid()).max(500).optional(),
}).strict();
const dismissShape = z.object({ applicantId: z.string().uuid() }).strict();

const claimsQueryShape = z.object({ status: z.enum(['pending', 'confirmed', 'rejected', 'all']).optional() }).strict();
const confirmShape = z.object({ note: z.string().trim().max(500).nullable().optional() }).strict();
const declineShape = z.object({ note: z.string().trim().min(5).max(500) }).strict();

/** A box left empty is null, not "" (ED-32). */
const emptyIsNull = (value: unknown): unknown => (typeof value === 'string' && value.trim() === '' ? null : value);

const claimShape = z.object({
  // Typed numbers trimmed and spaces collapsed (ED-32); compared by key (ED-29).
  permitNumber: z.string().trim().min(2).max(40).transform((value) => cleanIdentifier(value) ?? value),
  // A real day (migration 080 made the column a DATE): "2001-02-30" is refused, not stored.
  dateIssued: z.preprocess(emptyIsNull, z.string().refine(isRealDay, 'write the date as YYYY-MM-DD').nullable().optional()),
  orNumber: z.preprocess(emptyIsNull, z.string().trim().max(40).nullable().optional())
    .transform((value) => (value === undefined || value === null ? value : cleanIdentifier(value))),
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

function staffOf(request: AuthenticatedRequest): Caller {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  if (claims.kind !== 'staff') {
    throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, 'This route serves LGU staff.');
  }
  return { accountId: claims.sub, kind: claims.kind, scopes: claims.scopes };
}

/** An officer who may import and link: Records Officer, Administrator, Super Admin. */
function keeperOf(request: AuthenticatedRequest): Caller {
  const caller = staffOf(request);
  if (!caller.scopes.includes('applications:write') && !caller.scopes.includes('staff:administer')) {
    throw new ProblemException(
      ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
      'Importing and linking records is for Records Officers and Administrators.',
    );
  }
  return caller;
}

function citizenOf(request: AuthenticatedRequest): string {
  const claims = request.caller;
  if (claims === undefined) {
    throw new ProblemException(ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED);
  }
  if (claims.kind !== 'applicant') {
    throw new ProblemException(ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN, 'This route serves citizens.');
  }
  return claims.sub;
}

function refuse(refusal: RecordImportRefusal | RecordHolderRefusal): never {
  if (refusal.reason === 'not-found') throw ProblemException.notFound(refusal.detail);
  if (refusal.reason === 'invalid') throw ProblemException.validation([{ pointer: '/', message: refusal.detail }]);
  if (refusal.reason === 'too-many') {
    throw new ProblemException(ProblemType.tooManyRequests, 'Too many requests', HttpStatus.TOO_MANY_REQUESTS, refusal.detail);
  }
  if (refusal.reason === 'not-a-citizen' || refusal.reason === 'no-record' || refusal.reason === 'wrong-kind') {
    throw new ProblemException(ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY, refusal.detail);
  }
  throw new ProblemException(ProblemType.conflict, 'The resource is not in a state that permits this', HttpStatus.CONFLICT, refusal.detail);
}

@Controller('staff')
export class StaffRecordsController {
  constructor(
    private readonly imports: RecordImportService,
    private readonly holders: RecordHolderService,
  ) {}

  // ── Imports ────────────────────────────────────────────────────────────────

  @Post('imports/check')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async check(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    keeperOf(request);
    const input = parse(checkShape, body);
    const rows = input.kind === 'permits'
      ? await this.imports.check('permits', input.rows as PermitRow[])
      : await this.imports.check('businesses', input.rows as BusinessRow[]);
    return { rows };
  }

  @Post('imports')
  @RequireScopes('applications:read')
  async start(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const input = parse(startShape, body);
    return this.imports.start({
      officer, kind: input.kind, fileName: input.fileName, fileSha256: input.fileSha256 ?? null,
      columns: input.columns ?? {}, rowCount: input.rowCount,
    });
  }

  @Post('imports/:importId/rows')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async rows(
    @Req() request: AuthenticatedRequest, @Param('importId') importId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const id = parse(z.string().uuid(), importId);
    const summary = await this.imports.summary(id);
    if (summary === null) throw ProblemException.notFound('No such import.');
    const raw = parse(rowsShape, body).rows;
    const rows = summary.kind === 'permits'
      ? parse(z.array(permitRowShape), raw) as PermitRow[]
      : parse(z.array(businessRowShape), raw) as BusinessRow[];
    const outcome = await this.imports.importRows({ importId: id, officer, rows });
    if (!outcome.ok) refuse(outcome);
    return { rows: outcome.answers };
  }

  @Post('imports/:importId/finish')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async finish(@Req() request: AuthenticatedRequest, @Param('importId') importId: string): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const outcome = await this.imports.finish({ importId: parse(z.string().uuid(), importId), officer });
    if (!outcome.ok) refuse(outcome);
    return { import: outcome.import };
  }

  @Get('imports')
  @RequireScopes('applications:read')
  async list(@Req() request: AuthenticatedRequest, @Query() query: unknown): Promise<Record<string, unknown>> {
    staffOf(request);
    const { kind } = parse(listShape, query);
    return { items: await this.imports.list(kind) };
  }

  @Get('imports/:importId')
  @RequireScopes('applications:read')
  async detail(@Req() request: AuthenticatedRequest, @Param('importId') importId: string): Promise<Record<string, unknown>> {
    staffOf(request);
    const id = parse(z.string().uuid(), importId);
    const summary = await this.imports.summary(id);
    if (summary === null) throw ProblemException.notFound('No such import.');
    return { import: summary, heldBack: await this.imports.heldBackRows(id) };
  }

  @Post('imports/:importId/undo')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async undo(
    @Req() request: AuthenticatedRequest, @Param('importId') importId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const { reason } = parse(reasonShape, body);
    const outcome = await this.imports.undo({ importId: parse(z.string().uuid(), importId), officer, reason });
    if (!outcome.ok) refuse(outcome);
    return { import: outcome.import };
  }

  // ── Matching ───────────────────────────────────────────────────────────────

  @Get('records/summary')
  @RequireScopes('applications:read')
  async summary(@Req() request: AuthenticatedRequest): Promise<Record<string, unknown>> {
    staffOf(request);
    return this.holders.summary();
  }

  /** A citizen's records before eBPCO: linked, suggested, claimed. By ACCOUNT id, as the Citizens module addresses them. */
  @Get('records/citizens/:accountId')
  @RequireScopes('applications:read')
  async forCitizen(@Req() request: AuthenticatedRequest, @Param('accountId') accountId: string): Promise<Record<string, unknown>> {
    staffOf(request);
    const applicant = await this.holders.applicantOfAccount(parse(z.string().uuid(), accountId));
    const records = applicant === null ? null : await this.holders.forCitizen(applicant);
    if (records === null) throw ProblemException.notFound('No such citizen.');
    return { applicantId: applicant, ...records };
  }

  @Get('records/holders/:holderId')
  @RequireScopes('applications:read')
  async holder(@Req() request: AuthenticatedRequest, @Param('holderId') holderId: string): Promise<Record<string, unknown>> {
    staffOf(request);
    const found = await this.holders.candidatesFor(parse(z.string().uuid(), holderId));
    if (found === null) throw ProblemException.notFound('No such record holder.');
    return found;
  }

  @Post('records/holders/:holderId/link')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async link(
    @Req() request: AuthenticatedRequest, @Param('holderId') holderId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const { accountId, applicantId, ...records } = parse(linkShape, body);
    const citizen = applicantId ?? await this.holders.applicantOfAccount(accountId!);
    if (citizen === null) {
      throw new ProblemException(ProblemType.unprocessable, 'A precondition is unmet', HttpStatus.UNPROCESSABLE_ENTITY,
        'Records can only be linked to a citizen’s own account.');
    }
    const outcome = await this.holders.link({
      officer, holderId: parse(z.string().uuid(), holderId), applicantId: citizen, ...records,
    });
    if (!outcome.ok) refuse(outcome);
    return { permits: outcome.permits, businesses: outcome.businesses };
  }

  @Post('records/holders/:holderId/unlink')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async unlink(
    @Req() request: AuthenticatedRequest, @Param('holderId') holderId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const input = parse(unlinkShape, body);
    const outcome = await this.holders.unlink({ officer, holderId: parse(z.string().uuid(), holderId), ...input });
    if (!outcome.ok) refuse(outcome);
    return { permits: outcome.permits, businesses: outcome.businesses };
  }

  @Post('records/holders/:holderId/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('applications:read')
  async dismiss(
    @Req() request: AuthenticatedRequest, @Param('holderId') holderId: string, @Body() body: unknown,
  ): Promise<void> {
    const officer = keeperOf(request);
    const { applicantId } = parse(dismissShape, body);
    const outcome = await this.holders.dismiss({ officer, holderId: parse(z.string().uuid(), holderId), applicantId });
    if (!outcome.ok) refuse(outcome);
  }

  // ── Claims ─────────────────────────────────────────────────────────────────

  @Get('record-claims')
  @RequireScopes('applications:read')
  async claims(@Req() request: AuthenticatedRequest, @Query() query: unknown): Promise<Record<string, unknown>> {
    staffOf(request);
    const { status } = parse(claimsQueryShape, query);
    return { items: await this.holders.claims(status ?? 'pending') };
  }

  @Post('record-claims/:claimId/confirm')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async confirm(
    @Req() request: AuthenticatedRequest, @Param('claimId') claimId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const { note } = parse(confirmShape, body ?? {});
    const outcome = await this.holders.confirmClaim({ officer, claimId: parse(z.string().uuid(), claimId), note: note ?? null });
    if (!outcome.ok) refuse(outcome);
    return { claim: outcome.claim };
  }

  @Post('record-claims/:claimId/decline')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('applications:read')
  async decline(
    @Req() request: AuthenticatedRequest, @Param('claimId') claimId: string, @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const officer = keeperOf(request);
    const { note } = parse(declineShape, body);
    const outcome = await this.holders.rejectClaim({ officer, claimId: parse(z.string().uuid(), claimId), note });
    if (!outcome.ok) refuse(outcome);
    return { claim: outcome.claim };
  }
}

@Controller('me')
export class CitizenRecordsController {
  constructor(private readonly holders: RecordHolderService) {}

  /** The permits the LGU issued this citizen before eBPCO, once an officer has matched them. */
  @Get('earlier-permits')
  @RequireScopes('applications:read')
  async earlierPermits(@Req() request: AuthenticatedRequest): Promise<Record<string, unknown>> {
    return { data: await this.holders.earlierPermits(citizenOf(request)) };
  }

  @Get('record-claims')
  @RequireScopes('applications:read')
  async claims(@Req() request: AuthenticatedRequest): Promise<Record<string, unknown>> {
    return { data: await this.holders.claimsOf(citizenOf(request)) };
  }

  /** "This permit from before eBPCO is mine": decided by an officer. */
  @Post('record-claims')
  @RequireScopes('applications:write')
  async claim(@Req() request: AuthenticatedRequest, @Body() body: unknown): Promise<Record<string, unknown>> {
    const accountId = citizenOf(request);
    const input = parse(claimShape, body);
    const outcome = await this.holders.claim({
      accountId, permitNumber: input.permitNumber, dateIssued: input.dateIssued ?? null, orNumber: input.orNumber ?? null,
    });
    if (!outcome.ok) refuse(outcome);
    return { claim: outcome.claim };
  }
}
