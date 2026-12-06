import { SqlClient } from '../../../persistence/sql-client';
import { registrationOnRecord, registrationTakenDetail, registrationTakenExtensions } from '../../businesses/business-standards';
import { lookup, remember, requestDigest } from '../../../persistence/idempotency';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../domain/application';
import { FormViolation, schemaFor } from '../domain/application-form';
import { randomUUID } from 'node:crypto';
import { normaliseEmail } from '../../identity/application/account.repository';
import { unusablePasswordHash } from '../../identity/application/staff-directory.service';
import { RequirementDocument, RequirementsService } from './requirements.service';
import { RegistrationVerificationService } from '../../identity/application/registration-verification.service';
import { RenewalRefusal, resolveRenewal } from './resolve-renewal';
import { draftReference } from '../domain/references';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { nextApplicationReference } from '../../lgu-settings/application/numbers';
import { LguWording, UNCONFIGURED_WORDING, theOffice, wordingOf } from '../../lgu-settings/domain/lgu';
import { ApplyingAs, BOTH, applicantKindProblem, applyingAsOf, applyingAsProblem } from '../domain/applying-as';
import { VerificationStatus, filingBlockedBy } from '../../identity/application/citizen-verification.service';
import { OccupancyProblem, occupancyFilingProblem, occupancyValueProblem } from '../domain/occupancy';

/**
 * Filing an application, exactly once.
 *
 * The idempotency key is not decoration here — it is the whole reason this is a
 * service rather than an INSERT. The mobile client queues submissions offline
 * (TAB 12) and replays them when the connection returns, and the case that
 * matters is a submission the server committed whose response was lost. Without
 * the key that replay is a second building permit for the same fence; with it,
 * the applicant gets the original back.
 *
 * The applicant supplies almost nothing that matters. Lifecycle status,
 * classification, charter entry, reference number and the filing timestamp are
 * all set here, from the LGU's own data — a client that could name its own
 * status could file an application already Approved.
 */

export type SubmitResult =
  | {
      readonly ok: true;
      readonly applicationId: string;
      readonly referenceNumber: string;
      /** True when this call did nothing because the same key already had. */
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'no-applicant-record' | 'unknown-permit-type' | 'business-not-yours'
        | 'documents-not-yours' | 'requirement-unknown' | 'key-reused' | 'form-rejected'
        | 'account-not-verified' | 'applying-as' | 'occupancy'
        | RenewalRefusal | 'prior-permit-proof-required';
      readonly detail: string;
      /** Present for `form-rejected` and `occupancy`, so a client can point at the field. */
      readonly violations?: readonly FormViolation[];
    };

/** Why filing is refused: the reason, the applicant's words, and the field when there is one. */
export interface FilingProblem {
  readonly reason: 'account-not-verified' | 'applying-as' | 'occupancy';
  readonly detail: string;
  readonly violations?: readonly FormViolation[];
}

/** The use or character of occupancy (071) as a refusal, pointing at the field. */
function occupancyRefusal(problem: OccupancyProblem): FilingProblem {
  return {
    reason: 'occupancy', detail: problem.detail,
    violations: [{ pointer: problem.pointer, message: problem.detail }],
  };
}

/** Why an applicant cannot file this yet (migrations 067, 071), or null. */
async function filingProblem(
  db: SqlClient, accountId: string, form: unknown, businessId: string | null, permitType: string,
): Promise<FilingProblem | null> {
  const { rows } = await db.query<{ verification_status: VerificationStatus; verification_note: string | null }>(
    'select verification_status, verification_note from applicants where account_id = $1', [accountId],
  );
  const blocked = filingBlockedBy(rows[0] === undefined ? null : {
    status: rows[0].verification_status, note: rows[0].verification_note,
    submittedAt: null, decidedAt: null, idType: null, idNumber: null, hasFront: false, hasBack: false, decidedBy: null,
  }, wordingOf(await new LguSettingsService(db).current(db)));
  if (blocked !== null) return { reason: 'account-not-verified', detail: blocked };
  const problem = applyingAsProblem(form, businessId, permitType, await applicantKindsOf(db, permitType));
  if (problem !== null) return { reason: 'applying-as', detail: problem };
  // Asked of a Building Permit and a Certificate of Occupancy (071).
  const occupancy = occupancyFilingProblem(permitType, form);
  return occupancy === null ? null : occupancyRefusal(occupancy);
}

/** Who may apply for `permitType` (migration 068); both when the type is unknown here. */
export async function applicantKindsOf(db: SqlClient, permitType: string): Promise<readonly ApplyingAs[]> {
  const { rows } = await db.query<{ applicant_kinds: ApplyingAs[] }>(
    'select applicant_kinds from permit_types where permit_type = $1', [permitType],
  );
  return rows[0]?.applicant_kinds ?? BOTH;
}

export interface Submission {
  readonly permitType: string;
  readonly applicationAction: 'New' | 'Renewal' | 'Amendment';
  readonly businessId: string | null;
  readonly location: string | null;
  /** The site's barangay (one of the LGU's) and street/purok (ED-12); null when not known. */
  readonly siteBarangay?: string | null;
  readonly siteStreet?: string | null;
  /**
   * The permit a Renewal or Amendment is about, as printed on the applicant's
   * copy. Null for a New application, and required for the other two — a
   * renewal that names nothing leaves an officer searching for the original by
   * the applicant's name.
   *
   * MUST resolve to a real `generated_permits` row this applicant owns — see
   * `resolveRenewal()`. For a permit eBPCO never issued, use
   * `priorPermitClaim` instead, never this field.
   */
  readonly renewsPermitNumber?: string | null;
  /**
   * The permit a Renewal or Amendment is about, when it predates eBPCO and so
   * has no `generated_permits` row to resolve against. Self-reported by the
   * applicant and NEVER verified — `resolveRenewal()` accepts it as-is. Set
   * this or `renewsPermitNumber`, never both; the proof document required
   * alongside it (requirement code `prior-permit-proof`) is what lets an
   * officer actually judge the claim.
   */
  readonly priorPermitClaim?: string | null;
  readonly documentIds: readonly string[];
  /** The applicant's answers. Structurally bounded by the transport; semantically checked here if a schema exists. */
  readonly form: Record<string, unknown>;
  /**
   * Files at `Draft` instead of `Submitted` — a real, resumable row with a
   * real reference number, just not yet filed. Relaxes exactly two checks
   * that exist to keep a genuinely FILED application answerable: a Renewal/
   * Amendment naming neither reference yet, and a prior-permit claim with no
   * proof attached yet. Everything else — a bad permit number, a business
   * that isn't theirs, an unknown permit type — still refuses, because those
   * are errors in what was given, not gaps waiting to be filled in later.
   */
  readonly saveAsDraft?: boolean;
}

export interface DraftPatch {
  readonly permitType?: string;
  readonly applicationAction?: 'New' | 'Renewal' | 'Amendment';
  readonly renewsPermitNumber?: string | null;
  readonly priorPermitClaim?: string | null;
  readonly businessId?: string | null;
  readonly location?: string | null;
  readonly siteBarangay?: string | null;
  readonly siteStreet?: string | null;
  readonly form?: Record<string, unknown>;
}

export type UpdateDraftResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'not-found' | 'not-a-draft' | 'unknown-permit-type' | 'business-not-yours'
        | 'documents-not-yours' | 'requirement-unknown' | 'occupancy' | RenewalRefusal;
      readonly detail: string;
      /** Present for `occupancy`, so a client can point at the field. */
      readonly violations?: readonly FormViolation[];
    };

export interface NewBusiness {
  readonly name: string;
  readonly category: string;
  readonly street: string;
  readonly barangay: string;
  readonly city: string;
  readonly province: string;
  readonly registrationNumber: string;
  /** 'YYYY-MM-DD'. */
  readonly dateRegistered: string;
}

export type OnBehalfResult =
  | { readonly ok: true; readonly applicationId: string; readonly referenceNumber: string;
      readonly applicantId: string; readonly replayed: boolean;
      /** The address already had an account, and the filing went under its existing applicant record. */
      readonly returningApplicant: boolean;
      /** The address is confirmed — by a code just read back at the counter, or before. */
      readonly emailVerified: boolean }
  | { readonly ok: false; readonly reason: string; readonly detail: string;
      /** On 'registration-taken': the problem's extension members (the business holding the number). */
      readonly extensions?: Readonly<Record<string, unknown>> };

/**
 * A refusal met AFTER the transaction has written something.
 *
 * `db.transaction()` commits whenever its callback returns and rolls back only
 * on a throw (postgres-client.ts). So a refusal returned after an insert left
 * the insert behind: a numbered Submitted application nobody filed, or a
 * walk-in's account, applicant and business made for a filing that was
 * refused. Thrown instead, it rolls all of that back, and `rollsBackOnRefusal`
 * answers the caller with the refusal exactly as a return would have.
 */
class RefusedAfterWriting<T> extends Error {
  constructor(readonly refusal: T) {
    super('refused after writing; rolled back');
  }
}

async function rollsBackOnRefusal<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RefusedAfterWriting) return error.refusal as T;
    throw error;
  }
}

/** Names compared as people compare them: case, spacing and stray punctuation aside. */
function sameName(a: { firstName: string; lastName: string }, b: { firstName: string; lastName: string }): boolean {
  const key = (n: { firstName: string; lastName: string }): string =>
    `${n.firstName} ${n.lastName}`.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
  return key(a) === key(b);
}

/**
 * Why a retired permit type is refused, in the applicant's terms. The FSEC and
 * FSIC are the BFP's (migration 060): the applicant is told where to get them.
 * `lgu`: how the configured LGU is named (a city is not "the Municipality").
 */
export function retiredPermitDetail(permitType: string, lgu: LguWording = UNCONFIGURED_WORDING): string {
  if (permitType === 'Business Permit') {
    // Retired by 065: eBPCO never issued business permits.
    return 'Business permits (Mayor\'s permits) are not issued through eBPCO, which handles building permits and '
      + `certificates of occupancy. Apply at ${lgu.hall}'s business permits office.`;
  }
  return permitType.includes('(BFP)')
    ? `The ${permitType} is issued by the Bureau of Fire Protection, not ${lgu.theLgu}. Apply online at `
      + `BFP-FSIS (fsis.e-bfp.com) or at ${theOffice(lgu.office.fire)}, then upload it with your Building Permit or `
      + 'Certificate of Occupancy application.'
    : `${lgu.TheLgu} no longer issues a "${permitType}" permit through eBPCO.`;
}

export class SubmissionService {
  private readonly audit: AuditService;

  private readonly requirements: RequirementsService;

  private readonly lgu: LguSettingsService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    requirements?: RequirementsService,
    /**
     * Optional so tests and the self-service path can construct this without
     * it; when absent, a walk-in filing simply never marks the address
     * verified. The module wires the real one.
     */
    private readonly registrationVerification?: RegistrationVerificationService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.requirements = requirements ?? new RequirementsService(db, clock, this.audit);
    this.lgu = new LguSettingsService(db, { audit: this.audit });
  }

  async submit(options: {
    caller: Caller;
    submission: Submission;
    idempotencyKey: string;
  }): Promise<SubmitResult> {
    const { caller, submission, idempotencyKey } = options;
    // The form is part of the request's identity. Without it, a replay carrying
    // different answers under the same key would be treated as the same
    // submission and the applicant's corrections would be silently discarded.
    const digest = requestDigest({ ...submission, documentIds: [...submission.documentIds].sort() });

    return rollsBackOnRefusal(() => this.db.transaction<SubmitResult>(async (tx) => {
      const replay = await lookup<{ applicationId: string; referenceNumber: string }>(tx, {
        accountId: caller.accountId, key: idempotencyKey,
        operation: 'application.submit', digest,
      });
      if (replay.kind === 'mismatch') {
        return {
          ok: false, reason: 'key-reused',
          detail: 'This Idempotency-Key was already used for a different application. Use a new key.',
        };
      }
      if (replay.kind === 'replay') {
        return { ok: true, ...replay.previous.body, replayed: true };
      }

      const applicant = await tx.query<{ id: string }>(
        'select id from applicants where account_id = $1',
        [caller.accountId],
      );
      const applicantId = applicant.rows[0]?.id;
      if (applicantId === undefined) {
        // A staff account, or an applicant account with no applicant record.
        // Refused rather than created on the fly: an applicant record carries a
        // name that belongs on a permit, and inventing one from an email
        // address puts a guess on a legal document.
        return {
          ok: false, reason: 'no-applicant-record',
          detail: 'This account has no applicant profile. Complete your profile before filing.',
        };
      }

      // Migration 067: filing needs a verified account, and a residential or
      // business application that says which. A draft may wait for both.
      if (submission.saveAsDraft !== true) {
        const blocked = await filingProblem(
          tx, caller.accountId, submission.form, submission.businessId, submission.permitType,
        );
        if (blocked !== null) return { ok: false, ...blocked };
      } else {
        // A draft may leave the use of occupancy unchosen, not give one that is not a group.
        const occupancy = occupancyValueProblem(submission.form);
        if (occupancy !== null) return { ok: false, ...occupancyRefusal(occupancy) };
      }

      const permitType = await tx.query<{ permit_type: string; retired_at: Date | null }>(
        'select permit_type, retired_at from permit_types where permit_type = $1',
        [submission.permitType],
      );
      if (permitType.rows.length === 0) {
        return {
          ok: false, reason: 'unknown-permit-type',
          detail: `The LGU does not issue a "${submission.permitType}" permit.`,
        };
      }
      if (permitType.rows[0]!.retired_at !== null) {
        return {
          ok: false, reason: 'unknown-permit-type',
          detail: retiredPermitDetail(submission.permitType, wordingOf(await this.lgu.current(tx))),
        };
      }

      if (submission.businessId !== null) {
        // Yours, or nothing. Filing against someone else's business would put
        // their registered name and address on your application.
        const owned = await tx.query(
          `select 1 from businesses where id = $1 and owner_applicant_id = $2`,
          [submission.businessId, applicantId],
        );
        if (owned.rows.length === 0) {
          return {
            ok: false, reason: 'business-not-yours',
            detail: 'That business is not registered to this account.',
          };
        }
      }

      if (submission.documentIds.length > 0) {
        // Uploaded by you, and not already attached to another application. The
        // second half matters: without it a document could be pointed at a new
        // filing and disappear from the one an officer is evaluating.
        const mine = await tx.query<{ n: string }>(
          `select count(*) as n from documents
            where id = any($1) and uploaded_by = $2 and application_id is null and deleted_at is null`,
          [[...submission.documentIds], caller.accountId],
        );
        if (Number(mine.rows[0]?.n ?? 0) !== submission.documentIds.length) {
          return {
            ok: false, reason: 'documents-not-yours',
            detail: 'One or more documents are not yours, are already attached to an application, '
              + 'or no longer exist.',
          };
        }
      }

      // Semantic validation, where there is anything to validate against. The
      // registry is empty until the LGU's forms are supplied (M-10), so today
      // this always takes the second branch — and the branch it takes is
      // recorded on the row rather than assumed, so `form_validated_against is
      // null` finds every application filed before there was a schema.
      const schema = schemaFor(submission.permitType);
      if (schema !== undefined) {
        const violations = schema.validate(submission.form);
        if (violations.length > 0) {
          return {
            ok: false,
            reason: 'form-rejected',
            detail: 'Some answers on the form are not valid for this permit type.',
            violations,
          };
        }
      }

      const renewal = await resolveRenewal(tx, {
        action: submission.applicationAction,
        permitNumber: submission.renewsPermitNumber ?? null,
        priorPermitClaim: submission.priorPermitClaim ?? null,
        applicantId,
        businessId: submission.businessId ?? null,
        permitType: submission.permitType,
        tolerateNoReferenceYet: submission.saveAsDraft ?? false,
      });
      if (!renewal.ok) return { ok: false, reason: renewal.reason, detail: renewal.detail };

      // A draft may claim a prior permit with no proof attached yet — the
      // whole point of a draft is that it is not finished. Real filing still
      // requires it: an unverifiable claim nobody can point at a scan of is
      // not something staff can ever judge.
      if (!submission.saveAsDraft && renewal.priorPermitClaim !== null) {
        // Checked here, BEFORE anything is written — not after fileApplication()
        // the way the requirement-unknown check below runs, because this
        // service's transaction() only rolls back on a throw (see
        // postgres-client.ts): returning `ok:false` after an insert still
        // commits it. Needs only `submission.documentIds` (already verified
        // to be this applicant's own, unattached documents above), so there
        // is no reason to wait until after the application row exists.
        const proof = submission.documentIds.length === 0 ? { rows: [{ n: '0' }] } : await tx.query<{ n: string }>(
          `select count(*) as n from documents
            where id = any($1) and requirement_code = 'prior-permit-proof'`,
          [[...submission.documentIds]],
        );
        if (Number(proof.rows[0]?.n ?? 0) === 0) {
          return {
            ok: false, reason: 'prior-permit-proof-required',
            detail: 'A permit claimed as issued before eBPCO needs a photo or scan of it attached.',
          };
        }
      }

      const now = this.clock();
      const { applicationId, referenceNumber, requiredDocuments } = await this.fileApplication(tx, {
        applicantId, submission, now, renewsPermitId: renewal.permitId,
        priorPermitClaim: renewal.priorPermitClaim,
        // Self-service: the filer and the applicant are the same account.
        filedBy: caller.accountId,
        formValidatedAgainst: schema?.version ?? null,
        saveAsDraft: submission.saveAsDraft ?? false,
      });

      if (submission.documentIds.length > 0) {
        // Every requirement code an attached document carries must be on THIS
        // application's checklist (C-6).
        //
        // Checked here rather than at upload because here is the first moment
        // the list exists: `POST /documents` takes a nullable application_id and
        // both clients upload before they file, so at upload time there is no
        // permit type to check against. And it is checked against the list just
        // SNAPSHOTTED onto the application -- the one it will be judged by --
        // not whatever the catalogue says afterwards.
        //
        // Refused rather than quietly nulled. A code naming nothing is a client
        // bug, and dropping it would leave the applicant believing they had
        // answered a requirement they had not.
        const attributed = await tx.query<{ requirement_code: string }>(
          `select distinct requirement_code from documents
            where id = any($1) and requirement_code is not null`,
          [[...submission.documentIds]],
        );
        const onChecklist = new Set(requiredDocuments.map((entry) => entry.code));
        const unknown = attributed.rows
          .map((row) => row.requirement_code)
          .filter((code) => !onChecklist.has(code))
          .sort();
        if (unknown.length > 0) {
          // Thrown, not returned: the application row and its official number
          // were written just above, and only a throw rolls them back.
          throw new RefusedAfterWriting<SubmitResult>({
            ok: false, reason: 'requirement-unknown',
            detail: `This permit type has no requirement called ${unknown.join(', ')}.`,
          });
        }

        await tx.query(
          'update documents set application_id = $1 where id = any($2)',
          [applicationId, [...submission.documentIds]],
        );
      }

      await this.audit.append({
        action: submission.saveAsDraft ? 'application.draft-saved' : 'application.submitted',
        subjectType: 'application',
        subjectId: applicationId,
        outcome: 'allowed',
        actorAccountId: caller.accountId,
        afterState: { referenceNumber, permitType: submission.permitType },
      }, tx);

      const body = { applicationId, referenceNumber };
      await remember(tx, {
        accountId: caller.accountId, key: idempotencyKey,
        operation: 'application.submit', digest, status: 201, body,
      });

      return { ok: true, ...body, replayed: false };
    }));
  }

  /**
   * Keeps editing a Draft across sessions — the resume-and-change path.
   *
   * Deliberately NOT `RecordsService.edit()` reused with a Draft-only guard
   * bolted on. That class exists for a different act: an officer correcting
   * a record someone else already filed, with a before/after audit trail
   * for every field because the record is real and the correction is an
   * event worth recording precisely. This is the applicant (or, for a
   * walk-in's own draft, the officer who started it — same idempotent
   * "keep saving my own not-yet-filed answers" act either way) still
   * composing something that has not been filed. No audit ceremony, no
   * frozen-field rules `RecordsService` enforces once money or a permit
   * exists — none of that applies to a row nothing downstream has acted on
   * yet. `caller` is generic on purpose: both the citizen wizard's own
   * saves and the Admin Portal resuming a colleague's walk-in draft go
   * through this one method.
   */
  /**
   * Whether this applicant's draft can be filed now (migration 067): their
   * account is verified, and the application says whether it is residential or
   * for a business consistently with the business it names. Null when it can.
   */
  async draftFilingProblem(caller: Caller, applicationId: string): Promise<FilingProblem | null> {
    const { rows } = await this.db.query<{ form: unknown; business_id: string | null; permit_type: string }>(
      `select a.form, a.business_id, a.permit_type from applications a join applicants ap on ap.id = a.applicant_id
        where a.id = $1 and ap.account_id = $2`,
      [applicationId, caller.accountId],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return filingProblem(this.db, caller.accountId, row.form, row.business_id, row.permit_type);
  }

  async updateDraft(options: {
    caller: Caller;
    applicationId: string;
    patch: DraftPatch;
    documentIds?: readonly string[];
  }): Promise<UpdateDraftResult> {
    const { caller, applicationId, patch, documentIds } = options;
    if (!/^[0-9a-fA-F-]{36}$/.test(applicationId)) {
      return { ok: false, reason: 'not-found', detail: 'No such application.' };
    }
    // A draft may leave the use of occupancy unchosen (071), not give one that is not a group.
    const occupancy = patch.form === undefined ? null : occupancyValueProblem(patch.form);
    if (occupancy !== null) return { ok: false, ...occupancyRefusal(occupancy), reason: 'occupancy' };

    // Rolled back on a refusal met after the draft's own columns were updated
    // below (documents-not-yours, requirement-unknown): the citizen is told
    // the save failed, so none of it may have happened.
    return rollsBackOnRefusal(() => this.db.transaction<UpdateDraftResult>(async (tx) => {
      // Ownership is "this citizen's own applicant record", never
      // `created_by` — a walk-in's draft belongs to the CITIZEN it names,
      // whoever at the counter typed it in, the same rule every other
      // applicant-facing route already enforces.
      const found = await tx.query<{
        id: string; lifecycle_status: string; applicant_id: string; permit_type: string;
        application_action: 'New' | 'Renewal' | 'Amendment'; business_id: string | null; form: unknown;
      }>(
        `select a.id, a.lifecycle_status, a.applicant_id, a.permit_type, a.application_action, a.business_id, a.form
           from applications a
           join applicants ap on ap.id = a.applicant_id
          where a.id = $1 and ap.account_id = $2
          for update`,
        [applicationId, caller.accountId],
      );
      const before = found.rows[0];
      if (before === undefined) {
        return { ok: false, reason: 'not-found', detail: 'No such application.' };
      }
      if (before.lifecycle_status !== 'Draft') {
        return {
          ok: false, reason: 'not-a-draft',
          detail: 'This application has already been filed and can no longer be edited this way.',
        };
      }

      if (patch.permitType !== undefined) {
        const known = await tx.query<{ retired_at: Date | null }>(
          'select retired_at from permit_types where permit_type = $1', [patch.permitType],
        );
        if (known.rows.length === 0) {
          return {
            ok: false, reason: 'unknown-permit-type',
            detail: `The LGU does not issue a "${patch.permitType}" permit.`,
          };
        }
        if (known.rows[0]!.retired_at !== null) {
          return {
            ok: false, reason: 'unknown-permit-type',
            detail: retiredPermitDetail(patch.permitType, wordingOf(await this.lgu.current(tx))),
          };
        }
      }

      if (patch.businessId !== undefined && patch.businessId !== null) {
        const owned = await tx.query(
          'select 1 from businesses where id = $1 and owner_applicant_id = $2',
          [patch.businessId, before.applicant_id],
        );
        if (owned.rows.length === 0) {
          return {
            ok: false, reason: 'business-not-yours',
            detail: 'That business is not registered to this account.',
          };
        }
      }

      const nextPermitType = patch.permitType ?? before.permit_type;
      const nextAction = patch.applicationAction ?? before.application_action;

      // The wizard always holds all three of action/renewsPermitNumber/
      // priorPermitClaim together in memory and resends whichever it has
      // on every save — so `applicationAction` present is the signal that
      // the whole reference triad is being resent, not a sparse field.
      let renewsPermitId: string | null | undefined;
      let priorPermitClaim: string | null | undefined;
      if (patch.applicationAction !== undefined) {
        const renewal = await resolveRenewal(tx, {
          action: nextAction,
          permitNumber: patch.renewsPermitNumber ?? null,
          priorPermitClaim: patch.priorPermitClaim ?? null,
          applicantId: before.applicant_id,
          businessId: patch.businessId !== undefined ? patch.businessId : before.business_id,
          permitType: nextPermitType,
          tolerateNoReferenceYet: true,
        });
        if (!renewal.ok) return { ok: false, reason: renewal.reason, detail: renewal.detail };
        renewsPermitId = renewal.permitId;
        priorPermitClaim = renewal.priorPermitClaim;
      }

      // Re-snapshotted, not left stale — unlike a filed application's frozen
      // checklist (`fileApplication()`'s own comment on why THAT stays
      // fixed forever), a Draft has not been judged against anything yet,
      // so its checklist should track what it currently says it's for.
      // And by who applies (migration 068): a business's application also
      // asks for the signatory's authority, so a change of Applying as (in the
      // form, or by choosing or dropping the business) re-snapshots too.
      let requiredDocuments: readonly RequirementDocument[] | undefined;
      if (patch.permitType !== undefined || patch.applicationAction !== undefined
          || patch.form !== undefined || patch.businessId !== undefined) {
        const nextKind = applyingAsOf(
          patch.form ?? before.form, patch.businessId !== undefined ? patch.businessId : before.business_id,
        );
        requiredDocuments = await this.requirements.forPermitType(nextPermitType, nextAction, tx, nextKind);
      }

      const assignments: string[] = [];
      const values: unknown[] = [];
      const set = (column: string, value: unknown): void => {
        values.push(value);
        assignments.push(`${column} = $${values.length}`);
      };
      if (patch.permitType !== undefined) set('permit_type', patch.permitType);
      if (patch.applicationAction !== undefined) set('application_action', patch.applicationAction);
      if (renewsPermitId !== undefined) set('renews_permit_id', renewsPermitId);
      if (priorPermitClaim !== undefined) set('prior_permit_claim', priorPermitClaim);
      if (patch.businessId !== undefined) set('business_id', patch.businessId);
      if (patch.location !== undefined) set('location', patch.location);
      if (patch.siteBarangay !== undefined) set('site_barangay', patch.siteBarangay);
      if (patch.siteStreet !== undefined) set('site_street', patch.siteStreet);
      if (patch.form !== undefined) set('form', JSON.stringify(patch.form));
      if (requiredDocuments !== undefined) set('required_documents', JSON.stringify(requiredDocuments));

      if (assignments.length > 0) {
        values.push(this.clock(), caller.accountId, applicationId);
        await tx.query(
          `update applications set ${assignments.join(', ')},
              updated_at = $${values.length - 2}, updated_by = $${values.length - 1}
            where id = $${values.length}`,
          values,
        );
      }

      if (documentIds !== undefined && documentIds.length > 0) {
        // The same ownership/attachment-collision rule `submit()` enforces —
        // see that method's own comment on why the second half matters.
        const mine = await tx.query<{ n: string }>(
          `select count(*) as n from documents
            where id = any($1) and uploaded_by = $2 and application_id is null and deleted_at is null`,
          [[...documentIds], caller.accountId],
        );
        if (Number(mine.rows[0]?.n ?? 0) !== documentIds.length) {
          throw new RefusedAfterWriting<UpdateDraftResult>({
            ok: false, reason: 'documents-not-yours',
            detail: 'One or more documents are not yours, are already attached to an application, '
              + 'or no longer exist.',
          });
        }

        const checklist = requiredDocuments
          ?? (await tx.query<{ required_documents: unknown }>(
            'select required_documents from applications where id = $1', [applicationId],
          )).rows[0]?.required_documents as readonly RequirementDocument[] | undefined ?? [];
        const attributed = await tx.query<{ requirement_code: string }>(
          `select distinct requirement_code from documents
            where id = any($1) and requirement_code is not null`,
          [[...documentIds]],
        );
        const onChecklist = new Set(checklist.map((entry) => entry.code));
        const unknown = attributed.rows
          .map((row) => row.requirement_code)
          .filter((code) => !onChecklist.has(code))
          .sort();
        if (unknown.length > 0) {
          throw new RefusedAfterWriting<UpdateDraftResult>({
            ok: false, reason: 'requirement-unknown',
            detail: `This permit type has no requirement called ${unknown.join(', ')}.`,
          });
        }

        await tx.query(
          'update documents set application_id = $1 where id = any($2)',
          [applicationId, [...documentIds]],
        );
      }

      return { ok: true };
    }));
  }

  /**
   * The reference number an applicant quotes at a counter.
   *
   * From the same atomic counter the permit numbers use (migration 010), for
   * the same reason: two applications sharing a reference is two filings the
   * LGU cannot tell apart, and counting existing rows collides the moment one
   * did not come from the counter.
   */
  /**
   * Filing for a walk-in, at the counter.
   *
   * ── Why an account always exists ────────────────────────────────────────
   *
   * Not a preference — a constraint. `applicants.account_id` is NOT NULL and
   * UNIQUE, so an applicant record cannot exist without an account, and an
   * account cannot exist without a unique email address. So the open question
   * in the Master Command ("does an account exist for that applicant") is
   * already answered by the schema: it must. What is left is HOW the person
   * later reaches it, and that is the same answer as for a staff account —
   * the account is created with a verifier no password produces, and the
   * applicant claims it through account recovery. An officer who could set that
   * password could file, pay and collect as the applicant.
   *
   * The cost is real and worth stating: an applicant with NO email address
   * cannot be filed for. Synthesising one would create an account nobody can
   * ever claim and a contact address every notice is sent to and nobody reads —
   * a filing the LGU believes it has told someone about. Refusing is the honest
   * failure; making `account_id` nullable is a schema decision, not one to take
   * inside a request handler.
   */
  async fileOnBehalf(options: {
    caller: Caller;
    applicant: {
      firstName: string; lastName: string; email: string; mobileNumber: string | null;
      /** Middle name and the applicant's own address (migration 036), kept on a NEW applicant record only. */
      middleName?: string | null; street?: string | null; barangay?: string | null;
      /** Standards round (6 Dec 2026): the suffix, kept on a NEW applicant record only, like the middle name. */
      suffix?: string | null;
    };
    business: NewBusiness | null;
    businessId: string | null;
    submission: Pick<Submission, 'permitType' | 'applicationAction' | 'location' | 'siteBarangay' | 'siteStreet' | 'form'>;
    renewsPermitNumber?: string | null;
    priorPermitClaim?: string | null;
    /** See `Submission.saveAsDraft`'s own doc comment — same relaxation, for a draft an officer is filing on a walk-in's behalf. */
    saveAsDraft?: boolean;
    idempotencyKey: string;
  }): Promise<OnBehalfResult> {
    const { caller, applicant, submission, idempotencyKey } = options;
    const digest = requestDigest({
      ...submission, email: normaliseEmail(applicant.email),
      businessId: options.businessId, business: options.business,
    });

    // Who may apply for this permit type (migration 068), at the counter too.
    const walkInKind = applyingAsOf(
      submission.form, options.businessId ?? (options.business !== null ? 'new' : null),
    );
    const kindProblem = applicantKindProblem(
      submission.permitType, walkInKind, await applicantKindsOf(this.db, submission.permitType),
    );
    if (kindProblem !== null) return { ok: false, reason: 'applying-as', detail: kindProblem };

    // The use or character of occupancy (071), the same rule as the citizen's own filing.
    const occupancy = options.saveAsDraft === true
      ? occupancyValueProblem(submission.form)
      : occupancyFilingProblem(submission.permitType, submission.form);
    if (occupancy !== null) return { ok: false, reason: 'occupancy', detail: occupancy.detail };

    // The applicant's own address is in the configured LGU (the transport
    // checked the barangay against it); its city and province are the LGU's.
    // Read before the transaction opens, as every outer-client read must be.
    const place = (await this.lgu.current()).lgu;

    // Every refusal from the email proof onward is THROWN (RefusedAfterWriting)
    // so it rolls back: the proof, the account, the applicant and a new
    // business are written before the business, permit type and renewal can
    // be judged, and a refused walk-in used to keep all of them -- the retry
    // then made a second business of the same name.
    return rollsBackOnRefusal(() => this.db.transaction<OnBehalfResult>(async (tx) => {
      const replay = await lookup<{
        applicationId: string; referenceNumber: string; applicantId: string;
        returningApplicant: boolean; emailVerified: boolean;
      }>(
        tx, { accountId: caller.accountId, key: idempotencyKey, operation: 'application.on-behalf', digest },
      );
      if (replay.kind === 'mismatch') {
        return {
          ok: false, reason: 'key-reused',
          detail: 'This Idempotency-Key was already used for a different filing. Use a new key.',
        };
      }
      if (replay.kind === 'replay') return { ok: true, ...replay.previous.body, replayed: true };

      const normalised = normaliseEmail(applicant.email);
      const existing = await tx.query<{ id: string; kind: string; email_verified_at: Date | null }>(
        'select id, kind, email_verified_at from accounts where email_normalised = $1', [normalised],
      );
      const account = existing.rows[0] ?? null;

      if (account !== null && account.kind === 'staff') {
        // An officer's own account. Attaching an applicant record to it would
        // create an identity that can hold a permit but cannot use the mobile
        // app -- a staff token carries no `applications:write` -- so the person
        // would be stranded between the two populations.
        return {
          ok: false, reason: 'staff-address',
          detail: 'That address belongs to an LGU staff account. File under the applicant\'s own address.',
        };
      }

      // A RETURNING address must carry the same person. Filing "Dylan Ecow"
      // under an address registered to "John Doe" put Dylan's application on
      // John's account with no warning to the officer — found live. Either the
      // address was mistyped or the name was; both are the officer's to sort
      // out before anything is filed, not after.
      if (account !== null) {
        const onRecord = await tx.query<{ first_name: string; last_name: string }>(
          'select first_name, last_name from applicants where account_id = $1', [account.id],
        );
        const recorded = onRecord.rows[0];
        if (recorded !== undefined
          && !sameName({ firstName: recorded.first_name, lastName: recorded.last_name }, applicant)) {
          return {
            ok: false, reason: 'name-mismatch',
            detail: `${applicant.email.trim()} is already registered to ${recorded.first_name} ${recorded.last_name}. `
              + 'Check the address — or, if this is the same person, file under the name on their account.',
          };
        }
      }

      // A code the applicant read back at the counter (the same pre-registration
      // proof the citizen portal's own sign-up uses) confirms the address on
      // the account being created — or on an existing one that never was.
      const proven = this.registrationVerification === undefined
        ? false
        : await this.registrationVerification.consumeConfirmedProof(applicant.email, tx);

      let accountId = account?.id ?? null;
      if (accountId === null) {
        accountId = randomUUID();
        await tx.query(
          `insert into accounts (id, kind, email, email_normalised, password_hash, mobile_number,
                                 email_verified_at, created_at, created_by)
           values ($1,'applicant',$2,$3,$4,$5,$6,$7,$8)`,
          [accountId, normalised, normalised, unusablePasswordHash(),
           applicant.mobileNumber, proven ? this.clock() : null, this.clock(), caller.accountId],
        );
      } else if (proven && account?.email_verified_at === null) {
        await tx.query('update accounts set email_verified_at = $1 where id = $2', [this.clock(), accountId]);
      }
      const emailVerified = proven || (account?.email_verified_at ?? null) !== null;

      // A RETURNING walk-in keeps their existing applicant record. Creating a
      // second one would split their history across two identities, and the
      // unique constraint on `account_id` refuses it anyway -- better to reuse
      // deliberately than to meet the constraint as a 500.
      const found = await tx.query<{ id: string }>(
        'select id from applicants where account_id = $1', [accountId],
      );
      let applicantId = found.rows[0]?.id ?? null;
      if (applicantId === null) {
        applicantId = randomUUID();
        await tx.query(
          `insert into applicants (id, account_id, first_name, middle_name, last_name, street, barangay, city, province,
                                   suffix)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [applicantId, accountId, applicant.firstName.trim(), applicant.middleName?.trim() || null,
           applicant.lastName.trim(), applicant.street ?? null, applicant.barangay ?? null,
           applicant.street || applicant.barangay ? place?.name ?? null : null,
           applicant.street || applicant.barangay ? place?.province.name ?? null : null, applicant.suffix ?? null],
        );
      }

      let businessId = options.businessId;
      if (options.business !== null) {
        // ED-29: one registration number (by key) is registered once.
        const holder = await registrationOnRecord(tx, options.business.registrationNumber, { ownerApplicantId: applicantId });
        if (holder !== null) {
          throw new RefusedAfterWriting<OnBehalfResult>({
            ok: false, reason: 'registration-taken', detail: registrationTakenDetail(holder, 'staff'),
            extensions: registrationTakenExtensions(holder),
          });
        }
        businessId = randomUUID();
        await tx.query(
          `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city,
                                   province, registration_number, date_registered)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [businessId, applicantId, options.business.name, options.business.category,
           options.business.street, options.business.barangay, options.business.city,
           options.business.province, options.business.registrationNumber,
           options.business.dateRegistered],
        );
      } else if (businessId !== null) {
        // Theirs, or nothing -- the same rule the self-service path enforces.
        // Filing against another applicant's business would put their
        // registered name and address on this application.
        const owned = await tx.query(
          'select 1 from businesses where id = $1 and owner_applicant_id = $2',
          [businessId, applicantId],
        );
        if (owned.rows.length === 0) {
          throw new RefusedAfterWriting<OnBehalfResult>({
            ok: false, reason: 'business-not-theirs',
            detail: 'That business is not registered to this applicant.',
          });
        }
      }

      const permitType = await tx.query<{ retired_at: Date | null }>(
        'select retired_at from permit_types where permit_type = $1', [submission.permitType],
      );
      if (permitType.rows.length === 0) {
        throw new RefusedAfterWriting<OnBehalfResult>({
          ok: false, reason: 'unknown-permit-type',
          detail: `The LGU does not issue a "${submission.permitType}" permit.`,
        });
      }
      if (permitType.rows[0]!.retired_at !== null) {
        throw new RefusedAfterWriting<OnBehalfResult>({
          ok: false, reason: 'unknown-permit-type',
          detail: retiredPermitDetail(submission.permitType, wordingOf(await this.lgu.current(tx))),
        });
      }

      const renewal = await resolveRenewal(tx, {
        action: submission.applicationAction,
        permitNumber: options.renewsPermitNumber ?? null,
        priorPermitClaim: options.priorPermitClaim ?? null,
        applicantId,
        businessId: businessId ?? null,
        permitType: submission.permitType,
        tolerateNoReferenceYet: options.saveAsDraft ?? false,
      });
      if (!renewal.ok) {
        throw new RefusedAfterWriting<OnBehalfResult>({ ok: false, reason: renewal.reason, detail: renewal.detail });
      }

      const now = this.clock();
      const filed = await this.fileApplication(tx, {
        applicantId, now, renewsPermitId: renewal.permitId,
        priorPermitClaim: renewal.priorPermitClaim,
        submission: { ...submission, businessId },
        // THE DISTINCTION. `created_by` is the officer who typed it in;
        // `applicant_id` is whose permit it is. Collapsing them would credit
        // the applicant with an act they did not perform, and lose the only
        // record that the LGU filed on their behalf.
        filedBy: caller.accountId,
        formValidatedAgainst: schemaFor(submission.permitType)?.version ?? null,
        saveAsDraft: options.saveAsDraft ?? false,
      });

      await this.audit.append({
        action: options.saveAsDraft ? 'application.draft-saved-on-behalf' : 'application.filed-on-behalf',
        subjectType: 'application',
        subjectId: filed.applicationId,
        outcome: 'allowed',
        actorAccountId: caller.accountId,
        actorRole: 'staff',
        afterState: {
          referenceNumber: filed.referenceNumber,
          permitType: submission.permitType,
          applicantId,
          accountCreated: account === null,
        },
      }, tx);

      const body = { ...filed, applicantId, returningApplicant: account !== null, emailVerified };
      await remember(tx, {
        accountId: caller.accountId, key: idempotencyKey,
        operation: 'application.on-behalf', digest, status: 201, body,
      });
      return { ok: true, ...body, replayed: false };
    }));
  }

  /**
   * The row itself, written the same way however the filing was initiated.
   *
   * Extracted because assisted filing needs it and a second copy would mean two
   * writers to the reference-number sequence and two readings of the Citizen's
   * Charter — one of which would eventually stop matching the other. The only
   * thing that differs between the two callers is `filedBy`, which is exactly
   * the distinction that has to be recorded.
   */
  private async fileApplication(
    tx: SqlClient,
    options: {
      applicantId: string;
      submission: Pick<Submission, 'permitType' | 'applicationAction' | 'location' | 'siteBarangay' | 'siteStreet' | 'businessId' | 'form'>;
      now: Date;
      filedBy: string;
      formValidatedAgainst: string | null;
      renewsPermitId: string | null;
      priorPermitClaim: string | null;
      saveAsDraft: boolean;
    },
  ): Promise<{
    applicationId: string; referenceNumber: string;
    /** The checklist SNAPSHOTTED onto this application -- the list it will be
     *  judged against. Returned so a caller validates against the stored list
     *  rather than re-reading a catalogue that may have moved. */
    requiredDocuments: readonly RequirementDocument[];
  }> {
    const { applicantId, submission, now, filedBy } = options;

    // The charter entry in force ON THE FILING DATE, not the latest one. An
    // application is judged against the pledge that was published when it was
    // filed; re-reading the current entry later would move a deadline the
    // applicant was given.
    const charter = await tx.query<{ id: string; classification: string }>(
      `select id, classification from charter_entries
        where permit_type = $1 and effective_from <= $2::date
          and (effective_to is null or effective_to > $2::date)
        order by effective_from desc limit 1`,
      [submission.permitType, now],
    );
    const charterEntry = charter.rows[0] ?? null;

    // WHAT WAS ASKED OF THIS APPLICATION, captured now. The checklist changes;
    // a filed application must not. Someone who submitted everything required
    // in March cannot become non-compliant in April because the LGU added a
    // document, and an officer looking at this later needs the list it was
    // actually judged against — not whatever the catalogue says today.
    const requirements = await this.requirements.forPermitType(
      submission.permitType, submission.applicationAction, tx,
      applyingAsOf(submission.form, submission.businessId ?? null),
    );

    // A Draft is a real row from the moment it exists -- same charter and
    // requirements snapshot behaviour -- it simply has not been filed yet:
    // `submitted_at` stays null (the CHECK constraint
    // `submitted_at_matches_status`, migration 003, requires exactly that
    // pairing) until `POST /applications/:id/submit` moves it to Submitted
    // for real. It is numbered then, too (TC-37, references.ts): until then
    // it carries a temporary DRAFT-… label, so a draft never abandoned or
    // withdrawn leaves a gap in the official series.
    const referenceNumber = options.saveAsDraft ? draftReference() : await this.nextReference(tx, now);
    const inserted = await tx.query<{ id: string }>(
      `insert into applications
         (reference_number, applicant_id, business_id, permit_type, application_action,
          location, lifecycle_status, classification, charter_entry_id, submitted_at, created_by,
          form, form_validated_against, required_documents, renews_permit_id, prior_permit_claim,
          site_barangay, site_street)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       returning id`,
      [
        referenceNumber, applicantId, submission.businessId, submission.permitType,
        submission.applicationAction, submission.location,
        options.saveAsDraft ? 'Draft' : 'Submitted',
        charterEntry?.classification ?? null, charterEntry?.id ?? null,
        options.saveAsDraft ? null : now, filedBy,
        JSON.stringify(submission.form), options.formValidatedAgainst,
        JSON.stringify(requirements), options.renewsPermitId, options.priorPermitClaim,
        submission.siteBarangay ?? null, submission.siteStreet ?? null,
      ],
    );
    return { applicationId: inserted.rows[0]?.id ?? '', referenceNumber,
      requiredDocuments: requirements };
  }

  /**
   * The next official number: the 'APP' counter every filing shares
   * (migration 079), in the Philippine year, in the LGU's application format.
   */
  private async nextReference(tx: SqlClient, now: Date): Promise<string> {
    return nextApplicationReference(tx, await this.lgu.current(tx), now);
  }
}
