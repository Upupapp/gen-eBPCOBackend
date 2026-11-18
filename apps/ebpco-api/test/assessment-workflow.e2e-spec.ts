import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createApp } from '../src/bootstrap';
import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { loadConfig } from '../src/config/app-config';
import { StructuredLogger } from '../src/common/logging/logger';
import { TokenService } from '../src/modules/identity/application/token.service';
import { StaffRole, scopesFor } from '../src/modules/identity/domain/account';

/**
 * TAB 05 — preparing an assessment, and having a second officer approve it.
 *
 * Issuing an Order of Payment used to be one act by one officer: read the
 * schedule, compute six figures, write a bill an applicant must pay. The
 * assertions that carry weight here are the ones about the SECOND signature.
 */

jest.setTimeout(30_000);

const ENV: NodeJS.ProcessEnv = {
  EBPCO_ENVIRONMENT: 'staging',
  DATABASE_URL: 'postgres://ebpco@db.internal:5432/ebpco',
  OBJECT_STORE_ENDPOINT: 'https://objects.internal',
  OBJECT_STORE_BUCKET: 'ebpco-documents',
  MALWARE_SCANNER_URL: 'http://scanner.internal:3310',
  JWT_SIGNING_KEY: 'a-test-signing-key-of-at-least-32-chars',
  PASSWORD_PEPPER: 'a-test-pepper-of-at-least-32-characters',
  TOTP_ENCRYPTION_KEY: 'a-test-totp-key-of-at-least-32-characters',
  PUSH_TOKEN_ENCRYPTION_KEY: 'a-test-push-key-of-at-least-32-characters',
  RATE_LIMIT_MAX: '10000',
};

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
let preparer: { id: string; token: string };
let reviewer: { id: string; token: string };
let applicationId: string;
const logLines: string[] = [];

async function staff(
  role: StaffRole, teamRole: 'lead' | 'member' = 'member',
): Promise<{ id: string; token: string }> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  // The access row migration 032 gives every real officer. Without it the step
  // guard (2026-09-29) reads the officer as view-only, holding no work.
  await db.query(
    "insert into staff_access (account_id, level, assigned_by, team_role) values ($1,'view-edit',$1,$2)",
    [id, teamRole],
  );
  // Every permit type, as a real officer's assignment gives them: the
  // permit-type allow-list fails CLOSED, and opening an application by id
  // (which the Order of Payment route does) applies it too.
  await db.query(
    `insert into staff_permit_access (account_id, permit_type, granted_by)
     select $1, permit_type, $1 from permit_types`, [id]);
  const issued = await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff',
    scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  });
  return { id, token: issued.token };
}

const send = (
  method: 'GET' | 'POST' | 'PUT', url: string, token: string, payload?: Record<string, unknown>,
) => app.inject({
  method, url,
  headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
  ...(payload === undefined ? {} : { payload }),
});

const draft = () => send('POST', `/staff/applications/${applicationId}/assessments`, preparer.token, {});

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', (l) => logLines.push(l)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);

  preparer = await staff('assessor');
  // The Assessment team's LEAD. Drafting takes the application for the
  // preparer (the team/step rule of 2026-09-29, which assessment acts follow
  // since 18 Nov 2026), so the second signature is the lead's: another plain
  // member is refused as "assigned to someone else".
  reviewer = await staff('assessor', 'lead');

  const account = randomUUID();
  const applicant = randomUUID();
  applicationId = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`,
    [account],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [applicant, account],
  );
  await db.query(
    `insert into applications (id, reference_number, applicant_id, permit_type, application_action,
                               lifecycle_status, submitted_at, created_by)
     values ($1,'E-BPCO-2026-000501',$2,'Fencing Permit','New','Submitted', now(), $3)`,
    [applicationId, applicant, account],
  );
  // Walked to where an assessor can see it. Scope visibility narrows the queue
  // by status, so an application still at Submitted is invisible to the officer
  // whose job starts after evaluation — and the order-of-payment route reads it
  // through that same filter, answering "no such application" rather than
  // leaking that one exists.
  for (const status of ['Received', 'Document Verification', 'Under Evaluation']) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
  }
  // AssessmentService.issue() now refuses to issue an Order of Payment
  // before every evaluation stage has passed — this file's own concern is
  // the SECOND signature on the fee figures, a different question, so the
  // five stages are seeded directly rather than exercised through their own
  // real endpoint (which is what evaluation.spec.ts/staff-actions already do).
  for (const stage of ['Initial', 'Zoning', 'Fire Safety', 'OBO', 'Final Approval']) {
    await db.query(
      `insert into evaluations (application_id, stage, result, evaluator_id, evaluated_at)
       values ($1,$2,'Passed',$3,now())`,
      [applicationId, stage, reviewer.id],
    );
  }

  // Migration 044 already seeds this same '2026.1' schedule (including
  // Fencing Permit's filing/processing/structural entries) on every fresh
  // database, so these inserts are made idempotent rather than colliding.
  await db.query(
    `insert into fee_schedules (version, effective_from, published_by)
     values ('2026.1','2026-01-01','City Ordinance 2026-004')
     on conflict (version) do nothing`,
  );
  for (const [line, amount] of [['filing', 50_000], ['processing', 120_000], ['structural', 512_000]] as const) {
    await db.query(
      `insert into fee_schedule_entries (version, permit_type, line, amount_centavos, basis)
       values ('2026.1','Fencing Permit',$1,$2,'City Ordinance 2026-004 s.3')
       on conflict (version, permit_type, line) do nothing`,
      [line, amount],
    );
  }
});

afterEach(async () => {
  const failures = logLines.filter((line) => line.includes('"status":500'));
  logLines.length = 0;
  await app.close();
  await db.close();
  if (failures.length > 0) throw new Error(failures.join('\n').replace(/\\n\s+at [^"]*/g, '').slice(0, 800));
});

describe('opening a draft', () => {
  it('pre-fills the six lines from the schedule in force', async () => {
    const response = await draft();

    expect(response.statusCode).toBe(201);
    const body = response.json<{
      status: string; feeScheduleVersion: string; totalCentavos: number;
      lines: { line: string; computedCentavos: number; amountCentavos: number }[];
    }>();
    expect(body.status).toBe('Draft');
    expect(body.feeScheduleVersion).toBe('2026.1');
    // All six, in the canonical order an applicant reads them, never five.
    expect(body.lines.map((l) => l.line)).toEqual([
      'filing', 'processing', 'architectural', 'structural', 'electrical', 'others',
    ]);
    expect(body.totalCentavos).toBe(682_000);
    // What the schedule said sits beside what the officer set, and they start equal.
    expect(body.lines.every((l) => l.computedCentavos === l.amountCentavos)).toBe(true);
  });

  it('refuses a second open draft for the same application', async () => {
    // Two officers drafting different figures for one permit is how an
    // applicant is handed two bills.
    await draft();

    const second = await draft();

    expect(second.statusCode).toBe(422);
    expect(second.json<{ detail: string }>().detail).toMatch(/already Draft/i);
  });

  it('refuses when no fee schedule is in force', async () => {
    await db.query('delete from fee_schedule_entries');
    await db.query('delete from fee_schedules');

    const response = await draft();

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/schedule/i);
  });
});

describe('finding the open assessment by application, not by its own id', () => {
  // The whole point of the second signature is that the officer approving
  // never opened the draft themselves — so they cannot already hold its id.
  const openRoute = () =>
    send('GET', `/staff/applications/${applicationId}/assessments/open`, reviewer.token);

  it('answers null before anything has been drafted', async () => {
    const response = await openRoute();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toBeNull();
  });

  it('finds a Draft for an officer who never opened it', async () => {
    await draft();

    const response = await openRoute();

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; applicationId: string }>()).toMatchObject({
      status: 'Draft', applicationId,
    });
  });

  it('still finds it once Submitted', async () => {
    const opened = await draft();
    const id = opened.json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);

    const response = await openRoute();

    expect(response.json<{ status: string }>().status).toBe('Submitted');
  });

  it('answers null again once Issued, the same as before anything was drafted', async () => {
    const opened = await draft();
    const id = opened.json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    await send('POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {});

    const response = await openRoute();

    expect(response.json()).toBeNull();
  });
});

describe('adjusting the lines', () => {
  const open = async (): Promise<string> => (await draft()).json<{ id: string }>().id;

  it('records an override as an override, not just as the new figure', async () => {
    // "The officer charged less than the ordinance prescribes" is a question an
    // auditor will ask, and it cannot be answered from the final figure.
    const id = await open();

    const response = await send('PUT', `/staff/assessments/${id}/lines/structural`, preparer.token, {
      amountCentavos: 256_000, basis: 'Reduced under City Ordinance 2026-004 s.7(b).',
    });

    expect(response.statusCode).toBe(200);
    const line = response.json<{ lines: { line: string; computedCentavos: number; amountCentavos: number }[] }>()
      .lines.find((l) => l.line === 'structural');
    expect(line).toMatchObject({ computedCentavos: 512_000, amountCentavos: 256_000 });

    const audit = await db.query<{ after_state: { overridesSchedule: boolean } }>(
      `select after_state from audit_events where action = 'assessment.line-changed'
        order by sequence desc limit 1`,
    );
    expect(audit.rows[0]?.after_state.overridesSchedule).toBe(true);
  });

  it('excludes a line and takes it out of the total', async () => {
    const id = await open();

    const response = await send('PUT', `/staff/assessments/${id}/lines/processing`, preparer.token, {
      included: false,
    });

    expect(response.json<{ totalCentavos: number }>().totalCentavos).toBe(562_000);
  });

  it('REFUSES a charge that names no authority', async () => {
    // RA 11032's transparency requirement is not satisfied by a total. This is
    // the rule the issue path already enforced, moved to where the officer can
    // still do something about it.
    const id = await open();

    const response = await send('PUT', `/staff/assessments/${id}/lines/others`, preparer.token, {
      amountCentavos: 90_000,
    });

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/ordinance or issuance/i);
  });

  it('refuses a fee line that does not exist', async () => {
    const id = await open();

    const response = await send('PUT', `/staff/assessments/${id}/lines/bribes`, preparer.token, {
      amountCentavos: 1,
    });

    expect(response.statusCode).toBe(404);
  });

  it('refuses an edit once it has been submitted', async () => {
    const id = await open();
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);

    const response = await send('PUT', `/staff/assessments/${id}/lines/filing`, preparer.token, {
      amountCentavos: 1,
    });

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/only a draft/i);
  });
});

describe('the second signature', () => {
  const submitted = async (): Promise<string> => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    return id;
  };

  it('REFUSES THE OFFICER WHO PREPARED IT', async () => {
    // The point of the whole workflow.
    const id = await submitted();

    const response = await send('POST', `/staff/assessments/${id}/approve`, preparer.token);

    expect(response.statusCode).toBe(403);
    expect(response.json<{ detail: string }>().detail).toMatch(/prepared or submitted/i);
    const row = await db.query<{ status: string }>('select status from assessments where id = $1', [id]);
    expect(row.rows[0]?.status).toBe('Submitted');
  });

  it('allows a different officer, which proves the refusal is about the person', async () => {
    const id = await submitted();

    const response = await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; approvedBy: string }>()).toMatchObject({
      status: 'Approved', approvedBy: reviewer.id,
    });
  });

  it('is refused by the database too, not only by the service', async () => {
    // A bug that has to defeat a trigger is much harder to write than one
    // that has to defeat an `if`. Migration 042 replaced the plain
    // `approver_is_not_the_assessor` CHECK constraint with a trigger (so
    // Super Admin's self-approval exception can look the approver's role up)
    // and, with it, this message — the trigger and function names still say
    // `approver_is_not_the_assessor`, but the raised text no longer does.
    const id = await submitted();

    await expect(db.query(
      'update assessments set approved_by = $1, approved_at = now() where id = $2',
      [preparer.id, id],
    )).rejects.toThrow(/is not Super Admin, so it may not approve it/);
  });

  it('refuses to approve something that was never submitted', async () => {
    const id = (await draft()).json<{ id: string }>().id;

    const response = await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/only a submitted/i);
  });

  it('refuses to submit an assessment that charges nothing', async () => {
    const id = (await draft()).json<{ id: string }>().id;
    for (const line of ['filing', 'processing', 'structural']) {
      await send('PUT', `/staff/assessments/${id}/lines/${line}`, preparer.token, { included: false });
    }

    const response = await send('POST', `/staff/assessments/${id}/submit`, preparer.token);

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/nothing to approve/i);
  });
});

describe('issuing the Order of Payment', () => {
  it('REFUSES to issue without an approved assessment', async () => {
    // The acceptance criterion, and the reason the workflow exists.
    const response = await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    );

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/no approved assessment/i);
  });

  it('issues from the approved figures, not from a fresh read of the schedule', async () => {
    // Re-computing here would let the Order differ from what a second officer
    // actually approved — which is the only figure anyone agreed to.
    const id = (await draft()).json<{ id: string }>().id;
    await send('PUT', `/staff/assessments/${id}/lines/structural`, preparer.token, {
      amountCentavos: 256_000, basis: 'Reduced under City Ordinance 2026-004 s.7(b).',
    });
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);

    const response = await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    );

    expect(response.statusCode).toBe(201);
    const order = await db.query<{ structural_centavos: string; total_centavos: string; assessment_id: string }>(
      'select structural_centavos, total_centavos, assessment_id from orders_of_payment where application_id = $1',
      [applicationId],
    );
    expect(Number(order.rows[0]?.structural_centavos)).toBe(256_000);
    expect(Number(order.rows[0]?.total_centavos)).toBe(426_000);
    // And it names the assessment it came from, so the approval is traceable
    // from the instrument the applicant holds.
    expect(order.rows[0]?.assessment_id).toBe(id);
  });

  it('carries an excluded line onto the Order as an explicit zero', async () => {
    // Never a missing line: an applicant sees that processing fees were
    // considered and were nil, rather than wondering whether they were forgotten.
    const id = (await draft()).json<{ id: string }>().id;
    await send('PUT', `/staff/assessments/${id}/lines/processing`, preparer.token, { included: false });
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    await send('POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {});

    const order = await db.query<{ processing_centavos: string }>(
      'select processing_centavos from orders_of_payment where application_id = $1', [applicationId],
    );
    expect(Number(order.rows[0]?.processing_centavos)).toBe(0);
  });
});

describe('correcting an Order that is already in force', () => {
  const issued = async (): Promise<string> => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    const order = await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    );
    expect(order.statusCode).toBe(201);
    return order.json<{ orderId: string }>().orderId;
  };

  const revision = async (structural: number): Promise<void> => {
    const response = await send(
      'POST', `/staff/applications/${applicationId}/assessments`, preparer.token, { revision: true },
    );
    expect(response.statusCode).toBe(201);
    const id = response.json<{ id: string }>().id;
    await send('PUT', `/staff/assessments/${id}/lines/structural`, preparer.token, {
      amountCentavos: structural, basis: 'Recomputed after the revised plan reduced the floor area.',
    });
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
  };

  it('REFUSES to supersede without an approved revision', async () => {
    // The hole routing this would otherwise have opened: `supersede` took its
    // figures straight from the caller, so one officer could have replaced an
    // approved bill with any amount they liked.
    const orderId = await issued();

    const response = await send('POST', `/staff/orders-of-payment/${orderId}/supersede`, preparer.token, {
      reason: 'The structural fee was computed from the wrong floor area.',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/no approved revision/i);
  });

  it('replaces it from the approved revision, leaving exactly one in force', async () => {
    const orderId = await issued();
    await revision(100_000);

    const response = await send('POST', `/staff/orders-of-payment/${orderId}/supersede`, preparer.token, {
      reason: 'The structural fee was computed from the wrong floor area.',
    });

    expect(response.statusCode).toBe(201);
    const orders = await db.query<{ total_centavos: string; superseded_at: Date | null; supersedes_id: string | null }>(
      'select total_centavos, superseded_at, supersedes_id from orders_of_payment order by assessed_at',
    );
    expect(orders.rows).toHaveLength(2);
    expect(orders.rows[0]?.superseded_at).not.toBeNull();
    expect(orders.rows[1]?.superseded_at).toBeNull();
    expect(orders.rows[1]?.supersedes_id).toBe(orderId);
    expect(Number(orders.rows[1]?.total_centavos)).toBe(270_000);
  });

  it('requires a reason the applicant can read', async () => {
    const orderId = await issued();
    await revision(100_000);

    const response = await send('POST', `/staff/orders-of-payment/${orderId}/supersede`, preparer.token, {
      reason: 'fix',
    });

    expect(response.statusCode).toBe(400);
  });

  it('refuses a revision when nothing is in force to revise', async () => {
    // A revision that silently became a first assessment would skip the reason
    // an applicant is owed for a bill that changed.
    const response = await send(
      'POST', `/staff/applications/${applicationId}/assessments`, preparer.token, { revision: true },
    );

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/nothing to revise/i);
  });

  it('still refuses an ordinary draft while an Order is in force', async () => {
    await issued();

    const response = await draft();

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/already in force/i);
  });
});

describe('the audit trail', () => {
  it('records every step with the officer who took it', async () => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('PUT', `/staff/assessments/${id}/lines/filing`, preparer.token, {
      amountCentavos: 60_000, basis: 'City Ordinance 2026-004 s.3',
    });
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);

    const audit = await db.query<{ action: string; actor_account_id: string }>(
      `select action, actor_account_id from audit_events
        where subject_id = $1 order by sequence`,
      [id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'assessment.drafted', 'assessment.line-changed', 'assessment.submitted', 'assessment.approved',
    ]);
    expect(audit.rows[3]?.actor_account_id).toBe(reviewer.id);
    expect(audit.rows[0]?.actor_account_id).toBe(preparer.id);
  });

  it('records nothing for a line change that changes nothing', async () => {
    const id = (await draft()).json<{ id: string }>().id;

    await send('PUT', `/staff/assessments/${id}/lines/filing`, preparer.token, { amountCentavos: 50_000 });

    const audit = await db.query<{ n: string }>(
      `select count(*) as n from audit_events where action = 'assessment.line-changed'`,
    );
    expect(Number(audit.rows[0]?.n)).toBe(0);
  });
});

describe('undoing a payment, three ways that mean different things', () => {
  let cashier: { id: string; token: string };
  let otherCashier: { id: string; token: string };
  let paymentId: string;

  /** An application with an Order in force and a payment against it. */
  const settled = async (verify: boolean): Promise<string> => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    const order = await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    );
    const orderId = order.json<{ orderId: string }>().orderId;

    const payment = randomUUID();
    const applicant = await db.query<{ account_id: string }>(
      `select acc.id as account_id from applications a
         join applicants ap on ap.id = a.applicant_id
         join accounts acc on acc.id = ap.account_id where a.id = $1`,
      [applicationId],
    );
    await db.query(
      `insert into payments (id, order_of_payment_id, application_id, reference_number,
                             amount_centavos, method, status, submitted_by)
       values ($1,$2,$3,'REF-0001',682000,'Onsite','Pending Verification',$4)`,
      [payment, orderId, applicationId, applicant.rows[0]?.account_id],
    );
    if (verify) {
      await db.query(
        `update payments set status = 'Paid', verified_at = now(), verified_by = $1,
            official_receipt_number = 'OR-12345' where id = $2`,
        [cashier.id, payment],
      );
    }
    return payment;
  };

  beforeEach(async () => {
    cashier = await staff('cashier');
    otherCashier = await staff('cashier');
  });

  it('voids an unverified record entered by mistake', async () => {
    paymentId = await settled(false);

    const response = await send('POST', `/staff/payments/${paymentId}/void`, cashier.token, {
      reason: 'Entered against the wrong application at the counter.',
    });

    expect(response.statusCode).toBe(200);
    const row = await db.query<{ status: string; exception_by: string }>(
      'select status, exception_by from payments where id = $1', [paymentId],
    );
    expect(row.rows[0]?.status).toBe('Voided');
    expect(row.rows[0]?.exception_by).toBe(cashier.id);
  });

  it('REFUSES to void one already verified as Paid', async () => {
    // Calling a confirmed payment a clerical slip is a different claim, and a
    // false one. Reverse it or refund it.
    paymentId = await settled(true);

    const response = await send('POST', `/staff/payments/${paymentId}/void`, otherCashier.token, {
      reason: 'Entered against the wrong application at the counter.',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ detail: string }>().detail).toMatch(/reverse it|refund it/i);
  });

  it('reverses a settled payment whose money never arrived', async () => {
    paymentId = await settled(true);

    const response = await send('POST', `/staff/payments/${paymentId}/reverse`, otherCashier.token, {
      reason: 'The bank transfer was returned unpaid five days after verification.',
    });

    expect(response.statusCode).toBe(200);
    const row = await db.query<{ status: string; official_receipt_number: string; verified_by: string }>(
      'select status, official_receipt_number, verified_by from payments where id = $1', [paymentId],
    );
    expect(row.rows[0]?.status).toBe('Reversed');
    // The verification history SURVIVES: it is the evidence the money once
    // appeared to move, and dropping it would leave the reversal unexplainable.
    expect(row.rows[0]?.official_receipt_number).toBe('OR-12345');
    expect(row.rows[0]?.verified_by).toBe(cashier.id);
  });

  it('refunds money that did arrive and is going back', async () => {
    paymentId = await settled(true);

    const response = await send('POST', `/staff/payments/${paymentId}/refund`, otherCashier.token, {
      reason: 'The superseded assessment reduced the fee; the difference is being returned.',
    });

    expect(response.statusCode).toBe(200);
    expect((await db.query<{ status: string }>(
      'select status from payments where id = $1', [paymentId],
    )).rows[0]?.status).toBe('Refunded');
  });

  it('REFUSES the officer who verified it', async () => {
    // Undoing your own confirmation alone is the same weakness the
    // verifier/submitter rule already refuses one step earlier.
    paymentId = await settled(true);

    const response = await send('POST', `/staff/payments/${paymentId}/reverse`, cashier.token, {
      reason: 'The bank transfer was returned unpaid five days after verification.',
    });

    expect(response.statusCode).toBe(403);
    expect((await db.query<{ status: string }>(
      'select status from payments where id = $1', [paymentId],
    )).rows[0]?.status).toBe('Paid');
  });

  it('refuses to reverse an unverified payment, because there is no settlement to undo', async () => {
    paymentId = await settled(false);

    const response = await send('POST', `/staff/payments/${paymentId}/reverse`, cashier.token, {
      reason: 'The bank transfer was returned unpaid five days after verification.',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ detail: string }>().detail).toMatch(/void it instead/i);
  });

  it('requires a reason an applicant can be told', async () => {
    paymentId = await settled(false);

    const response = await send('POST', `/staff/payments/${paymentId}/void`, cashier.token, {
      reason: 'oops',
    });

    expect(response.statusCode).toBe(400);
  });

  it('refuses once a permit has been generated from the application', async () => {
    paymentId = await settled(true);
    await db.query(
      `insert into generated_permits (application_id, permit_number, issued_date, generated_by)
       values ($1,'FP-2026-000001', now(), $2)`,
      [applicationId, preparer.id],
    );

    const response = await send('POST', `/staff/payments/${paymentId}/refund`, otherCashier.token, {
      reason: 'The superseded assessment reduced the fee; the difference is being returned.',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ detail: string }>().detail).toMatch(/permit has already been generated/i);
  });

  it('corrects a transposed receipt number, with a reason', async () => {
    paymentId = await settled(true);

    const response = await send('POST', `/staff/payments/${paymentId}/receipt`, cashier.token, {
      officialReceiptNumber: 'OR-13245',
      reason: 'The number was transposed when it was read off the stub.',
    });

    expect(response.statusCode).toBe(200);
    const audit = await db.query<{ before_state: { officialReceiptNumber: string } }>(
      `select before_state from audit_events where action = 'payment.receipt-corrected'
        order by sequence desc limit 1`,
    );
    expect(audit.rows[0]?.before_state.officialReceiptNumber).toBe('OR-12345');
  });

  it('refuses a receipt number on a payment that is not settled', async () => {
    paymentId = await settled(false);

    const response = await send('POST', `/staff/payments/${paymentId}/receipt`, cashier.token, {
      officialReceiptNumber: 'OR-99999', reason: 'The number was transposed on the stub.',
    });

    expect(response.statusCode).toBe(409);
  });
});

describe('cashier and assessment acts follow the team/step rule (findings of 18 Nov 2026)', () => {
  /** An Order in force, and a payment against it waiting for the cashier. */
  const awaitingCashier = async (): Promise<string> => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    const orderId = (await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    )).json<{ orderId: string }>().orderId;
    const payment = randomUUID();
    await db.query(
      `insert into payments (id, order_of_payment_id, application_id, reference_number,
                             amount_centavos, method, status, submitted_by)
       select $1::uuid, $2::uuid, a.id, 'BDO-0001', 682000, 'Bank Transfer', 'Pending Verification', ap.account_id
         from applications a join applicants ap on ap.id = a.applicant_id where a.id = $3`,
      [payment, orderId, applicationId],
    );
    await db.query(`update applications set lifecycle_status = 'Payment Submitted' where id = $1`, [applicationId]);
    return payment;
  };

  it('leaves the second signature on a member\'s assessment to the team lead, not another member', async () => {
    const otherMember = await staff('assessor');
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);

    const refused = await send('POST', `/staff/assessments/${id}/approve`, otherMember.token);
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ reason: string }>().reason).toBe('assigned-to-other');

    expect((await send('POST', `/staff/assessments/${id}/approve`, reviewer.token)).statusCode).toBe(200);
  });

  it('refuses a first assessment while the application is at another team\'s step', async () => {
    await db.query(`delete from evaluations where application_id = $1 and stage = 'Final Approval'`, [applicationId]);

    const response = await draft();

    expect(response.statusCode).toBe(403);
    expect(response.json<{ reason: string }>().reason).toBe('not-your-stage');
  });

  it('withdraws a submitted assessment, with a reason, so a corrected one can be drafted', async () => {
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);

    expect((await send('POST', `/staff/assessments/${id}/withdraw`, preparer.token, { reason: 'short' })).statusCode)
      .toBe(400);
    const withdrawn = await send('POST', `/staff/assessments/${id}/withdraw`, preparer.token, {
      reason: 'The structural fee was keyed for the wrong floor area.',
    });

    expect(withdrawn.statusCode).toBe(200);
    expect(withdrawn.json<{ status: string }>().status).toBe('Withdrawn');
    expect((await draft()).statusCode).toBe(201);
  });

  it('lets only the cashier who took the application, or the lead, verify or reject its payment', async () => {
    const paymentId = await awaitingCashier();
    const taker = await staff('cashier');
    const otherMember = await staff('cashier');
    const lead = await staff('cashier', 'lead');
    await db.query(
      `insert into application_assignments (application_id, team, assigned_to, assigned_by)
       values ($1, 'cashier', $2, $2)`,
      [applicationId, taker.id],
    );

    const verify = await send('POST', `/staff/payments/${paymentId}/verify`, otherMember.token,
      { officialReceiptNumber: 'OR-2026-000501' });
    const reject = await send('POST', `/staff/payments/${paymentId}/reject`, otherMember.token,
      { reason: 'The reference number matches no deposit.' });
    expect(verify.statusCode).toBe(403);
    expect(verify.json<{ reason: string }>().reason).toBe('assigned-to-other');
    expect(reject.statusCode).toBe(403);

    const byLead = await send('POST', `/staff/payments/${paymentId}/verify`, lead.token,
      { officialReceiptNumber: 'OR-2026-000501' });
    expect(byLead.statusCode).toBe(200);
  });

  it('answers 409, not 404 or 500, when rejecting a payment already decided', async () => {
    const paymentId = await awaitingCashier();
    const cashier = await staff('cashier');
    expect((await send('POST', `/staff/payments/${paymentId}/reject`, cashier.token,
      { reason: 'The slip is unreadable; upload a clearer photo.' })).statusCode).toBe(200);

    const again = await send('POST', `/staff/payments/${paymentId}/reject`, cashier.token,
      { reason: 'Rejecting the same payment a second time.' });

    expect(again.statusCode).toBe(409);
  });
});

describe('the payments queue', () => {
  it('lists payments waiting for verification first, oldest first, then the rest newest first', async () => {
    const cashier = await staff('cashier');
    const id = (await draft()).json<{ id: string }>().id;
    await send('POST', `/staff/assessments/${id}/submit`, preparer.token);
    await send('POST', `/staff/assessments/${id}/approve`, reviewer.token);
    const orderId = (await send(
      'POST', `/staff/applications/${applicationId}/order-of-payment`, preparer.token, {},
    )).json<{ orderId: string }>().orderId;
    // More rejected attempts than one page holds, all recorded long ago: the
    // portal asks for one page of 100 and pages no further.
    await db.query(
      `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos,
                             method, status, submitted_by, submitted_at)
       select $1::uuid, a.id, 'OLD-' || n, 682000, 'Bank Transfer', 'Not Yet Available', ap.account_id,
              timestamptz '2026-01-01' + n * interval '1 hour'
         from applications a join applicants ap on ap.id = a.applicant_id,
              generate_series(1, 120) as n
        where a.id = $2`,
      [orderId, applicationId],
    );
    for (const [reference, status, at] of [
      ['WAITING-LATER', 'Pending Verification', '2026-08-03'],
      ['NEWEST', 'Not Yet Available', '2026-09-01'],
      ['WAITING-EARLIER', 'Pending Verification', '2026-08-01'],
    ] as const) {
      await db.query(
        `insert into payments (order_of_payment_id, application_id, reference_number, amount_centavos,
                               method, status, submitted_by, submitted_at)
         select $1::uuid, a.id, $3::text, 682000, 'Bank Transfer', $4::text, ap.account_id, $5::timestamptz
           from applications a join applicants ap on ap.id = a.applicant_id where a.id = $2`,
        [orderId, applicationId, reference, status, at],
      );
    }

    const all = (await send('GET', '/staff/payments?limit=100', cashier.token))
      .json<{ items: { referenceNumber: string }[] }>().items.map((item) => item.referenceNumber);
    const waiting = (await send('GET', '/staff/payments?status=Pending%20Verification', cashier.token))
      .json<{ items: { referenceNumber: string }[] }>().items.map((item) => item.referenceNumber);

    expect(all).toHaveLength(100);
    expect(all.slice(0, 4)).toEqual(['WAITING-EARLIER', 'WAITING-LATER', 'NEWEST', 'OLD-120']);
    expect(waiting).toEqual(['WAITING-EARLIER', 'WAITING-LATER']);
  });
});
