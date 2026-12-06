import { endOfManilaDay } from '../../../common/standards/manila-date';
import { applyingAsOf } from '../domain/applying-as';
import {
  LifecycleStatus,
  applicantStatusOf,
  requiresApplicantAction,
} from '../domain/lifecycle';

/**
 * What an applicant is entitled to see, and nothing else.
 *
 * Built by whitelisting fields onto a fresh object rather than by deleting them
 * from the record. Deletion is the wrong shape: a field added to the record
 * later is included by default and has to be remembered about, and the thing
 * being forgotten is an officer's name or an internal evaluation stage.
 *
 * Two rules this enforces at the only place they can be enforced -- the
 * boundary where a payload is produced:
 *
 * No Order of Payment, no amount. Not zero, not an estimate, not a null field
 * that a client might render as "PHP 0.00". The key is ABSENT.
 *
 * No classification, no countdown. Where the LGU's Citizen's Charter has no
 * entry, the pledge is absent and the client says "Awaiting classification"
 * rather than asserting a deadline the LGU never promised.
 */

export interface ApplicationRecord {
  readonly id: string;
  readonly referenceNumber: string;
  readonly permitType: string;
  /**
   * The published name for `permitType` -- now always equal to it.
   *
   * This field existed because there were two vocabularies: this service keyed
   * its records on short internal names ('Fencing', 'Civil/Structural') while
   * the admin portal and the public portal published longer ones, and a client
   * binding to the published name had to cast the key into a union that did not
   * contain it. It could be null, because six internal keys had no agreed
   * published name.
   *
   * D-10 ended that. Since migration 033 the office's published name IS the
   * key, so there is one vocabulary, nothing to translate, and no null: the
   * type is narrowed to `string` because the old value is no longer reachable,
   * not merely unlikely.
   *
   * Kept rather than removed because both citizen clients and the admin portal
   * read it today, and the ruling was that the backend moves and the front ends
   * do not. Redundant, and the one field here worth retiring once no client
   * reads it.
   */
  readonly permitTypeName: string;
  readonly serviceDomain: string;
  readonly applicationAction: string;
  readonly lifecycleStatus: LifecycleStatus;
  readonly businessId: string | null;
  readonly businessName: string | null;
  readonly location: string | null;
  /** The site's barangay (one of the LGU's) and street, as sent; null on older filings. */
  readonly siteBarangay: string | null;
  readonly siteStreet: string | null;
  readonly classification: string | null;
  readonly pledgedWorkingDays: number | null;
  readonly pledgeDueDate: string | null;
  readonly pledgeApproximate: boolean;
  readonly pledgeSuspendedSince: Date | null;
  readonly dateSubmitted: Date | null;
  readonly updatedAt: Date;
  readonly openInstructionCount: number;
  /** The applicant's own answers, returned to them. */
  readonly form: Readonly<Record<string, unknown>>;
  /** Present only when an officer has issued one. */
  readonly orderOfPayment: OrderOfPaymentRecord | null;
  /**
   * The state of the payment TRANSACTION, not of the obligation.
   *
   * The distinction is the client's, and it is right: the four-value vocabulary
   * has no term for "assessed but unpaid", so that state is an Order of Payment
   * present alongside `Not Yet Available` — which the mobile client groups as
   * "Due Now" together with `Overdue`, since the applicant's obligation is
   * identical and only later.
   */
  readonly paymentSubmittedAt: Date | null;
  readonly paymentVerifiedAt: Date | null;
  /** Officer-scope. Never reaches an applicant payload. */
  readonly officer: string | null;
  readonly applicantName: string;
  readonly evaluationStage: string | null;
  /**
   * The permit number a Renewal or Amendment names, when it resolved to a
   * real permit eBPCO itself issued (`applications.renews_permit_id`). Null
   * for a New application, and also null on the unverified path -- see
   * `priorPermitClaim`, its counterpart. Round-tripped so a citizen resuming
   * a draft sees which permit they were renewing.
   */
  readonly renewsPermitNumber: string | null;
  /**
   * The permit number a Renewal or Amendment names, self-reported by the
   * applicant, when it predates eBPCO and so has no `generated_permits` row
   * to link (`applications.prior_permit_claim`). Mutually exclusive with
   * `renewsPermitNumber`.
   */
  readonly priorPermitClaim: string | null;
  /** Migration 070: where a courier delivery stands, or null for a pick-up. */
  readonly deliveryStatus?: string | null;
}

export interface OrderOfPaymentRecord {
  readonly number: string;
  readonly assessedAt: Date;
  readonly dueDate: string | null;
  readonly feeScheduleVersion: string;
  readonly filingCentavos: number;
  readonly processingCentavos: number;
  readonly architecturalCentavos: number;
  readonly structuralCentavos: number;
  readonly electricalCentavos: number;
  readonly othersCentavos: number;
  readonly totalCentavos: number;
}

export function toApplicantView(record: ApplicationRecord): Record<string, unknown> {
  const view: Record<string, unknown> = {
    id: record.id,
    referenceNumber: record.referenceNumber,
    serviceDomain: record.serviceDomain,
    permitType: record.permitType,
    applicationAction: record.applicationAction,
    businessId: record.businessId,
    businessName: record.businessName,
    // Migration 067: residential or for a business, as the application says.
    applyingAs: applyingAsOf(record.form, record.businessId),
    location: record.location,
    // The parts the location was built from, so a reopened draft fills the
    // barangay select and street box without parsing the location text.
    siteBarangay: record.siteBarangay,
    siteStreet: record.siteStreet,
    // Which permit this renews/amends, if any -- a resumed draft needs this
    // back to re-select the right radio and prefill the claim field.
    renewsPermitNumber: record.renewsPermitNumber,
    priorPermitClaim: record.priorPermitClaim,

    lifecycleStatus: record.lifecycleStatus,
    // Computed here, server-side, and returned. Neither client recomputes it.
    applicantStatus: applicantStatusOf(record.lifecycleStatus),
    // A permit the courier delivered waits on the applicant's confirmation.
    requiresApplicantAction: requiresApplicantAction(record.lifecycleStatus) || record.deliveryStatus === 'delivered',

    dateSubmitted: record.dateSubmitted?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    openInstructionCount: record.openInstructionCount,

    // Their own answers, back. An applicant who has to reopen a filing to check
    // what they put in a field, and cannot, will file again rather than trust
    // it — which is one more application for an officer to reconcile.
    //
    // `formValidatedAgainst` is deliberately NOT here. Whether the LGU had a
    // schema to check the form against is an operational fact about the LGU,
    // not something an applicant can act on, and showing it would invite
    // "so nobody checked my application?"
    form: record.form,
  };

  // Absent, not null: the LGU has made no pledge for a permit type its charter
  // does not cover, and a null `pledge` invites a client to render a blank
  // countdown rather than the honest "Awaiting classification".
  if (record.classification !== null && record.pledgedWorkingDays !== null) {
    view.classification = record.classification;
    view.pledge = {
      pledgedWorkingDays: record.pledgedWorkingDays,
      dueDate: record.pledgeDueDate,
      approximate: record.pledgeApproximate,
      suspended: record.pledgeSuspendedSince !== null,
      suspendedSince: record.pledgeSuspendedSince?.toISOString() ?? null,
    };
  }

  view.payment = paymentView(record);
  return view;
}

/**
 * The four values the vocabulary has, chosen from the facts.
 *
 * An earlier version returned `Not Yet Available` unconditionally. That is
 * correct while nothing has been paid — see the note on `paymentSubmittedAt` —
 * and it was wrong the moment a payment was verified: an applicant who had paid
 * and been receipted would still have been told the payment was not available,
 * on the same screen showing their Official Receipt.
 */
function paymentStatusOf(record: ApplicationRecord, now: Date): string {
  if (record.paymentVerifiedAt !== null) return 'Paid';
  if (record.paymentSubmittedAt !== null) return 'Pending Verification';

  const dueDate = record.orderOfPayment?.dueDate ?? null;
  // End of the due DAY, not the start of it. An applicant paying on the last
  // day has not missed the deadline, and telling them they have is both wrong
  // and the sort of wrong that produces a complaint at a counter. The due day
  // ends at Manila midnight (EV-04), not 08:00 the next morning (UTC).
  if (dueDate !== null && now > endOfManilaDay(dueDate)) return 'Overdue';

  // Assessed but unpaid, or not yet assessed. The vocabulary does not
  // distinguish them; the presence of `orderOfPayment` does.
  return 'Not Yet Available';
}

function paymentView(record: ApplicationRecord, now: Date = new Date()): Record<string, unknown> {
  const status = paymentStatusOf(record, now);
  const order = record.orderOfPayment;

  if (order === null) {
    // The whole of it. No `orderOfPayment` key, no `totalCentavos`, no zero.
    return { status };
  }

  return {
    status,
    orderOfPayment: {
      number: order.number,
      assessedAt: order.assessedAt.toISOString(),
      dueDate: order.dueDate,
      feeScheduleVersion: order.feeScheduleVersion,
      fees: {
        filing: order.filingCentavos,
        processing: order.processingCentavos,
        architectural: order.architecturalCentavos,
        structural: order.structuralCentavos,
        electrical: order.electricalCentavos,
        others: order.othersCentavos,
      },
      totalCentavos: order.totalCentavos,
    },
  };
}
