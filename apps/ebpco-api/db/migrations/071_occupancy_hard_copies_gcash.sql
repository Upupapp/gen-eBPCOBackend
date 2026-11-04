-- 071: the LGU's initial findings (4 Nov 2026).
--
--   1. "If applicable" documents. Road Clearance, the Approved Construction
--      Safety and Health Program, the Soil Analysis and the Structural Design
--      and Analysis are not asked of every Building Permit: each applies only
--      to some projects, as the Office of the Building Official advises. They
--      stay on the checklist, no longer required, with a description saying
--      when they apply. Same for the Amendment's structural analysis of the
--      added load.
--   2. How many hard copies each document needs. Hard copies are up to the
--      LGU, which may do away with them, so the default is none (online only);
--      the BFP is the exception and requires one, so every document checked at
--      the Fire Safety stage defaults to one copy, with a note on where to
--      bring it. The Permit types editor changes both.
--   3. GCash, as the Municipality's eBPLS already accepts it. Only a TEST
--      provider is built: a real one needs the LGU's merchant account. A
--      GCash payment is lodged through the same path as any citizen payment
--      (Pending Verification, then the Cashier verifies it).
--
-- The use or character of occupancy (NBC groups A-J) is asked on the
-- application itself (`applications.form.occupancyGroup`) and needs no column.
--
-- Applications already filed keep the checklist they were filed against
-- (`required_documents`); this changes only new filings and drafts that are
-- saved again.

-- ── 1. If-applicable documents (Building Permit) ───────────────────────────────
update document_requirements
   set required = false,
       description = 'Only if applicable: for structures that need structural computations, as the Office of the Building Official advises.',
       updated_at = now()
 where permit_type = 'Building Permit' and application_action = 'New' and code = 'bpnc-structural-design-analysis';

update document_requirements
   set required = false,
       description = 'Only if applicable: when the structural design or the Building Official calls for it.',
       updated_at = now()
 where permit_type = 'Building Permit' and application_action = 'New' and code = 'bpnc-soil-analysis';

update document_requirements
   set required = false,
       description = 'Not required for the building permit since NBCDO Memorandum Circular No. 02, s. 2026. Your contractor files the CSHP with DOLE before construction starts; attach the approved CSHP here only if you already have it.',
       updated_at = now()
 where permit_type = 'Building Permit' and application_action = 'New' and code = 'bpnc-construction-safety-health';

update document_requirements
   set required = false,
       description = 'Issued by DPWH or the Provincial Engineering Office. Only if the project is along, or opens onto, a national or provincial road.',
       updated_at = now()
 where permit_type = 'Building Permit' and application_action = 'New' and code = 'bpnc-road-clearance';

update document_requirements
   set required = false,
       description = 'Only if applicable: when the added load needs structural computations, as the Office of the Building Official advises.',
       updated_at = now()
 where permit_type = 'Building Permit' and application_action = 'Amendment' and code = 'addition-struct-plan';

-- ── 2. Hard copies ──────────────────────────────────────────────────────────────
alter table document_requirements
  add column hard_copies smallint not null default 0,
  add column hard_copy_note text,
  add constraint document_requirements_hard_copies_range check (hard_copies between 0 and 20),
  add constraint document_requirements_hard_copy_note_length
    check (hard_copy_note is null or (length(trim(hard_copy_note)) > 0 and length(hard_copy_note) <= 200));

-- The BFP's documents: the FSEC on every Building Permit action, the
-- Certificate of Occupancy's FSCCR, and the retired BFP types' own rows.
update document_requirements
   set hard_copies = 1,
       hard_copy_note = 'The BFP requires a hard copy. Submit it at the Castilla Fire Station.'
 where stage = 'Fire Safety';

-- ── 3. GCash ────────────────────────────────────────────────────────────────────
-- The vocabulary lives in the check constraints (021): a method needs code,
-- not a row, and this one now has code.
alter table payments drop constraint payments_method_check;
alter table payments add constraint payments_method_check
  check (method in ('Bank Transfer', 'Onsite', 'GCash'));

alter table payment_methods drop constraint payment_methods_method_check;
alter table payment_methods add constraint payment_methods_method_check
  check (method in ('Bank Transfer', 'Onsite', 'GCash'));

insert into payment_methods (method, label, active, instructions) values
  ('GCash', 'GCash', true, 'Pay online with GCash. You are sent to the GCash checkout.')
on conflict (method) do nothing;

-- One attempt to pay an Order of Payment through GCash. The applicant is sent
-- to the provider's checkout page with a one-time link (`token_hash` keeps
-- only the sha256 of its secret); a paid checkout lodges the payment, which
-- the Cashier then verifies like any other.
create table gcash_checkouts (
  id                   uuid        primary key default gen_random_uuid(),
  application_id       uuid        not null references applications (id) on delete restrict,
  order_of_payment_id  uuid        not null references orders_of_payment (id) on delete restrict,
  amount_centavos      numeric     not null check (amount_centavos > 0 and scale(amount_centavos) = 0),
  reference            text        not null unique check (reference ~ '^GC-TEST-[A-Z0-9]{10}$'),
  token_hash           text        not null check (token_hash ~ '^[0-9a-f]{64}$'),
  status               text        not null default 'Pending'
                         check (status in ('Pending', 'Paid', 'Failed', 'Cancelled', 'Expired')),
  -- Only the test provider exists; a live one adds its mode with its code.
  mode                 text        not null default 'test' check (mode in ('test')),
  created_by           uuid        not null references accounts (id) on delete restrict,
  created_at           timestamptz not null default now(),
  expires_at           timestamptz not null,
  completed_at         timestamptz,
  -- The payment a paid checkout lodged.
  payment_id           uuid        unique references payments (id) on delete restrict,

  constraint gcash_checkout_expires_after_creation check (expires_at > created_at),
  constraint gcash_checkout_completed_when_settled check ((status = 'Pending') = (completed_at is null)),
  constraint gcash_checkout_paid_lodges_a_payment check ((status = 'Paid') = (payment_id is not null))
);

create index gcash_checkouts_application_idx on gcash_checkouts (application_id);

-- ── The delivery address's barangay, tagged as 070 tagged the rest of it ────────
comment on column permit_deliveries.barangay is
  'pii:contact:address — the barangay the permit is delivered to; basis: performance of a public task (PD 1096 permit release)';
