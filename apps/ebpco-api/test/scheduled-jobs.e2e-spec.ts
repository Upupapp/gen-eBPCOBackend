import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { StructuredLogger } from '../src/common/logging/logger';
import { DrainState } from '../src/common/lifecycle/shutdown';
import { JobRunner } from '../src/common/scheduling/job-runner';
import { Scheduler } from '../src/common/scheduling/scheduler';
import {
  auditVerificationJob, notificationDispatchJob, operationalPurgeJob, overdueAssessmentJob,
  retentionJob,
} from '../src/common/scheduling/jobs';
import { AuditService } from '../src/modules/compliance/application/audit.service';
import { NotificationService } from '../src/modules/notifications/application/notification.service';
import { DocumentService } from '../src/modules/documents/application/document.service';
import { DataExportService } from '../src/modules/compliance/application/data-export.service';
import { dataExportExpiryJob, dataExportJob } from '../src/common/scheduling/jobs';
import { ObjectStore } from '../src/modules/documents/domain/object-store';
import { StaffNotificationService } from '../src/modules/notifications/application/staff-notification.service';
import { PushDeliveryService } from '../src/modules/notifications/application/push-delivery.service';
import { EmailDeliveryService } from '../src/modules/notifications/application/email-delivery.service';
import { SecretBox } from '../src/modules/identity/domain/secret-box';

/** Push not configured: attempts queue, nothing is sent. */
const noPush = (): PushDeliveryService => new PushDeliveryService({} as SqlClient, new SecretBox('x'.repeat(32)), null);
/** Email switched off (the default): planned emails are set aside, nothing is sent. */
const noEmail = (): EmailDeliveryService => new EmailDeliveryService(
  db, { real: false, send: () => Promise.reject(new Error('should not be called')) },
  { enabled: false, portalBaseUrl: 'https://citizen.example', testInboxConfigured: false },
  new StructuredLogger('error', () => undefined), () => now,
);

/**
 * The four jobs, driven by the scheduler, against a real database.
 *
 * Every one of these was written, tested and never run before this TAB. What is
 * asserted here is that a tick actually does the work and records that it did —
 * which is a different claim from "the function is correct", and the one that
 * was missing.
 */

const MIGRATIONS_DIR = join(__dirname, '../db/migrations');

let db: SqlClient;
/** The sweep tells the office too, since 2026-08-30. */
let staffNotices: StaffNotificationService;
let lines: string[];
let now: Date;

const logger = (): StructuredLogger => new StructuredLogger('info', (line) => lines.push(line));

const ACCOUNT = randomUUID();

beforeEach(async () => {
  db = await PgliteClient.create();
  staffNotices = new StaffNotificationService(db);
  await migrate(db, loadMigrations(MIGRATIONS_DIR));
  lines = [];
  now = new Date('2026-08-20T05:00:00Z');

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`,
    [ACCOUNT],
  );
});

afterEach(async () => {
  await db.close();
});

const runner = (): JobRunner => new JobRunner(db, logger(), 'pod-a', () => now);

const jobRow = async (name: string) => (await db.query<{
  last_outcome: string | null; last_detail: string | null;
}>('select last_outcome, last_detail from scheduled_jobs where name = $1', [name])).rows[0]!;

describe('the operational purge', () => {
  it('removes idempotency keys past their window', async () => {
    // An idempotency key from last year cannot protect against anything, and it
    // can still be disclosed: the stored response body echoes whatever the
    // response carried.
    await db.query(
      `insert into idempotency_keys (key, account_id, operation, request_digest, response_status, response_body, created_at)
       values ($1,$2,'test','digest',200,'{}',$3)`,
      [randomUUID(), ACCOUNT, new Date(now.getTime() - 72 * 3600 * 1000)],
    );

    await runner().runIfDue(operationalPurgeJob(db, () => now));

    const left = await db.query<{ n: string }>('select count(*) as n from idempotency_keys');
    expect(Number(left.rows[0]!.n)).toBe(0);
  });

  it('keeps one still inside its window', async () => {
    // A client may still be retrying. Deleting the key mid-retry turns a safe
    // replay into a second filing.
    await db.query(
      `insert into idempotency_keys (key, account_id, operation, request_digest, response_status, response_body, created_at)
       values ($1,$2,'test','digest',200,'{}',$3)`,
      [randomUUID(), ACCOUNT, new Date(now.getTime() - 3600 * 1000)],
    );

    await runner().runIfDue(operationalPurgeJob(db, () => now));

    const left = await db.query<{ n: string }>('select count(*) as n from idempotency_keys');
    expect(Number(left.rows[0]!.n)).toBe(1);
  });

  it('removes a consumed refresh token, which is a digest of a secret with no purpose', async () => {
    await db.query(
      // `issued_at` is set explicitly rather than defaulted. The column
      // defaults to the real `now()`, and with `expires_at` derived from the
      // PINNED clock the row violates `expires_at > issued_at` as soon as wall
      // time passes the pinned instant — a test that starts failing on a day
      // nobody changed anything.
      `insert into refresh_tokens (id, family_id, account_id, secret_digest, issued_at, expires_at, consumed_at)
       values ($1,$2,$3,'digest',$4,$5,$6)`,
      [randomUUID(), randomUUID(), ACCOUNT, now, new Date(now.getTime() + 86_400_000), now],
    );

    await runner().runIfDue(operationalPurgeJob(db, () => now));

    const left = await db.query<{ n: string }>('select count(*) as n from refresh_tokens');
    expect(Number(left.rows[0]!.n)).toBe(0);
  });

  it('keeps a live session', async () => {
    // Purging one would sign an applicant out mid-application.
    await db.query(
      `insert into refresh_tokens (id, family_id, account_id, secret_digest, issued_at, expires_at)
       values ($1,$2,$3,'digest',$4,$5)`,
      [randomUUID(), randomUUID(), ACCOUNT, now, new Date(now.getTime() + 86_400_000)],
    );

    await runner().runIfDue(operationalPurgeJob(db, () => now));

    const left = await db.query<{ n: string }>('select count(*) as n from refresh_tokens');
    expect(Number(left.rows[0]!.n)).toBe(1);
  });

  it('clears a GCash checkout link once its 30 minutes are over, and keeps the checkout and an open link', async () => {
    // Migration 073: the digest of the link is a secret with nothing left to
    // open after the window; the checkout is a payment record and stays.
    const applicantId = randomUUID();
    const applicationId = randomUUID();
    const orderId = randomUUID();
    await db.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
      [applicantId, ACCOUNT]);
    await db.query(
      `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                 lifecycle_status, submitted_at, created_by)
       values ($1,'E-BPCO-2026-GCASH1',$2,'Fencing Permit','New','Submitted', now(), $3)`,
      [applicationId, applicantId, ACCOUNT]);
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_at, assessed_by)
       values ($1,$2,'OP-GCASH-1',1000,1000,0,0,0,0,2000,'2026.1',$3,$4)`,
      [orderId, applicationId, now, ACCOUNT]);
    const checkout = async (reference: string, status: 'Pending' | 'Failed', minutesAgo: number) => {
      const createdAt = new Date(now.getTime() - minutesAgo * 60_000);
      await db.query(
        `insert into gcash_checkouts (application_id, order_of_payment_id, amount_centavos, reference, token_hash,
                                      status, created_by, created_at, expires_at, completed_at)
         values ($1,$2,2000,$3,$4,$5,$6,$7,$8,$9)`,
        [applicationId, orderId, reference, 'b'.repeat(64), status, ACCOUNT,
         createdAt, new Date(createdAt.getTime() + 30 * 60_000), status === 'Pending' ? null : createdAt]);
    };
    await checkout('GC-TEST-STALEOPEN1', 'Pending', 45);
    await checkout('GC-TEST-STALEFAIL1', 'Failed', 45);
    await checkout('GC-TEST-LIVEOPEN01', 'Pending', 10);

    await runner().runIfDue(operationalPurgeJob(db, () => now));

    const rows = await db.query<{ reference: string; status: string; open: boolean }>(
      `select reference, status, token_hash is not null as open from gcash_checkouts order by reference`);
    expect(rows.rows).toEqual([
      { reference: 'GC-TEST-LIVEOPEN01', status: 'Pending', open: true },
      { reference: 'GC-TEST-STALEFAIL1', status: 'Failed', open: false },
      // Past its window, it is marked Expired, as opening it would have.
      { reference: 'GC-TEST-STALEOPEN1', status: 'Expired', open: false },
    ]);
    expect((await jobRow('operational-data-purge')).last_detail).toContain('GCash checkout links 2');
  });

  it('records counts an operator can read', async () => {
    await runner().runIfDue(operationalPurgeJob(db, () => now));

    expect((await jobRow('operational-data-purge')).last_detail).toContain('idempotency keys 0');
  });
});

describe('audit-chain verification', () => {
  it('passes on an intact chain and says how long it is', async () => {
    const audit = new AuditService(db, () => now);
    await audit.append({
      action: 'application.submitted', subjectType: 'application',
      subjectId: randomUUID(), outcome: 'allowed', actorAccountId: ACCOUNT,
    });

    await runner().runIfDue(auditVerificationJob(audit, logger()));

    const row = await jobRow('audit-chain-verification');
    expect(row.last_outcome).toBe('succeeded');
    expect(row.last_detail).toContain('intact');
  });

  it('FAILS loudly when an entry has been edited', async () => {
    // The whole point of the chain. A tamper-evident log nobody checks is a
    // log, and a check that reported "not intact" as a success would be the
    // same defect as not running it at all.
    const audit = new AuditService(db, () => now);
    await audit.append({
      action: 'application.submitted', subjectType: 'application',
      subjectId: randomUUID(), outcome: 'allowed', actorAccountId: ACCOUNT,
    });
    // The trail is append-only by trigger, so tampering has to go around it —
    // which is exactly the threat model. ADR: someone with database rights can
    // rewrite rows and no in-database scheme stops that; what the chain does is
    // make it detectable.
    await db.query('alter table audit_events disable trigger all');
    await db.query(`update audit_events set action = 'application.approved' where sequence = 1`);
    await db.query('alter table audit_events enable trigger all');

    const outcome = await runner().runIfDue(auditVerificationJob(audit, logger()));

    expect('failed' in outcome && outcome.failed).toBe(true);
    expect((await jobRow('audit-chain-verification')).last_outcome).toBe('failed');
    expect(lines.join('\n')).toContain('AUDIT CHAIN BROKEN');
  });
});

describe('notification dispatch', () => {
  it('queues an attempt and says plainly that nothing was SENT', async () => {
    // The most consequential lie this file could tell. Push, email and SMS all
    // need a provider that has not been chosen; claiming to have dispatched
    // would record an applicant as notified who was never told.
    await db.query(
      `insert into notifications (id, account_id, type, title, body)
       values ($1,$2,'application-submitted','Filed','Reference BP-2026-000041')`,
      [randomUUID(), ACCOUNT],
    );

    await runner().runIfDue(notificationDispatchJob(new NotificationService(db, () => now), noPush(), noEmail()));

    const row = await jobRow('notification-dispatch');
    expect(row.last_outcome).toBe('succeeded');
    expect(row.last_detail).toContain('NOT SENT');
    // Each channel says for itself whether it went out (migration 077).
    expect(row.last_detail).toContain('email NOT SENT — switched off (NOTIFICATION_EMAIL_ENABLED); 1 set aside');
    expect(row.last_detail).toContain('SMS NOT SENT — no provider');

    const queued = await db.query<{ n: string }>('select count(*) as n from notification_deliveries');
    expect(Number(queued.rows[0]!.n)).toBeGreaterThan(0);
  });

  it('does not plan the same notification twice', async () => {
    await db.query(
      `insert into notifications (id, account_id, type, title, body)
       values ($1,$2,'application-submitted','Filed','Reference BP-2026-000041')`,
      [randomUUID(), ACCOUNT],
    );
    const notifications = new NotificationService(db, () => now);

    await runner().runIfDue(notificationDispatchJob(notifications, noPush(), noEmail()));
    const after = await db.query<{ n: string }>('select count(*) as n from notification_deliveries');
    now = new Date(now.getTime() + 120_000);
    await runner().runIfDue(notificationDispatchJob(notifications, noPush(), noEmail()));

    const again = await db.query<{ n: string }>('select count(*) as n from notification_deliveries');
    expect(again.rows[0]!.n).toBe(after.rows[0]!.n);
  });
});

describe('retention with no period configured', () => {
  it('deletes nothing and says why, rather than picking a number', async () => {
    // A retention period invented by this service would be a data-minimisation
    // decision made by the wrong party (M-15).
    const documents = { runRetention: () => Promise.reject(new Error('should not be called')) };

    await runner().runIfDue(retentionJob(documents as unknown as DocumentService, null));

    const row = await jobRow('document-retention');
    expect(row.last_outcome).toBe('succeeded');
    expect(row.last_detail).toContain('M-15');
  });
});

describe('a scheduler tick', () => {
  it('runs every due job and records each one', async () => {
    const audit = new AuditService(db, () => now);
    const scheduler = new Scheduler(
      runner(),
      [
        retentionJob({ runRetention: () => Promise.resolve({ deleted: 0, skippedOpen: 0 }) } as unknown as DocumentService, 3650),
        auditVerificationJob(audit, logger()),
        notificationDispatchJob(new NotificationService(db, () => now), noPush(), noEmail()),
        operationalPurgeJob(db, () => now),
      ],
      logger(),
      new DrainState(),
    );

    await scheduler.tick();

    // Asserted over the jobs this tick actually ran, not over every seeded row.
    // The seeded set grows as jobs are added, and a test that counts rows fails
    // for the wrong reason when it does.
    const ran = ['document-retention', 'audit-chain-verification',
      'notification-dispatch', 'operational-data-purge'];
    const rows = await db.query<{ name: string; last_outcome: string | null }>(
      'select name, last_outcome from scheduled_jobs where name = any($1) order by name',
      [ran],
    );
    expect(rows.rows.map((row) => row.last_outcome)).toEqual(ran.map(() => 'succeeded'));
  });

  it('lets one failing job not stop the others', async () => {
    // A purge that fails must not mean notifications are never planned again.
    const scheduler = new Scheduler(
      runner(),
      [
        retentionJob({ runRetention: () => Promise.reject(new Error('object store down')) } as unknown as DocumentService, 3650),
        operationalPurgeJob(db, () => now),
      ],
      logger(),
      new DrainState(),
    );

    await scheduler.tick();

    expect((await jobRow('document-retention')).last_outcome).toBe('failed');
    expect((await jobRow('operational-data-purge')).last_outcome).toBe('succeeded');
  });
});

const objects = new Map<string, Buffer>();
const store = {
  put: (key: string, bytes: Buffer) => { objects.set(key, bytes); return Promise.resolve(); },
  get: (key: string) => Promise.resolve(objects.get(key) ?? null),
  delete: (key: string) => Promise.resolve(objects.delete(key)),
  signedUrl: (key: string) => Promise.resolve(`https://objects.test/${key}`),
  verifySignedUrl: () => 'ok' as const,
  isPubliclyReadable: () => Promise.resolve(false),
} as unknown as ObjectStore;

describe('every seeded job has something to run it', () => {
  it('matches the jobs the scheduling module registers', async () => {
    // A row in `scheduled_jobs` with no implementation looks enabled, is
    // claimed by nobody, and never runs — and the only symptom is that
    // something quietly stops happening. Seeding and registering are in two
    // different files, so this is the only place they meet.
    const seeded = (await db.query<{ name: string }>('select name from scheduled_jobs order by name'))
      .rows.map((row) => row.name);

    const registered = [
      retentionJob({ runRetention: () => Promise.resolve({ deleted: 0, skippedOpen: 0 }) } as unknown as DocumentService, null),
      auditVerificationJob(new AuditService(db, () => now), logger()),
      notificationDispatchJob(new NotificationService(db, () => now), noPush(), noEmail()),
      operationalPurgeJob(db, () => now),
      dataExportJob(new DataExportService(db, store, () => now), db),
      dataExportExpiryJob(new DataExportService(db, store, () => now)),
      overdueAssessmentJob(db, staffNotices, () => now),
    ].map((job) => job.name).sort();

    expect(registered).toEqual(seeded);
  });
});

describe('data exports', () => {
  beforeEach(async () => {
    objects.clear();
    await db.query(
      `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
      [randomUUID(), ACCOUNT],
    );
  });

  it('produces a queued export and records what it did', async () => {
    const dataExports = new DataExportService(db, store, () => now);
    await dataExports.request(ACCOUNT);

    await runner().runIfDue(dataExportJob(dataExports, db));

    const row = await jobRow('data-export');
    expect(row.last_outcome).toBe('succeeded');
    expect(row.last_detail).toBe('1 produced, 0 failed');
    expect(objects.size).toBe(1);
  });

  it('lets one applicant’s failure not block everyone else’s', async () => {
    // One person's request failing is their problem to be told about — the row
    // records why — and treating it as a job failure would stop every other
    // queued export behind it.
    const failing = {
      ...store,
      put: (key: string) => (key.startsWith('0')
        ? Promise.reject(new Error('object store unreachable'))
        : Promise.resolve()),
    } as unknown as ObjectStore;
    const dataExports = new DataExportService(db, failing, () => now);
    await dataExports.request(ACCOUNT);

    const outcome = await runner().runIfDue(dataExportJob(dataExports, db));

    // The job succeeds whatever happened to the individual request.
    expect('failed' in outcome).toBe(false);
    expect((await jobRow('data-export')).last_outcome).toBe('succeeded');
  });

  it('reports nothing queued rather than looking broken', async () => {
    await runner().runIfDue(dataExportJob(new DataExportService(db, store, () => now), db));

    expect((await jobRow('data-export')).last_detail).toBe('nothing queued');
  });

  it('deletes a produced file once its window closes', async () => {
    // An expiry nothing enforces is a comment.
    const dataExports = new DataExportService(db, store, () => now);
    const { requestId } = await dataExports.request(ACCOUNT);
    await dataExports.produce(requestId);
    expect(objects.size).toBe(1);

    now = new Date(now.getTime() + 72 * 3_600_000);
    await runner().runIfDue(dataExportExpiryJob(new DataExportService(db, store, () => now)));

    expect(objects.size).toBe(0);
    expect((await jobRow('data-export-expiry')).last_detail).toContain('1 export(s) expired');
  });
});

describe('the overdue Order of Payment sweep', () => {
  const overdue = async (dueDaysAgo: number, options: {
    paid?: boolean; superseded?: boolean; withProof?: boolean;
  } = {}): Promise<{ applicationId: string; orderId: string; accountId: string }> => {
    const accountId = randomUUID();
    const applicantId = randomUUID();
    const applicationId = randomUUID();
    const orderId = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'applicant',$2,$2,'scrypt$1$1$1$a$b')`,
      [accountId, `overdue-${accountId.slice(0, 8)}@example.ph`],
    );
    await db.query(
      `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
      [applicantId, accountId],
    );
    await db.query(
      `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                                 lifecycle_status, submitted_at, created_by)
       values ($1,$2,$3,'Fencing Permit','New','Submitted', now(), $4)`,
      [applicationId, `E-BPCO-2026-${randomUUID().slice(0, 6)}`, applicantId, accountId],
    );
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version,
                                      assessed_at, assessed_by, due_date, superseded_at)
       values ($1,$2,$3,1000,1000,0,0,0,0,2000,'2026.1', now(), $4,
               $5::date, $6)`,
      [orderId, applicationId, `OP-${randomUUID().slice(0, 8)}`, accountId,
       // Derived from the PINNED clock, not the database's. Every job here runs
       // against `now`, and a due date computed from `now()` sits eight days in
       // the future relative to it — so the sweep correctly found nothing and
       // the test was measuring its own fixture.
       new Date(now.getTime() - dueDaysAgo * 86_400_000).toISOString().slice(0, 10),
       options.superseded === true ? new Date() : null],
    );
    if (options.paid === true || options.withProof === true) {
      // A separate officer: `verifier_is_not_the_submitter` refuses a payment
      // confirmed by the person who submitted it.
      const officerId = randomUUID();
      await db.query(
        `insert into accounts (id, kind, email, email_normalised, password_hash)
         values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
        [officerId, `cashier-${officerId.slice(0, 8)}@lgu.gov.ph`],
      );
      await db.query(
        `insert into payments (id, order_of_payment_id, application_id, reference_number,
                               amount_centavos, method, status, submitted_by, verified_at,
                               verified_by, official_receipt_number)
         values ($1,$2,$3,'REF-1',2000,'Onsite',$4,$5,$6,$7,$8)`,
        [randomUUID(), orderId, applicationId,
         options.paid === true ? 'Paid' : 'Pending Verification', accountId,
         options.paid === true ? new Date() : null,
         options.paid === true ? officerId : null,
         options.paid === true ? 'OR-1' : null],
      );
    }
    return { applicationId, orderId, accountId };
  };

  const notices = async (applicationId: string): Promise<number> =>
    Number((await db.query<{ n: string }>(
      `select count(*) as n from notifications
        where application_id = $1 and type = 'payment-overdue'`,
      [applicationId],
    )).rows[0]?.n ?? 0);

  /** Walks an application forward the way the database will accept it. */
  const advanceTo = async (applicationId: string, target: string): Promise<void> => {
    const path = ['Received', 'Document Verification', 'Under Evaluation', 'Assessed'];
    for (const status of path) {
      await db.query('update applications set lifecycle_status = $1 where id = $2',
        [status, applicationId]);
      if (status === target) return;
    }
  };

  const staffNoticesFor = async (applicationId: string) =>
    (await db.query<{ routed_to_role: string; title: string; body: string }>(
      `select routed_to_role, title, body from staff_notifications
        where application_id = $1 and type = 'assessment-overdue'`,
      [applicationId],
    )).rows;

  it('tells the office too, not only the applicant', async () => {
    // `assessment-overdue` was seeded as a staff notice type the day the
    // worklist was built and emitted by nothing. So an applicant who simply
    // stopped paying produced a notice to THEM and silence in the office: the
    // application sits at Assessed, which routes to nobody by design because in
    // the ordinary course the applicant is the one acting.
    const { applicationId, orderId } = await overdue(3);
    await advanceTo(applicationId, 'Assessed');
    const assessor = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','assessor-overdue@lgu.gov.ph','assessor-overdue@lgu.gov.ph','scrypt$1$1$1$a$b')`,
      [assessor],
    );
    await db.query("insert into account_roles (account_id, role) values ($1,'assessor')", [assessor]);

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    const staff = await staffNoticesFor(applicationId);
    expect(staff).toHaveLength(1);
    // The assessor, because `Assessed -> Expired` is theirs to make. Routed by
    // the same rule as every other staff notice, so an LGU that moves that
    // transition to another scope moves this notice with it.
    expect(staff[0]!.routed_to_role).toBe('assessor');

    const order = await db.query<{ number: string }>(
      'select number from orders_of_payment where id = $1', [orderId],
    );
    expect(staff[0]!.title).toContain(order.rows[0]!.number);
    // Names the Order, not the applicant: a worklist is read at a counter on a
    // shared screen.
    expect(`${staff[0]!.title} ${staff[0]!.body}`).not.toMatch(/Maria|Santos|@example/);
  });

  it('tells the office once, however often the job runs', async () => {
    const { applicationId } = await overdue(3);
    await advanceTo(applicationId, 'Assessed');
    const assessor = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','assessor-once@lgu.gov.ph','assessor-once@lgu.gov.ph','scrypt$1$1$1$a$b')`,
      [assessor],
    );
    await db.query("insert into account_roles (account_id, role) values ($1,'assessor')", [assessor]);

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));
    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(await staffNoticesFor(applicationId)).toHaveLength(1);
  });

  it('does not expire the application, even though it now tells someone who could', async () => {
    // The sweep says what is true and leaves the decision alone. A notice that
    // instructed an officer to expire would make the cron entry that decision
    // by another route.
    const { applicationId } = await overdue(3);
    await advanceTo(applicationId, 'Assessed');

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    const status = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    );
    expect(status.rows[0]?.lifecycle_status).toBe('Assessed');
  });

  it('notifies the applicant when the due date has passed with nothing settled', async () => {
    const { applicationId } = await overdue(3);

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(await notices(applicationId)).toBe(1);
  });

  it('SENDS IT ONCE, however often the job runs', async () => {
    // A statutory notice repeated every five minutes trains an applicant to
    // ignore it. The check is against the notification rows, because the
    // notification IS the record of having told them.
    const { applicationId } = await overdue(3);

    // The clock has to MOVE between runs. `runIfDue` honours the job's
    // interval, so three calls at one instant are one run and two skips — this
    // test passed with the once-only guard deleted until that was noticed,
    // which is a test asserting something it never exercised.
    for (let i = 0; i < 3; i += 1) {
      await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));
      now = new Date(now.getTime() + 7 * 3_600_000);
    }

    expect(await notices(applicationId)).toBe(1);
  });

  it('says nothing when the fee has been paid, whenever it was paid', async () => {
    const { applicationId } = await overdue(30, { paid: true });

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(await notices(applicationId)).toBe(0);
  });

  it('ignores an Order that has been superseded', async () => {
    // A corrected Order carries its own due date; the one it replaced is not a
    // debt anybody owes.
    const { applicationId } = await overdue(30, { superseded: true });

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(await notices(applicationId)).toBe(0);
  });

  it('says nothing before the due date', async () => {
    const { applicationId } = await overdue(-5);

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(await notices(applicationId)).toBe(0);
  });

  it('marks unverified proof Overdue, because it is not a settled fee', async () => {
    const { orderId } = await overdue(3, { withProof: true });

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    const status = await db.query<{ status: string }>(
      'select status from payments where order_of_payment_id = $1', [orderId],
    );
    expect(status.rows[0]?.status).toBe('Overdue');
  });

  it('LEAVES THE APPLICATION WHERE IT IS', async () => {
    // Assessed -> Expired is a legal transition and this job does not make it.
    // Ending someone's application because a date passed while nobody looked is
    // a decision the LGU takes, not a consequence of a cron entry.
    const { applicationId } = await overdue(3);

    await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    const status = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    );
    expect(status.rows[0]?.lifecycle_status).toBe('Submitted');
  });

  it('reports nothing to do rather than pretending it swept', async () => {
    const result = await runner().runIfDue(overdueAssessmentJob(db, staffNotices, () => now));

    expect(JSON.stringify(result)).toMatch(/nothing overdue|Order/);
  });
});
