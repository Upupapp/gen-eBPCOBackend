import { SqlClient } from '../../persistence/sql-client';
import { runWithoutTenant } from './tenant-context';

export type TenantStatus =
  | 'provisioning' | 'active' | 'suspended' | 'expired' | 'closed' | 'failed';

export interface TenantRecord {
  readonly id: string;
  readonly slug: string;
  readonly schema: string;
  readonly displayName: string;
  readonly status: TenantStatus;
  readonly termEnd: Date | null;
}

/**
 * Only an active tenant serves ordinary traffic.
 *
 * `expired` is listed separately from `suspended` because they mean different
 * things to the people involved -- a term that lapsed versus a decision someone
 * made -- even though both stop at the same door.
 */
export function servesTraffic(status: TenantStatus): boolean {
  return status === 'active';
}

/**
 * Who exists, and may they be served.
 *
 * Cached, because this is now on the path of EVERY request: an uncached lookup
 * would add a round trip to the slowest thing in the stack before any real work
 * started. The TTL is short and deliberately matches the 5s the LGU settings
 * cache already uses, so a suspension takes effect within seconds rather than
 * needing a deploy -- the window is the price of not querying per request.
 *
 * Misses are cached too. Without that, a bad subdomain being scanned by a bot
 * is an unthrottled query per request.
 */
export class TenantRegistry {
  private readonly cache = new Map<string, { record: TenantRecord | null; expires: number }>();
  private enabledCache: { value: boolean; expires: number } | null = null;

  constructor(
    private readonly db: SqlClient,
    private readonly ttlMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  async bySlug(slug: string): Promise<TenantRecord | null> {
    const cached = this.cache.get(slug);
    if (cached !== undefined && cached.expires > this.now()) return cached.record;

    // Fully qualified, and outside any tenant search path. An unqualified
    // `tenants` would resolve to a tenant's own table of that name if one
    // existed -- which is exactly the lookup an attacker would want to poison.
    const record = await runWithoutTenant(async () => {
      const result = await this.db.query<{
        id: string; slug: string; schema_name: string;
        display_name: string; status: TenantStatus; term_end: Date | null;
      }>(
        `select id, slug, schema_name, display_name, status, term_end
           from public.tenants
          where slug = $1`,
        [slug],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        slug: row.slug,
        schema: row.schema_name,
        displayName: row.display_name,
        status: row.status,
        termEnd: row.term_end,
      } satisfies TenantRecord;
    });

    this.cache.set(slug, { record, expires: this.now() + this.ttlMs });
    return record;
  }

  /**
   * The tenant that owns an exact hostname.
   *
   * For custom domains, where the subdomain rule cannot apply: the first label
   * of `permits.castilla.gov.ph` is "permits", which names no municipality.
   *
   * Matched WHOLE and lower-cased. A suffix match would be the classic hole --
   * `castilla.gov.ph.evil.com` ends with `castilla.gov.ph` and must not
   * resolve to it.
   */
  async byHost(host: string): Promise<TenantRecord | null> {
    const normalised = host.trim().toLowerCase().split(':')[0] ?? '';
    if (normalised === '') return null;

    const key = `host:${normalised}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expires > this.now()) return cached.record;

    const record = await runWithoutTenant(async () => {
      const result = await this.db.query<{
        id: string; slug: string; schema_name: string;
        display_name: string; status: TenantStatus; term_end: Date | null;
      }>(
        `select id, slug, schema_name, display_name, status, term_end
           from public.tenants
          where custom_domain = $1`,
        [normalised],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        slug: row.slug,
        schema: row.schema_name,
        displayName: row.display_name,
        status: row.status,
        termEnd: row.term_end,
      } satisfies TenantRecord;
    });

    this.cache.set(key, { record, expires: this.now() + this.ttlMs });
    return record;
  }

  /** Every tenant, for the migrator and the schedulers. Never cached. */
  async all(): Promise<TenantRecord[]> {
    return runWithoutTenant(async () => {
      const result = await this.db.query<{
        id: string; slug: string; schema_name: string;
        display_name: string; status: TenantStatus; term_end: Date | null;
      }>(
        `select id, slug, schema_name, display_name, status, term_end
           from public.tenants
          order by slug`,
      );
      return result.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        schema: row.schema_name,
        displayName: row.display_name,
        status: row.status,
        termEnd: row.term_end,
      }));
    });
  }

  /**
   * Is this database multi-tenant yet?
   *
   * False for a database that has no `public.tenants` table, and for one where
   * the table exists but is empty. Both are real states, not edge cases: the
   * first is every deployment before the platform migration runs, the second is
   * the moment after it runs and before the existing LGU is adopted.
   *
   * In both, the system behaves exactly as it did before tenancy existed --
   * nothing is bound, nothing is scoped, every query lands in `public` where
   * the tables already are. That is what lets this change ship without a
   * flag day, and what lets the existing test suite go on building its fixtures
   * in `public` without knowing tenancy was added underneath it.
   *
   * It is one-way in practice. Once a tenant row exists, scoping is enforced
   * for every request, and a request that cannot name its tenant is refused
   * rather than quietly served from `public`.
   */
  async enabled(): Promise<boolean> {
    if (this.enabledCache !== null && this.enabledCache.expires > this.now()) {
      return this.enabledCache.value;
    }
    const value = await runWithoutTenant(async () => {
      const present = await this.db.query<{ present: boolean }>(
        `select exists (
           select 1 from information_schema.tables
            where table_schema = 'public' and table_name = 'tenants'
         ) as present`,
      );
      if (present.rows[0]?.present !== true) return false;
      const count = await this.db.query<{ n: number }>(
        'select count(*)::int as n from public.tenants',
      );
      return (count.rows[0]?.n ?? 0) > 0;
    });
    this.enabledCache = { value, expires: this.now() + this.ttlMs };
    return value;
  }

  /** After provisioning or a status change, so the next request sees it at once. */
  forget(slug: string): void {
    this.cache.delete(slug);
    this.enabledCache = null;
  }
}
