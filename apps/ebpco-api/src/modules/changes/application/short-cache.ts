/**
 * Answers kept for a moment, by key -- and an answer still being worked out is
 * shared too.
 *
 * Holding the PROMISE rather than the value is what collapses a burst: ten
 * screens asking within the same half second wait on one query instead of
 * starting ten. A lookup that fails is dropped at once, so the next poll asks
 * again rather than being handed the same failure for the rest of the window.
 *
 * In memory, because one container serves the API. A second one would keep its
 * own and, at worst, ask the database twice as often.
 */
export class ShortCache<T> {
  private readonly entries = new Map<string, { readonly until: number; readonly value: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The answer kept for `key`, or undefined once it has lapsed. */
  get(key: string): Promise<T> | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.until > this.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }

  /** Keeps `value` for `key` from now, and hands it back. */
  set(key: string, value: Promise<T>): Promise<T> {
    const now = this.now();
    // Every entry lives equally long and is re-inserted when replaced, so the
    // oldest sit at the front. Dropping the lapsed ones there keeps the map to
    // the accounts that asked in the last moment, however many have ever asked.
    for (const [old, entry] of this.entries) {
      if (entry.until > now) break;
      this.entries.delete(old);
    }
    const entry = { until: now + this.ttlMs, value };
    this.entries.delete(key);
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }
}
