import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';

/**
 * Tokens for the provider's own staff.
 *
 * ── Why a separate audience, and not just a scope ───────────────────────
 *
 * A platform token and a municipality's staff token are signed with the SAME
 * key, because there is one service and one secret. What keeps them apart is
 * the JWT audience: `ebpco-platform` here, `ebpco` there, and both verifiers
 * pin theirs. So a staff token presented to a platform route fails the audience
 * check before anything looks at scopes, and a platform token presented to
 * `/staff/*` fails the same way in reverse.
 *
 * Doing this with a scope instead would mean the two token families were
 * structurally identical and told apart only by a claim some future handler
 * might forget to read. An audience mismatch is not something a handler can
 * forget; it is checked by the verifier or the token does not verify at all.
 *
 * ── Short, and no refresh ───────────────────────────────────────────────
 *
 * Thirty minutes, and the console signs in again. There is no refresh family
 * here on purpose: refresh rotation and replay detection are a meaningful
 * amount of machinery, and the population using this is a handful of the
 * provider's own staff doing occasional administrative work -- not citizens on
 * phones who must not be logged out mid-application. Signing in again is a
 * reasonable price for not maintaining a second refresh implementation.
 */
export const PLATFORM_TOKEN_ISSUER = 'ebpco-api';
export const PLATFORM_TOKEN_AUDIENCE = 'ebpco-platform';
export const PLATFORM_TOKEN_TTL_SECONDS = 1_800;

export type PlatformRole = 'platform-owner' | 'platform-support';

export interface PlatformClaims {
  /** Platform account id. */
  readonly sub: string;
  readonly role: PlatformRole;
}

export class PlatformTokenError extends Error {}

/** Only an owner may change anything; support may look. */
export function mayWrite(role: PlatformRole): boolean {
  return role === 'platform-owner';
}

export class PlatformTokenService {
  constructor(
    private readonly signingKey: Uint8Array,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async issue(claims: PlatformClaims): Promise<{ token: string; expiresIn: number }> {
    const now = this.clock();
    const token = await new SignJWT({ role: claims.role })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(PLATFORM_TOKEN_ISSUER)
      .setAudience(PLATFORM_TOKEN_AUDIENCE)
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(now.getTime() / 1000) + PLATFORM_TOKEN_TTL_SECONDS)
      .sign(this.signingKey);
    return { token, expiresIn: PLATFORM_TOKEN_TTL_SECONDS };
  }

  async verify(token: string): Promise<PlatformClaims> {
    try {
      const { payload } = await jwtVerify(token, this.signingKey, {
        issuer: PLATFORM_TOKEN_ISSUER,
        // The line that keeps the two token families apart. A staff token
        // carries `ebpco` and dies here.
        audience: PLATFORM_TOKEN_AUDIENCE,
        // Pinned, so a token whose header claims another algorithm is rejected
        // rather than verified under it.
        algorithms: ['HS256'],
        clockTolerance: 0,
        currentDate: this.clock(),
      });

      const { sub, role } = payload as Record<string, unknown>;
      if (
        typeof sub !== 'string' ||
        (role !== 'platform-owner' && role !== 'platform-support')
      ) {
        throw new PlatformTokenError('malformed');
      }
      return { sub, role };
    } catch (error) {
      if (error instanceof PlatformTokenError) throw error;
      // One answer for expired, forged, wrong-audience and malformed. Telling a
      // caller which would help them work out what they are holding.
      throw new PlatformTokenError('invalid');
    }
  }
}
