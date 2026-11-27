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
import { APPLICANT_SCOPES, scopesFor } from '../src/modules/identity/domain/account';
import { seedLguSettings } from './support/lgu-settings';

/**
 * Who may apply for each permit type (migration 068, owner request
 * 2026-10-23). By law (PD 1096 Sec. 301) none is restricted, so every type
 * opens to residential and business applicants; the LGU can still restrict one
 * if its own ordinance does, and the filing check follows it. A business's
 * application also asks for the signatory's authority.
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

jest.setTimeout(60_000);

let app: NestFastifyApplication;
let db: SqlClient;
let citizen: string;
let admin: string;
let businessId: string;

const send = (method: 'GET' | 'POST' | 'PUT', url: string, token: string, payload?: unknown) =>
  app.inject({
    method, url,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

const SIGN = encodeURIComponent('Sign Permit');

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const tokens = app.get(TokenService);

  const accountId = randomUUID();
  const applicantId = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                  values ($1,'applicant','dr.reyes@example.ph','dr.reyes@example.ph','scrypt$1$1$1$a$b')`, [accountId]);
  await db.query(`insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Liza','Reyes')`,
    [applicantId, accountId]);
  businessId = randomUUID();
  await db.query(
    `insert into businesses (id, owner_applicant_id, name, category, street, barangay, city, province,
                             registration_number, date_registered)
     values ($1,$2,'Reyes Family Clinic','Services','Rizal St.','Poblacion Barangay I','San Jose','Batangas','DTI-2026-0099','2026-01-10')`,
    [businessId, applicantId]);
  citizen = (await tokens.issueAccessToken({ sub: accountId, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES] })).token;

  const adminId = randomUUID();
  await db.query(`insert into accounts (id, kind, email, email_normalised, password_hash)
                  values ($1,'staff','admin@lgu.gov.ph','admin@lgu.gov.ph','scrypt$1$1$1$a$b')`, [adminId]);
  await db.query("insert into account_roles (account_id, role) values ($1,'administrator')", [adminId]);
  admin = (await tokens.issueAccessToken({
    sub: adminId, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['administrator'] })],
  })).token;
});

afterEach(async () => {
  await app.close();
});

const fileSign = (applyingAs: 'residential' | 'business') => send('POST', '/applications', citizen, {
  permitType: 'Sign Permit', applicationAction: 'New', location: 'Rizal St., Poblacion',
  ...(applyingAs === 'business' ? { businessId } : {}),
  form: { applyingAs },
});

describe('who may apply for each permit type', () => {
  it('opens every permit type filed today to both, as PD 1096 does', async () => {
    const list = await send('GET', '/permit-types', citizen);
    expect(list.statusCode).toBe(200);
    const items = list.json<{ items: { permitType: string; applicantKinds: string[] }[] }>().items;
    expect(items).toHaveLength(15);
    expect(items.map((i) => i.permitType)).toContain('Certificate of Occupancy');
    for (const item of items) expect(item.applicantKinds.sort()).toEqual(['business', 'residential']);
  });

  it('files a Sign Permit as a private individual (a doctor\'s home clinic) or for a business', async () => {
    expect((await fileSign('residential')).statusCode).toBe(201);
    expect((await fileSign('business')).statusCode).toBe(201);
  });

  it('follows the LGU when it restricts a type, and refuses the other kind', async () => {
    expect((await send('PUT', `/staff/config/permit-types/${SIGN}/applicant-kinds`, citizen, { applicantKinds: ['business'] })).statusCode).toBe(403);
    expect((await send('PUT', `/staff/config/permit-types/${SIGN}/applicant-kinds`, admin, { applicantKinds: [] })).statusCode).toBe(400);
    const set = await send('PUT', `/staff/config/permit-types/${SIGN}/applicant-kinds`, admin, { applicantKinds: ['business'] });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ applicantKinds: ['business'] });

    expect((await send('GET', `/requirements/${SIGN}`, citizen)).json()).toMatchObject({ applicantKinds: ['business'] });
    const refused = await fileSign('residential');
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ detail: string }>().detail).toContain('A Sign Permit is filed for a business');
    expect((await fileSign('business')).statusCode).toBe(201);
  });

  it('asks a business application, and only it, for the signatory\'s authority', async () => {
    const codes = async (query: string) => (await send('GET', `/requirements/${SIGN}${query}`, citizen))
      .json<{ documents: { code: string }[] }>().documents.map((d) => d.code);
    expect(await codes('?applyingAs=business')).toContain('business-signatory-authority');
    expect(await codes('?applyingAs=residential')).not.toContain('business-signatory-authority');
    expect(await codes('')).not.toContain('business-signatory-authority');

    const business = await fileSign('business');
    const residential = await fileSign('residential');
    const snapshot = async (id: string) => (await db.query<{ required_documents: { code: string }[] }>(
      'select required_documents from applications where id = $1', [id])).rows[0]!.required_documents.map((d) => d.code);
    expect(await snapshot(business.json<{ id: string }>().id)).toContain('business-signatory-authority');
    expect(await snapshot(residential.json<{ id: string }>().id)).not.toContain('business-signatory-authority');
  });

  it('keeps a row\'s applicant kind when the checklist is edited', async () => {
    const config = await send('GET', `/staff/config/requirements/${SIGN}`, admin);
    const documents = config.json<{ documents: Record<string, unknown>[] }>().documents;
    expect(documents.find((d) => d['code'] === 'business-signatory-authority')).toMatchObject({ applicantKind: 'business' });
    const saved = await send('PUT', `/staff/config/requirements/${SIGN}`, admin, { documents });
    expect(saved.statusCode).toBe(200);
    const after = (await send('GET', `/staff/config/requirements/${SIGN}`, admin)).json<{ documents: Record<string, unknown>[] }>().documents;
    expect(after.find((d) => d['code'] === 'business-signatory-authority')).toMatchObject({ applicantKind: 'business' });
  });
});
