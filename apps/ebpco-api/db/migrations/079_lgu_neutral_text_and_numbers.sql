-- 079: what the database itself said about one LGU, made true of any.
--
-- Two kinds of thing, both following from 078 (the LGU as settings):
--
-- 1. Text earlier migrations seeded for Castilla: checklist descriptions and
--    hard-copy notes that send an applicant to "the Castilla Fire Station" or
--    say "the Municipality" (wrong for a city). Rewritten in place to neutral
--    wording ("the local BFP fire station", "the LGU"), because these rows are
--    the LGU's editable checklist and an administrator may already have
--    changed them: a plain replace() touches only the sentences still as
--    seeded and leaves an edited one alone. Applications keep the checklist
--    they were filed against (`applications.required_documents`, a snapshot
--    by design) and are not touched.
--
-- 2. The application number. 064's next_application_reference() wrote the
--    E-BPCO-YYYY-NNNNNN form in SQL; the form is now a setting, built in
--    TypeScript (lgu-settings/domain/number-format.ts). This adds the
--    function that only issues the counter, from the same 'APP' series, so
--    numbers continue where they were. The old function stays, unused, for any
--    database client still calling it; applied migrations are never edited.

-- ── 1. Neutral seeded text ──────────────────────────────────────────────────
update document_requirements
   set description = replace(replace(description,
         'the Castilla Fire Station', 'the local BFP fire station'),
         'not by the Municipality', 'not by the LGU')
 where description like '%Castilla Fire Station%' or description like '%not by the Municipality%';

update document_requirements
   set description = replace(description, 'issued by the Municipality before eBPCO', 'issued by the LGU before eBPCO')
 where description like '%issued by the Municipality before eBPCO%';

update document_requirements
   set hard_copy_note = replace(hard_copy_note, 'the Castilla Fire Station', 'the local BFP fire station')
 where hard_copy_note like '%Castilla Fire Station%';

-- The opening line of an imported record's history (069). Rows already written
-- are history and stay as they read; new ones read neutrally.
create or replace function enforce_initial_status() returns trigger as $$
begin
  if new.import_id is not null then
    if new.lifecycle_status <> 'Completed' then
      raise exception 'an imported record is created Completed, not %', new.lifecycle_status
        using errcode = 'check_violation';
    end if;
    insert into application_transitions (application_id, from_status, to_status, actor_account_id, office, remarks, occurred_at)
    values (new.id, null, 'Completed', new.created_by, 'Records before eBPCO',
            'Issued before eBPCO; imported from the LGU''s register.', coalesce(new.submitted_at, now()));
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

-- ── 2. The application counter, without the format ──────────────────────────
-- The year is read from the argument exactly as 064's function reads it; the
-- caller passes the middle of the Manila year (references.ts,
-- manilaReferenceInstant), so UTC and Manila agree on it.
create or replace function next_application_counter(p_at timestamptz) returns bigint as $$
declare
  v_year int := extract(year from p_at at time zone 'UTC');
  v_last bigint;
begin
  insert into document_number_sequences (series, year, last_issued)
  values ('APP', v_year, 1)
  on conflict (series, year)
    do update set last_issued = document_number_sequences.last_issued + 1
  returning last_issued into v_last;
  return v_last;
end;
$$ language plpgsql;
