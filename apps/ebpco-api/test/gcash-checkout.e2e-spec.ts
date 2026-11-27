import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { createApp } from '../src/bootstrap';
import { PgliteClient } from '../src/persistence/pglite-client';
import { SqlClient } from '../src/persistence/sql-client';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { ConfigurationError, gcashProviderOf, loadConfig } from '../src/config/app-config';
import { StructuredLogger } from '../src/common/logging/logger';
import { TokenService } from '../src/modules/identity/application/token.service';
import { APPLICANT_SCOPES, scopesFor } from '../src/modules/identity/domain/account';
import { GcashService } from '../src/modules/payments/application/gcash.service';
import { seedLguSettings } from './support/lgu-settings';

/**
 * GCash, test mode (migration 071; LGU: "they use GCash in eBPLS; make GCash
 * work for testing").
 *
 * The applicant starts a checkout for the Order of Payment, the public test
 * checkout page reports paid, failed or cancelled, and a paid one lodges the
 * payment exactly as a reported payment is lodged: Pending Verification, the
 * application at Payment Submitted, the Cashier verifies it. Nothing here
 * marks a payment Paid, and no money moves.
 */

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
  USER_PORTAL_BASE_URL: 'https://citizen.example.ph/',
};

let app: NestFastifyApplication;
let db: SqlClient;
let tokens: TokenService;
let maria: string;
let jose: string;
const logLines: string[] = [];

const MARIA = randomUUID();
const JOSE = randomUUID();

const call = (method: 'GET' | 'POST', url: string, bearer: string | null, payload?: Record<string, unknown>) =>
  app.inject({
    method, url,
    headers: {
      ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
      'idempotency-key': randomUUID(),
    },
    ...(payload === undefined ? {} : { payload }),
  });

const statusOf = async (applicationId: string): Promise<string> =>
  (await db.query<{ lifecycle_status: string }>(
    'select lifecycle_status from applications where id = $1', [applicationId])).rows[0]!.lifecycle_status;

/** An application of Maria's at Assessed, with an Order of Payment for PHP 6,820. */
async function assessed(through = 'Assessed'): Promise<string> {
  const filed = await call('POST', '/applications', maria, {
    permitType: 'Fencing Permit', applicationAction: 'New', location: '12 Rizal Street, Poblacion Uno',
  });
  const applicationId = filed.json<{ id: string }>().id;
  const path = ['Received', 'Document Verification', 'Under Evaluation', 'Assessed'];
  for (const status of path.slice(0, path.indexOf(through) + 1)) {
    await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
  }
  await db.query(
    `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                    architectural_centavos, structural_centavos, electrical_centavos,
                                    others_centavos, total_centavos, fee_schedule_version, assessed_by)
     values ($1,$2,$3,50000,120000,0,512000,0,0,682000,'2026.1',$4)`,
    [randomUUID(), applicationId, `OP-${applicationId.slice(0, 8)}`, JOSE],
  );
  return applicationId;
}

interface Started { checkoutId: string; reference: string; amount: number; amountCentavos: number;
  expiresAt: string; mode: string; checkoutUrl: string }

async function started(applicationId: string): Promise<Started & { token: string }> {
  const response = await call('POST', `/applications/${applicationId}/payments/gcash`, maria);
  expect(response.statusCode).toBe(201);
  const body = response.json<Started>();
  return { ...body, token: new URL(body.checkoutUrl).searchParams.get('t')! };
}

const simulate = (checkout: { checkoutId: string; token: string }, outcome: string) =>
  call('POST', `/payments/gcash/checkouts/${checkout.checkoutId}/simulate?t=${checkout.token}`, null, { outcome });

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', (l) => logLines.push(l)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b'),
            ($2,'applicant','jose@example.ph','jose@example.ph','scrypt$1$1$1$a$b')`,
    [MARIA, JOSE],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name)
     values ($1,$2,'Maria','Santos'), ($3,$4,'Jose','Rizal')`,
    [randomUUID(), MARIA, randomUUID(), JOSE],
  );
  const applicantToken = async (sub: string): Promise<string> => (await tokens.issueAccessToken({
    sub, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;
  maria = await applicantToken(MARIA);
  jose = await applicantToken(JOSE);
});

afterEach(async () => {
  const failures = logLines.filter((line) => line.includes('"status":500'));
  logLines.length = 0;
  await app.close();
  await db.close();
  if (failures.length > 0) throw new Error(failures.join('\n').replace(/\\n\s+at [^"]*/g, '').slice(0, 800));
});

describe('the payment methods an applicant may choose', () => {
  it('lists every open method, GCash in test mode', async () => {
    const response = await call('GET', '/payment-methods', maria);

    expect(response.statusCode).toBe(200);
    const methods = response.json<Record<string, unknown>[]>();
    expect(methods.map((m) => m['method'])).toEqual(['Bank Transfer', 'GCash', 'Onsite']);
    expect(methods[1]).toEqual({
      method: 'GCash', label: 'GCash', instructions: 'Pay online with GCash. You are sent to the GCash checkout.',
      mode: 'test',
    });
    expect(Object.keys(methods[2]!).sort()).toEqual(['instructions', 'label', 'method']);
  });

  it('leaves out a closed method, and GCash when no provider is configured', async () => {
    await db.query(`update payment_methods set active = false where method = 'Bank Transfer'`);

    expect((await call('GET', '/payment-methods', maria)).json<{ method: string }[]>().map((m) => m.method))
      .toEqual(['GCash', 'Onsite']);
    expect((await new GcashService(db, null).methods()).map((m) => m.method)).toEqual(['Onsite']);
  });
});

describe('starting a GCash checkout', () => {
  it('opens one for the Order of Payment, with a link to the test checkout page', async () => {
    const applicationId = await assessed();
    const before = Date.now();

    const checkout = await started(applicationId);

    expect(checkout).toMatchObject({ amount: 6820, amountCentavos: 682_000, mode: 'test' });
    expect(checkout.reference).toMatch(/^GC-TEST-[A-Z0-9]{10}$/);
    expect(checkout.checkoutUrl)
      .toBe(`https://citizen.example.ph/pay/gcash/${checkout.checkoutId}?t=${checkout.token}`);
    expect(checkout.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const minutes = (new Date(checkout.expiresAt).getTime() - before) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30.1);

    // Only the token's digest is kept.
    const row = await db.query<{ token_hash: string; status: string; created_by: string }>(
      'select token_hash, status, created_by from gcash_checkouts where id = $1', [checkout.checkoutId]);
    expect(row.rows[0]).toEqual({
      token_hash: createHash('sha256').update(checkout.token).digest('hex'), status: 'Pending', created_by: MARIA,
    });
  });

  it('refuses someone else’s application as not found', async () => {
    const applicationId = await assessed();

    expect((await call('POST', `/applications/${applicationId}/payments/gcash`, jose)).statusCode).toBe(404);
  });

  it('refuses before the application is assessed, and with no Order of Payment', async () => {
    const filed = await call('POST', '/applications', maria, {
      permitType: 'Fencing Permit', applicationAction: 'New', location: '12 Rizal Street',
    });
    const response = await call('POST', `/applications/${filed.json<{ id: string }>().id}/payments/gcash`, maria);
    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/order of payment/i);

    // An Order of Payment exists, and the application has not yet been moved to Assessed.
    const applicationId = await assessed('Under Evaluation');
    const early = await call('POST', `/applications/${applicationId}/payments/gcash`, maria);
    expect(early.statusCode).toBe(422);
    expect(early.json<{ detail: string }>().detail).toBe('This application is not waiting for payment.');
  });

  it('refuses while the LGU has GCash closed', async () => {
    const applicationId = await assessed();
    await db.query(`update payment_methods set active = false where method = 'GCash'`);

    const response = await call('POST', `/applications/${applicationId}/payments/gcash`, maria);
    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/not accepting GCash/);
  });

  it('refuses a staff token', async () => {
    const applicationId = await assessed();
    const officer = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','cashier@lgu.gov.ph','cashier@lgu.gov.ph','scrypt$1$1$1$a$b')`, [officer]);
    const staff = (await tokens.issueAccessToken({
      sub: officer, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['cashier'] })],
    })).token;

    expect((await call('POST', `/applications/${applicationId}/payments/gcash`, staff)).statusCode).toBe(403);
  });
});

describe('the public checkout page', () => {
  it('opens with the link’s token and shows nothing about the person', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);

    const response = await call('GET', `/payments/gcash/checkouts/${checkout.checkoutId}?t=${checkout.token}`, null);

    expect(response.statusCode).toBe(200);
    const reference = (await db.query<{ reference_number: string }>(
      'select reference_number from applications where id = $1', [applicationId])).rows[0]!.reference_number;
    expect(response.json()).toEqual({
      checkoutId: checkout.checkoutId, reference: checkout.reference, amount: 6820, amountCentavos: 682_000,
      status: 'Pending', mode: 'test', merchant: 'Municipality of San Jose — eBPCO',
      applicationId, applicationReference: reference, permitType: 'Fencing Permit',
      expiresAt: checkout.expiresAt, completedAt: null,
    });
    expect(response.body).not.toMatch(/Maria|Santos|maria@example/);
  });

  it('is not found without the token, or with a wrong one', async () => {
    const checkout = await started(await assessed());

    expect((await call('GET', `/payments/gcash/checkouts/${checkout.checkoutId}`, null)).statusCode).toBe(404);
    const wrong = `${checkout.token.slice(0, -2)}${checkout.token.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await call('GET', `/payments/gcash/checkouts/${checkout.checkoutId}?t=${wrong}`, null)).statusCode)
      .toBe(404);
    expect((await call('GET', `/payments/gcash/checkouts/${randomUUID()}?t=${checkout.token}`, null)).statusCode)
      .toBe(404);
    expect((await simulate({ checkoutId: checkout.checkoutId, token: wrong }, 'paid')).statusCode).toBe(404);
  });
});

describe('the simulated outcome', () => {
  it('paid: lodges the payment as a reported one is lodged, and the Cashier verifies it as usual', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);

    const response = await simulate(checkout, 'paid');

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; paymentId: string; replayed: boolean; completedAt: string }>();
    expect(body).toMatchObject({ status: 'Paid', replayed: false });
    expect(body.completedAt).not.toBeNull();
    const payment = await db.query<{
      method: string; status: string; reference_number: string; amount_centavos: string;
      proof_document_id: string | null; submitted_by: string; verified_at: Date | null;
    }>('select method, status, reference_number, amount_centavos, proof_document_id, submitted_by, verified_at '
      + 'from payments where id = $1', [body.paymentId]);
    expect({ ...payment.rows[0], amount_centavos: Number(payment.rows[0]?.amount_centavos) }).toEqual({
      method: 'GCash', status: 'Pending Verification', reference_number: checkout.reference,
      amount_centavos: 682000, proof_document_id: null, submitted_by: MARIA, verified_at: null,
    });
    expect(await statusOf(applicationId)).toBe('Payment Submitted');
    // The usual notice the move carries.
    expect((await db.query(
      `select 1 from notifications where application_id = $1 and type = 'payment-received'`, [applicationId])).rows)
      .toHaveLength(1);
    expect((await db.query<{ payment_id: string }>(
      'select payment_id from gcash_checkouts where id = $1', [checkout.checkoutId])).rows[0]?.payment_id)
      .toBe(body.paymentId);

    // The Cashier: unchanged. Verify with the Official Receipt number.
    const cashierId = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','cashier@lgu.gov.ph','cashier@lgu.gov.ph','scrypt$1$1$1$a$b')`, [cashierId]);
    await db.query(`insert into account_roles (account_id, role) values ($1,'cashier')`, [cashierId]);
    // The access row every real officer has (migration 032). Verifying follows
    // the team/step rule since 18 Nov 2026, which reads an officer without one
    // as view-only.
    await db.query(`insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)`, [cashierId]);
    const cashier = (await tokens.issueAccessToken({
      sub: cashierId, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['cashier'] })],
    })).token;
    const listed = await call('GET', '/staff/payments', cashier);
    expect(listed.json<{ items: { id: string; method: string; referenceNumber: string }[] }>().items
      .find((row) => row.id === body.paymentId)).toMatchObject({ method: 'GCash', referenceNumber: checkout.reference });
    const verified = await call('POST', `/staff/payments/${body.paymentId}/verify`, cashier,
      { officialReceiptNumber: 'OR-2026-771001' });
    expect(verified.statusCode).toBe(200);
    expect((await db.query<{ status: string }>('select status from payments where id = $1', [body.paymentId]))
      .rows[0]?.status).toBe('Paid');
  });

  it('paid twice is the same payment, once', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);

    const first = (await simulate(checkout, 'paid')).json<{ paymentId: string }>();
    const second = await simulate(checkout, 'paid');

    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: 'Paid', paymentId: first.paymentId, replayed: true });
    expect((await db.query('select 1 from payments where application_id = $1', [applicationId])).rows).toHaveLength(1);
  });

  it('failed or cancelled: no payment, and the checkout is closed to other outcomes', async () => {
    const applicationId = await assessed();
    const failed = await started(applicationId);
    const cancelled = await started(applicationId);

    expect((await simulate(failed, 'failed')).json()).toMatchObject({ status: 'Failed', paymentId: null });
    expect((await simulate(failed, 'failed')).json()).toMatchObject({ status: 'Failed', replayed: true });
    expect((await simulate(cancelled, 'cancelled')).json()).toMatchObject({ status: 'Cancelled', paymentId: null });

    const late = await simulate(failed, 'paid');
    expect(late.statusCode).toBe(409);
    expect(late.json<{ detail: string }>().detail).toMatch(/already failed/);
    expect((await simulate(cancelled, 'paid')).statusCode).toBe(409);
    expect((await db.query('select 1 from payments where application_id = $1', [applicationId])).rows).toHaveLength(0);
    expect(await statusOf(applicationId)).toBe('Assessed');

    // A new checkout still works.
    expect((await simulate(await started(applicationId), 'paid')).json()).toMatchObject({ status: 'Paid' });
  });

  it('expired: reads as Expired and is refused', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);
    await db.query(
      `update gcash_checkouts set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
        where id = $1`, [checkout.checkoutId]);

    const page = await call('GET', `/payments/gcash/checkouts/${checkout.checkoutId}?t=${checkout.token}`, null);
    expect(page.json()).toMatchObject({ status: 'Expired' });

    const paid = await simulate(checkout, 'paid');
    expect(paid.statusCode).toBe(409);
    expect(paid.json<{ detail: string }>().detail).toMatch(/expired/);
    expect((await db.query('select 1 from payments where application_id = $1', [applicationId])).rows).toHaveLength(0);
  });

  it('refuses a checkout whose Order of Payment was replaced since it began', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);
    // Re-assessed: the old Order superseded, a new one in force.
    await db.query('update orders_of_payment set superseded_at = now() where application_id = $1', [applicationId]);
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,$3,50000,120000,0,600000,0,0,770000,'2026.1',$4)`,
      [randomUUID(), applicationId, `OP-B-${applicationId.slice(0, 8)}`, JOSE],
    );

    const response = await simulate(checkout, 'paid');

    expect(response.statusCode).toBe(409);
    expect(response.json<{ detail: string }>().detail).toMatch(/Order of Payment changed/);
    expect((await db.query('select 1 from payments where application_id = $1', [applicationId])).rows).toHaveLength(0);
  });

  it('refuses an outcome it does not know', async () => {
    const checkout = await started(await assessed());

    expect((await simulate(checkout, 'refunded')).statusCode).toBe(400);
  });

  it('is simulated only in test mode', async () => {
    const applicationId = await assessed();
    const checkout = await started(applicationId);
    const off = new GcashService(db, null);

    const result = await off.settle({
      checkoutId: checkout.checkoutId, token: checkout.token, outcome: 'paid',
      lodge: () => { throw new Error('must not lodge'); },
    });

    expect(result).toMatchObject({ ok: false, reason: 'not-test-mode' });
    expect(await off.start({ applicationId, caller: { accountId: MARIA, kind: 'applicant', scopes: [] } }))
      .toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('the GCASH_PROVIDER setting', () => {
  const production = {
    ...ENV, EBPCO_ENVIRONMENT: 'production', OBJECT_STORE_DRIVER: 's3', OBJECT_STORE_REGION: 'ap-southeast-1',
    MALWARE_SCANNER_DRIVER: 'clamav',
  };

  it('is test by default outside production, and off by default in production', () => {
    expect(gcashProviderOf(loadConfig(ENV))).toBe('test');
    expect(gcashProviderOf(loadConfig({ ...ENV, GCASH_PROVIDER: 'off' }))).toBe('off');
    expect(gcashProviderOf(loadConfig(production))).toBe('off');
  });

  it('refuses the test provider in production', () => {
    expect(() => loadConfig({ ...production, GCASH_PROVIDER: 'test' })).toThrow(ConfigurationError);
    expect(() => loadConfig({ ...production, GCASH_PROVIDER: 'test' })).toThrow(/GCASH_PROVIDER/);
  });
});
