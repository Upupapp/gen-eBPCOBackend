-- Citizen account verification, and who an account is for (owner request,
-- 2026-10-21): "the user accounts need to be verified first by admin before
-- they can use eBPCO", and "having a business should not be required to
-- create a citizen account".
--
-- Verification follows the eGovPH pattern: anyone may register and sign in,
-- but filing needs a verified account. The citizen uploads a valid government
-- ID; an Administrator (or the Super Admin) compares it with the profile and
-- verifies the account, or returns it with the reason, and the citizen
-- uploads again. A walk-in is verified by the officer who sees the ID at the
-- counter.
--
-- The column DEFAULTS to 'verified' on purpose. Every applicant row that
-- exists today was made before verification began, by self-registration (the
-- testers of the current QA round) or at the counter by an officer, and none
-- of them should lose the ability to file overnight. Only the public sign-up
-- (IdentityService.register) writes 'unsubmitted' for a new account.

alter table applicants
  -- What the citizen said they would mainly apply for at sign-up. A starting
  -- point for the portal, never a restriction: one account files both
  -- residential and business applications (the choice is made again on each
  -- application). Null for accounts made before this existed.
  add column registered_as text
    check (registered_as in ('residential', 'business', 'both')),
  add column verification_status text not null default 'verified'
    check (verification_status in ('unsubmitted', 'pending', 'verified', 'rejected')),
  add column verification_submitted_at timestamptz,
  add column verification_decided_at timestamptz,
  add column verification_decided_by uuid references accounts (id) on delete restrict,
  -- The reason given when the ID was not accepted, shown to the citizen word
  -- for word; or the officer's note on a verification.
  add column verification_note text,
  add column id_type text,
  add column id_number text,
  -- The ID's images live in the object store, like the profile photo: never
  -- the database.
  add column id_front_key text,
  add column id_front_content_type text,
  add column id_back_key text,
  add column id_back_content_type text;

create index applicants_verification_pending_idx
  on applicants (verification_submitted_at) where verification_status = 'pending';

comment on column applicants.id_type is
  'pii:identity:document — the kind of government ID the citizen uploaded for account verification.';
comment on column applicants.id_number is
  'pii:identity:document — the number on that ID, as the citizen typed it.';
comment on column applicants.id_front_key is
  'pii:identity:document — object-store key of the ID image (front).';
comment on column applicants.id_back_key is
  'pii:identity:document — object-store key of the ID image (back), when given.';

-- A new account waiting for verification reaches the people who decide it.
insert into staff_notification_types (type, requires_act) values
  ('citizen-verification-requested', true);
