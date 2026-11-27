import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import { SqlClient } from '../../../persistence/sql-client';
import { AuditService } from '../../compliance/application/audit.service';
import { Caller } from '../../applications/domain/application';
import { parseCentavos } from '../domain/money';
import { GcashProvider } from './gcash-provider';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { LguSettings, wordingOf } from '../../lgu-settings/domain/lgu';
import { PaymentProof, SubmitResult } from './payment.service';

/**
 * Paying an Order of Payment through GCash (migration 071).
 *
 * A checkout is one attempt: the applicant is sent to the provider's page
 * with a one-time link, and the page reports paid, failed or cancelled. A paid
 * checkout lodges the payment through the same path as any citizen payment
 * (`lodgeCitizenPayment`): Pending Verification, the application at Payment
 * Submitted, and the Cashier verifies it and issues the Official Receipt as
 * for any other. Nothing here marks a payment Paid.
 *
 * The checkout page is public, as a gateway's hosted page is: whoever holds
 * the link may see the amount, the reference and which application it is
 * for, and nothing about the person. Only the sha256 of the link's secret is
 * kept, so the table cannot be read back into working links.
 */

/** The payee the checkout page shows: "Municipality of Castilla — eBPCO", from the LGU's settings. */
function merchantOf(settings: LguSettings): string {
  return `${wordingOf(settings).officialName} — ${settings.systemName}`;
}

/** How long a checkout stays open. */
const CHECKOUT_MINUTES = 30;

const REFERENCE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export type CheckoutStatus = 'Pending' | 'Paid' | 'Failed' | 'Cancelled' | 'Expired';
export type CheckoutOutcome = 'paid' | 'failed' | 'cancelled';

export interface CheckoutView {
  readonly checkoutId: string;
  readonly reference: string;
  /** In pesos, for display; `amountCentavos` is the exact figure. */
  readonly amount: number;
  readonly amountCentavos: number;
  readonly status: CheckoutStatus;
  readonly mode: 'test';
  readonly merchant: string;
  readonly applicationId: string;
  readonly applicationReference: string;
  readonly permitType: string;
  readonly expiresAt: string;
  readonly completedAt: string | null;
}

export type StartResult =
  | {
      readonly ok: true; readonly checkoutId: string; readonly reference: string; readonly amount: number;
      readonly amountCentavos: number; readonly expiresAt: string; readonly mode: 'test'; readonly checkoutUrl: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'method-closed' | 'not-awaiting-payment' | 'no-order-of-payment' | 'already-paid';
      readonly detail: string;
    };

export type SettleResult =
  | { readonly ok: true; readonly checkout: CheckoutView; readonly paymentId: string | null; readonly replayed: boolean }
  | {
      readonly ok: false;
      readonly reason: 'not-found' | 'not-test-mode' | 'expired' | 'settled' | 'superseded' | 'payment-refused';
      readonly detail: string;
    };

/** What lodging the payment needs to know about the checkout. */
export interface PaidCheckout {
  readonly checkoutId: string;
  readonly applicationId: string;
  /** The applicant account that started it: the payment is theirs. */
  readonly caller: Caller;
  readonly proof: PaymentProof;
}

interface CheckoutRow {
  id: string; application_id: string; order_of_payment_id: string; amount_centavos: string; reference: string;
  /** Null once the checkout's window is over or its applicant was erased (migration 073): the link opens nothing. */
  token_hash: string | null; status: CheckoutStatus; mode: 'test'; created_by: string; expires_at: Date;
  completed_at: Date | null; payment_id: string | null; application_reference: string; permit_type: string;
}

const CHECKOUT = `select c.id, c.application_id, c.order_of_payment_id, c.amount_centavos, c.reference, c.token_hash,
                         c.status, c.mode, c.created_by, c.expires_at, c.completed_at, c.payment_id,
                         a.reference_number as application_reference, a.permit_type
                    from gcash_checkouts c join applications a on a.id = c.application_id
                   where c.id = $1`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const digestOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** The date in the Philippines, which is when the applicant paid. */
const manilaDate = (at: Date): string => new Date(at.getTime() + 8 * 3600_000).toISOString().slice(0, 10);

const pesos = (amountCentavos: number): number => amountCentavos / 100;

const TARGET: Readonly<Record<CheckoutOutcome, CheckoutStatus>> = {
  paid: 'Paid', failed: 'Failed', cancelled: 'Cancelled',
};

export class GcashService {
  private readonly audit: AuditService;

  constructor(
    private readonly db: SqlClient,
    /** Null when GCASH_PROVIDER is off. */
    private readonly provider: GcashProvider | null,
    private readonly clock: () => Date = () => new Date(),
    audit?: AuditService,
  ) {
    this.audit = audit ?? new AuditService(db, clock);
    this.lgu = new LguSettingsService(db, { audit: this.audit, clock });
  }

  private readonly lgu: LguSettingsService;

  /** Read before any transaction opens (PGlite is one connection). */
  private async merchant(): Promise<string> {
    return merchantOf(await this.lgu.current());
  }

  /**
   * The payment methods an applicant may choose today: every open one, GCash
   * only while a provider is configured, with its mode.
   */
  async methods(): Promise<ReadonlyArray<{ method: string; label: string; instructions: string; mode?: 'test' }>> {
    const { rows } = await this.db.query<{ method: string; label: string; instructions: string }>(
      'select method, label, instructions from payment_methods where active = true order by method',
    );
    return rows.flatMap((row) => {
      if (row.method !== 'GCash') return [row];
      return this.provider === null ? [] : [{ ...row, mode: this.provider.mode }];
    });
  }

  /**
   * A checkout for the Order of Payment in force. The caller's ownership of
   * the application is the controller's to check, as for every applicant route.
   */
  async start(options: { applicationId: string; caller: Caller }): Promise<StartResult> {
    const { applicationId, caller } = options;
    if (this.provider === null) {
      return { ok: false, reason: 'unavailable', detail: 'GCash payments are not available at the moment.' };
    }
    const open = await this.db.query<{ active: boolean }>(
      `select active from payment_methods where method = 'GCash'`,
    );
    if (open.rows[0]?.active !== true) {
      return { ok: false, reason: 'method-closed', detail: 'The LGU is not accepting GCash payments at the moment.' };
    }

    const found = await this.db.query<{
      lifecycle_status: string; order_id: string | null; total_centavos: string | null; paid: boolean;
    }>(
      `select a.lifecycle_status, o.id as order_id, o.total_centavos,
              -- Paid, not "ever verified": a Reversed or Refunded payment leaves the fee owed (075).
              exists (select 1 from payments p where p.application_id = a.id and p.status = 'Paid') as paid
         from applications a
         left join orders_of_payment o on o.application_id = a.id and o.superseded_at is null
        where a.id = $1`,
      [applicationId],
    );
    const row = found.rows[0];
    if (row === undefined || row.order_id === null || row.total_centavos === null) {
      return {
        ok: false, reason: 'no-order-of-payment',
        detail: 'No Order of Payment has been issued for this application, so there is nothing to pay.',
      };
    }
    if (row.paid) return { ok: false, reason: 'already-paid', detail: 'This application has already been paid.' };
    if (row.lifecycle_status !== 'Assessed') {
      return {
        ok: false, reason: 'not-awaiting-payment',
        detail: row.lifecycle_status === 'Payment Submitted' || row.lifecycle_status === 'Payment Under Verification'
          ? 'A payment for this application is already waiting for the Cashier to verify it.'
          : 'This application is not waiting for payment.',
      };
    }

    const amountCentavos = parseCentavos(row.total_centavos);
    const now = this.clock();
    const expiresAt = new Date(now.getTime() + CHECKOUT_MINUTES * 60_000);
    const token = randomBytes(32).toString('base64url');

    // A clash on the reference is one in 36^10; tried again rather than failed.
    let inserted: { id: string; reference: string } | undefined;
    for (let attempt = 0; attempt < 3 && inserted === undefined; attempt += 1) {
      const reference = `GC-TEST-${Array.from({ length: 10 }, () => REFERENCE_ALPHABET.charAt(randomInt(36))).join('')}`;
      const result = await this.db.query<{ id: string; reference: string }>(
        `insert into gcash_checkouts (application_id, order_of_payment_id, amount_centavos, reference, token_hash,
                                      mode, created_by, created_at, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         on conflict (reference) do nothing
         returning id, reference`,
        [applicationId, row.order_id, amountCentavos, reference, digestOf(token), this.provider.mode,
         caller.accountId, now, expiresAt],
      );
      inserted = result.rows[0];
    }
    if (inserted === undefined) throw new Error('could not draw an unused GCash checkout reference');

    const session = await this.provider.createCheckout({
      checkoutId: inserted.id, reference: inserted.reference, amountCentavos, expiresAt, token,
    });
    await this.audit.append({
      action: 'payment.gcash-checkout-started',
      subjectType: 'application',
      subjectId: applicationId,
      outcome: 'allowed',
      actorAccountId: caller.accountId,
      actorRole: caller.kind,
      afterState: { checkoutId: inserted.id, reference: inserted.reference, amountCentavos, mode: this.provider.mode },
    });

    return {
      ok: true, checkoutId: inserted.id, reference: inserted.reference, amount: pesos(amountCentavos), amountCentavos,
      expiresAt: expiresAt.toISOString(), mode: this.provider.mode, checkoutUrl: session.checkoutUrl,
    };
  }

  /** The checkout page's view, for whoever holds the link; null for a wrong id or token. */
  async view(checkoutId: string, token: string | undefined): Promise<CheckoutView | null> {
    const row = await this.find(checkoutId, token);
    return row === null ? null : viewOf(row, await this.merchant());
  }

  /**
   * The outcome the simulated checkout reports, in test mode only. The same
   * outcome reported again returns the same result; a checkout that is
   * settled otherwise, or expired, is refused.
   *
   * `lodge` is the citizen payment path, passed in because it moves the
   * application, which is the applications module's to do.
   */
  async settle(options: {
    checkoutId: string; token: string | undefined; outcome: CheckoutOutcome;
    lodge: (paid: PaidCheckout) => Promise<SubmitResult>;
  }): Promise<SettleResult> {
    const { checkoutId, token, outcome } = options;
    const merchant = await this.merchant();
    const row = await this.find(checkoutId, token);
    if (row === null) return { ok: false, reason: 'not-found', detail: 'No such checkout.' };
    if (this.provider?.mode !== 'test' || row.mode !== 'test') {
      return { ok: false, reason: 'not-test-mode', detail: 'Only a test checkout can be simulated.' };
    }

    const target = TARGET[outcome];
    if (row.status === target) {
      return { ok: true, checkout: viewOf(row, merchant), paymentId: row.payment_id, replayed: true };
    }
    if (row.status === 'Expired') {
      return {
        ok: false, reason: 'expired',
        detail: 'This checkout has expired. Start a new GCash payment from your application.',
      };
    }
    if (row.status !== 'Pending') {
      return {
        ok: false, reason: 'settled',
        detail: `This checkout is already ${row.status.toLowerCase()}. Start a new GCash payment from your application.`,
      };
    }

    if (outcome !== 'paid') {
      const now = this.clock();
      const moved = await this.db.query(
        `update gcash_checkouts set status = $2, completed_at = $3 where id = $1 and status = 'Pending' returning id`,
        [row.id, target, now],
      );
      if (moved.rows.length === 0) return this.settle(options);
      await this.auditOutcome(row, outcome, null);
      return {
        ok: true, checkout: viewOf({ ...row, status: target, completed_at: now }, merchant), paymentId: null, replayed: false,
      };
    }

    // The amount the applicant agreed to pay is the Order's at the start. A
    // re-assessment since then is a different bill, and paying the old one
    // would leave the Cashier a payment that does not settle.
    const inForce = await this.db.query<{ id: string }>(
      'select id from orders_of_payment where application_id = $1 and superseded_at is null', [row.application_id],
    );
    if (inForce.rows[0]?.id !== row.order_of_payment_id) {
      return {
        ok: false, reason: 'superseded',
        detail: 'The Order of Payment changed after this checkout began. Start a new GCash payment from your application.',
      };
    }

    const amountCentavos = parseCentavos(row.amount_centavos);
    const paid: PaidCheckout = {
      checkoutId: row.id,
      applicationId: row.application_id,
      caller: { accountId: row.created_by, kind: 'applicant', scopes: ['payments:write'] },
      proof: {
        referenceNumber: row.reference, method: 'GCash', paidOn: manilaDate(this.clock()),
        amountCentavos, proofDocumentId: null,
      },
    };

    let paymentId = await this.lodgedFor(row);
    let replayed = paymentId !== null;
    if (paymentId === null) {
      try {
        const lodged = await options.lodge(paid);
        if (!lodged.ok) return { ok: false, reason: 'payment-refused', detail: lodged.detail };
        paymentId = lodged.paymentId;
        replayed = lodged.replayed;
      } catch (error) {
        // The same checkout reported twice at once: one call lodged the
        // payment, and this one tripped over its idempotency key.
        paymentId = await this.lodgedFor(row);
        if (paymentId === null) throw error;
        replayed = true;
      }
    }

    const now = this.clock();
    await this.db.query(
      `update gcash_checkouts set status = 'Paid', completed_at = $2, payment_id = $3
        where id = $1 and status = 'Pending'`,
      [row.id, now, paymentId],
    );
    if (!replayed) await this.auditOutcome(row, outcome, paymentId);
    const settled = await this.db.query<CheckoutRow>(CHECKOUT, [row.id]);
    const final = settled.rows[0] ?? { ...row, status: 'Paid' as const, completed_at: now, payment_id: paymentId };
    return { ok: true, checkout: viewOf(final, merchant), paymentId: final.payment_id ?? paymentId, replayed };
  }

  /** The checkout, if the token opens it, with an overdue one marked Expired. */
  private async find(checkoutId: string, token: string | undefined): Promise<CheckoutRow | null> {
    if (!UUID.test(checkoutId) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const { rows } = await this.db.query<CheckoutRow>(CHECKOUT, [checkoutId]);
    const row = rows[0];
    if (row === undefined || row.token_hash === null) return null;
    const given = Buffer.from(digestOf(token), 'utf8');
    const stored = Buffer.from(row.token_hash, 'utf8');
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;

    const now = this.clock();
    if (row.status === 'Pending' && now.getTime() >= row.expires_at.getTime()) {
      await this.db.query(
        `update gcash_checkouts set status = 'Expired', completed_at = $2 where id = $1 and status = 'Pending'`,
        [row.id, now],
      );
      const reread = await this.db.query<CheckoutRow>(CHECKOUT, [row.id]);
      return reread.rows[0] ?? null;
    }
    return row;
  }

  /** The payment this checkout already lodged, if an earlier call got that far. */
  private async lodgedFor(row: CheckoutRow): Promise<string | null> {
    if (row.payment_id !== null) return row.payment_id;
    const { rows } = await this.db.query<{ id: string }>(
      `select id from payments where application_id = $1 and reference_number = $2 and method = 'GCash'
        order by submitted_at limit 1`,
      [row.application_id, row.reference],
    );
    return rows[0]?.id ?? null;
  }

  private async auditOutcome(row: CheckoutRow, outcome: CheckoutOutcome, paymentId: string | null): Promise<void> {
    await this.audit.append({
      action: `payment.gcash-checkout-${outcome}`,
      subjectType: 'application',
      subjectId: row.application_id,
      outcome: 'allowed',
      actorAccountId: row.created_by,
      actorRole: 'applicant',
      afterState: { checkoutId: row.id, reference: row.reference, mode: row.mode, paymentId },
    });
  }
}

function viewOf(row: CheckoutRow, merchant: string): CheckoutView {
  const amountCentavos = parseCentavos(row.amount_centavos);
  return {
    checkoutId: row.id,
    reference: row.reference,
    amount: pesos(amountCentavos),
    amountCentavos,
    status: row.status,
    mode: row.mode,
    merchant,
    applicationId: row.application_id,
    applicationReference: row.application_reference,
    permitType: row.permit_type,
    expiresAt: row.expires_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
  };
}
