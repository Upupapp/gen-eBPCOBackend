-- 066: every permit type's checklist from an official source (owner request,
-- 2026-10-19: "look on the internet for reliable sources to base the
-- requirements on, and apply the legit flow").
--
-- Until now only the Building Permit (New) and the Zoning / Locational
-- Clearance checklists came from Castilla's own forms; every other type was a
-- generic template (land title, owner's consent, barangay clearance,
-- locational clearance, valid ID, plus one or two plans) that no source
-- supports. That template is also why every permit type went through the
-- Zoning stage. The lists below come from, in order of weight:
--
--   * Castilla's own forms: the Office of the Municipal Engineer's "Building
--     Permit Documentary Requirements" checklist (its Certificate of
--     Occupancy section), and NBC Forms A-02, A-03 and A-06 as Castilla
--     prints them (the "five sets of documents" boxes).
--   * DILG-DPWH-DICT-DTI JMC No. 2018-01, Sections 6.1.3 (building permit)
--     and 6.2.3 (certificate of occupancy).
--   * The Citizen's Charters of the nearest LGUs: Sorsogon City (2nd Edition,
--     2021), Office of the City Engineer, sections 5.1-5.4; and Barcelona,
--     Sorsogon (2025), Office of the Municipal Engineering.
--   * The 2004 Revised IRR of PD 1096, Section 302 (ancillary and accessory
--     permits).
--
-- The stages follow from the documents (060): a permit type goes through
-- Zoning only when its sources require a zoning/locational clearance (a new
-- Building Permit, a Fencing or Sign Permit, the Zoning Clearance itself; not
-- a renovation or addition, IRR 303.1.d), and through Fire Safety only when
-- they require a BFP document (Building Permit: the FSEC; Certificate of
-- Occupancy: the BFP's FSCCR/FSIC). Everything else is Initial, OBO, Final.
--
-- Two things every list keeps, because the system depends on them:
--   * "Valid ID of Applicant and Owner of Lot": Document Verification ->
--     Under Evaluation requires an approved document whose label matches
--     '%valid%id%' (lifecycle.service.ts). No other label here may match that
--     pattern, so the professionals' licences are "Licenses of all involved
--     professionals (PRC ID and PTR)", never "Valid licenses ... ID".
--   * 'prior-permit-proof' on Renewal and Amendment (053): never archived here.
--
-- Applications already filed keep the checklist they were filed against
-- (`required_documents`), so this changes only new filings. Replaced
-- documents are archived, not deleted, and stay restorable.

create function publish_checklist_066(p_type text, p_action text, p_docs jsonb) returns void as $$
declare
  d jsonb;
  pos integer := 0;
begin
  update document_requirements
     set archived_at = now(), updated_at = now()
   where permit_type = p_type
     and application_action is not distinct from p_action
     and archived_at is null
     and code <> 'prior-permit-proof'
     and not (code = any(array(select jsonb_array_elements(p_docs) ->> 'code')));

  for d in select value from jsonb_array_elements(p_docs) loop
    update document_requirements
       set label = d ->> 'label', description = coalesce(d ->> 'description', ''),
           required = (d ->> 'required')::boolean, position = pos, stage = d ->> 'stage',
           archived_at = null, archived_by = null, updated_at = now()
     where permit_type = p_type and code = d ->> 'code'
       and application_action is not distinct from p_action;
    if not found then
      insert into document_requirements
        (permit_type, code, label, description, required, position, application_action, stage)
      values (p_type, d ->> 'code', d ->> 'label', coalesce(d ->> 'description', ''),
              (d ->> 'required')::boolean, pos, p_action, d ->> 'stage');
    end if;
    pos := pos + 1;
  end loop;
end
$$ language plpgsql;

-- ── Certificate of Occupancy ────────────────────────────────────────────────
-- Castilla OME checklist (Certificate of Occupancy section), matching JMC
-- 2018-01 Sec. 6.2.3, Sorsogon City 5.4 and Barcelona 4. No zoning review:
-- the OBO and the BFP inspect (JMC 6.2.7). The copy of the building permit is
-- JMC 6.2.3(b).
select publish_checklist_066('Certificate of Occupancy', null, $json$[
  {"code": "coo-unified-form", "label": "Unified Application Form for Certificate of Occupancy", "required": true, "stage": "Initial",
   "description": "Duly accomplished and notarized."},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "coo-building-permit", "label": "Copy of the Building Permit and Ancillary Permits Issued for the Project", "required": true, "stage": "Initial"},
  {"code": "coo-completion", "label": "Certificate of Completion", "required": true, "stage": "OBO",
   "description": "Notarized; signed by the owner and signed and sealed by the architect or civil engineer in charge of construction."},
  {"code": "coo-approved-plans", "label": "Approved Plans and Specifications", "required": true, "stage": "OBO",
   "description": "The plans and specifications approved with the Building Permit."},
  {"code": "coo-logbook", "label": "Construction Logbook", "required": true, "stage": "OBO",
   "description": "Signed and sealed by the architect or civil engineer who undertook full-time inspection and supervision."},
  {"code": "coo-photos", "label": "Photographs of the Completed Structure", "required": true, "stage": "OBO",
   "description": "Showing the front, sides and rear."},
  {"code": "coo-licenses", "label": "Licenses of All Involved Professionals (PRC ID and PTR)", "required": true, "stage": "OBO"},
  {"code": "coo-asbuilt", "label": "As-Built Plans", "required": false, "stage": "OBO",
   "description": "Only if the building differs from the approved plans; signed and sealed by the professionals involved."},
  {"code": "coo-fsccr", "label": "Fire Safety Compliance and Commissioning Report (FSCCR)", "required": true, "stage": "Fire Safety",
   "description": "For the BFP's inspection, after which the BFP issues the Fire Safety Inspection Certificate (FSIC). If you already have the FSIC, upload it here."}
]$json$::jsonb);

-- ── Zoning / Locational Clearance ───────────────────────────────────────────
-- Castilla MPDO form FM-MPD-12 (unchanged), minus the generic template's land
-- title, owner's consent and barangay clearance, which duplicated the form's
-- own proof of ownership, tax declaration and barangay building clearance.
update document_requirements set archived_at = now(), updated_at = now()
 where permit_type = 'Zoning / Locational Clearance' and application_action is null and archived_at is null
   and code in ('land-title', 'owner-consent', 'brgy-clearance');
update document_requirements set label = 'Valid ID of Applicant and Owner of Lot', updated_at = now()
 where permit_type = 'Zoning / Locational Clearance' and application_action is null and code = 'valid-id';

-- ── Building Permit: Renewal (renovation / alteration) and Amendment
--    (addition / extension) ────────────────────────────────────────────────
-- A renovation or an addition needs a building permit on the same terms as
-- new work (PD 1096 Sec. 301; Barcelona 1 and Sorsogon City 5.1 cover
-- "addition, alteration, renovation ... repair"), so these follow Castilla's
-- own Building Permit list, scoped to the work, with one rule of their own:
-- for alterations, additions and repairs the applicant submits the existing
-- building's latest Certificate of Occupancy and "the Locational Clearance
-- shall not be required" (2004 Revised IRR Sec. 303.1.d). So no Zoning stage;
-- the FSEC stays (Fire Code; JMC 2018-01 Sec. 5.9). The previous permit is
-- also the 053 'prior-permit-proof' row (or the linked eBPCO permit).
update document_requirements set archived_at = now(), updated_at = now()
 where permit_type = 'Building Permit' and application_action in ('Renewal', 'Amendment')
   and code = 'renovation-existing-permit' and archived_at is null;

select publish_checklist_066('Building Permit', 'Renewal', $json$[
  {"code": "unified-form", "label": "Unified Building Permit Form", "required": true, "stage": "Initial"},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial",
   "description": "Or Deed of Sale, Deed of Donation, Lease Contract or Assignment of Rights if you are not the registered owner."},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "existing-occupancy", "label": "Latest Certificate of Occupancy of the Existing Building", "required": true, "stage": "Initial",
   "description": "Or its building permit, if no Certificate of Occupancy was ever issued."},
  {"code": "renovation-plan", "label": "Renovation / Alteration Plans (duly signed and sealed)", "required": true, "stage": "OBO",
   "description": "Architectural, civil/structural, electrical, sanitary/plumbing and mechanical plans of the work, as applicable."},
  {"code": "renovation-specs", "label": "Technical Specifications (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "renovation-bom", "label": "Bill of Materials and Cost Estimate (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "renovation-structural", "label": "Structural Design and Analysis", "required": false, "stage": "OBO",
   "description": "When the work changes the structure or adds load."},
  {"code": "renovation-prc", "label": "Licenses of All Involved Professionals (PRC ID and PTR)", "required": true, "stage": "OBO"},
  {"code": "fsec", "label": "Fire Safety Evaluation Clearance (FSEC)", "required": true, "stage": "Fire Safety",
   "description": "Issued by the Bureau of Fire Protection."}
]$json$::jsonb);

select publish_checklist_066('Building Permit', 'Amendment', $json$[
  {"code": "unified-form", "label": "Unified Building Permit Form", "required": true, "stage": "Initial"},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial",
   "description": "Or Deed of Sale, Deed of Donation, Lease Contract or Assignment of Rights if you are not the registered owner."},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "existing-occupancy", "label": "Latest Certificate of Occupancy of the Existing Building", "required": true, "stage": "Initial",
   "description": "Or its building permit, if no Certificate of Occupancy was ever issued."},
  {"code": "addition-plan", "label": "Addition / Extension Plans (duly signed and sealed)", "required": true, "stage": "OBO",
   "description": "Architectural, civil/structural, electrical, sanitary/plumbing and mechanical plans of the work, as applicable."},
  {"code": "addition-specs", "label": "Technical Specifications (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "addition-bom", "label": "Bill of Materials and Cost Estimate (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "addition-struct-plan", "label": "Structural Design and Analysis for the Added Load (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "addition-prc", "label": "Licenses of All Involved Professionals (PRC ID and PTR)", "required": true, "stage": "OBO"},
  {"code": "fsec", "label": "Fire Safety Evaluation Clearance (FSEC)", "required": true, "stage": "Fire Safety",
   "description": "Issued by the Bureau of Fire Protection."}
]$json$::jsonb);

-- ── Fencing Permit ─────────────────────────────────────────────────────────
-- Sorsogon City 5.2 (NBC Form B-03). Zoning: Sorsogon City's Zoning
-- Administrator issues a separate "Zoning Clearance for Perimeter Fence"
-- (its charter, sec. 11.2), as Naga (2023) also requires. The BFP only when
-- the fence carries electrical work (Naga), so that clearance is optional.
select publish_checklist_066('Fencing Permit', null, $json$[
  {"code": "fencing-form", "label": "Fencing Permit Application Form (NBC Form B-03)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the architect or civil engineer, signed by the owner, and notarized."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Deed of Sale, Lease Contract or Contract to Sell", "required": false, "stage": "Initial",
   "description": "If the title is not in the applicant's name."},
  {"code": "tax-receipt", "label": "Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "fencing-plan", "label": "Fencing Plan", "required": true, "stage": "OBO"},
  {"code": "fencing-specs", "label": "Specifications", "required": true, "stage": "OBO"},
  {"code": "fencing-bom", "label": "Bill of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "fencing-geodetic", "label": "Lot Plan with Geodetic Engineer's Certification", "required": true, "stage": "OBO",
   "description": "Certifying that the proposed fence will not encroach on adjoining properties."},
  {"code": "locational", "label": "Zoning Clearance for Perimeter Fence", "required": true, "stage": "Zoning",
   "description": "Issued by the Municipal Planning and Development Office."},
  {"code": "fencing-electrical", "label": "Electrical Permit and Fire Safety Clearance", "required": false, "stage": "OBO",
   "description": "Only if the fence has lighting or other electrical work."}
]$json$::jsonb);

-- ── Sign Permit ────────────────────────────────────────────────────────────
-- Sorsogon City 5.2 (NBC Form B-07): the one accessory permit that needs a
-- zoning clearance. The BFP clearance is needed only when the sign has an
-- electrical connection, so it is optional and checked at OBO with the other
-- conditional documents.
select publish_checklist_066('Sign Permit', null, $json$[
  {"code": "sign-form", "label": "Sign Permit Application Form (NBC Form B-07)", "required": true, "stage": "Initial",
   "description": "Signed and sealed, and notarized."},
  {"code": "sign-tax-dec", "label": "Certified True Copy of the Latest Tax Declaration", "required": true, "stage": "Initial"},
  {"code": "tax-receipt", "label": "Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "land-title", "label": "Lot Documents (OCT/TCT)", "required": false, "stage": "Initial",
   "description": "If the sign stands on a private lot."},
  {"code": "owner-consent", "label": "Contract of Lease", "required": false, "stage": "Initial",
   "description": "If the lot or building is not yours."},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "locational", "label": "Zoning Clearance", "required": true, "stage": "Zoning",
   "description": "Issued by the Municipal Planning and Development Office."},
  {"code": "sign-site-plan", "label": "Location / Vicinity Plan or Site Development Plan", "required": true, "stage": "OBO"},
  {"code": "sign-plan", "label": "Sign Plans, Specifications and Cost Estimate (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "sign-structural", "label": "Structural Analysis (duly signed and sealed)", "required": true, "stage": "OBO"},
  {"code": "sign-bp-form", "label": "Building Permit Form", "required": false, "stage": "OBO",
   "description": "If the sign has a concrete or steel structure; signed and sealed, and notarized."},
  {"code": "sign-occupancy", "label": "Certificate of Occupancy of the Building", "required": false, "stage": "OBO",
   "description": "If the sign is mounted on a roof or wall."},
  {"code": "sign-electrical", "label": "Electrical Permit (NBC Form A-03)", "required": false, "stage": "OBO",
   "description": "If the sign has an electrical connection."},
  {"code": "sign-fire-clearance", "label": "Fire Safety Clearance from the BFP", "required": false, "stage": "OBO",
   "description": "If the sign has an electrical connection."},
  {"code": "sign-dpwh", "label": "DPWH Clearance", "required": false, "stage": "OBO",
   "description": "If the sign is along a national road or highway."}
]$json$::jsonb);

-- ── Demolition Permit ──────────────────────────────────────────────────────
-- Sorsogon City 5.2 (NBC Form B-08), with the photographs Barcelona 2 and
-- Legazpi (2026) ask for. No zoning, no BFP in any charter reviewed.
select publish_checklist_066('Demolition Permit', null, $json$[
  {"code": "demolition-form", "label": "Demolition Permit Application Form (NBC Form B-08)", "required": true, "stage": "Initial",
   "description": "Signed and sealed, and notarized."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Deed of Sale, Lease Contract or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "demolition-tax-dec", "label": "Certified True Copy of the Latest Tax Declaration", "required": true, "stage": "Initial"},
  {"code": "tax-receipt", "label": "Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "demolition-floor-plan", "label": "Floor Plan with Geodetic Certification and Vicinity Map", "required": true, "stage": "OBO",
   "description": "Signed and sealed by an architect or civil engineer; the geodetic certification confirms the works stay within the property."},
  {"code": "demolition-photos", "label": "Photographs of the Building or Structure to Be Demolished", "required": true, "stage": "OBO"}
]$json$::jsonb);

-- ── Excavation Permit (ground preparation and excavation) ───────────────────
-- Sorsogon City 5.2, with the ownership papers Naga (2023) and Legazpi (2026)
-- ask for. Secured after the building line is established. No zoning, no BFP.
select publish_checklist_066('Excavation Permit', null, $json$[
  {"code": "excavation-form", "label": "Excavation and Ground Preparation Permit Application Form", "required": true, "stage": "Initial"},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Deed of Sale, Lease Contract or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-receipt", "label": "Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "excavation-plan", "label": "Foundation / Excavation Plan with Site Development Plan and Vicinity Map", "required": true, "stage": "OBO",
   "description": "Signed and sealed by a civil engineer."},
  {"code": "excavation-structural", "label": "Structural Analysis and Design", "required": false, "stage": "OBO",
   "description": "For a basement or a deep excavation."}
]$json$::jsonb);

-- ── The ancillary permits ──────────────────────────────────────────────────
-- 2004 Revised IRR Sec. 301.2.a and 304.5.b: Architectural, Civil/Structural,
-- Electrical, Mechanical, Sanitary, Plumbing and Electronics permits go with
-- a building permit, which is void without them, and each NBC form says the
-- permit is void unless accompanied by the building permit. NBC Form A-03
-- lets purely electrical works on an existing building be filed with only
-- that building's permit number, and LGUs issue mechanical, electronics,
-- sanitary and plumbing permits for existing buildings the same way. So each
-- list asks for that building's permit or occupancy certificate, never a
-- locational clearance or an FSEC (IRR 303.1.d), and is evaluated only by its
-- own discipline at OBO. Documents: IRR Sec. 302.2-302.10; for Civil/
-- Structural, Electrical and Plumbing, the "five sets of documents" boxes on
-- Castilla's own forms. Signatories: RA 9266 (architect), RA 7920 (PEE),
-- RA 8495 (PME/ME), RA 1364 (sanitary engineer), RA 1378 (master plumber),
-- RA 9292 (PECE).
--
-- Interior Design is not one of the seven: there is no national Interior
-- Design Permit, and interior design documents are part of the Architectural
-- documents (IRR 302.4.b), signed by an architect or an interior designer
-- (IRR 302.3.b; DPWH v. PICE, G.R. 200015, 15 Mar 2023). The type is kept as
-- Castilla issues it, with the same shape as the others.

select publish_checklist_066('Architectural Permit', null, $json$[
  {"code": "arch-form", "label": "Architectural Permit Application Form (NBC Form A-01)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the architect."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building. The permit is void without it."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "arch-plan", "label": "Architectural Plans (signed and sealed by an architect)", "required": true, "stage": "OBO",
   "description": "Vicinity map, site development plan, perspective, floor plans, elevations, sections, reflected ceiling plan, schedules, and accessibility (BP 344) and fire safety details."},
  {"code": "arch-specs", "label": "Specifications and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "arch-prc", "label": "License of the Architect (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Civil / Structural Permit', null, $json$[
  {"code": "civil-form", "label": "Civil/Structural Permit Application Form (NBC Form A-02)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the civil/structural engineer."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building. The permit is void without it."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "struct-plan", "label": "Structural Plans (signed and sealed by a civil engineer)", "required": true, "stage": "OBO",
   "description": "Site development, foundation and framing plans with details."},
  {"code": "struct-analysis", "label": "Structural Design and Analysis (design computations)", "required": true, "stage": "OBO",
   "description": "Not needed for a one-storey detached structure of 20 square meters or less."},
  {"code": "struct-specs", "label": "Specifications, Bill of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "struct-prc", "label": "License of the Civil Engineer (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Electrical Permit', null, $json$[
  {"code": "elec-form", "label": "Electrical Permit Application Form (NBC Form A-03)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the Professional Electrical Engineer."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "For purely electrical works on an existing building, the building permit number of that building is enough."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "elec-plan", "label": "Electrical Plans (signed and sealed by a Professional Electrical Engineer)", "required": true, "stage": "OBO",
   "description": "Location/site plan, legend and general notes, layout, schedule of loads, design analysis and one-line diagram."},
  {"code": "elec-specs", "label": "Electrical Specifications, Bill of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "elec-prc", "label": "License of the Professional Electrical Engineer (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Mechanical Permit', null, $json$[
  {"code": "mech-form", "label": "Mechanical Permit Application Form (NBC Form A-04)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the mechanical engineer."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "mech-plan", "label": "Mechanical Plans (signed and sealed by a Professional Mechanical Engineer)", "required": true, "stage": "OBO",
   "description": "Equipment layout with capacities, sections, piping isometrics, ductwork and machinery foundations, as applicable. A mechanical engineer may sign for machinery of 14.9 kW or less."},
  {"code": "mech-specs", "label": "Specifications, Bill of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "mech-prc", "label": "License of the Mechanical Engineer (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Sanitary Permit', null, $json$[
  {"code": "sanitary-form", "label": "Sanitary Permit Application Form (NBC Form A-05)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the sanitary engineer."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "sanplumb-plan", "label": "Sanitary Plans (signed and sealed by a sanitary engineer)", "required": true, "stage": "OBO",
   "description": "Water supply, drainage, sewer and sewage treatment and disposal plans, with design analysis."},
  {"code": "sanitary-specs", "label": "Specifications and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "sanplumb-prc", "label": "License of the Sanitary Engineer (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Plumbing Permit', null, $json$[
  {"code": "plumb-form", "label": "Plumbing Permit Application Form (NBC Form A-06)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the master plumber."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "plumb-plan", "label": "Plumbing Plans (signed and sealed by a master plumber)", "required": true, "stage": "OBO",
   "description": "Site plan, plumbing layout and details, isometrics and fixture schedule."},
  {"code": "plumb-specs", "label": "Specifications, Bill of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "plumb-prc", "label": "License of the Master Plumber (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Electronics Permit', null, $json$[
  {"code": "electronics-form", "label": "Electronics Permit Application Form (NBC Form A-07)", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the Professional Electronics Engineer."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this permit goes with, or the permit or occupancy certificate of the existing building."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "electronics-plan", "label": "Electronics Plans (signed and sealed by a Professional Electronics Engineer)", "required": true, "stage": "OBO",
   "description": "Layout plans with legends, single-line and riser diagrams, isometry and equipment specifications."},
  {"code": "electronics-specs", "label": "Design Analysis, Specifications and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "electronics-prc", "label": "License of the Professional Electronics Engineer (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

select publish_checklist_066('Interior Design Permit', null, $json$[
  {"code": "interior-form", "label": "Permit Application Form", "required": true, "stage": "Initial",
   "description": "Signed and sealed by the interior designer or architect."},
  {"code": "existing-building-permit", "label": "Building Permit or Certificate of Occupancy of the Building", "required": true, "stage": "Initial",
   "description": "The building permit this work goes with, or the permit or occupancy certificate of the existing building."},
  {"code": "land-title", "label": "Certified True Copy of OCT/TCT", "required": true, "stage": "Initial"},
  {"code": "owner-consent", "label": "Lease Contract, Deed of Sale or Written Consent of the Owner", "required": false, "stage": "Initial",
   "description": "If the applicant is not the registered owner."},
  {"code": "tax-dec-receipt", "label": "Tax Declaration and Current Real Property Tax Receipt", "required": true, "stage": "Initial"},
  {"code": "valid-id", "label": "Valid ID of Applicant and Owner of Lot", "required": true, "stage": "Initial"},
  {"code": "interior-plan", "label": "Interior Design Plans (signed and sealed by an interior designer or architect)", "required": true, "stage": "OBO",
   "description": "Interior layout, space plans, wall elevations, floor, ceiling and wall patterns, and detail designs."},
  {"code": "interior-specs", "label": "List of Materials and Cost Estimate", "required": true, "stage": "OBO"},
  {"code": "interior-prc", "label": "License of the Interior Designer or Architect (PRC ID and PTR)", "required": true, "stage": "OBO"}
]$json$::jsonb);

drop function publish_checklist_066(text, text, jsonb);
