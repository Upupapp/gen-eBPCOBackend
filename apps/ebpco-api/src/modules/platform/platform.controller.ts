import {
  Body, CanActivate, Controller, ExecutionContext, Get, HttpStatus, Inject, Injectable,
  Param, Patch, Post, Req, SetMetadata, UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { z } from 'zod';

import { ProblemException, ProblemType } from '../../common/problem/problem';
import { Public } from '../identity/transport/guards/public.decorator';
import { PlatformError, PlatformService, TenantRow } from './platform.service';
import { PlatformClaims, PlatformTokenService, mayWrite } from './platform-tokens';

export const PLATFORM_SERVICE = Symbol('EBPCO_PLATFORM_SERVICE');
export const PLATFORM_TOKENS = Symbol('EBPCO_PLATFORM_TOKENS');

/**
 * The one route inside this controller that cannot require a platform token:
 * the one that issues them.
 *
 * It needs its own marker because `@UseGuards()` with no arguments on a method
 * does NOT clear a controller-level guard — Nest composes them, it does not
 * override. That mistake made `POST /platform/auth/token` answer 401 to
 * everyone, which is to say it made the entire console unusable, and nothing
 * in the type system or the unit suite noticed. It took signing in.
 *
 * `@Public()` could not be reused: the controller itself carries it (to opt out
 * of the global AuthenticationGuard, which verifies a different token family
 * entirely), so a class-or-handler lookup would answer true for every route
 * here and leave them all open.
 */
export const PLATFORM_PUBLIC = 'ebpco:platform-public';
export const PlatformPublic = (): MethodDecorator => SetMetadata(PLATFORM_PUBLIC, true);

interface PlatformRequest {
  headers: Record<string, string | string[] | undefined>;
  platform?: PlatformClaims;
}

/**
 * The only thing standing in front of these routes.
 *
 * ── Read this before touching the decorators below ──────────────────────
 *
 * The controller is marked `@Public()`, which sounds alarming and is load-
 * bearing. `AuthenticationGuard` is global and deny-by-default, and it verifies
 * a token with audience `ebpco` -- a MUNICIPALITY's token. A platform token has
 * audience `ebpco-platform` and would be rejected by it, so these routes have
 * to opt out of that guard and into this one.
 *
 * The consequence is that `@Public()` and `@UseGuards(PlatformGuard)` are a
 * pair: removing the second without the first leaves every one of these
 * endpoints wide open. They are applied at the CONTROLLER level, not per
 * method, so no new handler can be added that quietly misses them.
 */
@Injectable()
export class PlatformGuard implements CanActivate {
  constructor(
    @Inject(PLATFORM_TOKENS) private readonly tokens: PlatformTokenService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Handler only, never the class: the class is marked @Public() for the
    // global guard, and reading that here would open every route.
    if (this.reflector.get<boolean>(PLATFORM_PUBLIC, context.getHandler()) === true) {
      return true;
    }

    const request = context.switchToHttp().getRequest<PlatformRequest>();
    const header = request.headers['authorization'];
    const presented = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : null;

    if (presented === null) {
      throw new ProblemException(
        ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED,
      );
    }

    try {
      request.platform = await this.tokens.verify(presented);
    } catch {
      // A municipality's staff token lands here, because its audience is
      // `ebpco` and this verifier pins `ebpco-platform`. One answer for that,
      // for expired and for forged.
      throw new ProblemException(
        ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED,
      );
    }
    return true;
  }
}

const signIn = z.object({
  email: z.string().min(3).max(320),
  password: z.string().min(1).max(512),
});

const slugShape = z.string().regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/);

const reserve = z.object({
  slug: slugShape,
  psgcCode: z.string().regex(/^[0-9]{9}$/),
  displayName: z.string().min(2).max(160),
  plan: z.string().min(1).max(40).default('standard'),
});

const setStatus = z.object({
  status: z.enum(['active', 'suspended', 'closed']),
  reason: z.string().min(1).max(500),
});

const setTerm = z.object({
  plan: z.string().min(1).max(40),
  termStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  termEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});

function refuse(error: unknown): never {
  if (error instanceof PlatformError) {
    if (error.code === 'not-found') throw ProblemException.notFound(error.message);
    throw new ProblemException(
      ProblemType.forbidden, 'Not permitted',
      error.code === 'conflict' ? HttpStatus.CONFLICT : HttpStatus.UNPROCESSABLE_ENTITY,
      error.message,
    );
  }
  throw error;
}

/**
 * The provider's own console.
 *
 * Not under `/staff/*` on purpose: that prefix is enforced structurally as
 * staff-only, and these are not staff. `/platform/*` is also exempt from tenant
 * resolution, because these routes are ABOUT tenants and cannot be scoped to
 * one -- the list reads the registry in `public`, and reserving a tenant runs
 * before its schema exists.
 */
@Public()
@UseGuards(PlatformGuard)
@Controller('platform')
export class PlatformController {
  constructor(
    @Inject(PLATFORM_SERVICE) private readonly platform: PlatformService,
    @Inject(PLATFORM_TOKENS) private readonly tokens: PlatformTokenService,
  ) {}

  /** Sign-in: the one route here that cannot require a platform token. */
  @PlatformPublic()
  @Post('auth/token')
  async signIn(@Body() body: unknown): Promise<{ token: string; expiresIn: number; role: string }> {
    const parsed = signIn.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED,
      );
    }

    const claims = await this.platform.signIn(parsed.data.email, parsed.data.password);
    if (claims === null) {
      // One answer for an unknown account, a wrong password and a disabled one.
      // Answering differently would turn this into a directory of the
      // provider's own staff.
      throw new ProblemException(
        ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED,
        'Those sign-in details were not recognised.',
      );
    }

    const issued = await this.tokens.issue(claims);
    return { ...issued, role: claims.role };
  }

  @Get('tenants')
  tenants(): Promise<TenantRow[]> {
    return this.platform.tenants();
  }

  @Post('tenants')
  async reserve(@Body() body: unknown, @Req() request: PlatformRequest): Promise<TenantRow> {
    const actor = this.writer(request);
    const parsed = reserve.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException(
        ProblemType.unprocessable, 'That could not be saved', HttpStatus.UNPROCESSABLE_ENTITY,
        'Check the municipality name, slug and PSGC code.',
      );
    }
    try {
      return await this.platform.reserve(
        actor, parsed.data.slug, parsed.data.psgcCode, parsed.data.displayName, parsed.data.plan,
      );
    } catch (error) { return refuse(error); }
  }

  @Patch('tenants/:slug/status')
  async status(
    @Param('slug') slug: string, @Body() body: unknown, @Req() request: PlatformRequest,
  ): Promise<TenantRow> {
    const actor = this.writer(request);
    const parsed = setStatus.safeParse(body);
    if (!parsed.success || !slugShape.safeParse(slug).success) {
      throw new ProblemException(
        ProblemType.unprocessable, 'That could not be saved', HttpStatus.UNPROCESSABLE_ENTITY,
        'A status of active, suspended or closed is required, with a reason.',
      );
    }
    try {
      return await this.platform.setStatus(actor, slug, parsed.data.status, parsed.data.reason);
    } catch (error) { return refuse(error); }
  }

  @Patch('tenants/:slug/term')
  async term(
    @Param('slug') slug: string, @Body() body: unknown, @Req() request: PlatformRequest,
  ): Promise<TenantRow> {
    const actor = this.writer(request);
    const parsed = setTerm.safeParse(body);
    if (!parsed.success || !slugShape.safeParse(slug).success) {
      throw new ProblemException(
        ProblemType.unprocessable, 'That could not be saved', HttpStatus.UNPROCESSABLE_ENTITY,
        'Dates must be YYYY-MM-DD, or null.',
      );
    }
    try {
      return await this.platform.setTerm(
        actor, slug, parsed.data.plan, parsed.data.termStart, parsed.data.termEnd,
      );
    } catch (error) { return refuse(error); }
  }

  /**
   * Support may look; only an owner may change anything.
   *
   * Checked here rather than in the service so the service stays a description
   * of what is possible and the transport stays the description of who may ask.
   */
  private writer(request: PlatformRequest): PlatformClaims {
    const actor = request.platform;
    if (actor === undefined) {
      throw new ProblemException(
        ProblemType.unauthorized, 'Authentication is required', HttpStatus.UNAUTHORIZED,
      );
    }
    if (!mayWrite(actor.role)) {
      throw new ProblemException(
        ProblemType.forbidden, 'Not permitted', HttpStatus.FORBIDDEN,
        'Platform support can view tenants but not change them.',
      );
    }
    return actor;
  }
}
