import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { ProblemException, ProblemType } from '../../../../common/problem/problem';
import { AccessTokenClaims } from '../../domain/tokens';
import { currentTenant } from '../../../tenancy/tenant-context';
import { TokenService } from '../../application/token.service';
import { AccountStatusReader } from '../../application/account-status';
import { IS_PUBLIC, REQUIRED_SCOPES } from './public.decorator';
import { RefusalRecorder } from '../../application/refusal-recorder';

/** The authenticated caller, attached to the request for handlers to read. */
export interface AuthenticatedRequest extends FastifyRequest {
  caller?: AccessTokenClaims;
}

/**
 * Deny by default.
 *
 * Registered globally, so a new controller is protected the moment it exists
 * and opting out is a visible `@Public()` in the diff. The inverse — a guard
 * applied per route — means the failure mode of forgetting is an open endpoint,
 * and that failure is silent.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly tokens: TokenService,
    private readonly reflector: Reflector,
    private readonly accounts: AccountStatusReader,
    /**
     * Absent in the unit specs that construct this guard directly. Absence
     * means a refusal is not RECORDED; it never means a refusal is allowed.
     */
    private readonly security?: RefusalRecorder,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const presented = bearerFrom(request.headers.authorization);

    if (presented === null) {
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
      );
    }

    let claims: AccessTokenClaims;
    try {
      claims = await this.tokens.verifyAccessToken(presented);
    } catch {
      // One answer for expired, forged, malformed and unknown. Telling a caller
      // which would help them work out what they hold.
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
      );
    }

    // ── Whose token is this, and is it this municipality's? ────────────────
    //
    // The tenant was resolved before this guard ran, from a header the portal
    // derived from its own hostname. That is fine for choosing which branding
    // to paint and which schema to look an account up in -- it is NOT fine as
    // an authorisation decision, because a header is whatever the caller says.
    //
    // So once a token exists, it is the token that decides. A token minted for
    // San Jose presented against Naga's subdomain is refused here, which is the
    // single check standing between "subdomains" and "anyone may read any
    // municipality by editing a request header".
    const tenant = currentTenant();
    if (tenant !== undefined && claims.tid !== tenant.id) {
      // One answer whether the token names a different municipality or names
      // none at all. A tid-less token is one minted before this deployment was
      // split into tenants: access tokens last at most fifteen minutes and the
      // refresh endpoint is public, so the client re-mints silently rather than
      // the user being signed out.
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
        'This sign-in does not belong to this municipality. Sign in again to continue.',
      );
    }

    // A verified signature says the token was issued by us and has not expired.
    // It says nothing about whether the account still exists or is still
    // allowed to act, and both can change inside a token's lifetime.
    const standing = await this.accounts.standingOf(claims.sub, claims.sid);

    if (standing === 'unknown') {
      // The same answer as a forged or expired token, deliberately. Answering
      // differently would turn this into an oracle for whether an account id
      // exists — which is the defect being fixed, not a new place to repeat it.
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
      );
    }

    if (standing === 'session-revoked') {
      // Signing out has to mean something to a token already issued. Revoking
      // the refresh token alone stops NEW access tokens being minted and leaves
      // the current one working for up to fifteen minutes — which on a lost or
      // shared handset is the whole window in which signing out was the thing
      // to do.
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
        'This session has been signed out. Sign in again to continue.',
      );
    }

    if (standing === 'disabled') {
      // Distinguishable, and that is a considered choice rather than a slip.
      // Whoever holds a validly signed token for this account already knows it
      // exists, so saying so discloses nothing — and the alternative sends a
      // legitimately disabled user to support with "it just stopped working".
      throw new ProblemException(
        ProblemType.unauthorized,
        'Authentication is required',
        HttpStatus.UNAUTHORIZED,
        'This account has been disabled. Contact the LGU if you believe that is a mistake.',
      );
    }

    request.caller = claims;

    // ── /staff/* is staff-only, structurally ──────────────────────────────
    //
    // Enforced on the PATH rather than per controller, because the failure this
    // prevents is somebody forgetting. Scopes alone cannot carry it: an
    // applicant token holds `applications:read`, `documents:read` and
    // `payments:read` — the same scopes most staff read routes require — so a
    // staff route gated only by scope is reachable by every applicant.
    //
    // The existing staff routes survived that only because each service happens
    // to re-check: `visibleStatusesFor` returns nothing for a non-staff caller.
    // A new staff route written without that check leaks on its first request,
    // which is precisely what happened when `/staff/businesses` was added — it
    // answered an applicant with every business in the LGU, owners' addresses
    // and mobile numbers included.
    //
    // A per-controller decorator would have the same hole one controller later.
    // The prefix is already the convention the route table and the contract are
    // written against, so this makes the convention load-bearing instead of
    // documentary.
    //
    // Read from `request.routeOptions.url` -- the registered route PATTERN
    // Fastify actually matched -- rather than `request.url`, which is the raw
    // request line exactly as the caller sent it. find-my-way decodes
    // unreserved percent-escapes before matching a route, so a request for
    // `/%73taff/businesses` is routed to the same staff-only controller as
    // `/staff/businesses` while the RAW url string still does not start with
    // `/staff/`. A guard reading the raw string let that request straight
    // through; the matched route pattern cannot be spelled any other way.
    const path = request.routeOptions.url?.split('?')[0] ?? '';
    if (path.startsWith('/staff/') && claims.kind !== 'staff') {
      // An applicant reaching for a staff route is the clearest probe this
      // guard can see: no ordinary client does it by accident.
      await this.security?.refused(claims, path, 'a non-staff caller on a staff route');
      throw new ProblemException(
        ProblemType.forbidden,
        'Not permitted',
        HttpStatus.FORBIDDEN,
        'This route serves LGU staff.',
      );
    }

    const required = this.reflector.getAllAndOverride<string[]>(REQUIRED_SCOPES, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (required !== undefined && required.length > 0) {
      const held = new Set<string>(claims.scopes);
      const missing = required.filter((scope) => !held.has(scope));
      if (missing.length > 0) {
        // Recorded, at most once per account per window. Unbounded, this write
        // would serialise on the audit chain head and let one valid token
        // starve the appends inside real permit transactions.
        //
        // The missing scope names are NOT included. They describe what the
        // caller lacks, which tells anyone reading the entry -- or anyone who
        // provokes one and can read the stream -- what to go looking for.
        await this.security?.refused(claims, path, 'the account lacks a required permission');

        // 403 and not 404: the caller is authenticated and this is a route, not
        // a record. Object-level checks -- "is this application yours" -- answer
        // 404 instead, and those live in the domain layer where the object is.
        throw new ProblemException(
          ProblemType.forbidden,
          'Not permitted',
          HttpStatus.FORBIDDEN,
          'This account does not hold the permission this action requires.',
        );
      }
    }

    return true;
  }
}

function bearerFrom(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const [scheme, ...rest] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer') return null;
  const token = rest.join(' ').trim();
  return token.length === 0 ? null : token;
}
