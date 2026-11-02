-- Permit delivery (owner request, 2026-11-03): the citizen chooses how to
-- receive the permit, clearance or certificate -- pick it up at the office, or
-- have the LGU send it by courier -- as the EODB assessment expects both to be
-- offered. Owner's flow:
--   1. an officer starts the delivery of the issued document,
--   2. records the courier and the tracking number (the citizen sees them),
--   3. the citizen confirms they received it,
--   4. the delivery, and the application, are closed.
--
-- Decisions taken for now ("do what's best"):
--   * The choice is made when applying, and can be changed until the document
--     is handed to the courier.
--   * Delivery is at the applicant's expense, paid to the courier on arrival:
--     the LGU collects nothing for it.
--   * The address is the applicant's own by default, and they may give another,
--     with the name and mobile number of whoever receives it.
--   * The citizen's confirmation closes it. If they never confirm, an officer
--     closes it from the courier's proof of delivery, seven days after the
--     courier delivered it.

-- ── The delivery of one application's document ───────────────────────────────
-- No row: the applicant picks it up (the default, as before). A row: they asked
-- for delivery, and it follows the courier from here.
create table permit_deliveries (
  application_id   uuid        primary key references applications (id) on delete restrict,
  status           text        not null default 'requested'
                     check (status in ('requested', 'out-for-delivery', 'delivered', 'received', 'closed', 'returned')),
  -- Where it goes, and who takes it at the door.
  recipient_name   text        not null check (length(trim(recipient_name)) > 1),
  recipient_mobile text        not null check (recipient_mobile ~ '^(09\d{9}|\+639\d{9})$'),
  address_line     text        not null check (length(trim(address_line)) > 2),
  barangay         text        not null check (length(trim(barangay)) > 0),
  city             text        not null check (length(trim(city)) > 0),
  province         text        not null check (length(trim(province)) > 0),
  postal_code      text        check (postal_code is null or postal_code ~ '^[0-9]{4}$'),
  landmark         text,
  requested_at     timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- Handed to the courier (step 2).
  courier          text,
  tracking_number  text,
  sent_on          date,
  sent_at          timestamptz,
  sent_by          uuid        references accounts (id) on delete restrict,
  -- The courier says it arrived.
  delivered_on     date,
  delivered_recorded_by uuid   references accounts (id) on delete restrict,
  proof_reference  text,
  -- Closed: by the citizen (received) or by an officer (closed).
  received_at      timestamptz,
  closed_at        timestamptz,
  closed_by        uuid        references accounts (id) on delete restrict,
  close_note       text,
  -- The courier could not deliver it; it is back at the office.
  returned_at      timestamptz,
  returned_by      uuid        references accounts (id) on delete restrict,
  return_reason    text,

  constraint delivery_sent_is_recorded check (
    status in ('requested', 'returned')
    or (courier is not null and tracking_number is not null and sent_at is not null and sent_by is not null)
  ),
  constraint delivery_delivered_is_recorded check (
    status not in ('delivered', 'closed') or delivered_on is not null
  ),
  constraint delivery_received_is_recorded check (status <> 'received' or received_at is not null),
  constraint delivery_closed_is_recorded check (status <> 'closed' or (closed_at is not null and closed_by is not null))
);

create index permit_deliveries_open_idx on permit_deliveries (status) where status in ('requested', 'out-for-delivery', 'delivered');

comment on column permit_deliveries.recipient_name is
  'pii:identity:name — who receives the permit at the delivery address; basis: performance of a public task (PD 1096 permit release)';
comment on column permit_deliveries.recipient_mobile is
  'pii:contact:mobile — given to the courier to reach the recipient; basis: performance of a public task (PD 1096 permit release)';
comment on column permit_deliveries.address_line is
  'pii:contact:address — where the permit is delivered; basis: performance of a public task (PD 1096 permit release)';

-- A release by courier: the permit leaves the office with the courier, and the
-- release record names who received it once it arrives.
alter table permit_releases drop constraint if exists permit_releases_method_check;
alter table permit_releases add constraint permit_releases_method_check
  check (method in ('Physical Claim', 'Authorized Representative', 'Courier Delivery'));

-- ── The lifecycle: one more step, for a permit with the courier ──────────────
-- Off the numbered happy path (like Revision Required): pick-up goes Ready for
-- Release -> Released -> Completed as before; delivery goes through here.
insert into lifecycle_statuses (status, sequence, terminal, applicant_status, requires_applicant_action)
values ('Out for Delivery', null, false, 'Ready for Release', false);

insert into lifecycle_transitions (from_status, to_status, actors, requires_scope, preconditions, notifies, ordinal) values
  -- Handed to the courier, from either side of the release preparation. The
  -- notice is written by the delivery itself, with the courier and tracking
  -- number in it, so the move sends none of its own.
  ('Permit Generated',  'Out for Delivery',  array['staff'],     'staff:release',       array['permit-generated', 'delivery-dispatched'], null, 900),
  ('Ready for Release', 'Out for Delivery',  array['staff'],     'staff:release',       array['permit-generated', 'delivery-dispatched'], null, 901),
  -- The citizen confirms they received it: the delivery cycle closes.
  ('Out for Delivery',  'Completed',         array['applicant'], 'applications:write',  array['permit-released'], null, 902),
  -- Never confirmed: an officer closes it from the courier's proof of delivery.
  ('Out for Delivery',  'Released',          array['staff'],     'staff:release',       array['permit-released'], 'released', 903),
  -- Back at the office: the citizen claims it there, or asks for delivery again.
  ('Out for Delivery',  'Ready for Release', array['staff'],     'staff:release',       array['delivery-returned'], 'ready-for-release', 904);

-- ── What the citizen is told ─────────────────────────────────────────────────
insert into notification_types (type, category, requires_action, server_generated) values
  ('out-for-delivery', 'permitStatus', false, true),
  ('permit-delivered', 'permitStatus', true, true);
