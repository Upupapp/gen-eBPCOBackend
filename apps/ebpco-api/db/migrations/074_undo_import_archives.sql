-- 074: undoing a records import archives, never deletes (owner, 2026-11-14:
-- "archives only, no delete").
--
-- Undo used to delete an import's permits, businesses and the holders it
-- created, which was also what freed the permit numbers for a corrected file.
-- The permits and businesses are now archived instead (applications and
-- businesses already carry archived_at). A permit carries it too, so that a
-- permit number stays unique among the permits on record while an archived
-- one, from an undone import, no longer holds the number.

alter table generated_permits add column archived_at timestamptz;

comment on column generated_permits.archived_at is
  'Set when the records import that brought this permit in was undone. The permit stays, as issued; it no longer holds its number, answers no QR check and counts nowhere.';

alter table generated_permits drop constraint generated_permits_permit_number_key;

create unique index generated_permits_number_on_record_idx
  on generated_permits (permit_number) where archived_at is null;
