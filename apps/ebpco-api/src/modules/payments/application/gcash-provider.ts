import { AppConfig, gcashProviderOf } from '../../../config/app-config';

/**
 * Who runs the GCash checkout (migration 071).
 *
 * The Municipality's eBPLS already takes GCash, and the LGU asked for it here.
 * A live provider (PayMongo, or GCash's own merchant API) needs the LGU's
 * merchant account, so only the TEST provider is built: its checkout is a
 * page on the citizen portal that simulates the GCash step, and no money
 * moves. A live one implements the same `createCheckout` and reports the
 * outcome from its own webhook instead of the simulation route.
 */

export interface GcashCheckoutRequest {
  readonly checkoutId: string;
  /** The LGU's own reference, printed on the payment the Cashier verifies. */
  readonly reference: string;
  readonly amountCentavos: number;
  readonly expiresAt: Date;
  /** The one-time secret that opens the checkout page; only its digest is stored. */
  readonly token: string;
}

export interface GcashProvider {
  readonly mode: 'test';
  /** Where to send the applicant to pay. */
  createCheckout(request: GcashCheckoutRequest): Promise<{ readonly checkoutUrl: string }>;
}

/** The simulated checkout, on the citizen portal's public `/pay/gcash/:id` page. */
export class TestGcashProvider implements GcashProvider {
  readonly mode = 'test' as const;

  constructor(private readonly userPortalBaseUrl: string) {}

  createCheckout(request: GcashCheckoutRequest): Promise<{ readonly checkoutUrl: string }> {
    const base = this.userPortalBaseUrl.replace(/\/+$/, '');
    return Promise.resolve({
      checkoutUrl: `${base}/pay/gcash/${request.checkoutId}?t=${encodeURIComponent(request.token)}`,
    });
  }
}

/** The provider `GCASH_PROVIDER` names, or null when GCash is off. */
export function gcashProviderFor(config: AppConfig): GcashProvider | null {
  return gcashProviderOf(config) === 'test' ? new TestGcashProvider(config.USER_PORTAL_BASE_URL) : null;
}
