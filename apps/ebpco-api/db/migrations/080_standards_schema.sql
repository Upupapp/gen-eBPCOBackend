-- 080: the standards round (6 Dec 2026; eBPCO's 078, ported) -- the columns
-- and rules the data standard needs. The data backfills are in 081, apart, so
-- the owner can read what each one changes (docs/BACKFILLS-081.md has every
-- pre-check count).
--
-- Runs once in EVERY tenant schema (scripts/migrate.ts pins the search path
-- to the tenant's schema, then public): every name here is unqualified, so it
-- lands in the tenant's own tables. No begin/commit of its own (that would end
-- the migrator's transaction and its search path). Names no LGU: a site's
-- barangay is checked against the tenant's own list in TypeScript, not here.
--
-- Nothing here deletes data. A date that cannot be read as a real day keeps
-- its typed text in a side column for an officer.

-- ── 1. The name suffix (ED-01) ──────────────────────────────────────────────
-- Jr., Sr., II, III, IV, V (or as typed), its own part, never inside the last
-- name. Every save path normalises it (common/standards/person-name.ts).
alter table applicants
  add column suffix text check (suffix is null or length(trim(suffix)) > 0);
comment on column applicants.suffix is
  'pii:identity:name — the name suffix (Jr., Sr., II, III, IV, V); basis: PD 1096 permit issuance (standards round, migration 080)';

-- ── 2. Dates that are only a day are DATE (ED-24) ───────────────────────────
-- applicants.date_of_birth and record_claims.date_issued were TEXT checked by
-- a pattern only, so "2001-02-30" could be stored. A value that is not a real
-- day is NOT thrown away: its text is kept in `*_as_typed` and the date is
-- left empty for an officer to correct (pre-check count in BACKFILLS-081.md).
create function standards_real_day(p_value text) returns date
language plpgsql immutable as $$
begin
  if p_value is null or p_value !~ '^\d{4}-\d{2}-\d{2}$' then
    return null;
  end if;
  if to_char(p_value::date, 'YYYY-MM-DD') <> p_value then
    return null;
  end if;
  return p_value::date;
exception when others then
  return null;
end;
$$;

alter table applicants add column date_of_birth_as_typed text;
comment on column applicants.date_of_birth_as_typed is
  'pii:identity:birthdate — a date of birth typed before migration 080 that is not a real day, kept for an officer to correct; basis: PD 1096 permit issuance';
update applicants
   set date_of_birth_as_typed = date_of_birth
 where date_of_birth is not null and standards_real_day(date_of_birth) is null;
alter table applicants drop constraint if exists applicants_date_of_birth_check;
alter table applicants
  alter column date_of_birth type date using standards_real_day(date_of_birth);

alter table record_claims add column date_issued_as_typed text;
update record_claims
   set date_issued_as_typed = date_issued
 where date_issued is not null and standards_real_day(date_issued) is null;
alter table record_claims
  alter column date_issued type date using standards_real_day(date_issued);

drop function standards_real_day(text);

-- ── 3. Identifier keys (ED-29) ──────────────────────────────────────────────
-- Letters and digits only, upper case, beside the typed value: "BP 2019-0412"
-- and "bp2019-0412" are one number. Generated, so they can never drift from
-- the value; every lookup and duplicate check compares these
-- (common/standards/identifier.ts holds the same rule in TypeScript).
-- Not unique: numbers already stored twice stay as they are, listed for an
-- officer by the collision queries in BACKFILLS-081.md.
alter table businesses
  add column registration_number_key text
    generated always as (nullif(upper(regexp_replace(coalesce(registration_number, ''), '[^A-Za-z0-9]', '', 'g')), '')) stored;
create index businesses_registration_number_key_idx on businesses (registration_number_key);

alter table generated_permits
  add column permit_number_key text
    generated always as (nullif(upper(regexp_replace(coalesce(permit_number, ''), '[^A-Za-z0-9]', '', 'g')), '')) stored;
create index generated_permits_permit_number_key_idx on generated_permits (permit_number_key);

alter table payments
  add column official_receipt_number_key text
    generated always as (nullif(upper(regexp_replace(coalesce(official_receipt_number, ''), '[^A-Za-z0-9]', '', 'g')), '')) stored;
create index payments_official_receipt_number_key_idx on payments (official_receipt_number_key);

-- ── 4. The site's barangay (ED-12) ──────────────────────────────────────────
-- Chosen from the LGU's own barangay list (the configured LGU's barangays
-- from the national list, checked by the API: site-address.ts), with the
-- street/purok as text; the one-line `location` is built from them. The list
-- is a setting, not a constant, so the column checks only that it is not
-- blank. Null = not known (yet): the per-tenant backfill (scripts/migrate.ts,
-- lgu-place-backfill.ts) fills it only where the location names one of that
-- tenant's barangays for sure.
alter table applications
  add column site_barangay text check (site_barangay is null or length(trim(site_barangay)) > 0),
  add column site_street text check (site_street is null or length(trim(site_street)) > 0);
create index applications_site_barangay_idx on applications (site_barangay);
comment on column applications.site_barangay is
  'pii:identity:address — the site''s barangay from the LGU''s barangay list (migration 080), null when not known; basis: PD 1096 permit issuance';
comment on column applications.site_street is
  'pii:identity:address — the site''s street/purok text (migration 080); basis: PD 1096 permit issuance';

-- ── 5. A business's street may be unknown (ED-13, ED-37) ────────────────────
-- The records import wrote the placeholder "Not in the register" because the
-- column was NOT NULL. Unknown is null (shown "—"); 081 moves the placeholders.
alter table businesses alter column street drop not null;
alter table businesses add constraint businesses_street_not_blank
  check (street is null or length(trim(street)) > 0) not valid;

-- ── 6. The application number's year is Manila's (ED-22) ────────────────────
-- Nothing to do here: since 079 the number is formatted in TypeScript from the
-- LGU's settings and the counter comes from next_application_counter, which
-- callers give the middle of the Manila year (references.ts,
-- manilaReferenceInstant). 064's next_application_reference stays unused and
-- untouched.

-- ── 7. What a permit prints about its owner (073), with the suffix ──────────
-- The name gains the suffix (its own part since this migration); the address
-- says "Barangay X", as papers do. Casing and the phone shape are unchanged
-- (the owner decides those). Only permits generated from now on read it.
create or replace function permit_owner(p_application uuid)
returns table (owner_name text, owner_address text, owner_contact text)
language sql stable as $$
  select coalesce(nullif(trim(a.form -> 'imported' ->> 'holderName'), ''),
                  nullif(concat_ws(' ', nullif(trim(p.first_name), ''), nullif(trim(p.middle_name), ''),
                                        nullif(trim(p.last_name), ''), nullif(trim(p.suffix), '')), '')),
         nullif(concat_ws(', ', nullif(trim(p.street), ''),
                                'Barangay ' || nullif(trim(p.barangay), ''),
                                nullif(trim(p.city), ''), nullif(trim(p.province), '')), ''),
         coalesce(nullif(trim(acc.mobile_number), ''), nullif(trim(p.holder_facts ->> 'mobile'), ''))
    from applications a
    join applicants p on p.id = coalesce(a.record_holder_id, a.applicant_id)
    left join accounts acc on acc.id = p.account_id
   where a.id = p_application
$$;

-- ── 8. "Wholesale" leaves the category check only if nothing holds it (ED-18)
-- The API has offered 8 categories since 041; the check still allowed a 9th.
-- Fails safe: when any business holds "Wholesale", the check is left as it
-- is and the migration still applies (pre-check count in BACKFILLS-081.md).
do $$
begin
  if not exists (select 1 from businesses where category = 'Wholesale') then
    alter table businesses drop constraint businesses_category_check;
    alter table businesses add constraint businesses_category_check check (category in
      ('Retail', 'Food Service', 'Services', 'Manufacturing', 'Other',
       'Construction', 'Transport', 'Agriculture'));
  end if;
end;
$$;

-- ── 9. An expired application reads "Expired" to the citizen (EV-01) ─────────
-- The table holds the applicant-visible projection beside the code's
-- (lifecycle.ts) so the two cannot disagree; both now say Expired.
update lifecycle_statuses set applicant_status = 'Expired'
 where status = 'Expired' and applicant_status = 'Rejected';
