-- 081: the standards round (6 Dec 2026; eBPCO's 079, ported) -- existing data
-- brought to the standard. LIVE DATA: the owner approves the deploy that runs
-- this, after a backup and the pre-check counts in docs/BACKFILLS-081.md.
--
-- Runs once in EVERY tenant schema (scripts/migrate.ts: search path = the
-- tenant's schema, then public), so every name is unqualified and nothing
-- here names an LGU. What depends on the tenant's own places -- the site's
-- barangay read from its location, a delivery's barangay in the list's
-- spelling, a business's city/province spelled as the LGU's -- is NOT here:
-- the barangay list is the configured LGU's (national list, TypeScript), so
-- scripts/migrate.ts runs that part per tenant after the migrations
-- (lgu-settings/application/lgu-place-backfill.ts), and skips it, counting what is left, for
-- a tenant with no LGU set up.
--
-- Rules every statement here follows:
--   * nothing is deleted, and no value is guessed: a row this cannot fix for
--     sure is LEFT AS IT IS and counted for an officer (BACKFILLS-081.md);
--   * every update says what it changes in its WHERE clause, so a second run
--     changes nothing, in any schema (safe to re-run: the helpers are
--     created or replaced and dropped, the one constraint is dropped if it
--     exists and added again);
--   * issued permits (generated_permits) are not touched: a permit stays as it
--     was issued.

-- Helpers for this migration only (dropped at the end; in the tenant's schema).
create or replace function standards_mobile(p_value text) returns text
language sql immutable as $$
  -- 09XXXXXXXXX from +639..., 639..., 09..., 9... with spaces, dashes, dots or
  -- brackets; null when it is not surely a Philippine mobile number.
  select case
    when p_value is null or p_value !~ '^[0-9 ().+-]+$' then null
    when regexp_replace(p_value, '[^0-9]', '', 'g') ~ '^(63|0)?9[0-9]{9}$'
      then '0' || right(regexp_replace(p_value, '[^0-9]', '', 'g'), 10)
    else null
  end
$$;

create or replace function standards_collapse(p_value text) returns text
language sql immutable as $$
  select nullif(regexp_replace(trim(p_value), '\s+', ' ', 'g'), '')
$$;

-- ── 1. Names: trimmed, spaces collapsed (ED-03) ─────────────────────────────
-- Casing is NOT changed here (ALL-CAPS register names wait for the owner).
update applicants
   set first_name  = coalesce(standards_collapse(first_name), first_name),
       middle_name = standards_collapse(middle_name),
       last_name   = coalesce(standards_collapse(last_name), last_name)
 where first_name is distinct from coalesce(standards_collapse(first_name), first_name)
    or middle_name is distinct from standards_collapse(middle_name)
    or last_name is distinct from coalesce(standards_collapse(last_name), last_name);

-- ── 2. The suffix moves to its own column (ED-01) ───────────────────────────
-- a) An imported holder's suffix from the register (holder_facts.suffix). The
--    JSON keeps its copy (nothing deleted).
update applicants
   set suffix = case lower(regexp_replace(trim(holder_facts ->> 'suffix'), '\.$', ''))
                  when 'jr' then 'Jr.' when 'sr' then 'Sr.' when 'ii' then 'II'
                  when 'iii' then 'III' when 'iv' then 'IV' when 'v' then 'V'
                  else trim(holder_facts ->> 'suffix') end
 where suffix is null
   and nullif(trim(holder_facts ->> 'suffix'), '') is not null;

-- b) A suffix typed at the end of the last name ("Dela Cruz Jr."): split off
--    when nothing is in the suffix column yet and a last name remains.
update applicants
   set suffix = case lower(substring(last_name from '(?i)\s(jr|sr|ii|iii|iv|v)\.?$'))
                  when 'jr' then 'Jr.' when 'sr' then 'Sr.' when 'ii' then 'II'
                  when 'iii' then 'III' when 'iv' then 'IV' when 'v' then 'V' end,
       last_name = trim(regexp_replace(last_name, '(?i)[\s,]+(jr|sr|ii|iii|iv|v)\.?$', ''))
 where suffix is null
   and last_name ~* '\s(jr|sr|ii|iii|iv|v)\.?$'
   and trim(regexp_replace(last_name, '(?i)[\s,]+(jr|sr|ii|iii|iv|v)\.?$', '')) <> '';

-- ── 3. Mobile numbers stored 09XXXXXXXXX (ED-09) ────────────────────────────
-- Only a value that is surely a Philippine mobile is rewritten; anything else
-- stays as typed and is counted for an officer.
update accounts
   set mobile_number = standards_mobile(mobile_number)
 where standards_mobile(mobile_number) is not null
   and mobile_number <> standards_mobile(mobile_number);

update access_requests
   set mobile = standards_mobile(mobile)
 where standards_mobile(mobile) is not null
   and mobile <> standards_mobile(mobile);

update permit_deliveries
   set recipient_mobile = standards_mobile(recipient_mobile)
 where standards_mobile(recipient_mobile) is not null
   and recipient_mobile <> standards_mobile(recipient_mobile);

-- The delivery check (070) allowed +639...; every row now holds 09... (070's
-- check admitted nothing else), so the check states the one shape.
alter table permit_deliveries drop constraint if exists permit_deliveries_recipient_mobile_check;
alter table permit_deliveries add constraint permit_deliveries_recipient_mobile_check
  check (recipient_mobile ~ '^09[0-9]{9}$');

update applicants
   set holder_facts = jsonb_set(holder_facts, '{mobile}', to_jsonb(standards_mobile(holder_facts ->> 'mobile')))
 where holder_facts ? 'mobile'
   and standards_mobile(holder_facts ->> 'mobile') is not null
   and holder_facts ->> 'mobile' <> standards_mobile(holder_facts ->> 'mobile');

-- ── 4. Emails lower-cased (ED-11) ───────────────────────────────────────────
-- Sign-in already compared email_normalised; the stored address now agrees.
-- Only where lower(trim(email)) IS that normalised address, so an address is
-- never swapped for a different one.
update accounts set email = email_normalised
 where email <> email_normalised and lower(trim(email)) = email_normalised;
update access_requests set email = email_normalised
 where email <> email_normalised and lower(trim(email)) = email_normalised;
update applicants
   set holder_facts = jsonb_set(holder_facts, '{email}', to_jsonb(lower(trim(holder_facts ->> 'email'))))
 where holder_facts ? 'email'
   and jsonb_typeof(holder_facts -> 'email') = 'string'
   and holder_facts ->> 'email' <> lower(trim(holder_facts ->> 'email'));

-- ── 5. Businesses: names and streets trimmed; no placeholder street (ED-08/13/37)
update businesses
   set name = coalesce(standards_collapse(name), name)
 where name <> coalesce(standards_collapse(name), name);

update businesses
   set street = null
 where street is not null
   and lower(standards_collapse(street)) in ('not in the register', 'not provided', 'n/a', 'none', '-', '—');

update businesses
   set street = standards_collapse(street)
 where street is not null
   and standards_collapse(street) is not null
   and street <> standards_collapse(street);

-- City and province: only the spelling of the LGU's own name and province is
-- fixed, by the per-tenant step (the names are the tenant's settings); any
-- other value is left for an officer.

-- ── 6. The site's barangay (ED-12) and 7. delivery barangays (ED-15) ───────
-- Per tenant, from its own barangay list: lgu-place-backfill.ts, run by
-- scripts/migrate.ts after the migrations (see the top of this file).

-- ── 8. Imported "amount paid" in centavos too (ED-27) ───────────────────────
-- form.imported.amountPaid was pesos with any decimals. Beside it (kept, for
-- clients that read it) goes amountPaidCentavos, only for an amount with at
-- most two decimals; any other stays pesos-only and is counted.
-- (CASE, not AND: SQL may evaluate the conditions in any order, and a cast
-- of a non-number must never run.)
update applications
   set form = jsonb_set(form, '{imported,amountPaidCentavos}',
                        to_jsonb(((form -> 'imported' ->> 'amountPaid')::numeric * 100)::bigint))
 where case when jsonb_typeof(form -> 'imported' -> 'amountPaid') = 'number'
              and not (form -> 'imported' ? 'amountPaidCentavos')
            then (form -> 'imported' ->> 'amountPaid')::numeric >= 0
             and (form -> 'imported' ->> 'amountPaid')::numeric * 100
               = trunc((form -> 'imported' ->> 'amountPaid')::numeric * 100)
            else false end;

drop function standards_collapse(text);
drop function standards_mobile(text);
