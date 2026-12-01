import { SqlClient } from '../../persistence/sql-client';
import { PasswordHasher } from '../identity/domain/password-hasher';
import { normaliseEmail } from '../identity/application/account.repository';
import { platformScoped } from '../tenancy/tenant-sql-client';
import { schemaFor } from '../tenancy/tenant-context';
import { TenantRegistry, TenantStatus } from '../tenancy/tenant-registry';
import { PlatformClaims, PlatformRole } from './platform-tokens';

export interface TenantRow {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly psgcCode: string;
  readonly plan: string;
  readonly status: TenantStatus;
  readonly termStart: string | null;
  readonly termEnd: string | null;
}

export class PlatformError extends Error {
  constructor(message: string, readonly code: 'not-found' | 'conflict' | 'refused') {
    super(message);
  }
}

/**
 * What the provider can do, and -- more importantly -- what it cannot.
 *
 * Every method here reads and writes `public` only. There is deliberately no
 * method that reaches inside a tenant's schema, because under RA 10173 each
 * LGU is the personal information controller for its citizens' records and the
 * provider is only a processor. A provider account that could read permit
 * applications, business records and uploaded IDs would make the provider a
 * controller too -- a harder procurement conversation and a real liability.
 *
 * Support access, when an LGU wants it, is granted by that LGU from its own
 * Settings page, time-boxed, and recorded in its own audit chain. It is not
 * something the provider can grant itself from here.
 */
export class PlatformService {
  constructor(
    private readonly base: SqlClient,
    private readonly hasher: PasswordHasher,
    private readonly registry: TenantRegistry,
  ) {}

  private get db(): SqlClient {
    // Always unscoped: these are the platform's own tables, and an unqualified
    // name under a tenant search path could resolve to a table that tenant
    // created with the same name.
    return platformScoped(this.base);
  }

  // ── Who is signing in ────────────────────────────────────────────────────

  async signIn(email: string, password: string): Promise<PlatformClaims | null> {
    const result = await this.db.query<{
      id: string; password_hash: string; role: PlatformRole; disabled_at: Date | null;
    }>(
      `select id, password_hash, role, disabled_at
         from public.platform_accounts
        where email_normalised = $1`,
      [normaliseEmail(email)],
    );
    const row = result.rows[0];

    // The hash is verified even when no account matched, against a throwaway
    // value, so a wrong email and a wrong password take the same time. Without
    // it the endpoint tells anyone who asks which provider staff exist.
    const encoded = row?.password_hash
      ?? '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const ok = await this.hasher.verify(password, encoded);

    if (row === undefined || !ok || row.disabled_at !== null) return null;
    return { sub: row.id, role: row.role };
  }

  // ── The tenant list ──────────────────────────────────────────────────────

  async tenants(): Promise<TenantRow[]> {
    const result = await this.db.query<{
      id: string; slug: string; display_name: string; psgc_code: string;
      plan: string; status: TenantStatus; term_start: string | null; term_end: string | null;
    }>(
      `select id, slug, display_name, psgc_code, plan, status,
              to_char(term_start, 'YYYY-MM-DD') as term_start,
              to_char(term_end,   'YYYY-MM-DD') as term_end
         from public.tenants
        order by display_name`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      psgcCode: row.psgc_code,
      plan: row.plan,
      status: row.status,
      termStart: row.term_start,
      termEnd: row.term_end,
    }));
  }

  // ── Changing a tenant's standing ─────────────────────────────────────────

  /**
   * Suspend, reinstate, or close.
   *
   * Narrower than a general status setter on purpose. `provisioning` and
   * `failed` describe how far a build got and are written by the provisioning
   * path alone; letting an operator set them by hand would produce a row
   * claiming `active` over a schema that was never finished -- the one state
   * the design works to make unreachable.
   */
  async setStatus(
    actor: PlatformClaims,
    slug: string,
    status: 'active' | 'suspended' | 'closed',
    reason: string,
  ): Promise<TenantRow> {
    const tenant = await this.requireTenant(slug);

    if (tenant.status === 'provisioning' || tenant.status === 'failed') {
      throw new PlatformError(
        `${slug} is still ${tenant.status}; its schema may be incomplete`,
        'refused',
      );
    }
    if (tenant.status === 'closed' && status !== 'closed') {
      // Reopening would need the data to still be there, and closing is what
      // precedes an export and an archive. Making it one-way here means nobody
      // reopens a tenant whose schema has already been wound up.
      throw new PlatformError(`${slug} is closed; reopening is not done from here`, 'refused');
    }

    await this.db.query(
      `update public.tenants set status = $2, updated_at = now() where id = $1`,
      [tenant.id, status],
    );
    await this.audit(actor, `tenant.${status}`, tenant.id, { reason, from: tenant.status });
    this.registry.forget(slug);
    return this.requireTenant(slug);
  }

  /** The subscription term. Dates only -- invoices and payment stay offline. */
  async setTerm(
    actor: PlatformClaims,
    slug: string,
    plan: string,
    termStart: string | null,
    termEnd: string | null,
  ): Promise<TenantRow> {
    const tenant = await this.requireTenant(slug);
    await this.db.query(
      `update public.tenants
          set plan = $2, term_start = $3::date, term_end = $4::date, updated_at = now()
        where id = $1`,
      [tenant.id, plan, termStart, termEnd],
    );
    await this.audit(actor, 'tenant.term-changed', tenant.id, { plan, termStart, termEnd });
    this.registry.forget(slug);
    return this.requireTenant(slug);
  }

  // ── Reserving a new one ──────────────────────────────────────────────────

  /**
   * Writes the row, and nothing else.
   *
   * Building the schema and running 79 migrations is `scripts/provision-tenant`
   * -- deliberately not done inside an HTTP request. It takes long enough to
   * outlive a sensible request timeout, and a client that gives up halfway
   * would leave a half-built schema with nobody watching. The row lands as
   * `provisioning`, which the API refuses to serve, and the operator runs the
   * script.
   */
  async reserve(
    actor: PlatformClaims,
    slug: string,
    psgcCode: string,
    displayName: string,
    plan: string,
  ): Promise<TenantRow> {
    const schema = schemaFor(slug);
    try {
      await this.db.query(
        `insert into public.tenants (slug, schema_name, psgc_code, display_name, plan, status)
         values ($1, $2, $3, $4, $5, 'provisioning')`,
        [slug, schema, psgcCode, displayName, plan],
      );
    } catch (error) {
      // The unique constraints on slug and psgc_code are what make a duplicate
      // sale, and one municipality claiming another's jurisdiction, impossible.
      const code = (error as { code?: string }).code;
      if (code === '23505') {
        throw new PlatformError(`${slug} or PSGC ${psgcCode} is already registered`, 'conflict');
      }
      throw error;
    }
    const created = await this.requireTenant(slug);
    await this.audit(actor, 'tenant.reserved', created.id, { slug, psgcCode, plan });
    this.registry.forget(slug);
    return created;
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private async requireTenant(slug: string): Promise<TenantRow> {
    const all = await this.tenants();
    const found = all.find((tenant) => tenant.slug === slug);
    if (found === undefined) throw new PlatformError(`no tenant named ${slug}`, 'not-found');
    return found;
  }

  /**
   * The provider's own trail, in `public`.
   *
   * A tenant's audit chain records what happens inside that tenant. It cannot
   * record its own creation -- the schema does not exist yet -- nor can a
   * suspended tenant be relied on to hold a faithful record of its own
   * suspension. So this lives where the tenant cannot reach it.
   */
  private async audit(
    actor: PlatformClaims,
    action: string,
    tenantId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.db.query(
      `insert into public.platform_audit_events (actor_id, action, tenant_id, detail)
       values ($1, $2, $3, $4::jsonb)`,
      [actor.sub, action, tenantId, JSON.stringify(detail)],
    );
  }
}
