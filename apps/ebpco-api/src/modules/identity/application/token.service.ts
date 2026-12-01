import { randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';

import { Scope } from '../domain/account';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AccessTokenClaims,
  IssuedRefreshToken,
  REFRESH_TOKEN_TTL_SECONDS,
  StoredRefreshToken,
  formatRefreshToken,
  mintRefreshSecret,
  parseRefreshToken,
  refreshSecretMatches,
} from '../domain/tokens';
import { SessionRepository } from './session.repository';

export const TOKEN_ISSUER = 'ebpco-api';
export const TOKEN_AUDIENCE = 'ebpco';

/** Why a presented token was not honoured. Never shown to the caller in this detail. */
export type TokenFailure =
  | 'malformed'
  | 'expired'
  | 'signature'
  | 'unknown'
  | 'revoked'
  | 'replayed';

export class TokenError extends Error {
  constructor(readonly failure: TokenFailure) {
    super(`token rejected: ${failure}`);
    this.name = 'TokenError';
  }
}

export interface SecurityEvent {
  readonly type: 'refresh-token-replayed' | 'family-revoked';
  readonly accountId: string;
  readonly familyId: string;
  readonly at: Date;
  readonly detail: string;
}

export type SecurityEventSink = (event: SecurityEvent) => void;

export interface TokenServiceOptions {
  readonly signingKey: Uint8Array;
  readonly sessions: SessionRepository;
  readonly clock?: () => Date;
  readonly onSecurityEvent?: SecurityEventSink;
  readonly accessTtlSeconds?: number;
  readonly refreshTtlSeconds?: number;
}

export class TokenService {
  private readonly signingKey: Uint8Array;
  private readonly sessions: SessionRepository;
  private readonly clock: () => Date;
  private readonly onSecurityEvent: SecurityEventSink;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;

  constructor(options: TokenServiceOptions) {
    this.signingKey = options.signingKey;
    this.sessions = options.sessions;
    this.clock = options.clock ?? (() => new Date());
    this.onSecurityEvent = options.onSecurityEvent ?? (() => undefined);
    this.accessTtl = options.accessTtlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
    this.refreshTtl = options.refreshTtlSeconds ?? REFRESH_TOKEN_TTL_SECONDS;

    if (this.accessTtl > ACCESS_TOKEN_TTL_SECONDS) {
      // The ceiling is the security property: it bounds how long a revoked
      // session keeps working. Raising it is not a tuning decision.
      throw new Error(`access token lifetime may not exceed ${ACCESS_TOKEN_TTL_SECONDS}s`);
    }
  }

  async issueAccessToken(claims: AccessTokenClaims): Promise<{ token: string; expiresIn: number }> {
    const now = this.clock();
    const token = await new SignJWT({
      sid: claims.sid,
      kind: claims.kind,
      scopes: claims.scopes,
      // Omitted rather than set to null on a single-tenant deployment: a claim
      // that is absent reads unambiguously as "this token names no tenant",
      // where a null would have to be told apart from a missing one everywhere
      // it is read.
      ...(claims.tid === undefined ? {} : { tid: claims.tid }),
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(TOKEN_ISSUER)
      .setAudience(TOKEN_AUDIENCE)
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(now.getTime() / 1000) + this.accessTtl)
      .sign(this.signingKey);

    return { token, expiresIn: this.accessTtl };
  }

  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    try {
      const { payload } = await jwtVerify(token, this.signingKey, {
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
        // Pinned, so a token whose header claims a different algorithm is
        // rejected rather than verified under it. `alg: none` and
        // algorithm-confusion attacks both die here.
        algorithms: ['HS256'],
        clockTolerance: 0,
        currentDate: this.clock(),
      });

      const { sub, sid, kind, scopes, tid } = payload as Record<string, unknown>;
      if (
        typeof sub !== 'string' ||
        typeof sid !== 'string' ||
        (kind !== 'applicant' && kind !== 'staff') ||
        !Array.isArray(scopes) ||
        (tid !== undefined && typeof tid !== 'string')
      ) {
        throw new TokenError('malformed');
      }

      return {
        sub,
        sid,
        kind,
        scopes: scopes as Scope[],
        ...(typeof tid === 'string' ? { tid } : {}),
      };
    } catch (error) {
      if (error instanceof TokenError) throw error;
      const code = (error as { code?: string }).code;
      if (code === 'ERR_JWT_EXPIRED') throw new TokenError('expired');
      if (code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') throw new TokenError('signature');
      throw new TokenError('malformed');
    }
  }

  /** Starts a new session. The returned family id becomes the access token's `sid`. */
  async startSession(accountId: string): Promise<IssuedRefreshToken> {
    return this.mint(accountId, randomUUID());
  }

  /**
   * Exchanges a refresh token for a new pair, rotating it.
   *
   * The replay branch is the point of the whole design. A refresh token is
   * single-use; if one that has already been exchanged is presented again,
   * either the client is retrying badly or the token was stolen. There is no
   * way to tell the two apart, so the safe reading is theft: the entire family
   * is revoked, which signs out whoever holds it -- the attacker AND the
   * legitimate user, who will notice, sign in again, and thereby be safe.
   * Honouring it instead would leave a thief with a permanent session.
   */
  async rotate(presented: string): Promise<IssuedRefreshToken> {
    const parsed = parseRefreshToken(presented);
    if (parsed === null) throw new TokenError('malformed');

    const stored = await this.sessions.findById(parsed.id);
    if (stored === null) throw new TokenError('unknown');

    if (!refreshSecretMatches(parsed.secret, stored.secretDigest)) {
      throw new TokenError('signature');
    }

    const now = this.clock();

    if (stored.consumedAt !== null) {
      await this.reactToReplay(stored.accountId, stored.familyId, now);
      throw new TokenError('replayed');
    }

    if (stored.revokedAt !== null) throw new TokenError('revoked');
    if (stored.expiresAt.getTime() <= now.getTime()) throw new TokenError('expired');

    // The check above and this write are two separate statements, so a
    // second request for the SAME token can reach here between them —
    // `stored.consumedAt !== null` read `null` for both before either wrote
    // anything. `markConsumed`'s own write is the atomic point (an UPDATE
    // guarded by `consumed_at is null`), and its return value is which
    // request that was: only the one `markConsumed` actually reports true
    // for may proceed to mint. The other lost the race, which is exactly as
    // suspicious as presenting an already-consumed token outright — the
    // caller cannot tell "two legitimate requests overlapped" from "a thief
    // raced the real client" — so it gets the same answer: replay.
    const wonTheRace = await this.sessions.markConsumed(stored.id, now);
    if (!wonTheRace) {
      await this.reactToReplay(stored.accountId, stored.familyId, now);
      throw new TokenError('replayed');
    }

    return this.mint(stored.accountId, stored.familyId);
  }

  /**
   * A replayed refresh token is a possible theft, so the family's access
   * tokens must stop working too — not just its refresh tokens.
   */
  private async reactToReplay(accountId: string, familyId: string, at: Date): Promise<void> {
    await this.sessions.revokeFamily(familyId, at, this.accessTtl);
    this.onSecurityEvent({
      type: 'refresh-token-replayed',
      accountId,
      familyId,
      at,
      detail:
        'A refresh token was presented a second time. The whole family was revoked; ' +
        'treat as a possible token theft.',
    });
  }

  async endSession(familyId: string): Promise<void> {
    await this.sessions.revokeFamily(familyId, this.clock(), this.accessTtl);
  }

  async endAllSessions(accountId: string): Promise<number> {
    return this.sessions.revokeAllForAccount(accountId, this.clock(), this.accessTtl);
  }

  private async mint(accountId: string, familyId: string): Promise<IssuedRefreshToken> {
    const now = this.clock();
    const id = randomUUID();
    const { secret, digest } = mintRefreshSecret();
    const expiresAt = new Date(now.getTime() + this.refreshTtl * 1000);

    const stored: StoredRefreshToken = {
      id,
      familyId,
      accountId,
      secretDigest: digest,
      issuedAt: now,
      expiresAt,
      consumedAt: null,
      revokedAt: null,
    };
    await this.sessions.save(stored);

    return { id, familyId, accountId, presented: formatRefreshToken(id, secret), expiresAt };
  }
}
