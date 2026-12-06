import { CIVIL_STATUSES, SEXES } from './fields';

/**
 * One key -> label -> colour map per status family (standards round,
 * 6 Dec 2026, ED-33).
 *
 * The stored keys stay as they are (Title Case, lower case or kebab-case,
 * whatever each table has always held); this is what every client shows for
 * them. The Admin Portal, the Citizen portal and the app read it from
 * GET /public/status-map instead of keeping maps of their own, which is how
 * "Assessed" came to read "Awaiting Payment" in one screen and "Payment
 * Verification" in the next, and Revision Required came to be violet on one
 * page and amber on another.
 *
 * Colours are five names, not hex: each client keeps its own palette for
 * them. grey = not started / closed, blue = in progress with the office,
 * amber = waiting on the person, green = done, red = refused or lapsed.
 * Status names are English (owner rule).
 */
export const STATUS_COLOURS = ['grey', 'blue', 'amber', 'green', 'red'] as const;
export type StatusColour = (typeof STATUS_COLOURS)[number];

export interface StatusEntry {
  readonly label: string;
  readonly colour: StatusColour;
}

type Family = Readonly<Record<string, StatusEntry>>;

const e = (label: string, colour: StatusColour): StatusEntry => ({ label, colour });

export const STATUS_MAP = {
  /** applications.lifecycle_status: what staff see. */
  application: {
    Draft: e('Draft', 'grey'),
    Submitted: e('Submitted', 'blue'),
    Received: e('Received', 'blue'),
    'Document Verification': e('Document Verification', 'blue'),
    'Under Evaluation': e('Under Evaluation', 'blue'),
    'Revision Required': e('Revision Required', 'amber'),
    Assessed: e('Assessed', 'amber'),
    'Payment Submitted': e('Payment Submitted', 'blue'),
    'Payment Under Verification': e('Payment Under Verification', 'blue'),
    'Payment Verified': e('Payment Verified', 'blue'),
    'For Approval': e('For Approval', 'blue'),
    Approved: e('Approved', 'green'),
    'Permit Generated': e('Permit Generated', 'green'),
    'Ready for Release': e('Ready for Release', 'green'),
    'Out for Delivery': e('Out for Delivery', 'blue'),
    Released: e('Released', 'green'),
    Completed: e('Completed', 'green'),
    Rejected: e('Rejected', 'red'),
    Cancelled: e('Cancelled', 'grey'),
    Expired: e('Expired', 'red'),
  },
  /** `applicantStatus` on the citizen surfaces (lifecycle.ts projects onto it). */
  applicantStatus: {
    Draft: e('Draft', 'grey'),
    Submitted: e('Submitted', 'blue'),
    'Under Review': e('Under Review', 'blue'),
    'Payment Verification': e('Payment Verification', 'blue'),
    Approved: e('Approved', 'green'),
    'Ready for Release': e('Ready for Release', 'green'),
    Rejected: e('Rejected', 'red'),
    Expired: e('Expired', 'red'),
  },
  /** payments.status, plus the derived `displayStatus` "Rejected" (ED-34). */
  payment: {
    'Not Yet Available': e('Not Yet Available', 'grey'),
    'Pending Verification': e('Pending Verification', 'blue'),
    Paid: e('Paid', 'green'),
    Overdue: e('Overdue', 'red'),
    Rejected: e('Rejected', 'red'),
    Voided: e('Voided', 'grey'),
    Reversed: e('Reversed', 'amber'),
    Refunded: e('Refunded', 'grey'),
  },
  /** GCash checkouts. */
  gcashCheckout: {
    Pending: e('Pending', 'blue'),
    Paid: e('Paid', 'green'),
    Failed: e('Failed', 'red'),
    Cancelled: e('Cancelled', 'grey'),
    Expired: e('Expired', 'grey'),
  },
  /**
   * documents.review_status: the officer's verdict on one document (migration
   * 027; not documents.status, the scan pipeline). The "" key is no review yet
   * (the column is null): "Not yet reviewed", grey, never the green of done.
   */
  documentReview: {
    '': e('Not yet reviewed', 'grey'),
    Missing: e('Missing', 'amber'),
    Uploaded: e('Uploaded', 'blue'),
    Submitted: e('Submitted', 'blue'),
    'Under Review': e('Under Review', 'blue'),
    Accepted: e('Accepted', 'green'),
    Rejected: e('Rejected', 'red'),
    'Revision Required': e('Revision Required', 'amber'),
    Expired: e('Expired', 'red'),
  },
  /** documents.status. */
  document: {
    Pending: e('Pending', 'blue'),
    Approved: e('Approved', 'green'),
    Rejected: e('Rejected', 'red'),
    Missing: e('Missing', 'amber'),
  },
  /** assessments.status. */
  assessment: {
    Draft: e('Draft', 'grey'),
    Submitted: e('Submitted', 'blue'),
    Approved: e('Approved', 'green'),
    Issued: e('Issued', 'green'),
    Withdrawn: e('Withdrawn', 'grey'),
  },
  /** permit_releases.status. */
  release: {
    'Not Ready': e('Not Ready', 'grey'),
    'Ready for Release': e('Ready for Release', 'green'),
    Released: e('Released', 'green'),
  },
  /** permit_deliveries.status (kebab-case keys, stored as they are). */
  delivery: {
    requested: e('Requested', 'blue'),
    'out-for-delivery': e('Out for Delivery', 'blue'),
    delivered: e('Delivered', 'green'),
    received: e('Received', 'green'),
    closed: e('Closed', 'grey'),
    returned: e('Returned', 'amber'),
  },
  /** businesses.status. */
  business: {
    Active: e('Active', 'green'),
    Inactive: e('Inactive', 'grey'),
  },
  /** applicants.verification_status. */
  verification: {
    unsubmitted: e('Not Submitted', 'grey'),
    pending: e('Pending', 'blue'),
    verified: e('Verified', 'green'),
    // Owner, EV-09: one label for a refused ID, staff and citizen sides alike.
    rejected: e('ID not accepted', 'red'),
  },
  /** access_requests.status. */
  accessRequest: {
    pending: e('Pending', 'blue'),
    approved: e('Approved', 'green'),
    rejected: e('Rejected', 'red'),
  },
  /** record_claims.status. */
  recordClaim: {
    pending: e('Pending', 'blue'),
    confirmed: e('Confirmed', 'green'),
    rejected: e('Rejected', 'red'),
  },
  /** Staff accounts in the staff directory. */
  staffAccount: {
    Active: e('Active', 'green'),
    Pending: e('Pending', 'blue'),
    Disabled: e('Disabled', 'grey'),
  },
  /** Citizen accounts in the citizen directory. */
  citizenAccount: {
    active: e('Active', 'green'),
    disabled: e('Disabled', 'grey'),
  },
} as const satisfies Readonly<Record<string, Family>>;

export type StatusFamily = keyof typeof STATUS_MAP;

/**
 * How the permit reaches the holder (ED-17): ONE key list. The citizen's
 * choice is `receiveBy` (pickup | delivery); the release record's `method`
 * says how it actually went. Both are labelled here and nowhere else.
 */
export const RECEIVE_BY = ['pickup', 'delivery'] as const;
export type ReceiveBy = (typeof RECEIVE_BY)[number];

export const CHOICE_LABELS = {
  receiveBy: {
    pickup: 'Pick up at the office',
    delivery: 'Delivery by courier',
  } satisfies Readonly<Record<ReceiveBy, string>>,
  releaseMethod: {
    'Physical Claim': 'Picked up by the holder',
    'Authorized Representative': 'Picked up by a representative',
    'Courier Delivery': 'Delivered by courier',
  },
  /** Owner, ED-16: the sign-up and profile lists, served so no client keeps its own. */
  sex: Object.fromEntries(SEXES.map((value) => [value, value])) as Readonly<Record<(typeof SEXES)[number], string>>,
  civilStatus: Object.fromEntries(CIVIL_STATUSES.map((value) => [value, value])) as
    Readonly<Record<(typeof CIVIL_STATUSES)[number], string>>,
} as const;

/** The label and colour of one stored key; an unknown key reads as itself, grey. */
export function statusEntry(family: StatusFamily, key: string): StatusEntry {
  const entry = (STATUS_MAP[family] as Family)[key];
  return entry ?? { label: key, colour: 'grey' };
}
