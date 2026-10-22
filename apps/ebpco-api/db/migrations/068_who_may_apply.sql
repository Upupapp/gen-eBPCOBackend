-- Who may apply for each permit type (owner request, 2026-10-23: "some permit
-- types are only for businesses, some for private/residential only, and some
-- can be both -- research and apply what is best").
--
-- The research answer is that none is restricted by law. PD 1096 Sec. 301 and
-- its 2004 Revised IRR speak of "any person, firm or corporation" for every
-- permit and accessory permit; the national forms (NBC Form B-07 included)
-- carry the "for construction owned by an enterprise" block for either kind of
-- owner; and no Sorsogon or Bicol OBO checklist read asks for a business
-- registration for any of them. A Sign Permit is mostly a business's, but the
-- DPWH Additional Rules on Signs (Sec. 2.1.1) say "any person", and a doctor's
-- sign at a home clinic is filed by the doctor. So every type opens to both.
--
-- It is still a per-type setting, enforced at filing and offered by the
-- portals, so the LGU can restrict a type if a Castilla ordinance ever does
-- (Admin Portal: the checklist screen, staff:administer).

alter table permit_types
  add column applicant_kinds text[] not null default array['residential', 'business']
    check (cardinality(applicant_kinds) between 1 and 2
       and applicant_kinds <@ array['residential', 'business']);

comment on column permit_types.applicant_kinds is
  'Who may apply: residential (a private individual), business (a registered business), or both (the default; PD 1096 restricts no type).';

-- A checklist row can be for one kind of applicant only. Null: everyone.
alter table document_requirements
  add column applicant_kind text check (applicant_kind in ('residential', 'business'));

comment on column document_requirements.applicant_kind is
  'Asked only of applications filed as this kind (residential or business); null for every application.';

-- The one requirement that differs by who applies (Legazpi 2026, Pasig 2025,
-- Valenzuela 2025 and Sorsogon City checklists): an application for a business
-- shows who may sign for it -- a Board Resolution or Secretary's Certificate
-- for a corporation, a Special Power of Attorney for a representative. Optional,
-- because a sole proprietor signing personally needs neither.
insert into document_requirements
  (permit_type, code, label, description, required, position, application_action, stage, applicant_kind)
select pt.permit_type, 'business-signatory-authority',
       'Authority to sign for the business (Board Resolution or Secretary''s Certificate; SPA for a representative)',
       'For an application filed for a business, when the person signing is not the sole proprietor.',
       false, 900, null, 'Initial', 'business'
  from permit_types pt
 where pt.retired_at is null
on conflict do nothing;
