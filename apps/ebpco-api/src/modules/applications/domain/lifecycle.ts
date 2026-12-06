import { AccountKind, Scope, StaffRole } from '../../identity/domain/account';

/**
 * The lifecycle, as data.
 *
 * Every legal move, who may make it, what must already be true, and what it
 * causes — declared here rather than spread across service methods. Three
 * things follow from that which would not otherwise:
 *
 * A table-driven test can assert every legal move is permitted and every other
 * move is refused, without anyone having to remember to write a test per case.
 *
 * Permission and precondition are separable. "May this actor make this move"
 * and "is this application in a state where the move makes sense" are different
 * questions with different answers and different error codes, and conflating
 * them produces a 403 where the truth is "you haven't paid yet".
 *
 * The database enforces the same transition table independently (migration
 * 003). This is not duplication for its own sake: the database stops anything
 * that bypasses this service, and this service produces the specific,
 * actionable error a database exception cannot.
 */

export const LIFECYCLE_STATUSES = [
  'Draft', 'Submitted', 'Received', 'Document Verification', 'Under Evaluation',
  'Revision Required', 'Assessed', 'Payment Submitted', 'Payment Under Verification',
  'Payment Verified', 'For Approval', 'Approved', 'Permit Generated',
  'Ready for Release', 'Out for Delivery', 'Released', 'Completed', 'Rejected', 'Cancelled', 'Expired',
] as const;

export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

export const APPLICANT_STATUSES = [
  'Draft', 'Submitted', 'Under Review', 'Payment Verification',
  'Approved', 'Ready for Release', 'Rejected',
  // Standards round (6 Dec 2026, EV-01): an application that lapsed is shown
  // as Expired, not Rejected -- nobody rejected it, and a citizen reading
  // "Rejected" goes to the counter to ask why.
  'Expired',
] as const;

export type ApplicantStatus = (typeof APPLICANT_STATUSES)[number];

/** What must already be true of the application for a move to be allowed. */
export type Precondition =
  | 'identity-document-verified'
  | 'required-documents-present'
  | 'all-instructions-resolved'
  | 'returned-documents-replaced'
  | 'order-of-payment-issued'
  | 'payment-proof-submitted'
  | 'payment-verified'
  | 'evaluations-complete'
  | 'permit-generated'
  | 'permit-released'
  // Migration 070: the permit is with the courier, or came back from it.
  | 'delivery-dispatched'
  | 'delivery-returned'
  // Migration 076: no payment on the application has status 'Paid' -- the
  // opposite of 'payment-verified', for the moves back to awaiting payment.
  | 'no-paid-payment';

export interface TransitionRule {
  readonly from: LifecycleStatus;
  readonly to: LifecycleStatus;
  /** Who may initiate. An applicant may withdraw; only an officer may reject. */
  readonly actors: readonly AccountKind[];
  /** The scope a caller must hold. */
  readonly requires: Scope;
  readonly preconditions: readonly Precondition[];
  /** The catalog notification this move produces, if any. */
  readonly notifies?: string;
}

/**
 * Twelve transitions carry no notification, and that is a recorded gap rather
 * than an omission: evaluation-started, instruction-resolved,
 * payment-under-verification, the two payment-rejected moves (Payment Under
 * Verification -> Payment Submitted, Payment Submitted -> Assessed),
 * for-approval, completed,
 * expired, cancelled, and the three Cancelled/Rejected/Expired -> Submitted
 * "restore" moves (added 2026-09-25 for the Archive screen's "Restore to
 * Active Queue") have no counterpart in the client's catalog. Mapping
 * them onto an approximate type would tell the applicant something other than
 * what happened -- "payment overdue" is not "your payment was rejected", and
 * there is no existing type that means "reopened". They
 * need new client types and a contract version bump; see
 * docs/decisions/0012-notification-catalog-reconciliation.md. A restored
 * application is not silent to the applicant in the meantime: the move still
 * writes a normal `application_transitions` row, so it shows in the
 * application's own timeline same as any other status change -- what it
 * lacks is the inbox/push notice every catalog-backed move also gets.
 *
 * Decision E-4 — may applicants cancel their own applications?
 *
 * Yes, until an Order of Payment exists. Before assessment nothing has changed
 * hands, and forcing someone to come in to withdraw defeats the zero-contact
 * policy the whole system exists to serve.
 *
 * From Assessed onward, no. An Order of Payment is an immutable financial
 * instrument: cancelling past that point either strands a payment the applicant
 * already made — a refund, which is a Treasury process with its own rules — or
 * requires the Order to be formally voided, which is an officer's act. The
 * applicant can still ask; it becomes a request an officer decides on, which is
 * why 'Assessed' -> 'Cancelled' remains a legal transition with staff-only
 * actors rather than being removed.
 *
 * See docs/decisions/0007-applicant-cancellation.md.
 */
export const TRANSITIONS: readonly TransitionRule[] = [
  // 'staff' added alongside 'applicant': a walk-in's draft is started by an
  // officer at the counter (fileOnBehalf with saveAsDraft), and per the
  // owner's decision it must be resumable by ANY officer, not just the one
  // who began it — so finishing or discarding it has to be a real staff
  // move too, not something only the applicant account can do. Same
  // `applications:write` scope fileOnBehalf itself already requires; staff
  // callers are still checked against their own `staff_permit_access` by
  // `LifecycleService.transition()` before this rule is even consulted.
  //
  // This table is only the SEED's starting point (D-5) — migration 054
  // carries the same widening into `lifecycle_transitions`, the table
  // `LifecycleService.transition()` actually reads at runtime.
  { from: 'Draft', to: 'Submitted', actors: ['applicant', 'staff'], requires: 'applications:write',
    preconditions: ['identity-document-verified', 'required-documents-present'],
    notifies: 'application-submitted' },
  { from: 'Draft', to: 'Cancelled', actors: ['applicant', 'staff'], requires: 'applications:write',
    preconditions: [] },

  { from: 'Submitted', to: 'Received', actors: ['staff'], requires: 'staff:receive',
    preconditions: [], notifies: 'received-by-obo' },
  { from: 'Submitted', to: 'Cancelled', actors: ['applicant', 'staff'], requires: 'applications:write',
    preconditions: [] },

  { from: 'Received', to: 'Document Verification', actors: ['staff'], requires: 'staff:receive',
    preconditions: [], notifies: 'document-verification-started' },
  { from: 'Received', to: 'Cancelled', actors: ['applicant', 'staff'], requires: 'applications:write',
    preconditions: [] },

  { from: 'Document Verification', to: 'Under Evaluation', actors: ['staff'], requires: 'staff:evaluate',
    preconditions: ['identity-document-verified', 'required-documents-present'] },
  { from: 'Document Verification', to: 'Revision Required', actors: ['staff'], requires: 'staff:evaluate',
    preconditions: [], notifies: 'revision-required' },
  { from: 'Document Verification', to: 'Rejected', actors: ['staff'], requires: 'staff:approve',
    preconditions: [], notifies: 'rejected' },

  { from: 'Under Evaluation', to: 'Assessed', actors: ['staff'], requires: 'staff:assess',
    preconditions: ['evaluations-complete', 'order-of-payment-issued'],
    notifies: 'order-of-payment-issued' },
  { from: 'Under Evaluation', to: 'Revision Required', actors: ['staff'], requires: 'staff:evaluate',
    preconditions: [], notifies: 'revision-required' },
  { from: 'Under Evaluation', to: 'Rejected', actors: ['staff'], requires: 'staff:approve',
    preconditions: [], notifies: 'rejected' },

  { from: 'Revision Required', to: 'Under Evaluation', actors: ['applicant'], requires: 'applications:write',
    preconditions: ['all-instructions-resolved', 'returned-documents-replaced'] },
  { from: 'Revision Required', to: 'Cancelled', actors: ['applicant', 'staff'], requires: 'applications:write',
    preconditions: [] },
  { from: 'Revision Required', to: 'Expired', actors: ['staff'], requires: 'applications:write',
    preconditions: [] },

  // Applicant-initiated cancellation stops here: past this point an Order of
  // Payment exists and cancelling touches money (decision E-4).
  { from: 'Assessed', to: 'Payment Submitted', actors: ['applicant'], requires: 'payments:write',
    preconditions: ['order-of-payment-issued', 'payment-proof-submitted'],
    notifies: 'payment-received' },
  { from: 'Assessed', to: 'Cancelled', actors: ['staff'], requires: 'staff:assess',
    preconditions: [] },
  { from: 'Assessed', to: 'Expired', actors: ['staff'], requires: 'staff:assess',
    preconditions: [] },

  { from: 'Payment Submitted', to: 'Payment Under Verification', actors: ['staff'],
    requires: 'staff:verify-payment', preconditions: ['payment-proof-submitted'] },

  { from: 'Payment Under Verification', to: 'Payment Verified', actors: ['staff'],
    requires: 'staff:verify-payment', preconditions: ['payment-verified'],
    notifies: 'payment-verified' },
  { from: 'Payment Under Verification', to: 'Payment Submitted', actors: ['staff'],
    requires: 'staff:verify-payment', preconditions: [] },

  { from: 'Payment Verified', to: 'For Approval', actors: ['staff'], requires: 'staff:verify-payment',
    preconditions: ['payment-verified'] },

  { from: 'For Approval', to: 'Approved', actors: ['staff'], requires: 'staff:approve',
    preconditions: ['payment-verified', 'evaluations-complete'], notifies: 'approved' },
  { from: 'For Approval', to: 'Revision Required', actors: ['staff'], requires: 'staff:approve',
    preconditions: [], notifies: 'revision-required' },
  { from: 'For Approval', to: 'Rejected', actors: ['staff'], requires: 'staff:approve',
    preconditions: [], notifies: 'rejected' },

  // The precondition is not ceremony. Without it this move announced to the
  // applicant that their permit had been generated when no permit existed --
  // and an applicant may travel to a counter on the strength of that
  // notification. Generate the permit first, then move the status.
  { from: 'Approved', to: 'Permit Generated', actors: ['staff'], requires: 'staff:approve',
    preconditions: ['permit-generated'], notifies: 'permit-generated' },

  { from: 'Permit Generated', to: 'Ready for Release', actors: ['staff'], requires: 'staff:release',
    preconditions: ['permit-generated'], notifies: 'ready-for-release' },

  // Same reasoning as the precondition above this one: without it, a direct
  // status change here could announce a permit was released when
  // `PermitService.release()` — the call that actually records who claimed
  // it, how, and which officer released it — was never made. The DB trigger
  // on `permit_releases` guards that table alone; it has no say over
  // `applications.lifecycle_status`, so this precondition is the only thing
  // that ties the two together.
  { from: 'Ready for Release', to: 'Released', actors: ['staff'], requires: 'staff:release',
    preconditions: ['permit-generated', 'permit-released'], notifies: 'released' },

  { from: 'Released', to: 'Completed', actors: ['staff'], requires: 'staff:release',
    preconditions: [] },

  // Restoring an archived application (the Archive screen's own "Unarchive"),
  // back to square one rather than to whatever status it happened to leave
  // from — Cancelled and Rejected are reachable from a dozen different
  // statuses each (decision E-4 and the For Approval trio above), so there is
  // no single "the" prior status to reopen into, and guessing one would be a
  // silent, undocumented decision the officer never made. `staff:approve`
  // rather than the read-adjacent scopes further down the chain: reopening a
  // closed record is the same order of decision as Approve/Reject/Revision
  // Required above, made by the same tier of officer, not a routine
  // receiving-desk action.
  { from: 'Cancelled', to: 'Submitted', actors: ['staff'], requires: 'staff:approve',
    preconditions: [] },
  { from: 'Rejected', to: 'Submitted', actors: ['staff'], requires: 'staff:approve',
    preconditions: [] },
  { from: 'Expired', to: 'Submitted', actors: ['staff'], requires: 'staff:approve',
    preconditions: [] },

  // A payment the cashier rejects puts the application back where it stood
  // before the payment was sent (2026-10-01). Until then a rejection reset
  // only the payment row, and the application went on reading "Payment
  // Submitted -- awaiting verification" while the Payments page asked for
  // the money again; the applicant's next payment could not even move it,
  // since Payment Submitted -> Payment Submitted is no move. Made by
  // StaffPaymentsController.reject, under the cashier's own scope, and only
  // when no other payment on the application is still being checked or
  // already settled.
  { from: 'Payment Submitted', to: 'Assessed', actors: ['staff'], requires: 'staff:verify-payment',
    preconditions: [] },

  // Permit delivery (migration 070). Handed to the courier -- from either side
  // of the release preparation -- by the releasing officer; the notice is the
  // delivery's own, with the courier and tracking number, so these send none.
  { from: 'Permit Generated', to: 'Out for Delivery', actors: ['staff'], requires: 'staff:release',
    preconditions: ['permit-generated', 'delivery-dispatched'] },
  { from: 'Ready for Release', to: 'Out for Delivery', actors: ['staff'], requires: 'staff:release',
    preconditions: ['permit-generated', 'delivery-dispatched'] },
  // The citizen confirms they received it: the cycle closes, theirs to close.
  // `permit-released` because the confirmation records the release first.
  { from: 'Out for Delivery', to: 'Completed', actors: ['applicant'], requires: 'applications:write',
    preconditions: ['permit-released'] },
  // Never confirmed: an officer closes it from the courier's proof of
  // delivery, through Released as an in-person release does.
  { from: 'Out for Delivery', to: 'Released', actors: ['staff'], requires: 'staff:release',
    preconditions: ['permit-released'], notifies: 'released' },
  // The courier brought it back: claimable at the office, or sent again.
  { from: 'Out for Delivery', to: 'Ready for Release', actors: ['staff'], requires: 'staff:release',
    preconditions: ['delivery-returned'], notifies: 'ready-for-release' },

  // A payment reversed (the money never arrived) or refunded (it went back)
  // after the application had moved on past Assessed, and before a permit
  // exists (migration 076, the follow-up to the payment fix of 18 Nov 2026).
  // Until then nothing moved it back: the application sat at Payment
  // Verified, For Approval or Approved with no Paid payment, so it could be
  // neither approved nor issued (both need 'payment-verified') and the
  // citizen was never asked to pay again. Back to Assessed, where the Order
  // of Payment is still in force and paying is the citizen's own move.
  //
  // Made by `PaymentService.undo` itself, in the same transaction as the
  // reversal or refund and under the cashier's own scope. The precondition
  // is not ceremony: with a payment still Paid the fee is settled, and
  // sending the application back would ask the citizen to pay twice. The
  // notice is the reversal's own ("payment reversed" or "payment refunded",
  // two catalog types), so these moves send none, as with delivery above.
  // After a permit is generated a payment cannot be undone at all, so
  // nothing past Approved needs a way back.
  { from: 'Payment Verified', to: 'Assessed', actors: ['staff'], requires: 'staff:verify-payment',
    preconditions: ['no-paid-payment'] },
  { from: 'For Approval', to: 'Assessed', actors: ['staff'], requires: 'staff:verify-payment',
    preconditions: ['no-paid-payment'] },
  { from: 'Approved', to: 'Assessed', actors: ['staff'], requires: 'staff:verify-payment',
    preconditions: ['no-paid-payment'] },
];

/**
 * Both of these take the table rather than closing over the compiled one.
 *
 * `TRANSITIONS` is the SEED for a fresh database since D-5, not the authority:
 * the rules live in `lifecycle_transitions` and an LGU may have edited them.
 * A function that read the constant would quietly answer about a lifecycle
 * nobody is running.
 */
export function ruleFor(
  rules: readonly TransitionRule[], from: LifecycleStatus, to: LifecycleStatus,
): TransitionRule | undefined {
  return rules.find((rule) => rule.from === from && rule.to === to);
}

export function legalMovesFrom(
  rules: readonly TransitionRule[], from: LifecycleStatus,
): readonly LifecycleStatus[] {
  return rules.filter((rule) => rule.from === from).map((rule) => rule.to);
}

/**
 * The 19 → 7 projection. Computed here, server-side, once, and returned in the
 * payload. Neither client may recompute it -- that is how two vocabularies fork.
 */
const APPLICANT_PROJECTION: Readonly<Record<LifecycleStatus, ApplicantStatus>> = {
  Draft: 'Draft',
  Submitted: 'Submitted',
  Received: 'Submitted',
  'Document Verification': 'Under Review',
  'Under Evaluation': 'Under Review',
  'Revision Required': 'Under Review',
  Assessed: 'Payment Verification',
  'Payment Submitted': 'Payment Verification',
  'Payment Under Verification': 'Payment Verification',
  'Payment Verified': 'Payment Verification',
  'For Approval': 'Payment Verification',
  Approved: 'Approved',
  'Permit Generated': 'Approved',
  'Ready for Release': 'Ready for Release',
  'Out for Delivery': 'Ready for Release',
  Released: 'Ready for Release',
  Completed: 'Ready for Release',
  Rejected: 'Rejected',
  Cancelled: 'Rejected',
  Expired: 'Expired',
};

export const applicantStatusOf = (status: LifecycleStatus): ApplicantStatus =>
  APPLICANT_PROJECTION[status];

const TERMINAL: ReadonlySet<LifecycleStatus> = new Set(['Completed', 'Rejected', 'Cancelled', 'Expired']);
export const isTerminal = (status: LifecycleStatus): boolean => TERMINAL.has(status);

/**
 * Whether the LGU is waiting on the applicant.
 *
 * Deliberately independent of the applicant status: 'Revision Required' and
 * 'Assessed' both project onto passive-sounding headlines that give the
 * applicant no hint they are the one holding the application up.
 */
const AWAITING_APPLICANT: ReadonlySet<LifecycleStatus> = new Set([
  'Revision Required', 'Assessed', 'Ready for Release',
]);
export const requiresApplicantAction = (status: LifecycleStatus): boolean =>
  AWAITING_APPLICANT.has(status);

/** A pledge countdown is only meaningful while the LGU still owes an act. */
export const pledgeApplies = (status: LifecycleStatus): boolean =>
  status !== 'Draft' && !isTerminal(status);

/** The RA 11032 clock stops while the applicant holds a deficiency. */
export const pledgeSuspended = (status: LifecycleStatus): boolean =>
  status === 'Revision Required';

export const rolesGranting = (scope: Scope, roleScopes: Readonly<Record<StaffRole, readonly Scope[]>>): StaffRole[] =>
  (Object.keys(roleScopes) as StaffRole[]).filter((role) => roleScopes[role].includes(scope));
