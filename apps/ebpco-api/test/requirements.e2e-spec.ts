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
import { APPLICANT_SCOPES, StaffRole, scopesFor } from '../src/modules/identity/domain/account';
import { seedLguSettings } from './support/lgu-settings';

/**
 * TAB 09 — the checklist a permit type asks for.
 *
 * The rule that matters: THE CHECKLIST CHANGES, A FILED APPLICATION DOES NOT.
 * Someone who submitted everything asked of them in March cannot become
 * non-compliant in April because the LGU added a document.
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
let admin: string;
let officer: string;
let applicant: string;
let applicantAccount: string;
const logLines: string[] = [];

async function staffToken(role: StaffRole): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
    [id, `${role}-${id.slice(0, 8)}@lgu.gov.ph`],
  );
  await db.query('insert into account_roles (account_id, role) values ($1,$2)', [id, role]);
  return (await tokens.issueAccessToken({
    sub: id, sid: randomUUID(), kind: 'staff',
    scopes: [...scopesFor({ kind: 'staff', roles: [role] })],
  })).token;
}

const send = (
  method: 'GET' | 'PUT' | 'POST', url: string, bearer: string, payload?: Record<string, unknown>,
) => app.inject({
  method, url,
  headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': randomUUID() },
  ...(payload === undefined ? {} : { payload }),
});

const CHECKLIST = {
  documents: [
    { code: 'lot-plan', label: 'Lot Plan', description: 'Signed by a geodetic engineer.', required: true },
    { code: 'tax-clearance', label: 'Tax Clearance', description: '', required: true },
    { code: 'photos', label: 'Site Photographs', description: '', required: false },
  ],
};

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', (l) => logLines.push(l)), db);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  tokens = app.get(TokenService);
  admin = await staffToken('administrator');
  officer = await staffToken('records-officer');

  applicantAccount = randomUUID();
  await db.query(
    `insert into accounts (id, kind, email, email_normalised, password_hash)
     values ($1,'applicant','maria@example.ph','maria@example.ph','scrypt$1$1$1$a$b')`,
    [applicantAccount],
  );
  await db.query(
    `insert into applicants (id, account_id, first_name, last_name) values ($1,$2,'Maria','Santos')`,
    [randomUUID(), applicantAccount],
  );
  applicant = (await tokens.issueAccessToken({
    sub: applicantAccount, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;
});

afterEach(async () => {
  const failures = logLines.filter((line) => line.includes('"status":500'));
  logLines.length = 0;
  await app.close();
  await db.close();
  if (failures.length > 0) throw new Error(failures.join('\n').replace(/\\n\s+at [^"]*/g, '').slice(0, 800));
});

describe('publishing a checklist', () => {
  it('saves it and reads it back in the order the LGU set', async () => {
    // Not alphabetical, and not insertion order once anything has been edited.
    const response = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ documents: { code: string }[] }>().documents.map((d) => d.code))
      .toEqual(['lot-plan', 'tax-clearance', 'photos']);
  });

  it('replaces wholesale, so a document left out is a document dropped', async () => {
    // A diff API would let a client drop a requirement by forgetting to mention
    // it. Replacing makes the omission deliberate.
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);

    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [CHECKLIST.documents[0]],
    });

    const listed = await send('GET', '/staff/config/requirements/Fencing%20Permit', officer);
    expect(listed.json<{ documents: unknown[] }>().documents).toHaveLength(1);
  });

  it('keeps an optional document on the list rather than hiding it', async () => {
    // An applicant not told about an optional document cannot choose to bring it.
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);

    const listed = await send('GET', '/requirements/Fencing%20Permit', applicant);
    const photos = listed.json<{ documents: { code: string; required: boolean }[] }>()
      .documents.find((d) => d.code === 'photos');
    expect(photos).toMatchObject({ required: false });
  });

  it('serves a permit type whose name contains a slash (D-10)', async () => {
    // Two of the office's names contain a forward slash: 'Civil /
    // Structural Permit' and 'Zoning / Locational Clearance'. (Until
    // migration 047 consolidated them, the Renovation and Addition building
    // permit sub-types also did -- 'Building Permit' does not.) Migration
    // 033 made those names the primary key, and this route carries the
    // permit type in the PATH.
    //
    // A slash in a path segment is the one character that changes what the URL
    // MEANS rather than how it reads, so this is measured on the real router
    // rather than reasoned about. If %2F does not route, a citizen cannot see
    // what these permits require -- silently, as a 404 that looks like "no
    // checklist published".
    const encoded = encodeURIComponent('Civil / Structural Permit');
    expect(encoded).toBe('Civil%20%2F%20Structural%20Permit');

    const published = await send('PUT', `/staff/config/requirements/${encoded}`, admin, CHECKLIST);
    expect(published.statusCode).toBe(200);

    const listed = await send('GET', `/requirements/${encoded}`, applicant);
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ permitType: string }>().permitType).toBe('Civil / Structural Permit');
  });

  it('refuses two documents sharing a code', async () => {
    // A code is what survives a rename. Two documents sharing one is a
    // checklist that cannot be edited afterwards.
    const response = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [
        { code: 'lot-plan', label: 'Lot Plan', description: '', required: true },
        { code: 'lot-plan', label: 'Lot Plan (signed)', description: '', required: true },
      ],
    });

    expect(response.statusCode).toBe(422);
    expect(response.json<{ detail: string }>().detail).toMatch(/share the code/i);
  });

  it('refuses a permit type the LGU does not issue', async () => {
    expect((await send('PUT', '/staff/config/requirements/Interdimensional Portal', admin, CHECKLIST))
      .statusCode).toBe(404);
  });

  it('REFUSES an officer who handles applications but does not set the rules', async () => {
    // Deciding what every future applicant must bring is a different job from
    // handling one application.
    expect((await send('PUT', '/staff/config/requirements/Fencing%20Permit', officer, CHECKLIST))
      .statusCode).toBe(403);
  });

  it('lets an APPLICANT read it, because a checklist they cannot see is one they discover at a counter', async () => {
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);

    const response = await send('GET', '/requirements/Fencing%20Permit', applicant);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ documents: unknown[] }>().documents).toHaveLength(3);
  });

  it('still refuses an applicant the staff config path', async () => {
    expect((await send('GET', '/staff/config/requirements/Fencing%20Permit', applicant)).statusCode).toBe(403);
  });
});

describe('what a filed application was judged against', () => {
  const file = async (): Promise<string> => {
    const response = await send('POST', '/applications', applicant, {
      permitType: 'Fencing Permit', applicationAction: 'New', location: '12 Rizal Street',
      businessId: null, documentIds: [], form: {},
    });
    expect(response.statusCode).toBe(201);
    // `id`, not `applicationId` — the applicant-facing filing response returns
    // the whole application as the client will render it, not a receipt.
    return response.json<{ id: string }>().id;
  };

  it('captures the checklist at filing', async () => {
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);

    const applicationId = await file();

    const row = await db.query<{ required_documents: { code: string }[] }>(
      'select required_documents from applications where id = $1', [applicationId],
    );
    expect(row.rows[0]?.required_documents.map((d) => d.code))
      .toEqual(['lot-plan', 'tax-clearance', 'photos']);
  });

  it('DOES NOT REWRITE IT when the LGU changes the checklist afterwards', async () => {
    // The rule the whole design exists for. An applicant who submitted
    // everything asked of them cannot become non-compliant retroactively.
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, CHECKLIST);
    const applicationId = await file();

    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [
        ...CHECKLIST.documents,
        { code: 'barangay-clearance', label: 'Barangay Clearance', description: '', required: true },
      ],
    });

    const row = await db.query<{ required_documents: { code: string }[] }>(
      'select required_documents from applications where id = $1', [applicationId],
    );
    expect(row.rows[0]?.required_documents.map((d) => d.code)).not.toContain('barangay-clearance');
    // And a NEW application does pick it up.
    const later = await file();
    const newer = await db.query<{ required_documents: { code: string }[] }>(
      'select required_documents from applications where id = $1', [later],
    );
    expect(newer.rows[0]?.required_documents.map((d) => d.code)).toContain('barangay-clearance');
  });

  it('records an empty list when nothing has been published, rather than null', async () => {
    // A filed application always says what it was judged against, even when the
    // answer is "nothing was required yet" — which is a fact an officer needs.
    //
    // Migration 043 now seeds a real Fencing Permit checklist on every fresh
    // database (fixing a production bug where this table was always empty —
    // see that migration's own comment), so this test's own "nothing has
    // been published yet" premise no longer holds by default and is
    // restored here on purpose, scoped to this one test.
    await db.query("delete from document_requirements where permit_type = 'Fencing Permit'");

    const applicationId = await file();

    const row = await db.query<{ required_documents: unknown[] }>(
      'select required_documents from applications where id = $1', [applicationId],
    );
    expect(row.rows[0]?.required_documents).toEqual([]);
  });
});

describe('if-applicable documents and hard copies (migration 071)', () => {
  type Row = { code: string; required: boolean; description: string; hardCopies: number; hardCopyNote: string | null };
  // As migration 079 reworded it for any LGU.
  const BFP_NOTE = 'The BFP requires a hard copy. Submit it at the local BFP fire station.';
  const documentsOf = async (url: string, bearer = applicant): Promise<Row[]> =>
    (await send('GET', url, bearer)).json<{ documents: Row[] }>().documents;

  it('no longer requires the four documents a Building Permit needs only for some projects', async () => {
    const documents = await documentsOf('/requirements/Building%20Permit?applicationAction=New');
    const byCode = new Map(documents.map((row) => [row.code, row]));

    for (const code of ['bpnc-structural-design-analysis', 'bpnc-soil-analysis',
      'bpnc-construction-safety-health', 'bpnc-road-clearance']) {
      expect({ code, required: byCode.get(code)?.required }).toEqual({ code, required: false });
    }
    expect(byCode.get('bpnc-road-clearance')?.description).toBe('Issued by DPWH or the Provincial Engineering Office. '
      + 'Only if the project is along, or opens onto, a national or provincial road.');
    expect(byCode.get('bpnc-soil-analysis')?.description)
      // Without the "Only if applicable: " the tag already says (migration 073).
      .toBe('When the structural design or the Building Official calls for it.');
    // Still required: the documents every Building Permit needs.
    expect(byCode.get('bpnc-design-plans')?.required).toBe(true);

    const amendment = await documentsOf('/requirements/Building%20Permit?applicationAction=Amendment');
    expect(amendment.find((row) => row.code === 'addition-struct-plan')?.required).toBe(false);
  });

  it('asks one hard copy of the BFP documents and none of the rest, on every read', async () => {
    for (const action of ['New', 'Renewal', 'Amendment']) {
      const documents = await documentsOf(`/requirements/Building%20Permit?applicationAction=${action}`);
      const fire = documents.filter((row) => row.code === 'bpnc-fire-safety-clearance' || row.code === 'fsec');
      expect({ action, fire: fire.map((row) => [row.hardCopies, row.hardCopyNote]) })
        .toEqual({ action, fire: [[1, BFP_NOTE]] });
      expect(documents.filter((row) => !fire.includes(row)).every((row) => row.hardCopies === 0 && row.hardCopyNote === null))
        .toBe(true);
    }
    const occupancy = await documentsOf('/requirements/Certificate%20of%20Occupancy', officer);
    expect(occupancy.find((row) => row.code === 'coo-fsccr')).toMatchObject({ hardCopies: 1, hardCopyNote: BFP_NOTE });

    const staff = await documentsOf('/staff/config/requirements/Building%20Permit?applicationAction=New', officer);
    expect(staff.find((row) => row.code === 'bpnc-fire-safety-clearance'))
      .toMatchObject({ hardCopies: 1, hardCopyNote: BFP_NOTE });
  });

  it('saves the hard copies an administrator sets, and keeps them when an older editor leaves them out', async () => {
    const saved = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [
        { ...CHECKLIST.documents[0], hardCopies: 2, hardCopyNote: 'Two signed and sealed sets.' },
        { ...CHECKLIST.documents[1], hardCopies: 0, hardCopyNote: '   ' },
      ],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<{ documents: Row[] }>().documents.map((row) => [row.code, row.hardCopies, row.hardCopyNote]))
      .toEqual([['lot-plan', 2, 'Two signed and sealed sets.'], ['tax-clearance', 0, null]]);

    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [CHECKLIST.documents[0], CHECKLIST.documents[2]],
    });
    const after = await documentsOf('/requirements/Fencing%20Permit');
    expect(after.map((row) => [row.code, row.hardCopies, row.hardCopyNote]))
      .toEqual([['lot-plan', 2, 'Two signed and sealed sets.'], ['photos', 0, null]]);

    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [{ ...CHECKLIST.documents[0], hardCopies: 0, hardCopyNote: null }],
    });
    expect((await documentsOf('/requirements/Fencing%20Permit'))[0]).toMatchObject({ hardCopies: 0, hardCopyNote: null });
  });

  it('refuses a number of copies outside 0 to 20, and a note over 200 characters', async () => {
    const tooMany = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [{ ...CHECKLIST.documents[0], hardCopies: 21 }],
    });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe('/documents/0/hardCopies');

    const halfCopy = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [{ ...CHECKLIST.documents[0], hardCopies: 1.5 }],
    });
    expect(halfCopy.statusCode).toBe(400);

    const longNote = await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [{ ...CHECKLIST.documents[0], hardCopyNote: 'x'.repeat(201) }],
    });
    expect(longNote.statusCode).toBe(400);
  });

  it('carries them in the checklist an application is filed against, and reads an older snapshot as 071 set them', async () => {
    await send('PUT', '/staff/config/requirements/Fencing%20Permit', admin, {
      documents: [{ ...CHECKLIST.documents[0], hardCopies: 3, hardCopyNote: 'Three sets.' }],
    });
    const filed = await send('POST', '/applications', applicant, {
      permitType: 'Fencing Permit', applicationAction: 'New', location: '12 Rizal Street', form: {},
    });
    const applicationId = filed.json<{ id: string }>().id;
    const snapshot = await db.query<{ required_documents: Row[] }>(
      'select required_documents from applications where id = $1', [applicationId]);
    expect(snapshot.rows[0]?.required_documents[0]).toMatchObject({ hardCopies: 3, hardCopyNote: 'Three sets.' });

    const read = async (): Promise<Row[]> => (await send('GET', `/applications/${applicationId}/requirements`, applicant))
      .json<{ requirements: Row[] }>().requirements;
    expect((await read())[0]).toMatchObject({ code: 'lot-plan', hardCopies: 3, hardCopyNote: 'Three sets.' });

    // A snapshot taken before 071 has neither field.
    await db.query('update applications set required_documents = $2 where id = $1', [applicationId, JSON.stringify([
      { code: 'lot-plan', label: 'Lot Plan', description: '', required: true, stage: 'OBO' },
      { code: 'fsec', label: 'FSEC', description: '', required: true, stage: 'Fire Safety' },
    ])]);
    expect((await read()).map((row) => [row.code, row.hardCopies, row.hardCopyNote]))
      .toEqual([['lot-plan', 0, null], ['fsec', 1, BFP_NOTE]]);
  });
});
