-- 082: the owner's standards decisions (6 Dec 2026; eBPCO's 080, ported), the
-- schema side. Nothing here changes a stored value; permits already issued
-- keep the owner block they were issued with (generated_permits.owner_*,
-- migration 073).
--
-- Runs once in EVERY tenant schema (scripts/migrate.ts: search path = the
-- tenant's schema, then public): every name is unqualified, no begin/commit
-- of its own, and nothing here names an LGU -- the owner's address is the
-- applicant's own city and province as stored.

-- ── 1. New permits print the official name and the 0917 phone shape (EV-11/ED-05)
-- "JUAN SANTOS DELA CRUZ JR.": every part in capitals, the middle name in full
-- (person-name.ts officialName). An imported holder's name from the register,
-- in capitals too. The mobile as "0917 123 4567" when it is a stored
-- 09XXXXXXXXX; anything else as it is. Read only when a permit is generated,
-- so it changes no permit already issued.
--
-- "Barangay X" on the paper, except for a barangay the national list already
-- spells with the word ("Barangay 1 (Pob.)", "Poblacion Barangay I",
-- "Bgy. 10 - Cabugao"): as the list spells it, never "Barangay Barangay 1".
-- The same test as site-address.ts barangayLabel.
create or replace function permit_owner(p_application uuid)
returns table (owner_name text, owner_address text, owner_contact text)
language sql stable as $$
  select translate(upper(coalesce(
           nullif(regexp_replace(trim(a.form -> 'imported' ->> 'holderName'), '\s+', ' ', 'g'), ''),
           nullif(concat_ws(' ', nullif(trim(p.first_name), ''), nullif(trim(p.middle_name), ''),
                                 nullif(trim(p.last_name), ''), nullif(trim(p.suffix), '')), ''))),
           'áéíóúñü', 'ÁÉÍÓÚÑÜ'),
         nullif(concat_ws(', ', nullif(trim(p.street), ''),
                                case when nullif(trim(p.barangay), '') is null then null
                                     when trim(p.barangay) ~* '(^|\s)barangay(\s|$)|^(brgy|bgy|brg)\.?\s'
                                       then trim(p.barangay)
                                     else 'Barangay ' || trim(p.barangay) end,
                                nullif(trim(p.city), ''), nullif(trim(p.province), '')), ''),
         (select case when c ~ '^09[0-9]{9}$'
                      then substr(c, 1, 4) || ' ' || substr(c, 5, 3) || ' ' || substr(c, 8)
                      else c end
            from (select coalesce(nullif(trim(acc.mobile_number), ''),
                                  nullif(trim(p.holder_facts ->> 'mobile'), '')) as c) as contact)
    from applications a
    join applicants p on p.id = coalesce(a.record_holder_id, a.applicant_id)
    left join accounts acc on acc.id = p.account_id
   where a.id = p_application
$$;

-- ── 2. Civil status: Live-in and Annulled, the shared standard's list (ED-16)
-- Sex keeps 'Prefer not to say' (owner).
alter table applicants drop constraint if exists applicants_civil_status_check;
alter table applicants add constraint applicants_civil_status_check
  check (civil_status is null or civil_status in
    ('Single', 'Married', 'Live-in', 'Widowed', 'Separated', 'Annulled', 'Divorced'));

-- ── 3. The day the citizen paid, kept (ED-25) ───────────────────────────────
-- Asked on every proof of payment and, until now, thrown away. A real day,
-- not after the day it was submitted (checked by the API on the Manila day).
alter table payments add column paid_on date;

-- ── 4. The bank's reference number on a bank transfer (ED-30) ───────────────
-- Optional; with a key (letters and digits, capitals) so a reference typed
-- twice is found however it was spaced.
alter table payments
  add column bank_reference text check (bank_reference is null or length(trim(bank_reference)) > 0),
  add column bank_reference_key text
    generated always as (nullif(upper(regexp_replace(coalesce(bank_reference, ''), '[^A-Za-z0-9]', '', 'g')), '')) stored;
create index payments_bank_reference_key_idx on payments (bank_reference_key);
