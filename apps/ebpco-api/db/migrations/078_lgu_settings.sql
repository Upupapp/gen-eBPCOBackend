-- 078: the LGU as settings, not code (docs/LGU-SETTINGS.md).
--
-- Until now the system was written for one municipality: its barangays, its
-- name, its offices, its number formats and its colours were constants. They
-- are now one settings row an administrator edits, plus the files that go
-- with it (seal, photo, blank forms). The place itself is named by its PSGC
-- code; its name, province, region and barangays are read from the national
-- list the API ships with (src/modules/places/data/psgc.json), not stored.
--
-- No row is inserted. A new database is "not configured": every group reads
-- its default, and writes that need an address are refused until an
-- administrator chooses the LGU. An existing deployment is configured once,
-- with `npm run seed:lgu -- lgu-presets/<name>` or on the Settings page.

-- ── The settings: one row ───────────────────────────────────────────────────
-- Single-row by constraint, as audit_chain_head is (009). The editable groups
-- are jsonb: they are replaced whole by one PUT, validated by the API before
-- they get here, and read whole; nothing queries inside them.
create table lgu_settings (
  id             integer     primary key default 1,
  psgc_code      text        not null,
  system_name    text        not null,
  tagline        text        not null default '',
  short_code     text        not null,
  colours        jsonb       not null,
  contact        jsonb       not null,
  offices        jsonb       not null,
  signatories    jsonb       not null,
  number_formats jsonb       not null,
  updated_at     timestamptz not null default now(),
  updated_by     uuid        references accounts (id),

  constraint lgu_settings_is_a_single_row check (id = 1),
  constraint lgu_settings_psgc_code_shape check (psgc_code ~ '^[0-9]{9}$'),
  constraint lgu_settings_short_code_shape check (short_code ~ '^[A-Z]{2,6}$'),
  constraint lgu_settings_groups_are_objects check (
    jsonb_typeof(colours) = 'object' and jsonb_typeof(contact) = 'object'
    and jsonb_typeof(offices) = 'object' and jsonb_typeof(signatories) = 'object'
    and jsonb_typeof(number_formats) = 'object')
);

comment on table lgu_settings is
  'The LGU this deployment serves, as an administrator set it (docs/LGU-SETTINGS.md). At most one row; none until the LGU is set up.';
comment on column lgu_settings.contact is
  'The LGU''s own public contact details (office address, trunk line, general email, website) — not personal data.';
comment on column lgu_settings.offices is
  'Each office''s name and its public contact details (office email, phone, hours, address) — not personal data.';
comment on column lgu_settings.signatories is
  'pii:official:signatory — the name and title of the official who signs for each office, printed on permits as a public act of that office.';

-- ── The files: seal, photo, one PDF per form ────────────────────────────────
-- The bytes live in the object store, never here (as documents and profile
-- photos). `sha256` is of the stored bytes and is the `v` in the public URL,
-- so a new file is a new URL and a client may cache one forever.
create table lgu_files (
  slot          text        primary key,
  object_key    text        not null,
  content_type  text        not null,
  byte_size     integer     not null check (byte_size > 0),
  sha256        text        not null check (sha256 ~ '^[0-9a-f]{64}$'),
  updated_at    timestamptz not null default now(),
  updated_by    uuid        references accounts (id),

  constraint lgu_files_slot_known check (slot in ('seal', 'photo') or slot like 'form:%'),
  constraint lgu_files_content_type check (
    (slot in ('seal', 'photo') and content_type in ('image/png', 'image/jpeg'))
    or (slot like 'form:%' and content_type = 'application/pdf'))
);

comment on table lgu_files is
  'The LGU''s seal, photo and blank forms: references into the object store, not personal data.';
