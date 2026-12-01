-- Platform 002: a municipality on its own domain.
--
-- Subdomains (castilla.ebpco.ph) resolve by taking the label in front of the
-- configured root domain. A custom domain cannot work that way: the first label
-- of `permits.castilla.gov.ph` is "permits", which names no tenant and would
-- resolve to a 404 -- or, worse, to a different municipality that happened to
-- be called that.
--
-- So a custom domain is stored, not derived. One exact hostname, matched whole.
alter table tenants add column custom_domain text;

-- Lower-cased and whole-host, because this is compared against a Host header
-- the client controls. A pattern or a suffix match here would be the classic
-- hole: `castilla.gov.ph.evil.com` must not match `castilla.gov.ph`.
alter table tenants add constraint tenants_custom_domain_shape
  check (custom_domain is null
         or custom_domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$');

-- Two tenants claiming one hostname is a routing ambiguity with no safe
-- resolution, so it is refused at write time rather than guessed at read time.
create unique index tenants_custom_domain_is_unique
  on tenants (custom_domain) where custom_domain is not null;

comment on column tenants.custom_domain is
  'The LGU''s own hostname, e.g. permits.castilla.gov.ph. Matched whole and case-insensitively against the Host header. Null means the tenant is reached on its subdomain only.';
