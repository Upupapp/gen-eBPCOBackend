import { signObjectUrl, verifyObjectUrl } from './signed-url';

/**
 * A signed document URL is the one credential in this system that travels
 * outside a session: it is handed to a browser, and it carries its own
 * authority for as long as it lives. Binding it to a tenant is what stops one
 * municipality's link being redeemable as another's.
 */
const KEY = 'a-signing-key-of-sufficient-length';
const ALPHA = '11111111-1111-4111-8111-111111111111';
const BETA = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-01T09:00:00Z');

function parse(url: string): { key: string; expires: number; nonce: string; sig: string } {
  const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  return {
    key: query.get('key') ?? '',
    expires: Number(query.get('expires')),
    nonce: query.get('n') ?? '',
    sig: query.get('sig') ?? '',
  };
}

describe('signed object URLs and tenancy', () => {
  it('verifies for the tenant it was issued to', () => {
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW, ALPHA);
    const { key, expires, nonce, sig } = parse(url);

    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, NOW, ALPHA)).toBe('ok');
  });

  it('does not verify for a different tenant', () => {
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW, ALPHA);
    const { key, expires, nonce, sig } = parse(url);

    // Same signing key, same object key, unexpired, correctly signed -- and
    // still refused, because the municipality is part of what was signed.
    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, NOW, BETA)).toBe('invalid');
  });

  it('does not verify unscoped once a tenant was named', () => {
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW, ALPHA);
    const { key, expires, nonce, sig } = parse(url);

    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, NOW, '')).toBe('invalid');
  });

  it('still works with no tenant at all, for a single-tenant deployment', () => {
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW);
    const { key, expires, nonce, sig } = parse(url);

    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, NOW)).toBe('ok');
  });

  it('keeps the tenant out of the URL text', () => {
    // Nothing is gained by publishing it, and a tenant id in a query string is
    // an invitation to edit it and see what happens.
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW, ALPHA);
    expect(url).not.toContain(ALPHA);
  });

  it('reports expiry only after the signature checks out', () => {
    const url = signObjectUrl(KEY, 'doc-1', 600, NOW, ALPHA);
    const { key, expires, nonce, sig } = parse(url);
    const later = new Date(NOW.getTime() + 601_000);

    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, later, ALPHA)).toBe('expired');
    // Wrong tenant on an expired URL is 'invalid', not 'expired': answering
    // 'expired' would confirm the object exists in the other municipality.
    expect(verifyObjectUrl(KEY, key, expires, nonce, sig, later, BETA)).toBe('invalid');
  });

  it('cannot be shifted by a key that ends in the separator', () => {
    // The signed string joins key, expiry, nonce and scope with colons, so a
    // key that itself ends in one must not be able to move the boundary and
    // make a different (key, scope) pair hash identically.
    //
    // Re-signing would produce a fresh nonce and the signatures would differ
    // for that reason alone, proving nothing -- so the SAME signature is
    // replayed against the shifted pair instead.
    const url = signObjectUrl(KEY, 'doc-1:', 600, NOW, ALPHA);
    const { expires, nonce, sig } = parse(url);

    expect(verifyObjectUrl(KEY, 'doc-1:', expires, nonce, sig, NOW, ALPHA)).toBe('ok');
    expect(verifyObjectUrl(KEY, 'doc-1', expires, nonce, sig, NOW, `:${ALPHA}`)).toBe('invalid');
  });
});
