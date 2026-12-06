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
 * The use or character of occupancy (migration 071; LGU initial findings, 4 Nov
 * 2026: "step 1 is business type, no option for residential, institutional").
 *
 * A Building Permit and a Certificate of Occupancy say which NBC group the
 * building is in. A value given is checked on every save; a missing one only
 * when the application is filed, because a draft may be half-chosen.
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
let db: SqlClient;
let maria: string;
let officer: string;
const logLines: string[] = [];

const MARIA = randomUUID();

const send = (method: 'POST' | 'PATCH', url: string, bearer: string, payload: Record<string, unknown> = {}) =>
  app.inject({
    method, url, payload,
    headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': randomUUID() },
  });

const building = (form: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  permitType: 'Building Permit', applicationAction: 'New', location: 'Purok 3, Poblacion Barangay I, San Jose, Batangas',
  form: { applyingAs: 'residential', ...form }, ...overrides,
});

const formOf = async (id: string): Promise<Record<string, unknown>> =>
  (await db.query<{ form: Record<string, unknown> }>('select form from applications where id = $1', [id])).rows[0]!.form;

beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', (l) => logLines.push(l)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const tokens = app.get(TokenService);

  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`, [MARIA],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [randomUUID(), MARIA],
  );
  maria = (await tokens.issueAccessToken({
    sub: MARIA, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;

  const officerId = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff','records@lgu.gov.ph','records@lgu.gov.ph','scrypt$1$1$1$a$b')`, [officerId],
  );
  await db.query(`insert into account_roles (account_id, role) values ($1,'records-officer')`, [officerId]);
  // The access assignment every real officer has (migration 032): since the
  // 18 Nov review (3f21cd3) the detail read applies the forms allow-list, which
  // fails CLOSED, so an officer with no assignment reaches nothing -- a 404 for
  // reasons unrelated to this test. Same fixture as staff.e2e-spec.ts.
  await db.query(`insert into staff_access (account_id, level, assigned_by) values ($1,'view-edit',$1)`, [officerId]);
  await db.query(
    `insert into staff_permit_access (account_id, permit_type, granted_by)
     select $1, permit_type, $1 from permit_types`, [officerId]);
  officer = (await tokens.issueAccessToken({
    sub: officerId, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['records-officer'] })],
  })).token;
});

afterEach(() => {
  const failures = logLines.filter((line) => line.includes('"status":500'));
  logLines.length = 0;
  if (failures.length > 0) throw new Error(failures.join('\n').replace(/\\n\s+at [^"]*/g, '').slice(0, 800));
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('filing a Building Permit or a Certificate of Occupancy', () => {
  it('refuses one with no use or character of occupancy, saying what to choose', async () => {
    const response = await send('POST', '/applications', maria, building({}));

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      detail: 'Choose the use or character of occupancy.',
      errors: [{ pointer: '/form/occupancyGroup' }],
    });
  });

  it('refuses a Certificate of Occupancy with none, too', async () => {
    const response = await send('POST', '/applications', maria, building({}, { permitType: 'Certificate of Occupancy' }));

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toBe('Choose the use or character of occupancy.');
  });

  it('files one with a group, and keeps it on the form', async () => {
    const response = await send('POST', '/applications', maria, building({ occupancyGroup: 'D' }));

    expect(response.statusCode).toBe(201);
    expect(await formOf(response.json<{ id: string }>().id)).toMatchObject({ occupancyGroup: 'D' });
  });

  it('files "Others" with the use specified', async () => {
    const response = await send('POST', '/applications', maria,
      building({ occupancyGroup: 'other', occupancyOther: 'Columbarium' }));

    expect(response.statusCode).toBe(201);
    expect(await formOf(response.json<{ id: string }>().id))
      .toMatchObject({ occupancyGroup: 'other', occupancyOther: 'Columbarium' });
  });

  it('refuses a value that is not a group, and "Others" left unspecified', async () => {
    const unknown = await send('POST', '/applications', maria, building({ occupancyGroup: 'K' }));
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json()).toMatchObject({ errors: [{ pointer: '/form/occupancyGroup' }] });

    const unspecified = await send('POST', '/applications', maria, building({ occupancyGroup: 'other', occupancyOther: 'x' }));
    expect(unspecified.statusCode).toBe(422);
    expect(unspecified.json()).toMatchObject({ errors: [{ pointer: '/form/occupancyOther' }] });
  });

  it('does not ask it of other permit types, but checks a value one gives', async () => {
    const fence = { permitType: 'Fencing Permit', applicationAction: 'New', location: '12 Rizal Street' };

    expect((await send('POST', '/applications', maria, { ...fence, form: {} })).statusCode).toBe(201);
    expect((await send('POST', '/applications', maria, { ...fence, form: { occupancyGroup: 'Z' } })).statusCode)
      .toBe(422);
  });
});

describe('a draft', () => {
  it('may leave it unchosen, may not give a wrong one, and is refused at filing until chosen', async () => {
    const draft = await send('POST', '/applications', maria, building({}, { saveAsDraft: true }));
    expect(draft.statusCode).toBe(201);
    const id = draft.json<{ id: string }>().id;

    const wrong = await send('PATCH', `/applications/${id}`, maria, { form: { applyingAs: 'residential', occupancyGroup: 'Q' } });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json()).toMatchObject({ errors: [{ pointer: '/form/occupancyGroup' }] });

    const early = await send('POST', `/applications/${id}/submit`, maria);
    expect(early.statusCode).toBe(422);
    expect(early.json<{ detail: string }>().detail).toBe('Choose the use or character of occupancy.');

    const chosen = await send('PATCH', `/applications/${id}`, maria, { form: { applyingAs: 'residential', occupancyGroup: 'A' } });
    expect(chosen.statusCode).toBe(200);
    expect(await formOf(id)).toMatchObject({ occupancyGroup: 'A' });
    // Past the occupancy gate: what stops it now is the documents a Building
    // Permit still needs, which is the lifecycle's own precondition.
    const filed = await send('POST', `/applications/${id}/submit`, maria);
    expect(filed.json<{ detail?: string }>().detail).not.toBe('Choose the use or character of occupancy.');
  });

  it('refuses a wrong value even in a draft', async () => {
    const response = await send('POST', '/applications', maria,
      building({ occupancyGroup: 'other' }, { saveAsDraft: true }));

    expect(response.statusCode).toBe(422);
  });
});

describe('a walk-in filed at the counter', () => {
  const walkIn = (email: string, form: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    applicant: { firstName: 'Jose', lastName: 'Rizal', email },
    permitType: 'Building Permit', applicationAction: 'New', location: 'Purok 1, Poblacion',
    form: { applyingAs: 'residential', ...form }, ...extra,
  });

  it('follows the same rule', async () => {
    const missing = await send('POST', '/staff/applications', officer, walkIn('jose.1@example.ph', {}));
    expect(missing.statusCode).toBe(422);
    expect(missing.json<{ detail: string }>().detail).toBe('Choose the use or character of occupancy.');

    const filed = await send('POST', '/staff/applications', officer, walkIn('jose.2@example.ph', { occupancyGroup: 'E' }));
    expect(filed.statusCode).toBe(201);
  });

  it('may be drafted without it, and is not filed from the draft until it is chosen', async () => {
    const draft = await send('POST', '/staff/applications', officer,
      walkIn('jose.3@example.ph', {}, { saveAsDraft: true }));
    expect(draft.statusCode).toBe(201);

    const filed = await send('POST', `/staff/applications/${draft.json<{ applicationId: string }>().applicationId}/transitions`,
      officer, { to: 'Submitted' });
    expect(filed.statusCode).toBe(422);
    expect(filed.json<{ detail: string }>().detail).toBe('Choose the use or character of occupancy.');
  });
});
