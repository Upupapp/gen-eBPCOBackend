import { LifecycleStatus } from './lifecycle';

/**
 * What the engine needs to know about an application to decide a move.
 *
 * A snapshot, not the whole record: the engine asks only about facts that
 * gate a transition, so a test can construct one in three lines and a reader
 * can see the complete set of things a decision depends on.
 */
export interface ApplicationSnapshot {
  /**
   * Which permit this is. Carried on the snapshot because the forms allow-list
   * is checked inside the same transaction and row lock as the move itself —
   * a second read could straddle a super admin's change and decide against an
   * assignment that no longer holds.
   */
  readonly permitType: string;
  readonly id: string;
  readonly applicantAccountId: string;
  readonly status: LifecycleStatus;
  readonly version: number;

  readonly identityDocumentVerified: boolean;
  readonly requiredDocumentsPresent: boolean;
  readonly openInstructionCount: number;
  /**
   * Documents the office returned (Revision Required or Rejected) that no
   * newer upload replaces yet. Non-zero means the applicant still owes the
   * office a corrected file, so sending the application back is premature.
   */
  readonly returnedDocumentsOutstanding: number;
  readonly evaluationsComplete: boolean;
  readonly orderOfPaymentIssued: boolean;
  readonly paymentProofSubmitted: boolean;
  readonly paymentVerified: boolean;
  readonly permitGenerated: boolean;
  readonly permitReleased: boolean;
  /** Migration 070: where the courier delivery stands, or null when the applicant picks the permit up. */
  readonly deliveryStatus: string | null;
}

/** Who is attempting the move. */
export interface Caller {
  readonly accountId: string;
  readonly kind: 'applicant' | 'staff';
  readonly scopes: readonly string[];
}
