/**
 * Every column in this database, classified.
 *
 * RA 10173 and NPC Circular 16-01 require a personal information controller to
 * know what personal data it holds, why, and for how long. A register is how
 * that question gets an answer that is checkable rather than remembered.
 *
 * The important property is not the classification itself — it is that the
 * register is **complete**. A test compares it against the live schema and
 * fails if any column is in neither list, so a new column must be classified to
 * merge. Without that, "we tagged the personal data" means "we tagged the
 * personal data we thought of", and the difference between the two is invisible
 * until a breach notification has to enumerate what was disclosed.
 *
 * The nineteen `pii:` comments in the migrations remain and are cross-checked
 * against this file. They are for whoever is reading the schema directly; this
 * is for the code that has to act on it.
 */

/**
 * What kind of thing a column is, from the data subject's point of view.
 *
 * `linkable` is the class people forget. An account id identifies nobody on its
 * own, and it ties every record in this database to one person — so erasing a
 * name while keeping the id everywhere leaves a fully linkable trail and an
 * erasure that did not erase.
 */
export type DataClass =
  /** Identifies a person on its own: a name, an address, an email, an IP. */
  | 'direct'
  /** A pseudonymous key that ties records to a person. */
  | 'linkable'
  /** Authentication material about a person. Never disclosed, never exported. */
  | 'secret'
  /** Supplied by a person and may contain anything, including more of the above. */
  | 'content'
  /** Not about a person at all. */
  | 'none';

/**
 * How long it is kept, and what an erasure request can do to it.
 *
 * The conflict this exists to make explicit: RA 10173 gives a data subject the
 * right to erasure, and PD 1096 and the LGU's own records rules require permit
 * records to be kept. Both are true. Pretending otherwise — by deleting a
 * permit record on request, or by refusing every request because "we keep
 * records" — is how an LGU ends up in breach of one law or the other.
 */
export type Retention =
  /** Goes when the account goes. */
  | 'account-lifetime'
  /** Kept regardless of an erasure request. The basis must be named. */
  | 'statutory'
  /** A short working window; purged on a schedule whether or not anyone asks. */
  | 'operational'
  /** The audit chain. Append-only by construction; erasing an entry breaks it. */
  | 'audit';

export interface ColumnRule {
  readonly dataClass: DataClass;
  readonly retention: Retention;
  /** Required for anything not `none`: why the LGU may hold it. */
  readonly basis?: string;
}

type TableRegister = Readonly<Record<string, ColumnRule>>;

const none = (retention: Retention = 'operational'): ColumnRule => ({ dataClass: 'none', retention });

/** Structural columns that identify a row rather than a person. */
const structural = none('operational');

/**
 * A key that ties rows to one person. Kept for as long as the record it points
 * at, which is why the retention differs per table rather than per class.
 */
const linkable = (retention: Retention, basis: string): ColumnRule =>
  ({ dataClass: 'linkable', retention, basis });

const direct = (retention: Retention, basis: string): ColumnRule =>
  ({ dataClass: 'direct', retention, basis });

const content = (retention: Retention, basis: string): ColumnRule =>
  ({ dataClass: 'content', retention, basis });

const secret = (basis: string): ColumnRule =>
  ({ dataClass: 'secret', retention: 'account-lifetime', basis });

/**
 * Reaching the applicant about their own application.
 *
 * Named separately from PERMIT_RECORD because it is a different purpose under
 * RA 10173, even though it sits on the same row: the name identifies who holds
 * the permit, the address exists so the office can write to them about it.
 */
const CORRESPONDENCE = 'performance of a public task — correspondence with an applicant '
  + 'about their application (PD 1096 permit issuance)';

const PERMIT_RECORD = 'PD 1096 and the LGU records schedule: a permit record is evidence '
  + 'that a structure was authorised, and outlives the applicant’s relationship with the LGU';
const SERVICE_DELIVERY = 'performance of a public task (RA 11032 service delivery)';
const ACCOUNT_VERIFICATION = 'performance of a public task: confirming who holds an account '
  + 'before it may file for a permit (RA 11032 service delivery; RA 10173 s.12(e))';
const ACCOUNTABILITY = 'accountability under NPC Circular 16-01 — who did what to whose record';
const ACCESS_ADMINISTRATION = 'administering staff access to a public service: knowing who '
  + 'asked for authority over permit records, who granted it, and over which forms';
const RECORDS_BEFORE_EBPCO = 'PD 1096 and the LGU records schedule: the LGU’s own register of '
  + 'permits and businesses from before eBPCO, carried into it (RA 10173 s.12(e), a public task)';
const LGU_SIGNATORY = 'performance of a public task: the official who signs a permit for the issuing office, '
  + 'named on the permit as a public act of that office (PD 1096; RA 7160)';
const ABUSE_PREVENTION = 'refusing abuse of the one unauthenticated write in the admin '
  + 'surface (RA 10173 s.12(f), legitimate interest in the security of the service)';

export const REGISTER: Readonly<Record<string, TableRegister>> = {
  /**
   * A request to be given staff access. Personal data about someone who may
   * NEVER become an account — which is what makes this table its own retention
   * question rather than an extension of `accounts`.
   *
   * A refused request holds a name, an email, a mobile number and a written
   * justification about a person the LGU has no ongoing relationship with. It
   * is kept operationally, not for an account lifetime, because there is no
   * account to tie it to and "we keep it forever in case they ask again" is not
   * a basis.
   */
  access_requests: {
    id: structural,
    full_name: direct('operational', ACCESS_ADMINISTRATION),
    email: direct('operational', ACCESS_ADMINISTRATION),
    email_normalised: direct('operational', 'derived from email, same basis'),
    mobile: direct('operational', ACCESS_ADMINISTRATION),
    // Where they work. Identifies a person when combined with a small office,
    // which every office in a city or municipality is.
    office_position: direct('operational', ACCESS_ADMINISTRATION),
    requested_level: none('operational'),
    // Free text the requester wrote. May contain anything, including more
    // personal data about them or about someone else.
    justification: content('operational', ACCESS_ADMINISTRATION),
    status: none('operational'),
    raised_at: none('operational'),
    decided_at: none('operational'),
    // Who decided. An accountability record about a staff member, not the
    // requester — hence the audit retention and the different basis.
    decided_by: linkable('audit', ACCOUNTABILITY),
    // Why it was refused. Written by a super admin ABOUT the requester.
    decision_reason: content('operational', ACCOUNTABILITY),
    // Operational, not account-lifetime, and the distinction is load-bearing.
    // This column only ever points at a STAFF account, and erasure refuses
    // staff accounts outright — so 'account-lifetime' would promise a deletion
    // that can never fire, and would force `access_requests` onto the erasure
    // list where it does not belong. The row is purged with the rest of the
    // request record.
    created_account_id: linkable('operational', ACCESS_ADMINISTRATION),
  },

  access_request_permit_types: {
    request_id: linkable('operational', ACCESS_ADMINISTRATION),
    permit_type: none('operational'),
  },

  /**
   * Rate-limiting evidence for the one unauthenticated write in the admin
   * surface. An IP address is personal data under RA 10173, and this table
   * exists solely to refuse abuse — so it is operational and purged, never kept
   * against a person.
   */
  access_request_attempts: {
    id: structural,
    email_normalised: direct('operational', ABUSE_PREVENTION),
    ip_address: direct('operational', ABUSE_PREVENTION),
    at: none('operational'),
  },

  /** Which forms an officer may work on. About a staff member's duties. */
  staff_permit_access: {
    account_id: linkable('account-lifetime', ACCESS_ADMINISTRATION),
    permit_type: none('account-lifetime'),
    granted_by: linkable('audit', ACCOUNTABILITY),
    granted_at: none('audit'),
  },

  /** Which evaluation stages an officer may decide (migration 057). About their duties. */
  staff_evaluation_stages: {
    account_id: linkable('account-lifetime', ACCESS_ADMINISTRATION),
    stage: none('account-lifetime'),
    granted_by: linkable('audit', ACCOUNTABILITY),
    granted_at: none('audit'),
  },

  /** An officer's access level. About their duties, not their person. */
  staff_access: {
    account_id: linkable('account-lifetime', ACCESS_ADMINISTRATION),
    level: none('account-lifetime'),
    assigned_by: linkable('audit', ACCOUNTABILITY),
    assigned_at: none('audit'),
    // Lead or member of the officer's team (062): a fact about the job.
    team_role: none('account-lifetime'),
  },

  // Who is working an application, per team (062). The officers are named for
  // accountability, like an evaluation's evaluator.
  application_assignments: {
    application_id: structural,
    team: none('statutory'),
    assigned_to: linkable('statutory', ACCOUNTABILITY),
    assigned_by: linkable('audit', ACCOUNTABILITY),
    assigned_at: none('statutory'),
  },

  accounts: {
    id: linkable('account-lifetime', SERVICE_DELIVERY),
    kind: none('account-lifetime'),
    email: direct('account-lifetime', SERVICE_DELIVERY),
    // The staff member's own name (migration 034). A direct identifier, on the
    // same row and the same retention as the `email` above it.
    //
    // 'account-lifetime' here means the lifetime of the account RECORD, not the
    // RA 10173 erasure route: `ErasureService` refuses a staff account outright
    // ('staff-account'), so this column is never reached by a subject's erasure
    // request -- the same way the staff email beside it is not. Said plainly
    // because a retention label that implies a deletion which cannot fire is a
    // promise to a data subject that nothing will keep.
    //
    // A second copy lives on `access_requests`, which is a decision record the
    // office keeps on its own retention. Removing the account does not reach
    // it, deliberately, and that is recorded there rather than implied here.
    full_name: direct('account-lifetime', SERVICE_DELIVERY),
    email_normalised: direct('account-lifetime', 'derived from email, same basis'),
    password_hash: secret('authentication'),
    mobile_number: direct('account-lifetime', 'second verification channel (ADR 0004)'),
    email_verified_at: none('account-lifetime'),
    mobile_verified_at: none('account-lifetime'),
    totp_secret_encrypted: secret('authentication'),
    disabled_at: none('account-lifetime'),
    // Free text an officer writes about WHY this account was disabled
    // (migration 049, the Citizens module). Content, like
    // `documents.review_remark`, not `none` like `payments.rejection_reason`
    // beside it in this same register: a payment's rejection reason is a note
    // about a transaction, this is a note an officer wrote about a specific
    // PERSON's account, on a specific occasion, and may readily name them, a
    // document, or an incident.
    disabled_reason: content('account-lifetime', ACCOUNTABILITY),
    // When this account last authenticated. A bare timestamp identifies nobody
    // on its own -- the linkage is `id`, classified above -- so it is scored
    // the way `created_at` and the verification stamps are. It exists so the
    // staff directory can tell a created account from a claimed one, and it
    // dies with the account.
    last_sign_in_at: none('account-lifetime'),
    // Which TOTP step was last spent. A counter, not information about a
    // person, and useless without the secret.
    totp_last_step: none('account-lifetime'),
    erased_at: none('account-lifetime'),
    // A super admin removed this staff account from the directory (migration
    // 057). The row is kept so its decisions stay attributed; `removed_by`
    // names who removed it, for the same accountability reason `created_by`
    // does.
    removed_at: none('account-lifetime'),
    removed_by: linkable('audit', ACCOUNTABILITY),
    // Why it was archived (062), in the officer's words: may describe the person.
    removed_reason: content('account-lifetime', ACCOUNTABILITY),
    created_at: none('account-lifetime'),
    updated_at: none('account-lifetime'),
    created_by: linkable('account-lifetime', ACCOUNTABILITY),
    updated_by: linkable('account-lifetime', ACCOUNTABILITY),
    // A reference into the object store, not personal data on its own — the
    // same reasoning as `documents.storage_key`. Deliberately on `accounts`,
    // not `applicants`: a profile photo is an account convenience, not a
    // permit-record fact, so it is account-lifetime and cleared outright on
    // erasure (erasure.service.ts) rather than surviving the way
    // `applicants.first_name`/`street` deliberately do.
    photo_key: structural,
    photo_content_type: none('account-lifetime'),
  },

  account_roles: {
    account_id: linkable('account-lifetime', 'authorisation'),
    role: none('account-lifetime'),
    granted_at: none('account-lifetime'),
    granted_by: linkable('audit', ACCOUNTABILITY),
  },

  applicants: {
    id: linkable('statutory', PERMIT_RECORD),
    account_id: linkable('statutory', PERMIT_RECORD),
    // Not account-lifetime. The name on a permit is part of the permit.
    first_name: direct('statutory', PERMIT_RECORD),
    middle_name: direct('statutory', PERMIT_RECORD),
    last_name: direct('statutory', PERMIT_RECORD),
    // Migration 080 (standards round): the suffix is part of the name.
    suffix: direct('statutory', PERMIT_RECORD),
    // ── The address the office writes to (migration 036) ──────────────────
    //
    // A DIFFERENT purpose from the name beside it, and the register is where
    // that has to be said. The name is on the permit; the address is how the
    // office reaches the applicant about it -- a notice, a letter of
    // instruction, a permit ready for collection. Both citizen front ends
    // reported that a citizen who moves currently has to telephone the
    // Municipal Engineer.
    //
    // `statutory`, not `account-lifetime`, for the same reason as the name: a
    // permit record includes who it was issued to and where they were written
    // to, and erasure yields to the LGU's retention obligation over issued
    // permits.
    //
    // Not to be confused with two addresses already in this register:
    // `applications.location` is the SITE, `businesses.street` is where a
    // business operates. Three addresses, three purposes, none of them
    // interchangeable.
    street: direct('statutory', CORRESPONDENCE),
    barangay: direct('statutory', CORRESPONDENCE),
    city: direct('statutory', CORRESPONDENCE),
    province: direct('statutory', CORRESPONDENCE),
    postal_code: direct('statutory', CORRESPONDENCE),
    // ── The rest of the registration form (migration 038) ──────────────────
    //
    // Same PD 1096 basis as the name above, not CORRESPONDENCE — these say
    // who the applicant IS (and, for date_of_birth, that they were old
    // enough to register at all), not where to reach them. `civil_status`
    // and `nationality` are content the applicant typed against a form
    // field, but a closed/free-text personal fact about them either way,
    // never a place a third party's data could end up — classified `direct`
    // like the name beside them, not `content`.
    date_of_birth: direct('statutory', PERMIT_RECORD),
    // Migration 080: a date of birth typed before it became a DATE that is
    // not a real day, kept for an officer to correct. The same fact.
    date_of_birth_as_typed: direct('statutory', PERMIT_RECORD),
    sex: direct('statutory', PERMIT_RECORD),
    civil_status: direct('statutory', PERMIT_RECORD),
    nationality: direct('statutory', PERMIT_RECORD),
    // ── Account verification (migration 067) ────────────────────────────────
    //
    // The ID a citizen sends so an officer can verify who holds the account.
    // It proves the account, not a permit, so it goes when the account goes;
    // what the officer decided, and when, stays in the audit chain.
    registered_as: none('account-lifetime'),
    verification_status: none('account-lifetime'),
    verification_submitted_at: none('account-lifetime'),
    verification_decided_at: none('account-lifetime'),
    verification_decided_by: linkable('account-lifetime', ACCOUNTABILITY),
    verification_note: content('account-lifetime', ACCOUNT_VERIFICATION),
    id_type: direct('account-lifetime', ACCOUNT_VERIFICATION),
    id_number: direct('account-lifetime', ACCOUNT_VERIFICATION),
    id_front_key: linkable('account-lifetime', ACCOUNT_VERIFICATION),
    id_front_content_type: none('account-lifetime'),
    id_back_key: linkable('account-lifetime', ACCOUNT_VERIFICATION),
    id_back_content_type: none('account-lifetime'),
    created_at: none('statutory'),
    updated_at: none('statutory'),
    // ── Added by migration 069 (records before eBPCO) ─────────────────
    // A record holder is the person a register names; the key is their name
    // folded for matching, the facts the register wrote about them (mobile,
    // email, suffix) that have no column here. Statutory with the records
    // they hold.
    record_holder: none('statutory'),
    name_key: direct('statutory', RECORDS_BEFORE_EBPCO),
    holder_facts: direct('statutory', RECORDS_BEFORE_EBPCO),
    created_by_import: structural,
    merged_into: linkable('statutory', RECORDS_BEFORE_EBPCO),
    merged_at: none('statutory'),
    merged_by: linkable('audit', ACCOUNTABILITY),
  },

  businesses: {
    id: structural,
    owner_applicant_id: linkable('statutory', PERMIT_RECORD),
    name: direct('statutory', PERMIT_RECORD),
    category: none('statutory'),
    // Frequently a home address. Treated as personal data whatever the column
    // is called.
    street: direct('statutory', PERMIT_RECORD),
    barangay: direct('statutory', PERMIT_RECORD),
    city: direct('statutory', PERMIT_RECORD),
    province: direct('statutory', PERMIT_RECORD),
    registration_number: direct('statutory', PERMIT_RECORD),
    // Migration 080: the same number, letters and digits only (lookups and duplicate checks).
    registration_number_key: direct('statutory', PERMIT_RECORD),
    date_registered: none('statutory'),
    status: none('statutory'),
    created_at: none('statutory'),
    updated_at: none('statutory'),
    // Archived (062): when, by whom, and why in the officer's words.
    archived_at: none('statutory'),
    archived_by: linkable('audit', ACCOUNTABILITY),
    archive_reason: content('statutory', ACCOUNTABILITY),
    // Migration 069: imported from the business registry, the register's own
    // reference, and the holder the import gave it.
    import_id: structural,
    source_ref: none('statutory'),
    record_holder_id: linkable('statutory', RECORDS_BEFORE_EBPCO),
  },

  applications: {
    id: structural,
    reference_number: linkable('statutory', PERMIT_RECORD),
    applicant_id: linkable('statutory', PERMIT_RECORD),
    business_id: structural,
    permit_type: none('statutory'),
    application_action: none('statutory'),
    location: direct('statutory', PERMIT_RECORD),
    // Migration 080: the site's barangay (from the LGU's list) and street/purok,
    // the parts `location` is built from. The same fact as `location`.
    site_barangay: direct('statutory', PERMIT_RECORD),
    site_street: direct('statutory', PERMIT_RECORD),
    lifecycle_status: none('statutory'),
    classification: none('statutory'),
    charter_entry_id: structural,
    pledge_suspended_since: none('statutory'),
    version: structural,
    // Whatever the applicant typed into the wizard: names, dimensions, the
    // engineer who signed the plans. Free-form by design.
    form: content('statutory', PERMIT_RECORD),
    form_validated_against: none('statutory'),
    submitted_at: none('statutory'),
    created_at: none('statutory'),
    updated_at: none('statutory'),
    created_by: linkable('statutory', ACCOUNTABILITY),
    updated_by: linkable('statutory', ACCOUNTABILITY),
    // Visibility bookkeeping, not information about the applicant. `archived_by`
    // names an OFFICER, so it is linkable the way every other actor column is.
    archived_at: none('statutory'),
    archived_by: linkable('audit', ACCOUNTABILITY),
    archive_remarks: none('statutory'),
    // The checklist this application was judged against, captured at filing.
    // A list of document labels the LGU asks everyone for -- it says nothing
    // about the person, only about the permit type.
    required_documents: none('statutory'),
    // Which permit this renewal is about. A link between two applications
    // of the same applicant, not information about them.
    renews_permit_id: structural,
    // ── Added by migration 053 (prior permit claim) ───────────────────
    // The number of a permit the applicant SAYS they hold from before eBPCO.
    // The same kind of fact as `renews_permit_id` above, but typed in rather
    // than linked, and it names a permit issued to this person -- so content,
    // statutory like the rest of the permit record.
    prior_permit_claim: content('statutory', PERMIT_RECORD),
    // Migration 069: imported from a register (the import, the register's own
    // page or logbook reference, and the holder the import gave it).
    import_id: structural,
    source_ref: none('statutory'),
    record_holder_id: linkable('statutory', RECORDS_BEFORE_EBPCO),
  },

  application_transitions: {
    id: structural,
    application_id: structural,
    from_status: none('statutory'),
    to_status: none('statutory'),
    occurred_at: none('statutory'),
    actor_account_id: linkable('statutory', ACCOUNTABILITY),
    office: none('statutory'),
    // An officer writes these and an applicant reads them. Free text.
    remarks: content('statutory', PERMIT_RECORD),
  },

  /**
   * Internal staff notes on an application — never shown to the applicant,
   * unlike `application_transitions.remarks` beside it, but classified the
   * same way: an officer's own free text on a permanent part of the permit
   * record, which is what it is whether or not the applicant ever reads it.
   */
  application_notes: {
    id: structural,
    application_id: structural,
    author_account_id: linkable('statutory', ACCOUNTABILITY),
    // A reference to a sibling row in this same table, not a fact about a
    // person — the same class as `renews_permit_id`/`supersedes_document_id`.
    parent_note_id: structural,
    depth: none('statutory'),
    // Free text an officer wrote. May name the applicant, a colleague, or
    // anyone else — the same reasoning as `application_transitions.remarks`.
    body: content('statutory', PERMIT_RECORD),
    created_at: none('statutory'),
  },

  documents: {
    id: structural,
    application_id: structural,
    uploaded_by: linkable('statutory', ACCOUNTABILITY),
    label: none('statutory'),
    // Applicants routinely name files after themselves.
    file_name: content('statutory', PERMIT_RECORD),
    content_type: none('statutory'),
    byte_size: none('statutory'),
    sha256: none('statutory'),
    storage_key: structural,
    status: none('statutory'),
    scan_cleared: none('statutory'),
    scanned_at: none('statutory'),
    expires_on: none('statutory'),
    // When the issuing office certified the document, read off its face. A date
    // ABOUT a named citizen's submission, so it is classified rather than left
    // as a bare timestamp: 'certified 12 March 2024' on a barangay clearance is
    // a fact about that person's affairs.
    //
    // Statutory, like the document it describes: the Municipal ruling of
    // 2026-09-03 requires the officer to be shown it when deciding, so it is
    // part of the permit record and outlives an erasure request the same way.
    certified_on: content('statutory', PERMIT_RECORD),
    // ── Added by migration 051 (document provenance) ──────────────────
    // Issue date, same reasoning as `certified_on`: a date read off the face
    // of a named citizen's document. The issuing office is the name of a
    // government office, not a fact about the person — none.
    issued_on: content('statutory', PERMIT_RECORD),
    issuing_office: none('statutory'),
    uploaded_at: none('statutory'),
    deleted_at: none('statutory'),
    // When the citizen took this copy out of "My Documents" (migration 052).
    // A bare timestamp about the library listing, like `deleted_at`.
    removed_from_library_at: none('statutory'),
    // ── Added by migration 027 (document review) ──────────────────────
    // Classified here because the gate refuses an unclassified column, and an
    // unclassified column is one nobody has decided the erasure rule for.
    review_status: none('statutory'),
    review_reason_code: none('statutory'),
    // Free text an officer writes to THIS applicant about THIS document —
    // "the lot plan is unsigned", which can name a person. The same class as
    // an evaluator's remarks, and for the same reason.
    review_remark: content('statutory', PERMIT_RECORD),
    reviewed_at: none('statutory'),
    reviewed_by: linkable('statutory', ACCOUNTABILITY),
    supersedes_document_id: structural,
    // Which checklist entry this document answers (migration 035). An LGU
    // checklist code -- 'lot-plan', 'tax-clearance' -- identical for every
    // applicant who files that permit type, so it says nothing about a person.
    // Structural rather than `none('statutory')`: it is a reference into the
    // application's own snapshot, like the ids above it, not a fact collected
    // about the applicant.
    requirement_code: structural,
  },

  evaluations: {
    id: structural,
    application_id: structural,
    stage: none('statutory'),
    result: none('statutory'),
    evaluator_id: linkable('statutory', ACCOUNTABILITY),
    remarks: content('statutory', PERMIT_RECORD),
    evaluated_at: none('statutory'),
  },

  letters_of_instruction: {
    id: structural,
    application_id: structural,
    issued_at: none('statutory'),
    issued_by: linkable('statutory', ACCOUNTABILITY),
    closed_at: none('statutory'),
  },

  instruction_items: {
    id: structural,
    letter_id: structural,
    subject: none('statutory'),
    remark: content('statutory', PERMIT_RECORD),
    resolved_at: none('statutory'),
    response: content('statutory', PERMIT_RECORD),
    response_document_id: structural,
  },

  inspections: {
    id: structural,
    application_id: structural,
    scheduled_at: none('statutory'),
    offices: none('statutory'),
    checklist: none('statutory'),
    outcome: none('statutory'),
    remarks: content('statutory', PERMIT_RECORD),
    completed_at: none('statutory'),
  },

  /**
   * The draft an officer builds. Money and authority, not information about a
   * person -- the applicant is reached only through `application_id`. The five
   * actor columns name OFFICERS, so they are linkable for the same reason every
   * other actor column is: accountability for an act.
   */
  assessments: {
    id: structural,
    application_id: structural,
    status: none('statutory'),
    fee_schedule_version: none('statutory'),
    due_date: none('statutory'),
    created_by: linkable('audit', ACCOUNTABILITY),
    created_at: none('statutory'),
    submitted_by: linkable('audit', ACCOUNTABILITY),
    submitted_at: none('statutory'),
    approved_by: linkable('audit', ACCOUNTABILITY),
    approved_at: none('statutory'),
    order_of_payment_id: structural,
    updated_at: none('statutory'),
  },

  assessment_lines: {
    assessment_id: structural,
    line: none('statutory'),
    computed_centavos: none('statutory'),
    amount_centavos: none('statutory'),
    basis: none('statutory'),
    included: none('statutory'),
  },

  orders_of_payment: {
    id: structural,
    application_id: structural,
    assessment_id: structural,
    number: none('statutory'),
    filing_centavos: none('statutory'),
    processing_centavos: none('statutory'),
    architectural_centavos: none('statutory'),
    structural_centavos: none('statutory'),
    electrical_centavos: none('statutory'),
    others_centavos: none('statutory'),
    total_centavos: none('statutory'),
    fee_schedule_version: none('statutory'),
    assessed_at: none('statutory'),
    assessed_by: linkable('statutory', ACCOUNTABILITY),
    due_date: none('statutory'),
    supersedes_id: structural,
    superseded_reason: content('statutory', PERMIT_RECORD),
    superseded_at: none('statutory'),
  },

  /**
   * Which methods the LGU is offering. Configuration, not information about a
   * person -- `updated_by` names the officer who changed it.
   */
  /**
   * The published checklist. LGU reference data about permit types, not about
   * any person; `updated_by` names the officer who last changed it.
   */
  /**
   * The standard reasons an officer can turn a document back. LGU reference
   * data about the process, not about any applicant.
   */
  document_review_reasons: {
    code: none('statutory'),
    label: none('statutory'),
    description: none('statutory'),
    active: none('statutory'),
    position: none('statutory'),
    updated_at: none('statutory'),
  },

  document_requirements: {
    id: structural,
    permit_type: none('statutory'),
    code: none('statutory'),
    label: none('statutory'),
    description: none('statutory'),
    required: none('statutory'),
    position: none('statutory'),
    application_action: none('statutory'),
    updated_at: none('statutory'),
    updated_by: linkable('audit', ACCOUNTABILITY),
    // The evaluation stage that checks it (060).
    stage: none('statutory'),
    // Asked only of a residential or a business application (068).
    applicant_kind: none('statutory'),
    // Archived instead of deleted when a checklist is saved without it (062).
    archived_at: none('statutory'),
    archived_by: linkable('audit', ACCOUNTABILITY),
    // How many paper copies the office wants, and where they go (071).
    hard_copies: none('statutory'),
    hard_copy_note: none('statutory'),
  },

  /**
   * Whether a contact channel has been proved. The channel VALUE lives on the
   * account row and is classified there; this table holds only the state of
   * proving it.
   */
  /**
   * A second factor part-way through being enrolled. The secret is a
   * credential — classified exactly as the account's own is.
   */
  totp_enrolments: {
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    secret_encrypted: secret('authentication'),
    started_at: none('account-lifetime'),
    expires_at: none('account-lifetime'),
  },

  contact_verifications: {
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    channel: none('account-lifetime'),
    status: none('account-lifetime'),
    method: none('account-lifetime'),
    verified_at: none('account-lifetime'),
    last_requested_at: none('account-lifetime'),
  },

  /**
   * The outstanding challenge. `code_digest` is a credential on its way to the
   * applicant, classified as a secret for the same reason a password hash is.
   */
  contact_verification_challenges: {
    id: structural,
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    channel: none('account-lifetime'),
    code_digest: secret('authentication'),
    issued_at: none('account-lifetime'),
    expires_at: none('account-lifetime'),
    consumed_at: none('account-lifetime'),
    attempts: none('account-lifetime'),
  },

  /**
   * The pre-account twin of `contact_verification_challenges` — migration
   * 048's `RegistrationVerificationService`. Keyed by `email` directly
   * rather than `account_id`: this challenge exists specifically for the
   * window BEFORE an account is created, so there is no account row yet to
   * link to. `email` is therefore `direct` personal data here, not
   * `linkable` — it is not a foreign key into `accounts`, it is the
   * identifier itself, held only for the life of one registration attempt.
   * `code_digest` is a credential in transit, the same reasoning as its
   * twin above. `confirmed_at` and `consumed_at` are two distinct
   * timestamps by design (see the service's own doc comment) but neither
   * carries anything about the person beyond process state.
   */
  registration_email_challenges: {
    id: structural,
    email: direct('operational', SERVICE_DELIVERY),
    code_digest: secret('authentication'),
    issued_at: none('operational'),
    expires_at: none('operational'),
    confirmed_at: none('operational'),
    consumed_at: none('operational'),
    attempts: none('operational'),
  },

  payment_methods: {
    method: none('statutory'),
    label: none('statutory'),
    active: none('statutory'),
    instructions: none('statutory'),
    updated_at: none('statutory'),
    updated_by: linkable('audit', ACCOUNTABILITY),
  },

  payments: {
    id: structural,
    order_of_payment_id: structural,
    application_id: structural,
    // A bank reference ties a person to an account at a named institution.
    reference_number: direct('statutory', 'RA 7160 local treasury accounting'),
    amount_centavos: none('statutory'),
    method: none('statutory'),
    status: none('statutory'),
    proof_document_id: structural,
    submitted_at: none('statutory'),
    submitted_by: linkable('statutory', ACCOUNTABILITY),
    verified_at: none('statutory'),
    verified_by: linkable('statutory', ACCOUNTABILITY),
    official_receipt_number: none('statutory'),
    // Migration 080: the same number, letters and digits only (the duplicate guard compares it).
    official_receipt_number_key: none('statutory'),
    // Migration 082 (owner decisions ED-25/ED-30): the day the citizen says
    // they paid, and the bank's reference on a transfer -- which ties a person
    // to an account at a named institution, like reference_number above.
    paid_on: none('statutory'),
    bank_reference: direct('statutory', 'RA 7160 local treasury accounting'),
    bank_reference_key: direct('statutory', 'RA 7160 local treasury accounting'),
    // Why a payment was undone, and who undid it. The reason is written by an
    // officer about a transaction, not about a person; `exception_by` names the
    // officer, so it is linkable the way every other actor column is.
    exception_reason: none('statutory'),
    exception_at: none('statutory'),
    exception_by: linkable('audit', ACCOUNTABILITY),
    // Why a payment was rejected (migration 040) — the same shape as
    // exception_reason/exception_at just above, and classified the same
    // way: an officer's own note about the transaction, not information
    // about the applicant. There is no separate rejected_by column (the
    // cashier who rejects a payment is already the one whose token the
    // request carried), so no linkable actor entry is needed here.
    rejection_reason: none('statutory'),
    rejected_at: none('statutory'),
  },

  /**
   * One attempt to pay through GCash (071). The reference is the LGU's own
   * transaction number, not the applicant's account anywhere; the token's
   * digest is a bearer link to one checkout page, so never exported.
   *
   * The checkout is a payment record, kept as `payments` is. The link is a
   * secret like a refresh token's digest: it goes with the account (the
   * erasure clears it), and sooner, once the checkout's 30 minutes are over,
   * the operational purge clears it (migration 073).
   */
  gcash_checkouts: {
    id: structural,
    application_id: structural,
    order_of_payment_id: structural,
    amount_centavos: none('statutory'),
    reference: none('statutory'),
    token_hash: secret('payment checkout link'),
    status: none('statutory'),
    mode: none('statutory'),
    created_by: linkable('statutory', ACCOUNTABILITY),
    created_at: none('statutory'),
    expires_at: none('statutory'),
    completed_at: none('statutory'),
    payment_id: structural,
  },

  generated_permits: {
    application_id: structural,
    permit_number: none('statutory'),
    // Migration 080: the same number, letters and digits only (every lookup compares it).
    permit_number_key: none('statutory'),
    issued_date: none('statutory'),
    scope: none('statutory'),
    conditions: none('statutory'),
    generated_by: linkable('statutory', ACCOUNTABILITY),
    expires_on: none('statutory'),
    // A public official signing in office: printed on every permit by design.
    approving_official: none('statutory'),
    approving_office: none('statutory'),
    // Migration 073: the owner as the permit names them, kept as issued so a
    // later profile edit does not rewrite an issued permit. Part of the
    // permit record, like the name on `applicants`; survives an erasure.
    owner_name: direct('statutory', PERMIT_RECORD),
    owner_address: direct('statutory', PERMIT_RECORD),
    owner_contact: direct('statutory', PERMIT_RECORD),
    // Migration 074: set when the import that brought the permit in is
    // undone. A timestamp about the record, not about a person.
    archived_at: none('statutory'),
  },

  permit_releases: {
    application_id: structural,
    status: none('statutory'),
    method: none('statutory'),
    // Proof of who took the document. The whole point of recording it.
    claimant_name: direct('statutory', PERMIT_RECORD),
    // The ID and authorization the claimant showed: identity documents.
    id_presented: direct('statutory', PERMIT_RECORD),
    authorization_reference: direct('statutory', PERMIT_RECORD),
    releasing_officer: linkable('statutory', ACCOUNTABILITY),
    released_at: none('statutory'),
    claim_location: none('statutory'),
    office_hours: none('statutory'),
    bring_with_you: none('statutory'),
  },

  notifications: {
    id: structural,
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    type: none('account-lifetime'),
    application_id: structural,
    title: content('account-lifetime', SERVICE_DELIVERY),
    body: content('account-lifetime', SERVICE_DELIVERY),
    deep_link: none('account-lifetime'),
    created_at: none('account-lifetime'),
    read_at: none('account-lifetime'),
    resolved_at: none('account-lifetime'),
    dispatched_at: none('account-lifetime'),
  },

  /**
   * An OFFICER's worklist, not an applicant's. TAB 14 / D-7.
   *
   * `account_id` is a member of staff, and their notices are part of how the
   * LGU accounts for who was asked to act on what -- so the retention is the
   * audit schedule rather than the account lifetime. The alternative, erasing
   * an officer's queue with their account, would delete the record of what the
   * office was told at the moment a decision was made.
   *
   * `title` and `body` are content and are classified as such even though the
   * catalogue keeps them to a reference number and a status: the classification
   * has to hold for what the columns CAN carry, not for what today's three
   * entries happen to put there.
   */
  staff_notifications: {
    id: structural,
    account_id: linkable('audit', ACCOUNTABILITY),
    type: none('audit'),
    application_id: structural,
    routed_to_role: none('audit'),
    title: content('audit', ACCOUNTABILITY),
    body: content('audit', ACCOUNTABILITY),
    deep_link: none('audit'),
    created_at: none('audit'),
    read_at: none('audit'),
  },

  notification_deliveries: {
    id: structural,
    notification_id: structural,
    channel: none('account-lifetime'),
    status: none('account-lifetime'),
    deferred_until: none('account-lifetime'),
    attempted_at: none('account-lifetime'),
    attempts: none('account-lifetime'),
    failure_detail: content('account-lifetime', 'delivery diagnosis'),
    // Migration 077: when the attempt was planned. A timestamp about a notice,
    // not about the person; the email sender only picks rows where it is set.
    planned_at: none('account-lifetime'),
  },

  notification_preferences: {
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    muted_categories: none('account-lifetime'),
    quiet_hours_enabled: none('account-lifetime'),
    quiet_hours_start: none('account-lifetime'),
    quiet_hours_end: none('account-lifetime'),
    updated_at: none('account-lifetime'),
  },

  devices: {
    id: structural,
    account_id: linkable('account-lifetime', SERVICE_DELIVERY),
    // A device platform and version narrow an individual; on their own they are
    // not identifying, but attached to an account id they are part of the
    // person's record.
    platform: none('account-lifetime'),
    push_token_digest: secret('push delivery'),
    push_token_encrypted: secret('push delivery'),
    app_version: none('account-lifetime'),
    locale: none('account-lifetime'),
    registered_at: none('account-lifetime'),
    last_seen_at: none('account-lifetime'),
  },

  refresh_tokens: {
    id: structural,
    family_id: structural,
    account_id: linkable('operational', 'session management'),
    secret_digest: secret('session management'),
    issued_at: none('operational'),
    expires_at: none('operational'),
    consumed_at: none('operational'),
    revoked_at: none('operational'),
  },

  password_reset_tickets: {
    token_digest: secret('password reset'),
    account_id: linkable('operational', 'password reset'),
    issued_at: none('operational'),
    expires_at: none('operational'),
    used_at: none('operational'),
  },

  idempotency_keys: {
    key: structural,
    account_id: linkable('operational', 'do-this-once'),
    operation: none('operational'),
    request_digest: none('operational'),
    response_status: none('operational'),
    // May echo whatever the response carried.
    response_body: content('operational', 'do-this-once'),
    created_at: none('operational'),
  },

  audit_events: {
    // `structural` would be wrong here: it carries an operational retention,
    // and an audit row purged on an operational schedule breaks the chain. Every
    // column in these two tables is audit-class, including the ids.
    id: none('audit'),
    occurred_at: none('audit'),
    actor_account_id: linkable('audit', ACCOUNTABILITY),
    actor_role: none('audit'),
    action: none('audit'),
    subject_type: none('audit'),
    subject_id: linkable('audit', ACCOUNTABILITY),
    outcome: none('audit'),
    correlation_id: none('audit'),
    // An IP address identifies a person.
    source_address: direct('audit', ACCOUNTABILITY),
    before_state: content('audit', ACCOUNTABILITY),
    after_state: content('audit', ACCOUNTABILITY),
    previous_hash: none('audit'),
    entry_hash: none('audit'),
    sequence: none('audit'),
  },

  audit_chain_head: {
    id: none('audit'),
    last_hash: none('audit'),
    last_sequence: none('audit'),
  },

  // ---- Reference data. About the LGU's process, not about any person. -------

  // `retired_at` records that the LGU stopped issuing a permit type. About the
  // LGU's services, not about any person.
  permit_types: {
    permit_type: none(), service_domain: none(), retired_at: none(), applicant_kinds: none(), validity_months: none(),
    // Who retired it (062), for the Archive list.
    retired_by: linkable('audit', ACCOUNTABILITY),
  },
  lifecycle_statuses: {
    status: none(), sequence: none(), terminal: none(),
    applicant_status: none(), requires_applicant_action: none(),
  },
  /**
   * Configuration since D-5 (2026-08-29), and therefore no longer only a graph:
   * `updated_by` names the officer who last changed how permits are processed,
   * which is exactly the kind of thing an accountability record is for. Kept on
   * the audit schedule rather than erased with the officer's account -- the
   * change survives the person who made it.
   */
  lifecycle_transitions: {
    from_status: none(),
    to_status: none(),
    actors: none(),
    requires_scope: none(),
    preconditions: none(),
    notifies: none(),
    ordinal: none(),
    updated_at: none('audit'),
    updated_by: linkable('audit', ACCOUNTABILITY),
  },
  notification_types: {
    type: none(), category: none(), requires_action: none(), server_generated: none(),
  },
  staff_notification_types: {
    type: none(), requires_act: none(),
  },
  charter_entries: {
    id: none(), permit_type: none(), classification: none(), pledged_working_days: none(),
    effective_from: none(), effective_to: none(), fee_schedule_version: none(), legal_basis: none(),
  },
  fee_schedules: {
    version: none(), effective_from: none(), effective_to: none(),
    // The ordinance that published it, not a person.
    published_by: none(), created_at: none(),
  },
  fee_schedule_entries: {
    version: none(), permit_type: none(), line: none(), amount_centavos: none(), basis: none(),
  },
  holiday_calendars: { year: none(), complete: none() },
  holidays: {
    year: none(), holiday_date: none(), name: none(), kind: none(), proclamation: none(),
  },
  document_number_sequences: { series: none(), year: none(), last_issued: none() },
  revoked_sessions: {
    // A session identifier, not an account one. It cannot be resolved to a
    // person without the refresh_tokens row it refers to, and that row is
    // deleted by the purge — but it is a key that once belonged to one
    // person's session, so it is linkable rather than nothing.
    family_id: linkable('operational', 'session revocation'),
    revoked_at: none('operational'),
    expires_at: none('operational'),
  },

  data_export_requests: {
    id: none('operational'),
    account_id: linkable('operational', 'RA 10173 s.18 portability'),
    status: none('operational'),
    requested_at: none('operational'),
    completed_at: none('operational'),
    // Points at an object containing the subject's entire record.
    storage_key: content('operational', 'RA 10173 s.18 portability'),
    byte_size: none('operational'),
    sha256: none('operational'),
    expires_at: none('operational'),
    failure_detail: none('operational'),
  },

  scheduled_jobs: {
    name: none(), interval_seconds: none(), enabled: none(),
    last_started_at: none(), last_finished_at: none(), last_outcome: none(),
    // Truncated at the source, and never the failing row itself — a job error
    // can carry whatever the query touched.
    last_detail: none(), consecutive_failures: none(),
    // A replica identifier, not a person.
    locked_by: none(), locked_until: none(),
  },
  // ── Migration 078: the LGU as settings ─────────────────────────────────
  // About the LGU, not about a person: its PSGC code, names, colours, the
  // public contact details of the LGU and its offices (an office email or
  // trunk line is not a person's), and its number formats. The one exception
  // is the signatories: the name of the official who signs for each office,
  // printed on permits as a public act of that office.
  lgu_settings: {
    id: structural,
    psgc_code: none('statutory'), system_name: none('statutory'), tagline: none('statutory'),
    short_code: none('statutory'), colours: none('statutory'), contact: none('statutory'),
    offices: none('statutory'), number_formats: none('statutory'),
    signatories: direct('statutory', LGU_SIGNATORY),
    updated_at: none('audit'),
    updated_by: linkable('audit', ACCOUNTABILITY),
  },
  // The seal, the photo and the blank forms: object-store keys and checksums.
  lgu_files: {
    slot: none('statutory'), object_key: none('statutory'), content_type: none('statutory'),
    byte_size: none('statutory'), sha256: none('statutory'),
    updated_at: none('audit'),
    updated_by: linkable('audit', ACCOUNTABILITY),
  },
  schema_migrations: { version: none(), name: none(), checksum: none(), applied_at: none() },

  // ── Migration 069: records before eBPCO ───────────────────────────────
  // An import: which file, read how, by whom. The file name is the office's
  // own (often a register's title), tagged in case it names a person.
  record_imports: {
    id: structural,
    ref: none('statutory'),
    kind: none('statutory'),
    file_name: content('statutory', RECORDS_BEFORE_EBPCO),
    file_sha256: none('statutory'),
    columns: none('statutory'),
    row_count: none('statutory'),
    counts: none('statutory'),
    created_by: linkable('audit', ACCOUNTABILITY),
    created_at: none('statutory'),
    finished_at: none('statutory'),
    undone_at: none('statutory'),
    undone_by: linkable('audit', ACCOUNTABILITY),
    undo_reason: content('statutory', ACCOUNTABILITY),
  },
  // One answer per row; a row held back keeps what was sent, so the officer
  // can correct it and send it again.
  record_import_rows: {
    import_id: structural,
    row_number: structural,
    outcome: none('statutory'),
    message: none('statutory'),
    application_id: structural,
    business_id: structural,
    payload: content('statutory', RECORDS_BEFORE_EBPCO),
  },
  // A citizen's claim that a record from before eBPCO is theirs.
  record_claims: {
    id: structural,
    account_id: linkable('account-lifetime', RECORDS_BEFORE_EBPCO),
    permit_number: content('account-lifetime', RECORDS_BEFORE_EBPCO),
    date_issued: content('account-lifetime', RECORDS_BEFORE_EBPCO),
    // Migration 080: a claimed issue date that was not a real day, kept as typed.
    date_issued_as_typed: content('account-lifetime', RECORDS_BEFORE_EBPCO),
    or_number: content('account-lifetime', RECORDS_BEFORE_EBPCO),
    application_id: structural,
    status: none('account-lifetime'),
    note: content('account-lifetime', RECORDS_BEFORE_EBPCO),
    created_at: none('account-lifetime'),
    decided_at: none('account-lifetime'),
    decided_by: linkable('audit', ACCOUNTABILITY),
  },
  // Migration 070: a permit delivered by courier. Where it went and who took
  // it are the proof of release, kept with the permit record.
  permit_deliveries: {
    application_id: structural,
    status: none('statutory'),
    recipient_name: direct('statutory', PERMIT_RECORD),
    recipient_mobile: direct('statutory', PERMIT_RECORD),
    address_line: direct('statutory', PERMIT_RECORD),
    barangay: direct('statutory', PERMIT_RECORD),
    city: direct('statutory', PERMIT_RECORD),
    province: direct('statutory', PERMIT_RECORD),
    postal_code: direct('statutory', PERMIT_RECORD),
    landmark: content('statutory', PERMIT_RECORD),
    requested_at: none('statutory'),
    updated_at: none('statutory'),
    courier: none('statutory'),
    tracking_number: none('statutory'),
    sent_on: none('statutory'),
    sent_at: none('statutory'),
    sent_by: linkable('audit', ACCOUNTABILITY),
    delivered_on: none('statutory'),
    delivered_recorded_by: linkable('audit', ACCOUNTABILITY),
    proof_reference: none('statutory'),
    received_at: none('statutory'),
    closed_at: none('statutory'),
    closed_by: linkable('audit', ACCOUNTABILITY),
    close_note: content('statutory', ACCOUNTABILITY),
    returned_at: none('statutory'),
    returned_by: linkable('audit', ACCOUNTABILITY),
    return_reason: content('statutory', ACCOUNTABILITY),
  },
  // An officer's "not the same person" for a suggested match, so it is not suggested again.
  record_match_dismissals: {
    holder_id: structural,
    applicant_id: linkable('statutory', RECORDS_BEFORE_EBPCO),
    dismissed_by: linkable('audit', ACCOUNTABILITY),
    dismissed_at: none('statutory'),
  },
};

/** Every column that holds something about a person, with its class and basis. */
export function personalDataColumns(): ReadonlyArray<{
  table: string; column: string; rule: ColumnRule;
}> {
  return Object.entries(REGISTER).flatMap(([table, columns]) =>
    Object.entries(columns)
      .filter(([, rule]) => rule.dataClass !== 'none')
      .map(([column, rule]) => ({ table, column, rule })),
  );
}

/** Columns whose retention is tied to the account rather than to a statutory record. */
export function accountLifetimeColumns(): ReadonlyArray<{ table: string; column: string }> {
  return personalDataColumns()
    .filter(({ rule }) => rule.retention === 'account-lifetime')
    .map(({ table, column }) => ({ table, column }));
}
