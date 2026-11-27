import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { StructuredLogger } from '../src/common/logging/logger';
import { JobRunner } from '../src/common/scheduling/job-runner';
import { notificationDispatchJob } from '../src/common/scheduling/jobs';
import { NotificationService } from '../src/modules/notifications/application/notification.service';
import { PushDeliveryService } from '../src/modules/notifications/application/push-delivery.service';
import { EmailDeliveryService } from '../src/modules/notifications/application/email-delivery.service';
import { SecretBox } from '../src/modules/identity/domain/secret-box';
import { Mailer, OutboundEmail } from '../src/modules/identity/infrastructure/mailer';
import { TestInboxMailer } from '../src/modules/identity/infrastructure/test-inbox-mailer';
import { seedLguSettings } from './support/lgu-settings';

/**
 * Citizen notices by email, end to end through the dispatch job: a notice is
 * planned and emailed on the same tick, over the mailer the account emails use
 * -- including its MAIL_TEST_INBOX redirect, which is how the owner's `.test`
 * citizens receive theirs -- and the job's detail line says what went out.
 */

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');
const PORTAL = 'https://citizen.castilla-ebpco.online';
const TEST_INBOX = 'qa-inbox@example.org';

let db: SqlClient;
let now: Date;
let lines: string[];

/** The SMTP mailer's place: delivers, records what it was given. */
class RecordingSmtp implements Mailer {
  readonly real = true;
  readonly sent: OutboundEmail[] = [];
  send(message: OutboundEmail): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }
}

const noPush = (): PushDeliveryService => new PushDeliveryService(db, new SecretBox('x'.repeat(32)), null);

async function citizenWithApplication(address: string, reference: string): Promise<{ account: string; application: string }> {
  const account = randomUUID();
  const applicant = randomUUID();
  const application = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, email_verified_at)
     values ($1,'applicant',$2,$2,'scrypt$1$1$1$a$b', now())`,
    [account, address],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Juan','Dela Cruz')`,
    [applicant, account],
  );
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,$2,$3,'Fencing Permit','New','Submitted',now(),$4)`,
    [application, reference, applicant, account],
  );
  return { account, application };
}

async function notice(account: string, application: string, type: string, title: string, body: string): Promise<void> {
  await db.query(
    `insert into notifications (account_id, type, application_id, title, body, deep_link)
     values ($1,$2,$3,$4,$5,$6)`,
    [account, type, application, title, body, `/applications/${application}`],
  );
}

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  lines = [];
  // 10:00 in Manila.
  now = new Date('2026-11-18T02:00:00Z');
});

afterEach(async () => {
  await db.close();
});

describe('notice emails through the dispatch job', () => {
  it('plans and emails on one tick, only must-act notices, a test citizen\'s to the test inbox, and says so', async () => {
    const real = await citizenWithApplication('juan@example.ph', 'BP-2026-000101');
    const tester = await citizenWithApplication('res-911@castilla.test', 'BP-2026-000102');
    await notice(real.account, real.application, 'ready-for-release', 'Permit ready to claim',
      'Open the application to see where to claim it, when, and what to bring.');
    await notice(tester.account, tester.application, 'order-of-payment-issued', 'Order of Payment ready',
      'Fees have been assessed. Open the application to see the breakdown and how to pay.');
    // Bell and push only (owner, 19 Nov 2026): planned, never emailed.
    await notice(real.account, real.application, 'approved', 'Application approved',
      'Your application has been approved. Your permit is being generated.');

    const smtp = new RecordingSmtp();
    const logger = new StructuredLogger('info', (line) => lines.push(line));
    const email = new EmailDeliveryService(
      db, new TestInboxMailer(smtp, TEST_INBOX),
      { enabled: true, portalBaseUrl: PORTAL, testInboxConfigured: true }, logger, () => now,
    );
    const runner = new JobRunner(db, logger, 'pod-a', () => now);

    await runner.runIfDue(notificationDispatchJob(new NotificationService(db, () => now), noPush(), email));

    const job = await db.query<{ last_outcome: string; last_detail: string }>(
      "select last_outcome, last_detail from scheduled_jobs where name = 'notification-dispatch'",
    );
    expect(job.rows[0]).toMatchObject({ last_outcome: 'succeeded' });
    expect(job.rows[0]!.last_detail).toContain('email sent 2, failed 0, retrying 0, skipped 1');
    expect(job.rows[0]!.last_detail).toContain('SMS NOT SENT — no provider');

    // The real citizen's goes to them, untouched.
    const toReal = smtp.sent.find((message) => message.to === 'juan@example.ph')!;
    expect(toReal.subject).toBe('Permit ready to claim');
    expect(toReal.text).toContain('Application BP-2026-000101');
    expect(toReal.text).toContain(`${PORTAL}/applications/${real.application}`);

    // The test citizen's goes to the test inbox, saying who it was for.
    const toInbox = smtp.sent.find((message) => message.to === TEST_INBOX)!;
    expect(toInbox.subject).toBe('[for res-911@castilla.test] Order of Payment ready');
    expect(toInbox.text).toContain(`${PORTAL}/payments/${tester.application}`);
    expect(smtp.sent).toHaveLength(2);

    const statuses = await db.query<{ type: string; status: string; failure_detail: string | null }>(
      `select n.type, d.status, d.failure_detail from notification_deliveries d
         join notifications n on n.id = d.notification_id
        where d.channel = 'email' order by n.type`,
    );
    expect(statuses.rows.map((row) => [row.type, row.status, row.failure_detail])).toEqual([
      ['approved', 'skipped', 'not an emailed notice type (bell and push only)'],
      ['order-of-payment-issued', 'sent', null],
      ['ready-for-release', 'sent', null],
    ]);
    // Nothing about either citizen reached a log line.
    expect(lines.join('\n')).not.toMatch(/juan|castilla\.test|example\.ph/i);

    // The next tick sends nothing again.
    now = new Date(now.getTime() + 120_000);
    await runner.runIfDue(notificationDispatchJob(new NotificationService(db, () => now), noPush(), email));
    expect(smtp.sent).toHaveLength(2);
  });
});
