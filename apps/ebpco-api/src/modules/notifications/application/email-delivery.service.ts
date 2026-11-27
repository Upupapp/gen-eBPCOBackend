import { SqlClient } from '../../../persistence/sql-client';
import { StructuredLogger } from '../../../common/logging/logger';
import { Mailer } from '../../identity/infrastructure/mailer';
import { entryFor } from '../domain/catalog';
import { LguSettingsService } from '../../lgu-settings/application/lgu-settings.service';
import { emailBrandOf } from '../../lgu-settings/domain/lgu';
import {
  MAX_EMAIL_ATTEMPTS, citizenPortalLink, decideNoticeEmail, describeSendFailure, noticeEmail,
  retryDelayMinutes,
} from '../domain/notice-email';

/**
 * Sends the email attempts `NotificationService.planPending` recorded, through
 * the same mailer the account emails use (MAILER: SMTP via Brevo on the live
 * server, with MAIL_FROM and the MAIL_TEST_INBOX redirect for `.test`
 * accounts).
 *
 * Due means `queued`, or `deferred` whose retry time has come. ONLY rows with
 * `planned_at` set: migration 077 left it NULL on everything planned before
 * email sending existed and marked that backlog 'skipped', so nothing from
 * before can ever be picked up, whatever its status.
 *
 * Each due attempt is first CLAIMED (its `attempts` bumped, conditionally on
 * the value read), so a second replica that joined an overrunning run cannot
 * send the same email twice. A crash between the claim and the outcome leaves
 * the row due and it is tried again -- at-least-once, the same side the outbox
 * errs on.
 *
 * Who gets one, the link, and failure handling are decided in
 * `domain/notice-email.ts`. Nothing here logs or records an address or an
 * SMTP error message: the failure detail is built from error codes only.
 */

export interface EmailRunSummary {
  readonly sent: number;
  readonly retrying: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface EmailDeliveryOptions {
  /** NOTIFICATION_EMAIL_ENABLED. */
  readonly enabled: boolean;
  /** USER_PORTAL_BASE_URL: the Citizen Portal, as the password-reset links use it. */
  readonly portalBaseUrl: string;
  /** MAIL_TEST_INBOX is set, so mail for `.test` addresses has somewhere to go. */
  readonly testInboxConfigured: boolean;
}

interface DueEmail {
  id: string;
  attempts: number;
  type: string;
  title: string;
  body: string;
  application_id: string | null;
  reference_number: string | null;
  kind: string;
  address: string;
  verified: boolean;
  disabled: boolean;
  muted_categories: string[];
  first_name: string | null;
}

const DUE = `
  d.channel = 'email'
  and d.planned_at is not null
  and (d.status = 'queued' or (d.status = 'deferred' and d.deferred_until <= $1))`;

export class EmailDeliveryService {
  constructor(
    private readonly db: SqlClient,
    private readonly mailer: Mailer,
    private readonly options: EmailDeliveryOptions,
    private readonly logger: StructuredLogger,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Why no notice email goes out, or null when they do. Read by the job's detail line. */
  get offReason(): string | null {
    if (!this.options.enabled) return 'switched off (NOTIFICATION_EMAIL_ENABLED)';
    if (!this.mailer.real) return 'no mail provider (MAIL_DRIVER=console)';
    return null;
  }

  /** At most `limit` attempts per run; the job runs every minute, so a burst drains steadily. */
  async sendDue(limit = 50): Promise<EmailRunSummary> {
    const now = this.clock();
    const summary = { sent: 0, retrying: 0, failed: 0, skipped: 0 };

    const off = this.offReason;
    if (off !== null) {
      // Set aside, not left queued: a queue that grows while sending is off
      // is exactly the backlog that switching it on must not send.
      const setAside = await this.db.query(
        `update notification_deliveries
            set status = 'skipped', failure_detail = $2
          where id in (select d.id from notification_deliveries d where ${DUE}
                        order by d.planned_at, d.id limit $3)`,
        [now, `email not sent: ${off}`, limit],
      );
      summary.skipped = setAside.rowCount;
      return summary;
    }

    const due = await this.db.query<DueEmail>(
      `select d.id, d.attempts, n.type, n.title, n.body, n.application_id, a.reference_number,
              acc.kind, acc.email as address,
              (acc.email_verified_at is not null) as verified,
              (acc.disabled_at is not null) as disabled,
              coalesce(p.muted_categories, '{}') as muted_categories,
              ap.first_name
         from notification_deliveries d
         join notifications n on n.id = d.notification_id
         join accounts acc on acc.id = n.account_id
         left join applicants ap on ap.account_id = acc.id
         left join applications a on a.id = n.application_id
         left join notification_preferences p on p.account_id = acc.id
        where ${DUE}
        order by d.planned_at, d.id
        limit $2`,
      [now, limit],
    );

    // The LGU's name and colours, once per run.
    const brand = due.rows.length === 0 ? null : emailBrandOf(await new LguSettingsService(this.db).current(), now);
    for (const row of due.rows) {
      const entry = entryFor(row.type);
      const decision = decideNoticeEmail({
        entry,
        recipient: {
          kind: row.kind, address: row.address, verified: row.verified,
          disabled: row.disabled, mutedCategories: row.muted_categories,
        },
        testInboxConfigured: this.options.testInboxConfigured,
      });

      if (!decision.send) {
        const skipped = await this.db.query(
          `update notification_deliveries set status = 'skipped', failure_detail = $2
            where id = $1 and attempts = $3 and status in ('queued', 'deferred')`,
          [row.id, decision.reason, row.attempts],
        );
        summary.skipped += skipped.rowCount;
        continue;
      }

      const attempts = row.attempts + 1;
      const claimed = await this.db.query(
        `update notification_deliveries set attempts = $3, attempted_at = $2
          where id = $1 and attempts = $4 and status in ('queued', 'deferred')`,
        [row.id, now, attempts, row.attempts],
      );
      // Another replica took it between the read and here.
      if (claimed.rowCount === 0) continue;

      const message = noticeEmail({
        to: row.address,
        title: row.title,
        body: row.body,
        firstName: row.first_name,
        referenceNumber: row.reference_number,
        link: citizenPortalLink(this.options.portalBaseUrl, entry, row.application_id),
        aboutApplication: row.application_id !== null,
      }, brand ?? undefined);

      try {
        await this.mailer.send(message);
      } catch (error: unknown) {
        const failure = describeSendFailure(error);
        const giveUp = failure.permanent || attempts >= MAX_EMAIL_ATTEMPTS;
        if (giveUp) {
          await this.db.query(
            `update notification_deliveries
                set status = 'failed', failure_detail = $2, deferred_until = null
              where id = $1`,
            [row.id, failure.detail],
          );
          summary.failed += 1;
        } else {
          // Backoff by holding the row: a 'deferred' attempt is not due before
          // `deferred_until`, which is what quiet hours already use.
          const retryAt = new Date(now.getTime() + retryDelayMinutes(attempts) * 60_000);
          await this.db.query(
            `update notification_deliveries
                set status = 'deferred', deferred_until = $2, failure_detail = $3
              where id = $1`,
            [row.id, retryAt, failure.detail],
          );
          summary.retrying += 1;
        }
        // Ids, the notice type and the code-only detail. Never the address,
        // and never the error itself: its message quotes the recipient.
        this.logger.warn('notice email not sent', {
          deliveryId: row.id, noticeType: row.type, attempts, failure: failure.detail,
          retrying: !giveUp,
        });
        continue;
      }

      await this.db.query(
        `update notification_deliveries
            set status = 'sent', failure_detail = null, deferred_until = null
          where id = $1`,
        [row.id],
      );
      summary.sent += 1;
    }

    return summary;
  }
}
