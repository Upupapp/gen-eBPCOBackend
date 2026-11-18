import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../../../persistence/pglite-client';
import { SqlClient } from '../../../persistence/sql-client';
import { loadMigrations, migrate } from '../../../persistence/migrator';
import { StructuredLogger } from '../../../common/logging/logger';
import { Mailer, OutboundEmail } from '../../identity/infrastructure/mailer';
import { MAX_EMAIL_ATTEMPTS } from '../domain/notice-email';
import { EmailDeliveryOptions, EmailDeliveryService } from './email-delivery.service';
import { NotificationService } from './notification.service';

/**
 * Citizen notice emails, against a real database with a stand-in mail server.
 *
 * What matters here: only a verified address gets one; a switched-off category
 * is respected (statutory notices excepted); the link is the Citizen Portal's;
 * a failure backs off and gives up; nothing personal reaches a log line or a
 * failure detail; and nothing planned before migration 077 is ever sent.
 */

const MIGRATIONS_DIR = join(__dirname, '../../../../db/migrations');
const PORTAL = 'https://citizen.castilla-ebpco.online';
const ADDRESS = 'maria.santos@example.ph';
const ACCOUNT = randomUUID();
const APPLICATION = randomUUID();
const ENABLED: EmailDeliveryOptions = { enabled: true, portalBaseUrl: PORTAL, testInboxConfigured: false };

let db: SqlClient;
let now: Date;
let lines: string[];

class FakeMailer implements Mailer {
  readonly real = true;
  readonly sent: OutboundEmail[] = [];
  tries = 0;
  constructor(private readonly failWith: () => Error | null = () => null) {}
  send(message: OutboundEmail): Promise<void> {
    this.tries += 1;
    const failure = this.failWith();
    if (failure !== null) return Promise.reject(failure);
    this.sent.push(message);
    return Promise.resolve();
  }
}

/** What nodemailer throws for a refused recipient: the message quotes the address. */
const smtpError = (code: string, responseCode?: number): Error => Object.assign(
  new Error(`${responseCode ?? ''} 5.1.1 <${ADDRESS}>: Recipient address rejected (Maria Santos)`),
  { code, ...(responseCode === undefined ? {} : { responseCode }), response: `<${ADDRESS}>` },
);

const service = (mailer: Mailer, options: EmailDeliveryOptions = ENABLED): EmailDeliveryService =>
  new EmailDeliveryService(db, mailer, options, new StructuredLogger('info', (line) => lines.push(line)), () => now);

async function notify(type = 'ready-for-release', applicationId: string | null = APPLICATION): Promise<void> {
  await db.query(
    `insert into notifications (id, account_id, type, title, body, application_id)
     select $1::uuid, $2::uuid, type, 'Title of ' || type, 'Body of ' || type, $3::uuid
       from notification_types where type = $4`,
    [randomUUID(), ACCOUNT, applicationId, type],
  );
  await new NotificationService(db, () => now).planPending();
}

const emailRows = async () => (await db.query<{
  status: string; attempts: number; failure_detail: string | null; deferred_until: Date | null;
  planned_at: Date | null;
}>(
  `select d.status, d.attempts, d.failure_detail, d.deferred_until, d.planned_at
     from notification_deliveries d join notifications n on n.id = d.notification_id
    where d.channel = 'email' order by d.planned_at, n.created_at, d.id`,
)).rows;

const emailRow = async () => (await emailRows())[0]!;

async function seedCitizen(): Promise<void> {
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, email_verified_at)
     values ($1,'applicant',$2,$2,'scrypt$1$1$1$a$b', now())`,
    [ACCOUNT, ADDRESS],
  );
  const applicant = randomUUID();
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicant, ACCOUNT],
  );
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,'BP-2026-000041',$2,'Fencing Permit','New','Submitted',now(),$3)`,
    [APPLICATION, applicant, ACCOUNT],
  );
}

beforeEach(async () => {
  db = await PgliteClient.create();
  lines = [];
  // 10:00 in Manila.
  now = new Date('2026-11-18T02:00:00Z');
});

afterEach(async () => {
  await db.close();
});

describe('sending a notice email', () => {
  beforeEach(async () => {
    await migrate(db, loadMigrations(MIGRATIONS_DIR));
    await seedCitizen();
  });

  it('emails a verified citizen once, with the title, the text and a Citizen Portal link', async () => {
    await notify('order-of-payment-issued');
    const mailer = new FakeMailer();

    expect(await service(mailer).sendDue()).toEqual({ sent: 1, retrying: 0, failed: 0, skipped: 0 });

    const [email] = mailer.sent;
    expect(email!.to).toBe(ADDRESS);
    expect(email!.subject).toBe('Title of order-of-payment-issued');
    expect(email!.text).toContain('Hi Maria,');
    expect(email!.text).toContain('Body of order-of-payment-issued');
    expect(email!.text).toContain('Application BP-2026-000041');
    expect(email!.text).toContain(`${PORTAL}/payments/${APPLICATION}`);
    expect(await emailRow()).toMatchObject({ status: 'sent', attempts: 1, failure_detail: null });

    // Sent once: a second run finds nothing due.
    await service(mailer).sendDue();
    expect(mailer.sent).toHaveLength(1);
  });

  it('links a notice to its application, and one with no application to the dashboard', async () => {
    await notify('rejected');
    await notify('ready-for-release', null);
    const mailer = new FakeMailer();

    await service(mailer).sendDue();

    expect(mailer.sent.map((email) => email.text.split('\n').find((line) => line.startsWith(PORTAL))))
      .toEqual([`${PORTAL}/applications/${APPLICATION}`, `${PORTAL}/dashboard`]);
  });

  it('never emails an address the citizen has not verified', async () => {
    await db.query('update accounts set email_verified_at = null where id = $1', [ACCOUNT]);
    await notify('order-of-payment-issued');
    const mailer = new FakeMailer();

    expect(await service(mailer).sendDue()).toMatchObject({ sent: 0, skipped: 1 });
    expect(mailer.tries).toBe(0);
    expect(await emailRow()).toMatchObject({
      status: 'skipped', attempts: 0, failure_detail: 'email address not verified',
    });
  });

  it('emails only the six must-act types; every other notice is bell and push only', async () => {
    await notify('received-by-obo');
    await notify('approved');
    await notify('order-of-payment-issued');
    const mailer = new FakeMailer();

    expect(await service(mailer).sendDue()).toMatchObject({ sent: 1, skipped: 2 });
    expect(mailer.sent.map((email) => email.subject)).toEqual(['Title of order-of-payment-issued']);
    expect((await emailRows()).map((row) => [row.status, row.attempts, row.failure_detail])).toEqual([
      ['skipped', 0, 'not an emailed notice type (bell and push only)'],
      ['skipped', 0, 'not an emailed notice type (bell and push only)'],
      ['sent', 1, null],
    ]);
  });

  it('emails a must-act notice even when the citizen switched its category off', async () => {
    await new NotificationService(db, () => now).replacePreferences(ACCOUNT, {
      mutedCategories: ['applicationUpdates', 'payments', 'permitStatus', 'documentReminders', 'appointments', 'account'],
      quietHours: { enabled: true, start: '21:00', end: '07:00' },
    });
    for (const type of ['order-of-payment-issued', 'revision-required', 'payment-reversed', 'payment-refunded',
      'rejected', 'ready-for-release']) await notify(type);
    const mailer = new FakeMailer();

    expect(await service(mailer).sendDue()).toMatchObject({ sent: 6, skipped: 0 });
    expect((await emailRows()).every((row) => row.status === 'sent')).toBe(true);
  });

  it('never emails a disabled account', async () => {
    await db.query('update accounts set disabled_at = now() where id = $1', [ACCOUNT]);
    await notify();
    const mailer = new FakeMailer();

    await service(mailer).sendDue();
    expect(mailer.tries).toBe(0);
    expect(await emailRow()).toMatchObject({ status: 'skipped', failure_detail: 'account is disabled' });
  });

  it('backs off after a failure, retries when the wait is over, then gives up at the limit', async () => {
    await notify();
    const mailer = new FakeMailer(() => smtpError('ECONNECTION'));

    expect(await service(mailer).sendDue()).toMatchObject({ retrying: 1 });
    const first = await emailRow();
    expect(first).toMatchObject({ status: 'deferred', attempts: 1, failure_detail: 'send failed (ECONNECTION)' });
    expect(first.deferred_until!.getTime() - now.getTime()).toBe(5 * 60_000);

    // Not before the wait is over.
    now = new Date(now.getTime() + 4 * 60_000);
    await service(mailer).sendDue();
    expect(mailer.tries).toBe(1);

    // Then each wait is longer than the last, until the limit.
    const waits: number[] = [];
    for (let attempt = 2; attempt <= MAX_EMAIL_ATTEMPTS; attempt += 1) {
      now = (await emailRow()).deferred_until!;
      await service(mailer).sendDue();
      const row = await emailRow();
      if (row.deferred_until !== null) waits.push((row.deferred_until.getTime() - now.getTime()) / 60_000);
    }
    expect(waits).toEqual([30, 120, 360]);
    expect(mailer.tries).toBe(MAX_EMAIL_ATTEMPTS);
    expect(await emailRow()).toMatchObject({
      status: 'failed', attempts: MAX_EMAIL_ATTEMPTS, failure_detail: 'send failed (ECONNECTION)', deferred_until: null,
    });

    // Failed is final.
    now = new Date(now.getTime() + 24 * 60 * 60_000);
    await service(mailer).sendDue();
    expect(mailer.tries).toBe(MAX_EMAIL_ATTEMPTS);
  });

  it('gives up at once on a permanent rejection', async () => {
    await notify();
    const mailer = new FakeMailer(() => smtpError('EENVELOPE', 550));

    expect(await service(mailer).sendDue()).toMatchObject({ failed: 1 });
    expect(await emailRow()).toMatchObject({
      status: 'failed', attempts: 1, failure_detail: 'rejected by the mail server (SMTP 550, EENVELOPE)',
    });
  });

  it('writes nothing personal to the log or the failure detail', async () => {
    await notify();
    await service(new FakeMailer(() => smtpError('EENVELOPE', 550))).sendDue();

    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(logged).toMatchObject({ level: 'warn', message: 'notice email not sent', noticeType: 'ready-for-release' });
    for (const text of [lines.join('\n'), (await emailRow()).failure_detail ?? '']) {
      expect(text).not.toContain(ADDRESS);
      expect(text).not.toMatch(/maria|santos|example\.ph|BP-2026/i);
    }
  });

  it('sends at most the batch size per run', async () => {
    for (let i = 0; i < 3; i += 1) await notify();
    const mailer = new FakeMailer();

    expect(await service(mailer).sendDue(2)).toMatchObject({ sent: 2 });
    expect(await service(mailer).sendDue(2)).toMatchObject({ sent: 1 });
    expect(mailer.sent).toHaveLength(3);
  });
});

describe('while email sending is off', () => {
  beforeEach(async () => {
    await migrate(db, loadMigrations(MIGRATIONS_DIR));
    await seedCitizen();
  });

  it('sends nothing, sets the planned emails aside, and switching on later sends none of them', async () => {
    await notify();
    const mailer = new FakeMailer();
    const off = service(mailer, { ...ENABLED, enabled: false });

    expect(off.offReason).toBe('switched off (NOTIFICATION_EMAIL_ENABLED)');
    expect(await off.sendDue()).toEqual({ sent: 0, retrying: 0, failed: 0, skipped: 1 });
    expect(await emailRow()).toMatchObject({
      status: 'skipped', attempts: 0, failure_detail: 'email not sent: switched off (NOTIFICATION_EMAIL_ENABLED)',
    });

    // Switched on: only what is planned from now on goes out.
    await service(mailer).sendDue();
    expect(mailer.tries).toBe(0);
    await notify('rejected');
    await service(mailer).sendDue();
    expect(mailer.sent.map((email) => email.subject)).toEqual(['Title of rejected']);
  });

  it('treats the console mailer as no provider', async () => {
    await notify();
    const consoleMailer = { real: false, send: jest.fn(() => Promise.resolve()) };

    const summary = await service(consoleMailer).sendDue();

    expect(summary.skipped).toBe(1);
    expect(consoleMailer.send).not.toHaveBeenCalled();
    expect((await emailRow()).failure_detail).toBe('email not sent: no mail provider (MAIL_DRIVER=console)');
  });
});

describe('the backlog from before email sending (migration 077)', () => {
  it('sets aside every email still queued, keeps every row, and never sends one', async () => {
    const all = loadMigrations(MIGRATIONS_DIR);
    await migrate(db, all.filter((m) => m.version < 77));
    await seedCitizen();
    // Planned the old way: push, email and SMS attempts all queued, nothing sent.
    await notify('order-of-payment-issued');
    await notify('received-by-obo');
    await db.query(
      `update notification_deliveries set status = 'sent', attempts = 1
        where channel = 'email' and notification_id = (
          select id from notifications where type = 'received-by-obo')`,
    );
    const before = await db.query<{ n: number }>('select count(*)::int as n from notification_deliveries');

    await migrate(db, all);

    expect((await db.query<{ n: number }>('select count(*)::int as n from notification_deliveries')).rows[0]!.n)
      .toBe(before.rows[0]!.n);
    const rows = await db.query<{ type: string; channel: string; status: string; failure_detail: string | null; planned_at: Date | null }>(
      `select n.type, d.channel, d.status, d.failure_detail, d.planned_at
         from notification_deliveries d join notifications n on n.id = d.notification_id
        order by n.type, d.channel`,
    );
    expect(rows.rows.map((r) => [r.type, r.channel, r.status, r.failure_detail])).toEqual([
      ['order-of-payment-issued', 'email', 'skipped', 'queued before email sending started'],
      ['order-of-payment-issued', 'sms', 'queued', null],
      ['received-by-obo', 'email', 'sent', null],
    ]);
    expect(rows.rows.every((r) => r.planned_at === null)).toBe(true);

    // Even put back to queued by hand, a row from before is never picked up.
    await db.query("update notification_deliveries set status = 'queued' where channel = 'email'");
    const mailer = new FakeMailer();
    expect(await service(mailer).sendDue()).toEqual({ sent: 0, retrying: 0, failed: 0, skipped: 0 });
    expect(mailer.tries).toBe(0);

    // A notice planned after the migration is.
    await notify('rejected');
    await service(mailer).sendDue();
    expect(mailer.sent.map((email) => email.subject)).toEqual(['Title of rejected']);
  });

  it('refuses a status outside the list', async () => {
    await migrate(db, loadMigrations(MIGRATIONS_DIR));
    await seedCitizen();
    await notify();
    await expect(db.query("update notification_deliveries set status = 'mystery'")).rejects.toThrow();
  });
});
