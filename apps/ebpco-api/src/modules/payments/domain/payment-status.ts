/**
 * What a payment's status reads on screen (standards round, 6 Dec 2026, ED-34).
 *
 * A rejected proof of payment goes back to `Not Yet Available` (the applicant
 * can pay again) with `rejected_at` set on that row. The stored status stays
 * as it is -- the workflow relies on it -- but a person reading the row sees
 * "Rejected", not "Not Yet Available", which reads as if nothing was sent.
 *
 * Derived here, once, and sent as `displayStatus` beside `status`.
 */
export function paymentDisplayStatus(status: string, rejectedAt: Date | string | null | undefined): string {
  if (status === 'Not Yet Available' && rejectedAt !== null && rejectedAt !== undefined) return 'Rejected';
  return status;
}

