-- 072: how long a permit is valid and which office issued it, when the
-- officer generating it does not say (finding of 4 Nov 2026).
--
-- POST /staff/applications/:id/permit takes `expiresOn` and `approvingOffice`
-- as optional. The Admin Portal's form always sends them; a permit generated
-- any other way was saved without them, and printed "Not recorded by the
-- office" and "Not on file" (six test Fencing Permits on live,
-- FP-2026-000001..6). The API now defaults both (permit.service.ts):
--
--   * the validity, from the type's `validity_months` below, counted from the
--     day of issue in Manila;
--   * the office, from the office that issues the type (issuing-office.ts,
--     `issuingOfficeFor`): the Zoning Administrator's for a Zoning /
--     Locational Clearance, the Office of the Building Official for every
--     other type. The names are the public website's.
--
-- And this migration applies the same rule to the permits generated before it.

-- ── 1. Each permit type's validity ──────────────────────────────────────────
-- As the public website (eBPCO-Website, permits.data.ts `validity`) and the
-- Citizen Portal (requirements-catalog.ts `validityMonths`) both state it:
-- twelve months for the Building Permit, the Zoning / Locational Clearance,
-- the accessory permits and the Sign Permit; six for the Demolition, Fencing
-- and Excavation Permits. Null, no fixed expiry: the Certificate of Occupancy
-- ("valid for the life of the structure unless its use, occupancy, or
-- ownership changes"), the BFP's FSEC and FSIC (valid for the plans evaluated;
-- required once) and the retired Business Permit, whose validity this office
-- never published. Nothing is invented for them: a permit of such a type keeps
-- no expiry date.
alter table permit_types
  add column validity_months integer check (validity_months between 1 and 120);

comment on column permit_types.validity_months is
  'How long a permit of this type is valid from its day of issue, in months; the default expiry of a generated permit (migration 072). Null: no fixed expiry.';

update permit_types set validity_months = 12
 where permit_type in ('Building Permit', 'Zoning / Locational Clearance', 'Architectural Permit',
                       'Civil / Structural Permit', 'Electrical Permit', 'Mechanical Permit', 'Sanitary Permit',
                       'Plumbing Permit', 'Electronics Permit', 'Interior Design Permit', 'Sign Permit');

update permit_types set validity_months = 6
 where permit_type in ('Demolition Permit', 'Fencing Permit', 'Excavation Permit');

-- ── 2. The permits generated without them ───────────────────────────────────
-- The same rule as the API's: issued_date's day in Manila plus the type's
-- months (PostgreSQL's month arithmetic, as permit.service.ts `validUntil`
-- asks it), and the issuing office by type (`issuingOfficeFor`). Only a
-- missing value is filled, so a value an officer set is never changed and a
-- second run changes nothing.
--
-- Records imported from the office's files (migration 069, `import_id`) are
-- left as their file gave them: what the paper said is the record.
--
-- No audit rows are written or removed. The audit chain is hash-linked by the
-- application (audit.service.ts), so a row a migration wrote would not be part
-- of it; each permit's `permit.generated` entry still records what was sent at
-- the time, and this migration, applied once and kept by checksum in
-- schema_migrations, is the record of the repair.
update generated_permits g
   set expires_on = ((g.issued_date at time zone 'Asia/Manila')::date + pt.validity_months * interval '1 month')::date
  from applications a
  join permit_types pt on pt.permit_type = a.permit_type
 where a.id = g.application_id
   and a.import_id is null
   and g.expires_on is null
   and pt.validity_months is not null;

update generated_permits g
   set approving_office = case when a.permit_type = 'Zoning / Locational Clearance'
                               then 'Municipal Planning and Development Office (Zoning Administrator)'
                               else 'Office of the Building Official (Municipal Engineering Office)' end
  from applications a
 where a.id = g.application_id
   and a.import_id is null
   and nullif(trim(g.approving_office), '') is null;
