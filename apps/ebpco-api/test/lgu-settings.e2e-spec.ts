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
import { makeJpeg, makePdf, makePng } from '../src/modules/documents/domain/__fixtures__';
import { presetSettings } from './support/lgu-settings';

/**
 * The LGU as settings (docs/LGU-SETTINGS.md, migration 078): a new database
 * serves no LGU and refuses addresses until an administrator sets one; the
 * settings are validated field by field, audited, served to every client,
 * and announced on the staff live-updates feed; and a different LGU is a
 * matter of settings, not code.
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

const PASSWORD = 'The quiet Barangay hall, on Tuesday at 3pm!';

let app: NestFastifyApplication;
let db: SqlClient;
let admin: string;
let adminId: string;
let officer: string;
const logLines: string[] = [];

async function staffToken(role: StaffRole, fullName: string): Promise<{ token: string; id: string }> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash, full_name)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b',$3)`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`, fullName],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  const issued = await app.get(TokenService).issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  });
  return { token: issued.token, id };
}

const as = (token: string) => ({ authorization: `Bearer ${token}` });

const putSettings = (body: unknown, token = admin) =>
  app.inject({ method: 'PUT', url: '/staff/settings/lgu', headers: as(token), payload: body as Record<string, unknown> });

const upload = (url: string, fileName: string, bytes: Buffer, token = admin) =>
  app.inject({ method: 'PUT', url, headers: as(token), payload: { fileName, contentBase64: bytes.toString('base64') } });

const register = (email: string, address: Record<string, string>) => app.inject({
  method: 'POST', url: '/auth/register',
  payload: { firstName: 'Maria', lastName: 'Santos', email, mobileNumber: '09171234567', password: PASSWORD, ...address },
});

/** The preset with one group changed. */
const castilla = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({ ...presetSettings(), ...changes });

const pointers = (response: { json: () => unknown }): string[] =>
  ((response.json() as { errors?: { pointer: string }[] }).errors ?? []).map((error) => error.pointer);

beforeAll(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', (l) => logLines.push(l)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  ({ token: admin, id: adminId } = await staffToken('administrator', 'Ana Administrator'));
  ({ token: officer } = await staffToken('receiving-officer', 'Rico Receiving'));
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

describe('before an LGU is set up', () => {
  it('serves the defaults, with no LGU and no barangays', async () => {
    const lgu = await app.inject({ method: 'GET', url: '/lgu' });
    expect(lgu.statusCode).toBe(200);
    expect(lgu.headers['cache-control']).toBe('public, max-age=60');
    expect(lgu.json()).toMatchObject({
      configured: false, systemName: 'eBPCO', lgu: null, seal: null, photo: null, forms: {},
      numberFormats: { permit: '{PREFIX}-{YYYY}-{SEQ:6}', application: 'E-BPCO-{YYYY}-{SEQ:6}', orderOfPayment: 'OP-{YYYY}-{SEQ:6}' },
    });
    expect((await app.inject({ method: 'GET', url: '/lgu/barangays' })).json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/lgu/seal' })).statusCode).toBe(404);
  });

  it('refuses an address with 409 lgu-not-configured, and still registers someone who gives none', async () => {
    const refused = await register('early@example.ph', { barangay: 'Poblacion', city: 'Castilla', province: 'Sorsogon' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ type: '/problems/lgu-not-configured' });

    expect((await register('no-address@example.ph', {})).statusCode).toBe(202);
  });

  it('refuses a records import with the same 409', async () => {
    const records = await staffToken('records-officer', 'Rhea Records');
    const response = await app.inject({
      method: 'POST', url: '/staff/imports/check', headers: as(records.token),
      payload: {
        kind: 'permits',
        rows: [{ rowNumber: 2, permitType: 'Building Permit', permitNumber: 'BP-2019-0001', dateIssued: '2019-01-02',
          surname: 'Cruz', givenName: 'Ana', barangay: 'Poblacion' }],
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ type: '/problems/lgu-not-configured' });
  });
});

describe('PUT /staff/settings/lgu refuses what it cannot use, pointing at the field', () => {
  it('is an administrator\'s, not every officer\'s', async () => {
    expect((await putSettings(castilla(), officer)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/staff/settings/lgu', headers: as(officer) })).statusCode).toBe(403);
  });

  it('refuses a code that is not a city or municipality', async () => {
    const malformed = await putSettings(castilla({ psgcCode: '56206' }));
    expect(malformed.statusCode).toBe(422);
    expect(pointers(malformed)).toEqual(['/psgcCode']);

    // A province's code is nine digits too, and is not an LGU.
    const province = await putSettings(castilla({ psgcCode: '056200000' }));
    expect(province.statusCode).toBe(422);
    expect(province.json()).toMatchObject({ type: '/problems/validation-failed' });
    expect(pointers(province)).toEqual(['/psgcCode']);
  });

  it('refuses a primary colour white text cannot be read on, saying why', async () => {
    const response = await putSettings(castilla({ colours: { primary: '#ff9999', deep: '#5c0b12', accent: '#ffe096' } }));
    expect(response.statusCode).toBe(422);
    const body = response.json<{ errors: { pointer: string; message: string }[] }>();
    expect(body.errors).toEqual([{ pointer: '/colours/primary', message: expect.stringContaining('4.5:1') }]);

    const notAColour = await putSettings(castilla({ colours: { primary: 'red', deep: '#5c0b12', accent: '#ffe096' } }));
    expect(pointers(notAColour)).toEqual(['/colours/primary']);
  });

  it('refuses number formats that break the rules, each at its own pointer', async () => {
    const response = await putSettings(castilla({
      numberFormats: { permit: 'BP-{YYYY}-{SEQ:6}', application: 'E-BPCO-{SEQ:6}', orderOfPayment: 'op-{YYYY}-{SEQ:6}' },
    }));
    expect(response.statusCode).toBe(422);
    expect(pointers(response).sort()).toEqual(['/numberFormats/application', '/numberFormats/orderOfPayment', '/numberFormats/permit']);
  });

  it('takes exactly the six office keys, each office named', async () => {
    const offices = castilla().offices as Record<string, unknown>;
    const extra = await putSettings(castilla({ offices: { ...offices, library: { name: 'Library' } } }));
    expect(extra.statusCode).toBe(422);
    expect(pointers(extra)).toEqual(['/offices']);

    const { fire: _fire, ...withoutFire } = offices;
    const missing = await putSettings(castilla({ offices: withoutFire }));
    expect(pointers(missing)).toEqual(['/offices/fire']);

    const unnamed = await putSettings(castilla({ offices: { ...offices, obo: { name: '' } } }));
    expect(pointers(unnamed)).toEqual(['/offices/obo/name']);
  });

  it('refuses a short code that is not 2 to 6 capitals, and an unknown field', async () => {
    expect(pointers(await putSettings(castilla({ shortCode: 'cas' })))).toEqual(['/shortCode']);
    expect((await putSettings(castilla({ mayorName: 'X' }))).statusCode).toBe(422);
  });

  it('saved nothing while refusing', async () => {
    expect((await app.inject({ method: 'GET', url: '/lgu' })).json()).toMatchObject({ configured: false });
  });
});

describe('setting the LGU', () => {
  it('saves the settings, answers with them, and audits the change', async () => {
    const before = await app.inject({ method: 'GET', url: '/staff/changes', headers: as(officer) });
    const saved = await putSettings(castilla());
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      configured: true, shortCode: 'CAS', updatedBy: 'Ana Administrator', updatedAt: expect.any(String),
      lgu: {
        psgcCode: '056206000', name: 'Castilla', kind: 'municipality', officialName: 'Municipality of Castilla',
        province: { code: '056200000', name: 'Sorsogon' },
        region: { code: '050000000', name: 'Bicol Region', short: 'Region V' },
      },
    });

    const audit = await db.query<{ action: string; subject_type: string; actor_account_id: string }>(
      `select action, subject_type, actor_account_id from audit_events where subject_type = 'lgu-settings'`);
    expect(audit.rows).toEqual([{ action: 'lgu-settings.configured', subject_type: 'lgu-settings', actor_account_id: adminId }]);

    // Open portals pick it up: the staff live-updates topic moved, and only it
    // among the shared ones.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const after = await app.inject({ method: 'GET', url: '/staff/changes', headers: as(officer) });
    const t0 = before.json<{ t: Record<string, string> }>().t;
    const t1 = after.json<{ t: Record<string, string> }>().t;
    expect(t1['settings']).not.toBe(t0['settings']);
    expect(t1['applications']).toBe(t0['applications']);
  });

  it('serves the public shape every client reads', async () => {
    const lgu = (await app.inject({ method: 'GET', url: '/lgu' })).json<Record<string, unknown>>();
    expect(Object.keys(lgu).sort()).toEqual([
      'colours', 'configured', 'contact', 'forms', 'lgu', 'numberFormats', 'offices', 'photo', 'seal',
      'shortCode', 'signatories', 'systemName', 'tagline',
    ]);
    expect(lgu).toMatchObject({
      systemName: 'eBPCO',
      colours: { primary: '#c81e2c', deep: '#5c0b12', accent: '#ffe096' },
      contact: { zipCode: '4713', website: 'https://www.castillasorsogon.gov.ph' },
      offices: { fire: { name: 'Bureau of Fire Protection – Castilla Fire Station', shortName: 'BFP Castilla' } },
      signatories: { obo: { name: '', title: 'Building Official' } },
    });
    // Nothing an administrator's screen alone needs.
    expect(lgu).not.toHaveProperty('updatedBy');

    const barangays = (await app.inject({ method: 'GET', url: '/lgu/barangays' })).json<{ code: string; name: string }[]>();
    expect(barangays).toHaveLength(34);
    expect(barangays[0]).toEqual({ code: '056206001', name: 'Amomonting' });
    expect(barangays.map((b) => b.name)).toEqual([...barangays.map((b) => b.name)].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it('checks an address against it, in any case or spacing, and keeps the PSGC spelling', async () => {
    expect((await register('lower@example.ph', {
      barangay: '  bagong   sirang ', city: 'castilla', province: 'SORSOGON',
    })).statusCode).toBe(202);
    const row = await db.query<{ barangay: string; city: string; province: string }>(
      `select ap.barangay, ap.city, ap.province from applicants ap join accounts a on a.id = ap.account_id
        where a.email = 'lower@example.ph'`);
    expect(row.rows[0]).toEqual({ barangay: 'Bagong Sirang', city: 'Castilla', province: 'Sorsogon' });

    const wrong = await register('wrong@example.ph', { barangay: 'Makati', city: 'Bulan', province: 'Sorsogon' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({
      errors: [
        { pointer: '/barangay', message: '"Makati" is not a barangay of Castilla' },
        { pointer: '/city', message: 'must be Castilla' },
      ],
    });
  });

  it('records a second save as a change, with what it replaced', async () => {
    const changed = await putSettings(castilla({ tagline: 'Building permits online' }));
    expect(changed.statusCode).toBe(200);
    const audit = await db.query<{ before_state: { tagline: string } }>(
      `select before_state from audit_events where action = 'lgu-settings.changed'`);
    expect(audit.rows[0]?.before_state.tagline).toBe('Electronic Building Permit and Certificate of Occupancy');
  });
});

describe('the seal, the photo and the forms', () => {
  it('stores a PNG seal, advertises it with a version, and serves it', async () => {
    const png = makePng({ width: 64, height: 64 });
    const put = await upload('/staff/settings/lgu/seal', 'seal.png', png);
    expect(put.statusCode).toBe(200);
    const url = put.json<{ seal: { url: string } }>().seal.url;
    expect(url).toMatch(/^\/lgu\/seal\?v=[0-9a-f]{16}$/);
    expect((await app.inject({ method: 'GET', url: '/lgu' })).json()).toMatchObject({ seal: { url } });

    const kept = await app.inject({ method: 'GET', url });
    expect(kept.statusCode).toBe(200);
    expect(kept.headers['content-type']).toBe('image/png');
    expect(kept.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(kept.headers['x-content-type-options']).toBe('nosniff');
    expect(kept.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(kept.rawPayload.subarray(0, 8)).toEqual(png.subarray(0, 8));

    // Without the current version: only the minute any public answer is kept.
    expect((await app.inject({ method: 'GET', url: '/lgu/seal' })).headers['cache-control']).toBe('public, max-age=60');
    expect((await app.inject({ method: 'GET', url: '/lgu/seal?v=0000000000000000' })).headers['cache-control'])
      .toBe('public, max-age=60');

    const audit = await db.query(`select 1 from audit_events where action = 'lgu-settings.file-changed'`);
    expect(audit.rows).toHaveLength(1);
  });

  it('refuses a seal that is not an image, or too large', async () => {
    const pdf = await upload('/staff/settings/lgu/seal', 'seal.pdf', makePdf());
    expect(pdf.statusCode).toBe(400);
    expect(pointers(pdf)).toEqual(['/contentBase64']);

    const huge = Buffer.concat([makePng(), Buffer.alloc(1024 * 1024 + 1)]);
    const tooLarge = await upload('/staff/settings/lgu/seal', 'seal.png', huge);
    expect(tooLarge.statusCode).toBe(400);
    expect(tooLarge.json<{ errors: { message: string }[] }>().errors[0]?.message).toContain('1MB');

    const renamed = await upload('/staff/settings/lgu/seal', 'seal.jpg', makePng());
    expect(renamed.statusCode).toBe(400);
  });

  it('stores a JPEG photo, and removes it again', async () => {
    expect((await upload('/staff/settings/lgu/photo', 'hall.jpg', makeJpeg())).statusCode).toBe(200);
    const served = await app.inject({ method: 'GET', url: '/lgu/photo' });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/jpeg');

    expect((await app.inject({ method: 'DELETE', url: '/staff/settings/lgu/photo', headers: as(admin) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/lgu/photo' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/lgu' })).json()).toMatchObject({ photo: null });
  });

  it('stores a PDF per form, by the permit type\'s own name, slashes and all', async () => {
    const key = 'Civil / Structural Permit';
    const path = `/staff/settings/lgu/forms/${encodeURIComponent(key)}`;
    const put = await upload(path, 'Civil - Structural Permit.pdf', makePdf());
    expect(put.statusCode).toBe(200);
    const url = put.json<{ forms: Record<string, { url: string }> }>().forms[key]?.url;
    expect(url).toMatch(/^\/lgu\/forms\/Civil%20%2F%20Structural%20Permit\?v=[0-9a-f]{16}$/);

    const served = await app.inject({ method: 'GET', url: url! });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('application/pdf');
    expect(served.headers['content-disposition']).toBe('inline; filename="Civil - Structural Permit.pdf"');

    expect((await upload(`/staff/settings/lgu/forms/${encodeURIComponent('Building Permit')}`, 'bp.png', makePng())).statusCode)
      .toBe(400);
    expect((await upload('/staff/settings/lgu/forms/Library%20Card', 'x.pdf', makePdf())).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/lgu/forms/checklist' })).statusCode).toBe(404);

    expect((await app.inject({ method: 'DELETE', url: path, headers: as(admin) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/lgu/forms/${encodeURIComponent(key)}` })).statusCode).toBe(404);
  });

  it('removes the seal', async () => {
    expect((await app.inject({ method: 'DELETE', url: '/staff/settings/lgu/seal', headers: as(admin) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/lgu/seal' })).statusCode).toBe(404);
  });

  it('is an administrator\'s to change', async () => {
    expect((await upload('/staff/settings/lgu/seal', 'seal.png', makePng(), officer)).statusCode).toBe(403);
  });
});

describe('the national list, for choosing the LGU', () => {
  it('lists regions, provinces, cities and municipalities, and barangays', async () => {
    const regions = (await app.inject({ method: 'GET', url: '/staff/places/regions', headers: as(admin) }))
      .json<{ code: string; name: string; short: string }[]>();
    expect(regions).toHaveLength(17);
    expect(regions).toContainEqual({ code: '050000000', name: 'Bicol Region', short: 'Region V' });
    expect(regions).toContainEqual({ code: '130000000', name: 'National Capital Region', short: 'NCR' });

    const provinces = (await app.inject({ method: 'GET', url: '/staff/places/provinces?region=050000000', headers: as(admin) }))
      .json<{ name: string }[]>();
    expect(provinces.map((p) => p.name)).toEqual(['Albay', 'Camarines Norte', 'Camarines Sur', 'Catanduanes', 'Masbate', 'Sorsogon']);

    const lgus = (await app.inject({ method: 'GET', url: '/staff/places/lgus?province=056200000', headers: as(admin) }))
      .json<{ code: string; name: string; kind: string; officialName: string }[]>();
    expect(lgus).toHaveLength(15);
    expect(lgus).toContainEqual(expect.objectContaining({
      code: '056216000', name: 'City of Sorsogon', kind: 'city', officialName: 'City of Sorsogon',
    }));

    const barangays = await app.inject({ method: 'GET', url: '/staff/places/barangays?lgu=056216000', headers: as(admin) });
    expect(barangays.json<unknown[]>()).toHaveLength(64);
    expect((await app.inject({ method: 'GET', url: '/staff/places/barangays', headers: as(admin) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/staff/places/barangays?lgu=999999999', headers: as(admin) })).statusCode)
      .toBe(404);
    expect((await app.inject({ method: 'GET', url: '/staff/places/regions', headers: as(officer) })).statusCode).toBe(403);
  });
});

describe('another LGU is a matter of settings', () => {
  it('serves a city, with its own barangays, and checks addresses against them', async () => {
    const saved = await putSettings(castilla({ psgcCode: '056216000', shortCode: 'SOR' }));
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      lgu: {
        name: 'City of Sorsogon', kind: 'city', officialName: 'City of Sorsogon',
        province: { name: 'Sorsogon' }, region: { short: 'Region V' },
      },
    });
    const barangays = (await app.inject({ method: 'GET', url: '/lgu/barangays' })).json<{ name: string }[]>();
    expect(barangays).toHaveLength(64);

    // A Castilla barangay is no longer one of this LGU's.
    const castillan = await register('bonga@example.ph', { barangay: 'Bonga', city: 'City of Sorsogon', province: 'Sorsogon' });
    expect(castillan.statusCode).toBe(400);
    expect(castillan.json()).toMatchObject({
      errors: [{ pointer: '/barangay', message: '"Bonga" is not a barangay of City of Sorsogon' }],
    });

    // Punctuation is spacing too: "Almendras-Cogon (Pob.)".
    expect((await register('city@example.ph', {
      barangay: 'almendras cogon pob', city: 'city of sorsogon', province: 'Sorsogon',
    })).statusCode).toBe(202);
    const row = await db.query<{ barangay: string; city: string }>(
      `select ap.barangay, ap.city from applicants ap join accounts a on a.id = ap.account_id where a.email = 'city@example.ph'`);
    expect(row.rows[0]).toEqual({ barangay: 'Almendras-Cogon (Pob.)', city: 'City of Sorsogon' });
  });

  it('names a Metro Manila city\'s district as its province, and its region by both names', async () => {
    const saved = await putSettings(castilla({ psgcCode: '137605000', shortCode: 'PSY' }));
    expect(saved.json()).toMatchObject({
      lgu: {
        name: 'Pasay City', kind: 'city', officialName: 'City of Pasay',
        province: { code: '137600000', name: 'Fourth District' },
        region: { code: '130000000', name: 'National Capital Region', short: 'NCR' },
      },
    });
  });
});
