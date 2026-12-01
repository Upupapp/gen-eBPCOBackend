import { InMemorySessionRepository } from '../identity/infrastructure/in-memory-session.repository';
import { TokenService } from '../identity/application/token.service';
import { PlatformTokenError, PlatformTokenService, mayWrite } from './platform-tokens';

/**
 * Platform tokens and municipality tokens are signed with the SAME key, because
 * there is one service and one secret. Everything that keeps them apart is the
 * JWT audience, which both verifiers pin.
 *
 * These tests exist because that is an easy thing to weaken by accident: a
 * future change that unpins the audience, or that adds a scope-based check
 * "as well", would make a staff token into a platform token and hand every
 * municipality's administrator the power to suspend other municipalities.
 */
const KEY = new Uint8Array(32).fill(7);

describe('platform tokens', () => {
  const platform = new PlatformTokenService(KEY);
  const staff = new TokenService({ signingKey: KEY, sessions: new InMemorySessionRepository() });

  it('round-trips its own token', async () => {
    const { token, expiresIn } = await platform.issue({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'platform-owner',
    });

    await expect(platform.verify(token)).resolves.toEqual({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'platform-owner',
    });
    expect(expiresIn).toBe(1_800);
  });

  it('refuses a municipality staff token', async () => {
    // A real, correctly-signed, unexpired staff token -- signed with the very
    // same key. Only the audience differs.
    const { token } = await staff.issueAccessToken({
      sub: '00000000-0000-4000-8000-000000000002',
      sid: '00000000-0000-4000-8000-000000000003',
      kind: 'staff',
      scopes: [],
    });

    await expect(platform.verify(token)).rejects.toThrow(PlatformTokenError);
  });

  it('a platform token is not accepted as a staff token either', async () => {
    const { token } = await platform.issue({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'platform-owner',
    });

    // The separation has to hold in both directions, or the provider could act
    // inside a municipality's own data.
    await expect(staff.verifyAccessToken(token)).rejects.toThrow();
  });

  it('refuses a token signed with another key', async () => {
    const other = new PlatformTokenService(new Uint8Array(32).fill(9));
    const { token } = await other.issue({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'platform-owner',
    });

    await expect(platform.verify(token)).rejects.toThrow(PlatformTokenError);
  });

  it('refuses an expired token', async () => {
    let now = new Date('2026-12-01T09:00:00Z');
    const clocked = new PlatformTokenService(KEY, () => now);
    const { token } = await clocked.issue({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'platform-support',
    });

    now = new Date('2026-12-01T09:30:01Z');
    await expect(clocked.verify(token)).rejects.toThrow(PlatformTokenError);
  });
});

describe('who may change things', () => {
  it('only an owner', () => {
    expect(mayWrite('platform-owner')).toBe(true);
    // Support exists so someone can answer "is Castilla up?" without also being
    // able to suspend it.
    expect(mayWrite('platform-support')).toBe(false);
  });
});
