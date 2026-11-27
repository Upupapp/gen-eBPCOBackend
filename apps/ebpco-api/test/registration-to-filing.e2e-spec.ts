import { join } from 'node:path';

import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/bootstrap';
import { StructuredLogger } from '../src/common/logging/logger';
import { loadConfig } from '../src/config/app-config';
import { loadMigrations, migrate } from '../src/persistence/migrator';
import { PgliteClient } from '../src/persistence/pglite-client';
import { TokenService } from '../src/modules/identity/application/token.service';
import { scopesFor } from '../src/modules/identity/domain/account';
import { makePng } from '../src/modules/documents/domain/__fixtures__';
import { seedLguSettings } from './support/lgu-settings';

/**
 * The path a real applicant takes: register, sign in, file.
 *
 * D-9. Every other e2e suite here seeds `applicants` directly and proceeds,
 * which is right for testing a filing and means the SEAM between registration
 * and filing had never been crossed by anything. Registration created an
 * account and no profile; the first filing then failed 422 "This account has no
 * applicant profile", and no route existed to create one. 1,621 tests passed.
 *
 * So this suite is defined by what it does NOT do: it never touches the
 * citizen's side of the database except to migrate it. If a citizen fixture
 * appears below, the test has stopped asking the question it exists to ask.
 *
 * Since migration 067 the seam has one more hop: a new account files only once
 * the Municipality has verified it. The one fixture here is the Administrator
 * who does that -- staff accounts are made by the office, never by a public
 * route -- and the citizen's side of it is the real upload.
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
};

let app: NestFastifyApplication;
let db: PgliteClient;

const EMAIL = 'maria.santos@example.ph';
const PASSWORD = 'A-long-enough-passphrase-2741';

beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  // Both, and in this order: `init()` builds the container and `ready()` waits
  // for Fastify to finish registering routes. Without them every route 404s,
  // which reads exactly like a route that was never declared.
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
}, 300000);

afterAll(async () => {
  await app.close();
  await db.close();
});

const post = (
  url: string, payload: Record<string, unknown>, headers: Record<string, string> = {},
) => app.inject({ method: 'POST', url, payload, headers });

describe('registering and then filing, with nothing seeded', () => {
  it('accepts the registration', async () => {
    const response = await post('/auth/register', {
      firstName: 'Maria', lastName: 'Santos', email: EMAIL,
      mobileNumber: '09171234567', password: PASSWORD,
    });

    expect(response.statusCode).toBe(202);
  });

  it('creates the applicant profile, not just the account', async () => {
    // The defect, stated directly. `accounts` had a row and `applicants` did
    // not, and nothing downstream could tell you why the filing failed.
    const accounts = await db.query<{ n: number }>(
      "select count(*)::int as n from accounts where kind = 'applicant'");
    const profiles = await db.query<{ n: number }>('select count(*)::int as n from applicants');

    expect(accounts.rows[0]!.n).toBe(1);
    expect(profiles.rows[0]!.n).toBe(1);
  });

  it('keeps the name and mobile number that were validated', async () => {
    // All three were validated and discarded. The mobile number in particular
    // was checked against ^(09\\d{9}|\\+639\\d{9})$ and then dropped, and the
    // service did not even accept the field.
    const row = await db.query<{ first_name: string; last_name: string; mobile: string | null }>(
      `select ap.first_name, ap.last_name, acc.mobile_number as mobile
         from applicants ap join accounts acc on acc.id = ap.account_id`);

    expect(row.rows[0]).toEqual({
      first_name: 'Maria', last_name: 'Santos', mobile: '09171234567',
    });
  });

  it('signs in', async () => {
    const response = await post('/auth/token', {
      grantType: 'password', email: EMAIL, password: PASSWORD,
    });

    expect(response.statusCode).toBe(200);
  });

  it('is refused until the Municipality verifies the account', async () => {
    const signIn = await post('/auth/token', { grantType: 'password', email: EMAIL, password: PASSWORD });
    const { accessToken } = JSON.parse(signIn.body) as { accessToken: string };
    const auth = { authorization: `Bearer ${accessToken}`, 'idempotency-key': '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8' };

    const early = await post('/applications', {
      permitType: 'Building Permit', applicationAction: 'New', location: 'Purok 3, Cumadcad, Castilla, Sorsogon',
    }, auth);
    expect(early.statusCode).toBe(422);

    const sent = await app.inject({
      method: 'PUT', url: '/me/verification', headers: { authorization: `Bearer ${accessToken}` },
      payload: {
        idType: "Driver's License", idNumber: 'N01-23-456789',
        front: { fileName: 'license.png', contentBase64: makePng().toString('base64') },
      },
    });
    expect(sent.statusCode).toBe(200);

    const adminId = '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d';
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','admin@lgu.gov.ph','admin@lgu.gov.ph','scrypt$1$1$1$a$b')`, [adminId]);
    await db.query("insert into account_roles (account_id, role) values ($1,'administrator')", [adminId]);
    const admin = (await app.get(TokenService).issueAccessToken({
      sub: adminId, sid: '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e', kind: 'staff',
      scopes: [...scopesFor({ kind: 'staff', roles: ['administrator'] })],
    })).token;
    const me = await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${accessToken}` } });
    const verified = await post(`/staff/citizens/${(JSON.parse(me.body) as { id: string }).id}/verify`, {},
      { authorization: `Bearer ${admin}` });
    expect(verified.statusCode).toBe(200);
  });

  it('files an application — the hop that was impossible', async () => {
    const signIn = await post('/auth/token', {
      grantType: 'password', email: EMAIL, password: PASSWORD,
    });
    const { accessToken } = JSON.parse(signIn.body) as { accessToken: string };

    const response = await post('/applications', {
      permitType: 'Building Permit',
      applicationAction: 'New',
      location: 'Purok 3, Cumadcad, Castilla, Sorsogon',
      form: { ownerName: 'Maria Santos', floorArea: 120, occupancyGroup: 'A' },
    }, {
      authorization: `Bearer ${accessToken}`,
      // Required on every write. Omitting it is a 400, not a default.
      'idempotency-key': '3f1a9c52-7b4e-4d1a-9f6c-2e8a5b0d4c11',
    });

    expect(response.statusCode).toBe(201);
    const filed = JSON.parse(response.body) as {
      referenceNumber: string; serviceDomain: string; form: Record<string, unknown>;
    };
    expect(filed.referenceNumber).toMatch(/^E-BPCO-/);
    // Derived by the server from permitType, and returned. A client that SENDS
    // it gets a 400: the submission shape is .strict() and does not declare it.
    expect(filed.serviceDomain).toBe('Construction Permit');
    expect(filed.form).toEqual({ ownerName: 'Maria Santos', floorArea: 120, occupancyGroup: 'A' });
  });

  it('reads the filing back by id, not from the list', async () => {
    const signIn = await post('/auth/token', {
      grantType: 'password', email: EMAIL, password: PASSWORD,
    });
    const { accessToken } = JSON.parse(signIn.body) as { accessToken: string };
    const list = await app.inject({
      method: 'GET', url: '/applications',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const { data } = JSON.parse(list.body) as { data: { id: string }[] };

    const detail = await app.inject({
      method: 'GET', url: `/applications/${data[0]!.id}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(detail.statusCode).toBe(200);
    expect((JSON.parse(detail.body) as { form: unknown }).form)
      .toEqual({ ownerName: 'Maria Santos', floorArea: 120, occupancyGroup: 'A' });
  });
});
