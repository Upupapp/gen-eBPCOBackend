-- 083: names stored in ALL CAPS are written in normal case (owner decision
-- ED-03, 6 Dec 2026; eBPCO's 081, ported). LIVE DATA: runs only in a deploy
-- the owner approves, after a backup and the pre-check count in
-- docs/BACKFILLS-081.md (section 083).
--
-- Runs once in EVERY tenant schema (scripts/migrate.ts: search path = the
-- tenant's schema, then public): every name is unqualified, so the helpers
-- are made, used and dropped in the tenant's own schema, and nothing here
-- names an LGU.
--
-- "JUAN" -> "Juan", "DE LOS SANTOS" -> "De Los Santos", "PEÑA" -> "Peña",
-- "O'NEIL" -> "O'Neil", "SANTOS III" -> "Santos III": the same rule as the API's
-- normaliser (common/standards/person-name.ts titleCase), which now does this
-- on every save. Only applicants' name parts (citizens and record holders);
-- the suffix column is already Jr./Sr./II-V. Issued permits keep their owner
-- block as issued; a register's "name as written" (form.imported.holderName)
-- is evidence and is not touched.
--
-- Only a part that is surely a name in capitals is changed: two or more
-- letters, no lower-case letter, and nothing but letters, spaces, hyphens,
-- apostrophes and periods. Any other part in capitals (digits, slashes, ...)
-- is LEFT AS IT IS and counted for an officer. Safe to re-run, in any schema:
-- the helpers are created or replaced and dropped, and a row is written only
-- when a part really changes ("III" alone stays "III" and is not rewritten).

create or replace function standards_lower(p_value text) returns text
language sql immutable as $$ select translate(lower(p_value), 'ÁÉÍÓÚÑÜ', 'áéíóúñü') $$;

create or replace function standards_upper(p_value text) returns text
language sql immutable as $$ select translate(upper(p_value), 'áéíóúñü', 'ÁÉÍÓÚÑÜ') $$;

create or replace function standards_recase(p_value text) returns text
language plpgsql immutable as $$
declare
  v_low    text := standards_lower(p_value);
  v_result text := '';
  v_prev   text := ' ';
  v_char   text;
  v_words  text[];
begin
  for i in 1 .. char_length(v_low) loop
    v_char := substr(v_low, i, 1);
    if v_prev in (' ', '-', '''', '’') then
      v_result := v_result || standards_upper(v_char);
    else
      v_result := v_result || v_char;
    end if;
    v_prev := v_char;
  end loop;
  -- Roman numerals stay in capitals.
  v_words := string_to_array(v_result, ' ');
  for i in 1 .. coalesce(array_length(v_words, 1), 0) loop
    if lower(v_words[i]) ~ '^(ii|iii|iv|vi)\.?$' then
      v_words[i] := upper(v_words[i]);
    end if;
  end loop;
  return array_to_string(v_words, ' ');
end;
$$;

-- Surely a name in capitals AND written differently once re-cased.
create or replace function standards_sure_caps(p_value text) returns boolean
language sql immutable as $$
  select p_value is not null
     and p_value = standards_upper(p_value)
     and p_value ~ '^[A-Za-zÁÉÍÓÚÑÜáéíóúñü .''’-]+$'
     and char_length(regexp_replace(p_value, '[^A-Za-zÁÉÍÓÚÑÜáéíóúñü]', '', 'g')) >= 2
     and standards_recase(p_value) <> p_value
$$;

update applicants
   set first_name  = case when standards_sure_caps(first_name)  then standards_recase(first_name)  else first_name  end,
       middle_name = case when standards_sure_caps(middle_name) then standards_recase(middle_name) else middle_name end,
       last_name   = case when standards_sure_caps(last_name)   then standards_recase(last_name)   else last_name   end
 where standards_sure_caps(first_name) or standards_sure_caps(middle_name) or standards_sure_caps(last_name);

drop function standards_sure_caps(text);
drop function standards_recase(text);
drop function standards_upper(text);
drop function standards_lower(text);
