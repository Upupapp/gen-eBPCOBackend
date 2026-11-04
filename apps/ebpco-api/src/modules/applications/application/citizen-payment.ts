import { StructuredLogger } from '../../../common/logging/logger';
import { PaymentProof, PaymentService, SubmitResult } from '../../payments/application/payment.service';
import { Caller } from '../domain/application';
import { LifecycleService } from './lifecycle.service';

/**
 * A citizen's payment, lodged: the `payments` row (Pending Verification), then
 * the application's move to Payment Submitted and the notices that move
 * carries. The one path for every way a citizen pays -- a payment they report
 * (`POST /applications/:id/payments`) and a paid GCash checkout (migration
 * 071) -- so the Cashier receives both the same way.
 */
export async function lodgeCitizenPayment(
  services: { payments: PaymentService; lifecycle: LifecycleService; logger: StructuredLogger },
  options: { applicationId: string; caller: Caller; idempotencyKey: string; proof: PaymentProof },
): Promise<SubmitResult> {
  const { applicationId, caller } = options;
  const result = await services.payments.submitProof(options);
  if (!result.ok) return result;

  // The move this whole path exists to cause. `Assessed -> Payment
  // Submitted` is declared `actors: ['applicant']` in the lifecycle
  // table (lifecycle.ts) — the applicant submitting proof IS the real
  // event that moves the application, not a staff action, and no staff
  // route can ever make this specific move (a staff caller is refused
  // as the wrong actor). Before this call existed, nothing in the
  // system ever made it: PaymentService only ever wrote the `payments`
  // row, so a real payment sat recorded and invisible to the cashier
  // queue's normal flow, the application stuck at Assessed forever —
  // the exact gap in the citizen-to-citizen loop this was built to
  // close. Skipped on a replay: the transition already happened on the
  // original call, and a second attempt with no idempotency key of its
  // own would be refused as illegal (Payment Submitted -> Payment
  // Submitted is not a real move).
  if (!result.replayed) {
    // Best-effort, and deliberately never thrown on refusal. The payment
    // row above is already committed — a real proof of payment, durably
    // recorded — so a refused status move must not turn into an error
    // response the citizen reads as "your payment failed". The most
    // likely refusal is `illegal-transition`, reachable whenever
    // `submitProof` succeeds (it only requires an in-force Order of
    // Payment) while an officer has not yet made the separate manual
    // move to Assessed — a real, easy-to-forget staff step this path
    // has no control over. Even then nothing is lost: `staff:verify-payment`
    // visibility (visibility.ts) already includes `Assessed` in the
    // cashier's queue, specifically so an application with a real
    // payment recorded is never invisible while its status catches up.
    // No idempotencyKey is passed — this is an internal follow-on to the
    // write above, not a second client request.
    const submitted = await services.lifecycle.transition({ applicationId, caller, to: 'Payment Submitted' });
    if (!submitted.ok) {
      // Logged, not thrown — see the comment above. Refused and silent
      // is exactly the shape this path existed to fix in the first
      // place; the log line is what makes a recurrence findable in
      // minutes instead of by reading the database back by hand.
      services.logger.warn('payment proof submitted but the application did not advance to Payment Submitted', {
        applicationId, paymentId: result.paymentId,
        refusal: 'refusal' in submitted ? submitted.refusal : { kind: 'reused' },
      });
    }
  }
  return result;
}
