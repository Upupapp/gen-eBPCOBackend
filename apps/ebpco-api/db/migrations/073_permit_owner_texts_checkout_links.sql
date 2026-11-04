-- 073: the owner as the permit names them, kept on the permit; two
-- requirement texts; and a GCash checkout's link kept only while it is open
-- (design review, 4 Nov 2026).
--
--   1. An issued permit is a legal record: what it says may not change after
--      it is issued. Both portals printed the Owner / Applicant block (name,
--      contact number, address) from the citizen's LIVE profile, so a citizen
--      who edited the profile changed every permit they ever held. The permit
--      now keeps them, as of the day it was generated.
--   2. "Only if applicable: " opened three requirement descriptions, which the
--      "If applicable" tag beside each already says; and the Zoning /
--      Locational Clearance row named the MPDC, an office Castilla does not
--      have: it is the Municipal Planning and Development Office, the MPDO.
--   3. A GCash checkout (071) kept the digest of its page's link for good,
--      and an erasure did not reach it. The link is needed only for the
--      checkout's 30 minutes; after that, and when its applicant is erased,
--      it is cleared. The checkout itself is a payment record and stays.

-- ── 1. The owner, kept on the permit ────────────────────────────────────────
alter table generated_permits
  add column owner_name text,
  add column owner_address text,
  add column owner_contact text;

comment on column generated_permits.owner_name is
  'pii:identity:name — the owner / permittee as the permit names them, kept as issued (migration 073); basis: PD 1096 and the LGU records schedule (a permit record)';
comment on column generated_permits.owner_address is
  'pii:contact:address — the owner''s address as the permit prints it, kept as issued (migration 073); basis: PD 1096 and the LGU records schedule (a permit record)';
comment on column generated_permits.owner_contact is
  'pii:contact:mobile — the owner''s contact number as the permit prints it, kept as issued (migration 073); basis: PD 1096 and the LGU records schedule (a permit record)';

-- The rule, in one place: permit.service.ts and record-import.service.ts read
-- it when they write a permit, and the backfill below applies it to the
-- permits already generated. As both portals printed them until now:
--
--   * the name: first, middle and last, as the Citizen Portal prints it (the
--     Admin Portal left the middle name out);
--   * the address: the applicant's own (street, barangay, city, province),
--     not the site, which the permit prints under Property;
--   * the contact: the account's mobile number. The portals print no email.
--
-- A record imported from the office's register (migration 069) names the
-- person the register wrote, even after an officer links them to a citizen's
-- account: the holder (`record_holder_id`), the name as written, and the
-- mobile number the register gave (`holder_facts`).
create function permit_owner(p_application uuid)
returns table (owner_name text, owner_address text, owner_contact text)
language sql stable as $$
  select coalesce(nullif(trim(a.form -> 'imported' ->> 'holderName'), ''),
                  nullif(concat_ws(' ', nullif(trim(p.first_name), ''), nullif(trim(p.middle_name), ''),
                                        nullif(trim(p.last_name), '')), '')),
         nullif(concat_ws(', ', nullif(trim(p.street), ''), nullif(trim(p.barangay), ''),
                                nullif(trim(p.city), ''), nullif(trim(p.province), '')), ''),
         coalesce(nullif(trim(acc.mobile_number), ''), nullif(trim(p.holder_facts ->> 'mobile'), ''))
    from applications a
    join applicants p on p.id = coalesce(a.record_holder_id, a.applicant_id)
    left join accounts acc on acc.id = p.account_id
   where a.id = p_application
$$;

-- The permits generated before this: from the profile as it stands today,
-- the nearest record there is of what they printed. Only a missing value is
-- filled, so a second run changes nothing. No audit rows, as in 072: this
-- migration, kept by checksum in schema_migrations, is the record of it.
update generated_permits g
   set owner_name = coalesce(g.owner_name, o.owner_name),
       owner_address = coalesce(g.owner_address, o.owner_address),
       owner_contact = coalesce(g.owner_contact, o.owner_contact)
  from (select gp.application_id, x.owner_name, x.owner_address, x.owner_contact
          from generated_permits gp
          cross join lateral permit_owner(gp.application_id) x) o
 where o.application_id = g.application_id
   and (g.owner_name is null or g.owner_address is null or g.owner_contact is null);

-- ── 2. Requirement texts ────────────────────────────────────────────────────
-- The tag says "If applicable"; the description now says only when. Its first
-- letter is capitalised, as it now begins the sentence. Migration 071 wrote
-- the three (the Building Permit's structural design and analysis and soil
-- analysis, the Amendment's structural analysis of the added load).
update document_requirements
   set description = upper(substr(description, 21, 1)) || substr(description, 22),
       updated_at = now()
 where description like 'Only if applicable: %';

-- MPDC -> MPDO, as a whole word, in requirement descriptions only. Migration
-- 043 wrote "Issued by MPDC." on the Building Permit's Zoning / Locational
-- Clearance row; nothing else names the MPDC.
update document_requirements
   set description = regexp_replace(description, '\mMPDC\M', 'MPDO', 'g'),
       updated_at = now()
 where description ~ '\mMPDC\M';

-- Applications already filed keep the checklist they were filed against
-- (`required_documents`), as in 066 and 071: these change new filings and
-- drafts saved again.

-- ── 3. A GCash checkout's link, only while the checkout is open ─────────────
-- `token_hash` is the sha256 of the secret in the link to the checkout page.
-- The page opens for the checkout's 30 minutes (`expires_at`), during which a
-- settled checkout still shows its outcome and a repeated report of it is
-- answered the same. After that the digest protects nothing, so the
-- operational purge (jobs.ts) clears it, as it deletes a spent refresh token;
-- an erasure clears it at once (erasure.service.ts). A checkout still open
-- keeps its link: one past its window is marked Expired first, as opening it
-- would have.
alter table gcash_checkouts alter column token_hash drop not null;

update gcash_checkouts
   set token_hash = null,
       status = case when status = 'Pending' then 'Expired' else status end,
       completed_at = coalesce(completed_at, now())
 where token_hash is not null and expires_at < now();

alter table gcash_checkouts
  add constraint gcash_checkout_link_while_open check (status <> 'Pending' or token_hash is not null);
