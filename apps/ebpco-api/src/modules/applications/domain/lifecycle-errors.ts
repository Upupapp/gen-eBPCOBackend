import { LifecycleStatus, Precondition } from './lifecycle';

/**
 * Why a move was refused.
 *
 * Separate types rather than one error with a string, because each maps to a
 * different HTTP status and a different thing the caller should do:
 * an unknown transition is a bug in the caller, a forbidden one is a
 * permissions problem, and an unmet precondition is a step the applicant or
 * officer has not done yet -- and telling someone "forbidden" when the truth is
 * "you have not paid" sends them to the wrong place entirely.
 */

export type RefusalKind = 'illegal-transition' | 'not-permitted' | 'precondition-unmet' | 'stale-version';

export interface IllegalTransition {
  readonly kind: 'illegal-transition';
  readonly from: LifecycleStatus;
  readonly to: LifecycleStatus;
  readonly legalMoves: readonly LifecycleStatus[];
}

export interface NotPermitted {
  readonly kind: 'not-permitted';
  readonly from: LifecycleStatus;
  readonly to: LifecycleStatus;
  /**
   * Which failed: being the wrong kind of account, lacking the scope, or —
   * for an evaluation move — not holding the stage the application is on
   * (migration 057; `stage` names it).
   */
  readonly reason: 'wrong-actor' | 'missing-scope' | 'wrong-stage';
  readonly requiredScope: string;
  readonly stage?: string;
}

export interface PreconditionUnmet {
  readonly kind: 'precondition-unmet';
  readonly from: LifecycleStatus;
  readonly to: LifecycleStatus;
  /** Named, so the response can say what is missing rather than that something is. */
  readonly unmet: readonly Precondition[];
}

export interface StaleVersion {
  readonly kind: 'stale-version';
  readonly expected: number;
  readonly actual: number;
}

export type Refusal = IllegalTransition | NotPermitted | PreconditionUnmet | StaleVersion;

/** The contract's problem type for each refusal. */
export const PROBLEM_TYPE: Readonly<Record<RefusalKind, string>> = {
  'illegal-transition': '/problems/illegal-lifecycle-transition',
  'not-permitted': '/problems/forbidden',
  'precondition-unmet': '/problems/precondition-unmet',
  'stale-version': '/problems/precondition-failed',
};

/**
 * Plain language for each precondition, shown to whoever hit it. The office
 * that verifies a payment is named as the LGU's settings name it
 * (`preconditionMessage`); this table holds the wording before an LGU is set.
 */
export const PRECONDITION_MESSAGE: Readonly<Record<Precondition, string>> = {
  'identity-document-verified':
    'The identity document on this application has not been verified yet.',
  'required-documents-present':
    'Some required documents are missing or have not cleared scanning.',
  'returned-documents-replaced':
    'A document the office returned has not been replaced yet. Upload the corrected file first.',
  'all-instructions-resolved':
    'There are unresolved items on the Letter of Instruction. Respond to all of them before resubmitting.',
  'order-of-payment-issued':
    'No Order of Payment has been issued for this application, so there is nothing to pay.',
  'payment-proof-submitted':
    'No proof of payment has been submitted.',
  'payment-verified':
    'The payment on this application has not been verified by the Treasurer’s Office.',
  'evaluations-complete':
    'Not every evaluation stage has been completed.',
  'permit-generated':
    'No permit has been generated for this application yet.',
  'delivery-dispatched':
    'The permit has not been handed to a courier yet. Record the courier and the tracking number first.',
  'delivery-returned':
    'The courier has not returned this permit to the office.',
  'permit-released':
    'This permit has not actually been released yet — use Release, not a direct status change.',
  'no-paid-payment':
    'A payment on this application is still Paid, so the fee is settled. Reverse or refund that payment '
    + 'first; the application goes back to awaiting payment only when nothing on it is Paid.',
};

/** The message for `precondition`, naming the LGU's own treasury office when the settings give one. */
export function preconditionMessage(precondition: Precondition, treasuryOffice?: string): string {
  if (precondition === 'payment-verified' && treasuryOffice !== undefined && treasuryOffice.trim() !== '') {
    const office = /^the\s/i.test(treasuryOffice) ? treasuryOffice : `the ${treasuryOffice}`;
    return `The payment on this application has not been verified by ${office}.`;
  }
  return PRECONDITION_MESSAGE[precondition];
}
