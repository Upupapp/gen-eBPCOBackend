-- Platform 001: more than one LGU at a time.
--
-- 078 made the LGU a settings row instead of constants in code. That got the
-- system to "any one municipality". This gets it to "many at once", which is a
-- different problem: not what varies, but how many of them exist.
--
-- The model is ONE SCHEMA PER TENANT. Every table 001-079 creates lives in
-- `lgu_<slug>`; this file creates the only two tables that live in `public`,
-- the registry of who exists and the accounts of the people who run the
-- platform itself.
--
-- Why schemas and not a `tenant_id` column on sixty tables: this codebase has
-- no ORM. Every query is hand-written SQL in a repository, so a forgotten
-- `where tenant_id = $1` is a cross-tenant data leak that nothing in the type
-- system or the test suite would catch. A schema boundary cannot be forgotten
-- -- the search path is set once, in SqlClient.transaction, and every existing
-- query becomes tenant-scoped without being touched.
--
-- It also keeps 078's design honest: `lgu_settings` is single-row by
-- constraint, and inside a per-tenant schema that constraint is still TRUE.
-- Shared tables would have forced it out.

-- ── Who exists ──────────────────────────────────────────────────────────────
create table tenants (
  id            uuid        primary key default gen_random_uuid(),
  slug          text        not null unique,
  schema_name   text        not null unique,
  psgc_code     text        not null,
  display_name  text        not null,
  plan          text        not null default 'standard',
  status        text        not null default 'provisioning',
  term_start    date,
  term_end      date,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  -- The slug is the subdomain (castilla.ebpco.ph) AND half the schema name, so
  -- it is constrained to what is legal in both: a DNS label and a PostgreSQL
  -- identifier that never needs quoting. Leading digits are excluded because an
  -- identifier cannot start with one.
  constraint tenants_slug_shape check (slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),

  -- Derived, never free text. Checked here as well as in code because this is
  -- the value that reaches `set_config('search_path', ...)`: the regex is the
  -- last line of defence if anything ever builds it by string concatenation.
  constraint tenants_schema_name_shape check (schema_name ~ '^lgu_[a-z0-9_]{1,40}$'),

  constraint tenants_psgc_code_shape check (psgc_code ~ '^[0-9]{9}$'),

  -- One LGU, one tenant. Two tenants claiming the same PSGC code is either a
  -- duplicate sale or one municipality impersonating another's jurisdiction.
  constraint tenants_psgc_code_is_unique unique (psgc_code),

  constraint tenants_status_is_known check (
    status in ('provisioning', 'active', 'suspended', 'expired', 'closed', 'failed')),

  constraint tenants_term_is_ordered check (
    term_start is null or term_end is null or term_end >= term_start)
);

comment on table tenants is
  'Every municipality renting the system. One row per tenant; the permit data itself lives in the schema named by schema_name.';
comment on column tenants.slug is
  'The subdomain label: castilla -> castilla.ebpco.ph. Immutable once issued -- it is in URLs, QR codes on issued permits, and installed mobile apps.';
comment on column tenants.schema_name is
  'The PostgreSQL schema holding this tenant''s tables. Reaches set_config(''search_path''), hence the shape constraint.';
comment on column tenants.psgc_code is
  'The Philippine Standard Geographic Code of the LGU. Set by the platform, NOT editable by the tenant: it is the claim to a jurisdiction.';
comment on column tenants.status is
  'provisioning -> active -> (suspended | expired) -> closed. failed means provisioning rolled back and is safe to retry.';

create index tenants_status_idx on tenants (status);

-- ── Who runs the platform ───────────────────────────────────────────────────
-- Deliberately NOT the same table as a tenant's `accounts`, and deliberately
-- without a foreign key to one. These are the provider's own staff, and the
-- separation is the point: a platform account can create, brand, suspend and
-- set the term of a tenant, and can read NONE of its permit data.
--
-- That is not only good practice, it is the legal shape. Under RA 10173 each
-- LGU is the personal information controller for its citizens' records and the
-- provider is a processor. A provider account that could read applications,
-- business records and uploaded IDs would make the provider a controller too.
--
-- When a tenant needs support, the TENANT grants time-boxed access from its own
-- Settings page, and that grant lands in the tenant's own audit chain.
create table platform_accounts (
  id               uuid        primary key default gen_random_uuid(),
  email_normalised text        not null unique,
  password_hash    text        not null,
  display_name     text        not null,
  role             text        not null,
  disabled_at      timestamptz,
  created_at       timestamptz not null default now(),

  constraint platform_accounts_role_is_known check (
    role in ('platform-owner', 'platform-support'))
);

comment on table platform_accounts is
  'The provider''s own staff. Separate from every tenant''s accounts table, and without access to tenant permit data.';
comment on column platform_accounts.role is
  'platform-owner creates/suspends/sets terms. platform-support is read-only over the tenant list and health.';

-- ── What the provider did ───────────────────────────────────────────────────
-- A tenant's own audit chain (009) records what happens INSIDE that tenant. It
-- cannot record a tenant being created, because at that moment the tenant's
-- schema does not exist yet; nor a suspension, which a suspended tenant cannot
-- be trusted to have recorded faithfully about itself. So the platform keeps
-- its own trail, in public, outside every tenant's reach.
create table platform_audit_events (
  id            bigserial   primary key,
  occurred_at   timestamptz not null default now(),
  actor_id      uuid        references platform_accounts (id),
  action        text        not null,
  tenant_id     uuid        references tenants (id),
  detail        jsonb       not null default '{}'::jsonb,

  constraint platform_audit_detail_is_object check (jsonb_typeof(detail) = 'object')
);

comment on table platform_audit_events is
  'Provider actions on tenants: created, activated, suspended, term changed. Kept in public because a tenant must not be able to edit the record of its own suspension.';

create index platform_audit_events_tenant_idx on platform_audit_events (tenant_id, occurred_at desc);
