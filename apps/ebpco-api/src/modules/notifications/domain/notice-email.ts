import { OutboundEmail } from '../../identity/infrastructure/mailer';
import { isReservedTestAddress } from '../../identity/domain/test-accounts';
import { CatalogEntry } from './catalog';
import { EmailBrand, UNCONFIGURED, emailBrandOf } from '../../lgu-settings/domain/lgu';

/**
 * A citizen notice, as an email: who gets one, what it says, where its link
 * goes, and what to do when sending fails.
 *
 * Pure, so every rule can be asserted without a database or a mail server.
 * `EmailDeliveryService` reads the rows and sends; everything it decides is
 * decided here.
 *
 * ── Who gets one ────────────────────────────────────────────────────────
 *
 * E-9 (ADR 0011) makes email the record of notice and plans one for every
 * notification. Sending is narrower than planning:
 *
 * - Only the six types in `EMAILED_NOTICE_TYPES` (owner, 19 Nov 2026). Every
 *   other notice is bell and push only, and its planned email is recorded as
 *   skipped with that reason.
 * - Only to an address the citizen VERIFIED. An unverified address may be a
 *   typo, or someone else's; a permit notice sent there discloses the
 *   application to a stranger.
 * - A category the citizen switched off is respected, EXCEPT for a statutory
 *   notice: one that starts a clock the citizen can miss. That is the same line
 *   E-9 draws for SMS: "a mute is a preference about noise, not a waiver of
 *   notice". All six emailed types are statutory, so a switch never stops
 *   one of them; the Citizen Portal says so beside the switches.
 * - Never to a disabled (archived) account.
 * - A reserved `.test` address goes nowhere unless MAIL_TEST_INBOX is set, so
 *   without one it is skipped rather than handed to the provider to bounce.
 *
 * A skip is recorded with its reason. None of the reasons, and no failure
 * detail, ever carries the address or any other personal datum.
 */

/**
 * Owner decision (19 Nov 2026): a mute does not silence a notice that needs the
 * citizen to act; the Citizen Portal says so beside the switches.
 */
export const STATUTORY_EMAIL_IGNORES_MUTE = true;

/**
 * The only notice types that are emailed (owner, 19 Nov 2026: Brevo's sending
 * limit is shared with the account emails, so email is kept for what a business
 * owner must not miss). Every other notice still reaches the portal's bell and
 * the app's push: email does not repeat them.
 */
export const EMAILED_NOTICE_TYPES: ReadonlySet<string> = new Set([
  'order-of-payment-issued', // must pay
  'revision-required', // must fix something
  'payment-reversed', // must pay again
  'payment-refunded', // must pay again
  'rejected', // the final result
  'ready-for-release', // the permit can be claimed
]);

export const MAX_EMAIL_ATTEMPTS = 5;

/**
 * Minutes to wait before trying again, after the 1st, 2nd, 3rd and 4th failed
 * attempt. Spread over about eight and a half hours, so a provider outage of an
 * afternoon is ridden out and a bad address is not hammered.
 */
const RETRY_AFTER_MINUTES = [5, 30, 120, 360] as const;

export function retryDelayMinutes(failedAttempts: number): number {
  const index = Math.min(Math.max(failedAttempts, 1), RETRY_AFTER_MINUTES.length) - 1;
  return RETRY_AFTER_MINUTES[index] ?? RETRY_AFTER_MINUTES[0];
}

export interface NoticeRecipient {
  /** `accounts.kind`. Notices are for citizens; anything else is a defect upstream. */
  readonly kind: string;
  readonly address: string;
  readonly verified: boolean;
  readonly disabled: boolean;
  readonly mutedCategories: readonly string[];
}

export type NoticeEmailDecision =
  | { readonly send: true }
  | { readonly send: false; readonly reason: string };

export function decideNoticeEmail(options: {
  entry: CatalogEntry | undefined;
  recipient: NoticeRecipient;
  testInboxConfigured: boolean;
}): NoticeEmailDecision {
  const { entry, recipient, testInboxConfigured } = options;

  if (entry === undefined) return { send: false, reason: 'not a catalogued notice type' };
  if (!EMAILED_NOTICE_TYPES.has(entry.type)) return { send: false, reason: 'not an emailed notice type (bell and push only)' };
  if (recipient.kind !== 'applicant') return { send: false, reason: 'not a citizen account' };
  if (recipient.disabled) return { send: false, reason: 'account is disabled' };
  if (!recipient.verified) return { send: false, reason: 'email address not verified' };

  const muted = recipient.mutedCategories.includes(entry.category);
  if (muted && !(entry.statutory && STATUTORY_EMAIL_IGNORES_MUTE)) {
    return { send: false, reason: 'category switched off by the citizen' };
  }

  if (isReservedTestAddress(recipient.address) && !testInboxConfigured) {
    return { send: false, reason: 'test address and no test inbox configured' };
  }

  return { send: true };
}

/**
 * Where the email's button goes, on the Citizen Portal.
 *
 * The catalog's `deepLink` is the MOBILE app's path, and two of its shapes do
 * not exist on the portal (`/applications/:id/pay`, `/applications/:id/outcome`).
 * So this maps onto the portal's own routes (app.routes.ts there):
 *
 * - a notice asking the citizen to pay (Order of Payment ready, payment
 *   overdue, reversed, refunded) goes to `/payments/:id`, the page the
 *   portal's own "Pay Now" buttons and dashboard "Pay" action open;
 * - any other notice about an application goes to `/applications/:id`, which
 *   is what the portal's notification list links ("View Application"), and
 *   where the letter of instruction, the outcome and the permit are shown;
 * - a notice with no application goes to `/dashboard`.
 *
 * The portal's auth guard sends a signed-out visitor to sign in first.
 */
export function citizenPortalLink(
  baseUrl: string, entry: CatalogEntry | undefined, applicationId: string | null,
): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (applicationId === null) return `${base}/dashboard`;

  const id = encodeURIComponent(applicationId);
  const asksToPay = entry !== undefined && entry.requiresAction && entry.deepLink.endsWith('/pay');
  return asksToPay ? `${base}/payments/${id}` : `${base}/applications/${id}`;
}

export interface SendFailure {
  /** Short, and built ONLY from the error's codes: never its message. */
  readonly detail: string;
  /** Trying again cannot help: the server refused this message for good. */
  readonly permanent: boolean;
}

/**
 * What went wrong, without saying anything about anyone.
 *
 * An SMTP error's message routinely quotes the recipient ("550 5.1.1
 * <maria@example.ph>: Recipient address rejected"), so it is never read here.
 * Only nodemailer's `code` (ECONNECTION, EENVELOPE, ...) and the server's
 * numeric `responseCode` are, and both are checked for shape before use.
 *
 * A 5xx reply is permanent, except an authentication failure (535, EAUTH):
 * that is the service's own credentials, not this message, and fixing them
 * should let the queued notices through. Everything else (4xx, timeouts,
 * connection errors) is worth another try.
 */
export function describeSendFailure(error: unknown): SendFailure {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown; responseCode?: unknown;
  };
  const code = typeof fields.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(fields.code)
    ? fields.code : undefined;
  const status = typeof fields.responseCode === 'number' && Number.isInteger(fields.responseCode)
    && fields.responseCode >= 100 && fields.responseCode < 1000
    ? fields.responseCode : undefined;

  const reference = [status === undefined ? undefined : `SMTP ${status}`, code]
    .filter((part): part is string => part !== undefined)
    .join(', ');
  const permanent = status !== undefined && status >= 500 && code !== 'EAUTH';

  if (reference.length === 0) return { detail: 'send failed (no error code)', permanent: false };
  return {
    detail: permanent ? `rejected by the mail server (${reference})` : `send failed (${reference})`,
    permanent,
  };
}

export interface NoticeEmailContent {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  /** `applicants.first_name`; null when the account has no applicant profile yet. */
  readonly firstName: string | null;
  readonly referenceNumber: string | null;
  readonly link: string;
  readonly aboutApplication: boolean;
}

/** `<`, `&`, etc. in a notice body must not become markup in an HTML email client. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// True since the allow-list (19 Nov 2026): only must-act notices are emailed,
// whatever the switches say; every other update is on the portal and the app.
const FOOTNOTE =
  'We email only notices that need you to act, and always send them. '
  + 'Your other updates are under Notifications on the Citizen Portal.';

/**
 * The email. The same shape and voice as the account emails
 * (`account-recovery-mailer.ts`): plain text always present, one header in
 * the LGU's colours, one button, the raw link under it for clients that block
 * buttons. `brand` is the LGU's (settings: system name, colours, footer).
 */
export function noticeEmail(
  content: NoticeEmailContent, brand: EmailBrand = emailBrandOf(UNCONFIGURED),
): OutboundEmail {
  // A header line, so no line break may reach it.
  const subject = content.title.replace(/\s+/g, ' ').trim();
  const firstName = content.firstName?.trim() ?? '';
  const greeting = firstName.length > 0 ? `Hi ${firstName},` : 'Hello,';
  const button = content.aboutApplication ? 'Open Application' : 'Open the Citizen Portal';
  const reference = content.referenceNumber === null ? null : `Application ${content.referenceNumber}`;

  const text =
    `${greeting}\n\n`
    + `${content.body}\n\n`
    + (reference === null ? '' : `${reference}\n\n`)
    + `Open it on the ${brand.systemName} Citizen Portal:\n${content.link}\n\n`
    + FOOTNOTE;

  const safeLink = escapeHtml(content.link);
  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f4f4f7;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e5ea;">
      <tr>
        <td style="background:${escapeHtml(brand.primary)};background:linear-gradient(180deg,${escapeHtml(brand.primary)},${escapeHtml(brand.deep)});padding:28px 24px;text-align:center;">
          <div style="color:#ffffff;font-size:20px;font-weight:700;letter-spacing:0.02em;">${escapeHtml(brand.systemName)} Citizen Portal</div>
          <div style="color:rgba(255,255,255,0.85);font-size:12px;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;margin-top:6px;">
            ${escapeHtml(subject)}
          </div>
        </td>
      </tr>
      <tr>
        <td style="padding:32px 28px;">
          <p style="margin:0 0 16px;color:#26262b;font-size:15px;line-height:1.6;">${escapeHtml(greeting)}</p>
          <p style="margin:0 0 ${reference === null ? '24px' : '12px'};color:#4a4a52;font-size:14px;line-height:1.6;">${escapeHtml(content.body)}</p>
${reference === null ? '' : `          <p style="margin:0 0 24px;color:#26262b;font-size:13px;font-weight:700;">${escapeHtml(reference)}</p>\n`}          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 28px;">
            <tr>
              <td style="border-radius:6px;background:${escapeHtml(brand.primary)};">
                <a href="${safeLink}" style="display:inline-block;padding:13px 30px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;border-radius:6px;">
                  ${button}
                </a>
              </td>
            </tr>
          </table>
          <p style="margin:0 0 8px;color:#8a8a94;font-size:12px;line-height:1.6;">
            If the button doesn't work, copy and paste this link into your browser:
          </p>
          <p style="margin:0 0 24px;word-break:break-all;">
            <a href="${safeLink}" style="color:#2563eb;font-size:12px;">${safeLink}</a>
          </p>
          <p style="margin:0;color:#8a8a94;font-size:12px;line-height:1.6;">${FOOTNOTE}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:16px 28px;background:#fafafa;border-top:1px solid #eeeeee;text-align:center;">
          <p style="margin:0;color:#a3a3ad;font-size:11px;">${escapeHtml(brand.footer)}</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { to: content.to, subject, text, html };
}
