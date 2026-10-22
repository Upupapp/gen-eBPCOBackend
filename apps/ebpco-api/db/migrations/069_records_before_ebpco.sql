-- Records before eBPCO (owner request, 2026-10-23): the Municipality imports
-- the permits it issued and the businesses it registered before eBPCO, they
-- show throughout the system clearly marked as imported, and a citizen who
-- registers is matched to theirs -- by an officer, never automatically -- and
-- then sees them on their account.
--
-- What is imported is FINISHED history only: issued permits, clearances and
-- certificates, and the business registry. Applications still in progress on
-- paper are finished on paper or filed anew in eBPCO.

-- ── An import: one uploaded file ─────────────────────────────────────────────
create table record_imports (
  id            uuid        primary key default gen_random_uuid(),
  ref           text        not null unique,
  kind          text        not null check (kind in ('permits', 'businesses')),
  file_name     text        not null,
  file_sha256   text,
  -- How the officer read the file: the column each field came from, and the
  -- permit-type labels mapped to eBPCO's types.
  columns       jsonb       not null default '{}'::jsonb,
  row_count     integer     not null default 0 check (row_count >= 0),
  -- imported / updated / skipped / error, by permit type and year.
  counts        jsonb       not null default '{}'::jsonb,
  created_by    uuid        not null references accounts (id) on delete restrict,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  undone_at     timestamptz,
  undone_by     uuid references accounts (id) on delete restrict,
  undo_reason   text
);

-- One answer per row: a batch sent twice gets the same answers, never a second record.
create table record_import_rows (
  import_id      uuid    not null references record_imports (id) on delete cascade,
  row_number     integer not null check (row_number > 0),
  outcome        text    not null check (outcome in ('imported', 'updated', 'skipped', 'error')),
  message        text,
  application_id uuid references applications (id) on delete set null,
  business_id    uuid references businesses (id) on delete set null,
  payload        jsonb   not null default '{}'::jsonb,
  primary key (import_id, row_number)
);

create sequence record_import_ref_seq;
-- A reference for each imported permit record, apart from eBPCO's own E-BPCO-… numbers.
create sequence pre_ebpco_reference_seq;

-- ── The person a record belongs to ───────────────────────────────────────────
-- A record holder is an applicant record with no usable account: the person
-- named in the register. When an officer confirms that a citizen's account is
-- that person, the holder's records move to the citizen and the holder points
-- at them (merged_into). The name is kept as written; `name_key` is the
-- normalised form used to suggest matches.
alter table applicants
  add column record_holder boolean not null default false,
  add column name_key text,
  add column merged_into uuid references applicants (id) on delete restrict,
  add column merged_at timestamptz,
  add column merged_by uuid references accounts (id) on delete restrict,
  -- What the register says about the holder that has no column of its own here
  -- (the mobile number and email as written), for suggesting matches.
  add column holder_facts jsonb,
  add column created_by_import uuid;

create index applicants_name_key_idx on applicants (name_key) where name_key is not null;

alter table applicants
  add constraint applicants_created_by_import_fk foreign key (created_by_import) references record_imports (id) on delete set null;

comment on column applicants.record_holder is
  'A person named in an imported register (records before eBPCO), with no sign-in account of their own.';

-- ── Imported permits and businesses ──────────────────────────────────────────
-- `record_holder_id`: the holder the import gave it, kept when an officer links
-- the holder to a citizen (the record then belongs to the citizen), so a link
-- made in error can be undone record for record.
alter table applications
  add column import_id uuid references record_imports (id) on delete restrict,
  add column source_ref text,
  add column record_holder_id uuid references applicants (id) on delete restrict;

create index applications_import_idx on applications (import_id) where import_id is not null;

alter table businesses
  add column import_id uuid references record_imports (id) on delete restrict,
  add column source_ref text,
  add column record_holder_id uuid references applicants (id) on delete restrict;

-- An imported permit is history: it is created already Completed, dated when it
-- was issued, and only an import may do that. Everything else still starts at
-- Draft or Submitted.
create or replace function enforce_initial_status() returns trigger as $$
begin
  if new.import_id is not null then
    if new.lifecycle_status <> 'Completed' then
      raise exception 'an imported record is created Completed, not %', new.lifecycle_status
        using errcode = 'check_violation';
    end if;
    insert into application_transitions (application_id, from_status, to_status, actor_account_id, office, remarks, occurred_at)
    values (new.id, null, 'Completed', new.created_by, 'Records before eBPCO',
            'Issued before eBPCO; imported from the Municipality''s register.', coalesce(new.submitted_at, now()));
    return new;
  end if;
  if new.lifecycle_status not in ('Draft', 'Submitted') then
    raise exception 'an application may not be created at status %', new.lifecycle_status
      using errcode = 'check_violation';
  end if;
  insert into application_transitions (application_id, from_status, to_status, actor_account_id)
  values (new.id, null, new.lifecycle_status, new.created_by);
  return new;
end;
$$ language plpgsql;

-- ── A citizen's claim of an imported record ──────────────────────────────────
create table record_claims (
  id             uuid        primary key default gen_random_uuid(),
  account_id     uuid        not null references accounts (id) on delete restrict,
  permit_number  text        not null,
  date_issued    text,
  or_number      text,
  -- The imported permit it names, when one does; null when nothing matches (still
  -- shown to the officer, who may find it by other means).
  application_id uuid references applications (id) on delete set null,
  status         text        not null default 'pending' check (status in ('pending', 'confirmed', 'rejected')),
  note           text,
  created_at     timestamptz not null default now(),
  decided_at     timestamptz,
  decided_by     uuid references accounts (id) on delete restrict
);

create index record_claims_pending_idx on record_claims (created_at) where status = 'pending';

-- An officer is told when a citizen claims an earlier record.
insert into staff_notification_types (type, requires_act) values ('record-claimed', true);

-- An officer's "not the same person" for a suggested match: it is not suggested again.
create table record_match_dismissals (
  holder_id     uuid        not null references applicants (id) on delete cascade,
  applicant_id  uuid        not null references applicants (id) on delete cascade,
  dismissed_by  uuid        not null references accounts (id) on delete restrict,
  dismissed_at  timestamptz not null default now(),
  primary key (holder_id, applicant_id)
);

comment on column record_imports.file_name is
  'pii:content:file-name — the office''s own name for the register file, which may name a person; basis: performance of a public task (PD 1096 records)';
comment on column applicants.holder_facts is
  'pii:contact:mobile-email — what an imported register says about the holder (mobile, email, suffix); basis: performance of a public task (PD 1096 records)';
