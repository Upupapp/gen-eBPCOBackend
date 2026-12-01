import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { InMemorySessionRepository } from '../../infrastructure/in-memory-session.repository';
import { TokenService } from '../../application/token.service';
import type { AccountStatusReader } from '../../application/account-status';
import { AuthenticationGuard } from './authentication.guard';
import { runInTenant } from '../../../tenancy/tenant-context';

/**
 * The check that stands between "each municipality has a subdomain" and "anyone
 * may read any municipality by editing one request header".
 *
 * The tenant is resolved from a header before this guard runs, because before
 * sign-in there is nothing better to go on -- and that is safe only for as long
 * as the header decides nothing but which branding to paint and which schema to
 * look an account up in. The moment a token exists, the token has to win. These
 * tests are that rule, executed.
 */
const KEY = new Uint8Array(32).fill(7);

const ALPHA = { id: '11111111-1111-4111-8111-111111111111', slug: 'alpha', schema: 'lgu_alpha' };
const BETA = { id: '22222222-2222-4222-8222-222222222222', slug: 'beta', schema: 'lgu_beta' };

function build() {
  const tokens = new TokenService({ signingKey: KEY, sessions: new InMemorySessionRepository() });
  // Standing is not what these tests are about: every account here is in good
  // standing, so the only thing that can refuse a request is the tenant check.
  const accounts = { standingOf: () => Promise.resolve('active') } as unknown as AccountStatusReader;
  return { tokens, guard: new AuthenticationGuard(tokens, new Reflector(), accounts) };
}

function contextFor(token: string): ExecutionContext {
  const request = {
    headers: { authorization: `Bearer ${token}` },
    url: '/me',
    method: 'GET',
    // The guard reads the matched route PATTERN, not the raw URL -- that is how
    // it enforces "/staff/* is staff-only" structurally, and how a
    // percent-encoded path cannot slip past it. A mock without it is testing a
    // request Fastify would never produce.
    routeOptions: { url: '/me' },
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => function handler() { return undefined; },
    getClass: () => class Controller {},
  } as unknown as ExecutionContext;
}

async function tokenFor(
  tokens: TokenService,
  tenant: { id: string; slug: string; schema: string } | null,
): Promise<string> {
  const issue = async (): Promise<string> => {
    const { token } = await tokens.issueAccessToken({
      sub: '00000000-0000-4000-8000-000000000001',
      sid: '00000000-0000-4000-8000-000000000002',
      kind: 'staff',
      scopes: [],
      // Mirrors what IdentityService does: the claim is read from the ambient
      // tenant, never passed in by a caller.
      ...(tenant === null ? {} : { tid: tenant.id }),
    });
    return token;
  };
  return tenant === null ? issue() : runInTenant(tenant, issue);
}

describe('AuthenticationGuard and tenancy', () => {
  it('allows a token whose tenant matches the request', async () => {
    const { tokens, guard } = build();
    const token = await tokenFor(tokens, ALPHA);

    await expect(
      runInTenant(ALPHA, () => guard.canActivate(contextFor(token))),
    ).resolves.toBe(true);
  });

  it('refuses a token minted for another municipality', async () => {
    const { tokens, guard } = build();
    // Signed in legitimately at alpha.ebpco.ph ...
    const token = await tokenFor(tokens, ALPHA);

    // ... then replayed against beta's subdomain. This is the whole attack:
    // a real, unexpired, correctly-signed token, pointed somewhere else.
    await expect(
      runInTenant(BETA, () => guard.canActivate(contextFor(token))),
    ).rejects.toThrow();
  });

  it('refuses a token that names no municipality once tenancy is on', async () => {
    const { tokens, guard } = build();
    // Issued before this deployment was split into tenants. Access tokens last
    // fifteen minutes at most and the refresh endpoint is public, so the client
    // re-mints silently rather than the person being signed out.
    const token = await tokenFor(tokens, null);

    await expect(
      runInTenant(ALPHA, () => guard.canActivate(contextFor(token))),
    ).rejects.toThrow();
  });

  it('ignores the tenant claim entirely on a single-tenant deployment', async () => {
    const { tokens, guard } = build();
    const token = await tokenFor(tokens, null);

    // No tenant bound: the deployment has not been split up, nothing is scoped,
    // and the guard must behave exactly as it did before tenancy existed.
    await expect(guard.canActivate(contextFor(token))).resolves.toBe(true);
  });
});
