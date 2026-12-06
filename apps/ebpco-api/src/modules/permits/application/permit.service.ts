import { SqlClient } from '../../../persistence/sql-client';
import { looksLikeEmail } from '../../../common/standards/email';
import { manilaDate, paperDate } from '../../../common/standards/manila-date';
import { normaliseOneBoxName } from '../../../common/standards/person-name';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../../applications/domain/application';
import { issuingOfficeFor, issuingOfficeKeyFor } from '../../applications/domain/issuing-office';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { nextPermitNumber } from '../../lgu-settings/application/numbers';

/**
 * The document at the end of the whole process.
 *
 * Until now the lifecycle could move an application to **Permit Generated**
 * with `preconditions: []` — nothing checked that a permit existed. The
 * applicant was notified their permit had been generated, and there was no
 * permit. That is the same class of failure as showing a queued submission as
 * submitted, and it is worse here because the applicant may travel to a counter
 * on the strength of it.
 *
 * So generation happens through this service, and the transition to Permit
 * Generated now carries the `permit-generated` precondition. The order is:
 * generate the permit, then move the status. Not the reverse.
 */

/**
 * The Owner / Applicant block as the permit prints it, kept on the permit when
 * it is generated (migration 073): an issued permit is a legal record, and a
 * later profile edit must not rewrite it. Null where nothing was on file.
 */
export interface PermitOwner {
  readonly ownerName: string | null;
  readonly ownerAddress: string | null;
  readonly ownerContact: string | null;
}

export type GenerateResult =
  | ({ readonly ok: true; readonly permitNumber: string; readonly issuedDate: string; readonly issuedOn: string; readonly issuedOnText: string } & PermitOwner)
  | {
      readonly ok: false;
      readonly reason: 'not-found' | 'not-approved' | 'not-paid' | 'already-generated' | 'invalid';
      readonly detail: string;
    };

export type PrepareReleaseResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'not-found' | 'no-permit' | 'invalid'; readonly detail: string };

export type ReleaseResult =
  | { readonly ok: true; readonly releasedAt: string }
  | {
      readonly ok: false;
      readonly reason: 'not-found' | 'not-ready' | 'already-released' | 'invalid';
      readonly detail: string;
    };

export type ReleaseMethod = 'Physical Claim' | 'Authorized Representative';

export class PermitService {
  private readonly audit: AuditService;
  private readonly lgu: LguSettingsService;

  constructor(
    private readonly db: SqlClient,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
    lgu?: LguSettingsService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lgu = lgu ?? new LguSettingsService(db, { audit: this.audit });
  }

  /**
   * Issues the permit number and records what was permitted.
   *
   * Requires the application to be **Approved**. Generating a permit for an
   * application that has not been approved produces a document that says the
   * Building Official allowed something they never saw.
   *
   * The number is issued inside the transaction from a per-year sequence, so
   * two officers approving at the same moment cannot be handed the same one.
   * A duplicate permit number is not a display bug: it is two buildings whose
   * paperwork cannot be told apart.
   */
  async generate(options: {
    applicationId: string;
    officer: Caller;
    scope: string;
    conditions: readonly string[];
    /**
     * What the permit prints about itself (QA findings TC-04 and TC-18,
     * 2026-10-03): until migration 064 there was nowhere to keep them, and
     * every permit read "Not recorded by the office" on all three. The
     * approving official defaults to the officer generating it -- the
     * Building Official who approved it -- and is recorded by name, unless
     * the LGU's settings name a signatory for the issuing office, who is then
     * the default (the officer can still name someone else per permit).
     *
     * The other two default too (finding of 4 Nov 2026: six Fencing Permits
     * generated through the API without them printed "Not recorded" and "Not
     * on file"). The validity runs the type's `permit_types.validity_months`
     * from the day of issue, in Manila; a type with no fixed expiry (a
     * Certificate of Occupancy) keeps none. The office is the one that issues
     * the type (`issuingOfficeFor`), by the name the LGU's settings give it.
     * Migration 072 applied the same rule to the permits already generated.
     */
    expiresOn?: string | null;
    approvingOfficial?: string | null;
    approvingOffice?: string | null;
  }): Promise<GenerateResult> {
    const { applicationId, officer, scope, conditions } = options;

    if (scope.trim().length < 10) {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'The permit must state what it permits, specifically enough to be checked on site.',
      };
    }

    // Read before the transaction opens: PGlite is one connection, and a read
    // through the outer client inside a transaction waits forever.
    const settings = await this.lgu.current();

    return this.db.transaction(async (tx) => {
      const application = await tx.query<{ lifecycle_status: string; permit_type: string; validity_months: number | null }>(
        `select a.lifecycle_status, a.permit_type, pt.validity_months
           from applications a join permit_types pt on pt.permit_type = a.permit_type
          where a.id = $1 for update of a`,
        [applicationId],
      );
      const row = application.rows[0];
      if (row === undefined) return { ok: false, reason: 'not-found', detail: 'no such application' };
      if (row.lifecycle_status !== 'Approved') {
        return {
          ok: false,
          reason: 'not-approved',
          detail: `A permit can only be generated for an approved application. This one is ${row.lifecycle_status}.`,
        };
      }

      const existing = await tx.query('select 1 from generated_permits where application_id = $1', [applicationId]);
      if (existing.rows.length > 0) {
        return {
          ok: false,
          reason: 'already-generated',
          detail: 'A permit has already been generated for this application.',
        };
      }

      // The fee is settled, checked here and not only by the transition that
      // led to Approved (finding of 18 Nov 2026). A payment reversed or
      // refunded after approval left the application Approved with no money
      // behind it, and this generated the permit anyway. Paid, not "ever
      // verified": an undone payment keeps its verified_at (migration 020).
      // No permit type is fee-free: an Order totalling zero is refused.
      const paid = await tx.query(
        `select 1 from payments where application_id = $1 and status = 'Paid' limit 1`, [applicationId],
      );
      if (paid.rows.length === 0) {
        return {
          ok: false,
          reason: 'not-paid',
          detail: 'This application has no payment verified as Paid, so no permit can be generated. '
            + 'If its payment was reversed or refunded, the applicant must pay the Order of Payment again first.',
        };
      }

      const issuedDate = this.clock();
      const expiresOn = options.expiresOn?.trim()
        || (row.validity_months === null ? null : await validUntil(tx, issuedDate, row.validity_months));
      // Today in Manila (ED-22): a permit issued at 07:00 Manila time was
      // compared with yesterday's UTC date.
      if (expiresOn !== null && expiresOn <= manilaDate(issuedDate)) {
        return {
          ok: false, reason: 'invalid',
          detail: 'The permit must be valid until a date after today, the day it is issued.',
        };
      }
      // ED-04 (standards round): a person's name is printed, never an email
      // address. A portal that pre-filled the officer's sign-in email (an
      // account with no name on record) gets the office's signatory from the
      // LGU settings instead, else the officer's own name, or none -- the
      // permit then says nothing rather than an address. Permits already
      // issued are not touched.
      const officeKey = issuingOfficeKeyFor(row.permit_type);
      const sent = normaliseOneBoxName(options.approvingOfficial) || null;
      let approvingOfficial = (sent !== null && !looksLikeEmail(sent) ? sent : null)
        || normaliseOneBoxName(settings.signatories[officeKey].name) || null;
      if (approvingOfficial !== null && looksLikeEmail(approvingOfficial)) approvingOfficial = null;
      if (approvingOfficial === null) {
        const self = await tx.query<{ name: string | null }>(
          `select nullif(trim(full_name), '') as name from accounts where id = $1`, [officer.accountId],
        );
        const own = self.rows[0]?.name ?? null;
        approvingOfficial = own !== null && !looksLikeEmail(own) ? own : null;
      }
      const approvingOffice = options.approvingOffice?.trim() || issuingOfficeFor(row.permit_type, settings.offices);
      const prefix = PERMIT_NUMBER_PREFIXES[row.permit_type] ?? FALLBACK_PREFIX;

      // The counter per prefix and per year in the Philippines (a permit issued
      // at 07:00 on 1 January in Manila belongs to the new year's series), one
      // statement so two officers are never handed the same number; the text
      // is the LGU's permit number format (lgu-settings/application/numbers.ts).
      //
      // From the counter, never "count the permits and add one": that collides
      // the moment a number in the table did not come from the counter -- a
      // migrated record, a hand-corrected one -- and was not concurrency-safe.
      const permitNumber = await nextPermitNumber(tx, settings, prefix, issuedDate);
      const owner = await permitOwnerOf(tx, applicationId);

      await tx.query(
        `insert into generated_permits (application_id, permit_number, issued_date, scope, conditions, generated_by,
                                        expires_on, approving_official, approving_office,
                                        owner_name, owner_address, owner_contact)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [applicationId, permitNumber, issuedDate, scope.trim(),
         conditions.map((c) => c.trim()).filter((c) => c.length > 0), officer.accountId,
         expiresOn, approvingOfficial, approvingOffice,
         owner.ownerName, owner.ownerAddress, owner.ownerContact],
      );

      // The owner's details stay out of the audit chain: it is append-only and
      // hash-linked, and the permit row already keeps them.
      await this.audit.append({
        action: 'permit.generated',
        subjectType: 'application',
        subjectId: applicationId,
        outcome: 'allowed',
        actorAccountId: officer.accountId,
        afterState: { permitNumber, scope: scope.trim(), conditions, expiresOn, approvingOfficial, approvingOffice },
      }, tx);

      return {
        ok: true, permitNumber, issuedDate: issuedDate.toISOString(), issuedOn: manilaDate(issuedDate),
        issuedOnText: paperDate(manilaDate(issuedDate)), ...owner,
      };
    });
  }

  /**
   * Records where and when the applicant may collect, and what to bring.
   *
   * Separate from the release itself because it happens earlier and by a
   * different person, and because an applicant needs it BEFORE they travel.
   * Nothing here is invented: the claim location and office hours are the LGU's
   * (M-11), and a guess sends someone to the wrong counter.
   */
  async prepareRelease(options: {
    applicationId: string;
    officer: Caller;
    claimLocation: string;
    officeHours: string;
    bringWithYou: readonly string[];
  }): Promise<PrepareReleaseResult> {
    const { applicationId, officer, claimLocation, officeHours, bringWithYou } = options;

    if (claimLocation.trim() === '' || officeHours.trim() === '') {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'An applicant needs a place and a time before they travel. Neither may be blank.',
      };
    }

    return this.db.transaction(async (tx) => {
      const permit = await tx.query('select 1 from generated_permits where application_id = $1', [applicationId]);
      if (permit.rows.length === 0) {
        return { ok: false, reason: 'no-permit', detail: 'No permit has been generated for this application.' };
      }

      await tx.query(
        `insert into permit_releases (application_id, status, claim_location, office_hours, bring_with_you)
         values ($1,'Ready for Release',$2,$3,$4)
         on conflict (application_id) do update
            set claim_location = excluded.claim_location,
                office_hours = excluded.office_hours,
                bring_with_you = excluded.bring_with_you`,
        [applicationId, claimLocation.trim(), officeHours.trim(),
         bringWithYou.map((item) => item.trim()).filter((item) => item.length > 0)],
      );

      await this.audit.append({
        action: 'permit.release-prepared',
        subjectType: 'application',
        subjectId: applicationId,
        outcome: 'allowed',
        actorAccountId: officer.accountId,
      }, tx);

      return { ok: true };
    });
  }

  /**
   * The moment the permit leaves the LGU's hands.
   *
   * The claimant's name is recorded because it is the only evidence of who
   * actually took the document — and "Authorized Representative" without a name
   * is a permit handed to nobody in particular. Released once: a second release
   * of the same permit means two people are holding what should be one
   * document.
   */
  async release(options: {
    applicationId: string;
    officer: Caller;
    claimantName: string;
    method: ReleaseMethod;
    /**
     * The proof the claimant showed (QA finding TC-14, 2026-10-03): the ID
     * presented, and for a representative the authorization they carried.
     * A name alone does not say the permit went to the right person.
     */
    idPresented?: string | null;
    authorization?: string | null;
  }): Promise<ReleaseResult> {
    const { applicationId, officer, claimantName, method } = options;
    const idPresented = options.idPresented?.trim() || null;
    const authorization = options.authorization?.trim() || null;

    if (claimantName.trim().length < 2) {
      return {
        ok: false,
        reason: 'invalid',
        detail: 'Record who collected the permit. It is the only evidence of who holds it.',
      };
    }

    return this.db.transaction(async (tx) => {
      const application = await tx.query<{ lifecycle_status: string }>(
        'select lifecycle_status from applications where id = $1 for update',
        [applicationId],
      );
      const row = application.rows[0];
      if (row === undefined) return { ok: false, reason: 'not-found', detail: 'no such application' };
      if (row.lifecycle_status !== 'Ready for Release') {
        return {
          ok: false,
          reason: 'not-ready',
          detail: `This application is ${row.lifecycle_status}, not Ready for Release.`,
        };
      }

      // Migration 070: an applicant who asked for delivery but came to the
      // counter takes it here, and the delivery request goes; one already with
      // a courier is not the officer's to hand over twice.
      const delivery = await tx.query<{ status: string }>(
        'select status from permit_deliveries where application_id = $1 for update', [applicationId]);
      const deliveryStatus = delivery.rows[0]?.status;
      if (deliveryStatus !== undefined && deliveryStatus !== 'requested' && deliveryStatus !== 'returned') {
        return {
          ok: false, reason: 'not-ready',
          detail: 'This permit is with the courier. Record its return before releasing it at the counter.',
        };
      }
      if (deliveryStatus !== undefined) {
        await tx.query('delete from permit_deliveries where application_id = $1', [applicationId]);
      }

      const release = await tx.query<{ released_at: Date | null }>(
        'select released_at from permit_releases where application_id = $1 for update',
        [applicationId],
      );
      if (release.rows.length === 0) {
        return { ok: false, reason: 'not-ready', detail: 'No release has been prepared for this application.' };
      }
      if (release.rows[0]?.released_at !== null) {
        return { ok: false, reason: 'already-released', detail: 'This permit has already been released.' };
      }

      const releasedAt = this.clock();
      await tx.query(
        `update permit_releases
            set status = 'Released', method = $1, claimant_name = $2,
                releasing_officer = $3, released_at = $4,
                id_presented = $6, authorization_reference = $7
          where application_id = $5`,
        // The one-box name normaliser (ED-06): trimmed, spaces collapsed,
        // an all-lower name title-cased, mixed case kept as typed.
        [method, normaliseOneBoxName(claimantName), officer.accountId, releasedAt, applicationId, idPresented, authorization],
      );

      await this.audit.append({
        action: 'permit.released',
        subjectType: 'application',
        subjectId: applicationId,
        outcome: 'allowed',
        actorAccountId: officer.accountId,
        afterState: { claimantName: normaliseOneBoxName(claimantName), method, idPresented, authorization },
      }, tx);

      return { ok: true, releasedAt: releasedAt.toISOString() };
    });
  }
}

/**
 * The last day of a validity of `months` from `issued`: the same calendar day
 * that many months on, from the day of issue in Manila (PostgreSQL's month
 * arithmetic: 31 August plus six months is 28 February). Asked of the
 * database so it is the very rule migration 072 applied to the permits
 * generated before it.
 */
async function validUntil(db: SqlClient, issued: Date, months: number): Promise<string> {
  const result = await db.query<{ day: string }>(
    `select to_char(($1::timestamptz at time zone 'Asia/Manila')::date + $2::int * interval '1 month', 'YYYY-MM-DD') as day`,
    [issued, months],
  );
  return result.rows[0]!.day;
}

/**
 * The owner the permit names, as of now: the database's `permit_owner()`
 * (migration 073), the very rule its backfill applied to the permits generated
 * before it. Exported for the import of records before eBPCO, which writes
 * permits too.
 */
export async function permitOwnerOf(db: SqlClient, applicationId: string): Promise<PermitOwner> {
  const result = await db.query<{ owner_name: string | null; owner_address: string | null; owner_contact: string | null }>(
    'select owner_name, owner_address, owner_contact from permit_owner($1)', [applicationId],
  );
  const row = result.rows[0];
  return {
    ownerName: row?.owner_name ?? null,
    ownerAddress: row?.owner_address ?? null,
    ownerContact: row?.owner_contact ?? null,
  };
}

/**
 * The permit number's prefix, by permit type.
 *
 * An applicant reads this number aloud at a counter and writes it on a form. A
 * prefix that says what kind of permit it is makes a misfiled one obvious; an
 * opaque serial does not.
 *
 * The keys are the permit types in `permit_types`, verbatim -- the office's
 * own names since migration 033 renamed them (D-10).
 *
 * That rename is exactly the accident this table is built to survive. Every key
 * here changed at once, and the fallback below is deliberately not a failure,
 * so nothing would have thrown: every permit number issued afterwards would
 * quietly have read PRM-2026-###### instead of BP-, FP-, SPP-. The standing
 * test that asserts every SEEDED type appears here is what caught it, which is
 * why that test reads the database rather than this file.
 * The first version of this table invented names — "Building Permit",
 * "Occupancy Permit" — that the reference table does not have, so every real
 * application would have fallen through to the generic prefix and no test would
 * have said so. A standing test now asserts every seeded permit type appears
 * here.
 *
 * An unknown type still falls back rather than failing: a permit type the LGU
 * adds must not stop a permit being issued while someone updates this file.
 */
export const PERMIT_NUMBER_PREFIXES: Readonly<Record<string, string>> = {
  // 047 consolidated the three Building Permit sub-types into one published
  // permit type ('Building Permit'); RNV/ADD no longer apply to anything.
  'Building Permit': 'BP',
  'Demolition Permit': 'DMP',
  'Architectural Permit': 'ARP',
  'Civil / Structural Permit': 'CSP',
  'Electrical Permit': 'ELP',
  'Mechanical Permit': 'MEP',
  'Sanitary Permit': 'SPP',
  'Plumbing Permit': 'PLP',
  'Electronics Permit': 'ECP',
  'Interior Design Permit': 'IDP',
  'Fencing Permit': 'FP',
  'Sign Permit': 'SGP',
  'Excavation Permit': 'EXP',
  'Certificate of Occupancy': 'COO',
  'Business Permit': 'BSP',
  // The three permits another office issues (migration 033). Their prefixes
  // are the abbreviations the BFP and the planning office already use on the
  // paper, so a citizen reading the number aloud at a counter is saying the
  // same thing the clerk has written on the folder.
  'Zoning / Locational Clearance': 'ZLC',
  'FSEC for Building Permit (BFP)': 'FSEC',
  'FSIC for Occupancy Permit (BFP)': 'FSIC',
};

/** What an unrecognised permit type gets. Deliberately not a failure. */
export const FALLBACK_PREFIX = 'PRM';
