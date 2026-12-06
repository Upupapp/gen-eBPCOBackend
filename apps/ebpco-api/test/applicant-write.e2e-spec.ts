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
 * An applicant filing, uploading, paying and withdrawing — over HTTP.
 *
 * Until this TAB the mobile app could read everything and file nothing. What is
 * asserted here is the write half: that a replay files once, that an applicant
 * cannot write against someone else's record, and that the refusals say
 * something the applicant can act on.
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
let tokens: TokenService;
let maria: string;
let jose: string;

const MARIA = randomUUID();
const JOSE = randomUUID();

const token = async (accountId: string): Promise<string> =>
  (await tokens.issueAccessToken({
    sub: accountId, sid: randomUUID(), kind: 'applicant', scopes: [...APPLICANT_SCOPES],
  })).token;

const post = (url: string, bearer: string, payload: Record<string, unknown> = {}, key: string = randomUUID()) =>
  app.inject({
    method: 'POST', url,
    headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': key },
    payload,
  });

const get = (url: string, bearer: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });

const patch = (url: string, bearer: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'PATCH', url, headers: { authorization: `Bearer ${bearer}` }, payload });

/** A minimal, valid PDF the malware scanner and inspector will accept. */
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

const submission = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  permitType: 'Fencing Permit',
  applicationAction: 'New',
  location: '12 Rizal Street, Poblacion Uno',
  ...overrides,
});

beforeEach(async () => {
  db = await PgliteClient.create();
  await migrate(db, loadMigrations(join(__dirname, '../db/migrations')));
  // The LGU these tests' addresses and wording are in (docs/LGU-SETTINGS.md).
  await seedLguSettings(db);
  app = await createApp(loadConfig(ENV), new StructuredLogger('error', () => undefined), db);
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
  maria = await token(MARIA);
  jose = await token(JOSE);
});

afterEach(async () => {
  await app.close();
});

const count = async (sql: string, values: unknown[] = []): Promise<number> =>
  Number((await db.query<{ n: string }>(sql, values)).rows[0]?.n ?? 0);

describe('filing an application', () => {
  it('returns the whole application, in the shape a GET would give', async () => {
    // So a client does not have to build a half-record from a creation
    // response and then reconcile it with the next fetch.
    const response = await post('/applications', maria, submission());

    expect(response.statusCode).toBe(201);
    const body = response.json<{ referenceNumber: string; applicantStatus: string; payment: unknown }>();
    expect(body.referenceNumber).toMatch(/^E-BPCO-2026-\d{6}$/);
    expect(body.applicantStatus).toBe('Submitted');
    expect(body.payment).toEqual({ status: 'Not Yet Available' });
  });

  it('gives the site barangay and street back on every read, so a reopened draft needs no parsing', async () => {
    const filed = await post('/applications', maria,
      submission({ location: undefined, siteBarangay: 'Lumil', siteStreet: '12 Rizal St.' }));
    expect(filed.statusCode).toBe(201);
    const id = filed.json<{ id: string }>().id;

    for (const view of [filed.json<Record<string, unknown>>(),
      (await get(`/applications/${id}`, maria)).json<Record<string, unknown>>()]) {
      expect(view).toMatchObject({
        siteBarangay: 'Lumil', siteStreet: '12 Rizal St.', location: '12 Rizal St., Barangay Lumil, San Jose, Batangas',
      });
    }
  });

  it('stores what the applicant typed, which it used to discard', async () => {
    // `form` reached the controller, was parsed, and was dropped. An officer
    // opening the application saw a permit type, a location and a stack of
    // documents, and none of the fifteen screens the applicant had filled in.
    const answers = { lotArea: 240, storeys: 2, engineer: 'Ana Dela Cruz, PRC 0012345' };

    const filed = await post('/applications', maria, submission({ form: answers }));

    expect(filed.statusCode).toBe(201);
    const row = await db.query<{ form: Record<string, unknown> }>(
      'select form from applications where id = $1', [filed.json<{ id: string }>().id],
    );
    expect(row.rows[0]!.form).toEqual(answers);
  });

  it('refuses a form larger than the limit, pointing at the form', async () => {
    // An endpoint accepting arbitrary JSON with no bounds accepts a
    // ten-megabyte nested object.
    const response = await post('/applications', maria, submission({
      form: { notes: 'x'.repeat(300_000) },
    }));

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].pointer).toBe('/form');
  });

  it('points at the field an applicant has to go back to', async () => {
    // "Some answers are not valid" sends someone back through fifteen screens.
    const response = await post('/applications', maria, submission({
      form: { scope: { fencing: { material: 'x'.repeat(9_000) } } },
    }));

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].pointer).toBe('/form/scope/fencing/material');
  });

  it('refuses a filing with no Idempotency-Key', async () => {
    // The mobile client queues these offline and replays them, so a replay is
    // the normal case rather than an edge one.
    const response = await app.inject({
      method: 'POST', url: '/applications',
      headers: { authorization: `Bearer ${maria}` },
      payload: submission(),
    });

    expect(response.statusCode).toBe(400);
  });

  it('refuses a key that is not a UUID', async () => {
    // A client sending "1" every time would file once and silently replay for
    // ever.
    const response = await post('/applications', maria, submission(), 'my-key');

    expect(response.statusCode).toBe(400);
  });

  it('files exactly once however many times the queue replays it', async () => {
    const key = randomUUID();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await post('/applications', maria, submission(), key);
    }

    expect(await count('select count(*) as n from applications')).toBe(1);
  });

  it('refuses a staff token', async () => {
    const officer = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','o@lgu.gov.ph','o@lgu.gov.ph','scrypt$1$1$1$a$b')`, [officer],
    );
    const staff = (await tokens.issueAccessToken({
      sub: officer, sid: randomUUID(), kind: 'staff', scopes: [...scopesFor({ kind: 'staff', roles: ['records-officer'] })],
    })).token;

    expect((await post('/applications', staff, submission())).statusCode).toBe(403);
  });

  it('says which permit type it does not issue', async () => {
    const response = await post('/applications', maria, submission({ permitType: 'Time Machine' }));

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toContain('Time Machine');
  });
});

describe('uploading a document', () => {
  it('accepts a file and reports what metadata was stripped', async () => {
    // A photograph of a plan carries GPS coordinates of the site and the device
    // that took it. An applicant is entitled to know the LGU removed them —
    // both because it is their data and because it explains why the file is not
    // byte-identical.
    const response = await post('/documents', maria, {
      fileName: 'lot-plan.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toHaveProperty('removedMetadata');
  });

  it('refuses something that is not base64', async () => {
    const response = await post('/documents', maria, {
      fileName: 'x.pdf', label: 'Lot plan', contentBase64: '!!!not base64!!!',
    });

    expect(response.statusCode).toBe(400);
  });

  it('keeps what the document says about its own origin (migration 051)', async () => {
    // The Admin Portal's intake asks the officer for these three and, until
    // now, sent none of them because two had no column. A form that collects
    // what it cannot keep is a form that lies to whoever fills it in.
    const response = await post('/documents', maria, {
      fileName: 'barangay-clearance.pdf', label: 'Barangay Clearance', contentBase64: PDF.toString('base64'),
      issuingOffice: 'Barangay Balagtasin', issuedOn: '2026-08-01', expiresOn: '2027-08-01',
    });

    expect(response.statusCode).toBe(201);
    const stored = await db.query<{ issuing_office: string; issued_on: string; expires_on: string }>(
      `select issuing_office, to_char(issued_on, 'YYYY-MM-DD') as issued_on,
              to_char(expires_on, 'YYYY-MM-DD') as expires_on
         from documents where id = $1`,
      [response.json<{ documentId: string }>().documentId],
    );
    expect(stored.rows[0]).toEqual({
      issuing_office: 'Barangay Balagtasin', issued_on: '2026-08-01', expires_on: '2027-08-01',
    });
  });

  it('refuses a document that expires before it was issued', async () => {
    const response = await post('/documents', maria, {
      fileName: 'backwards.pdf', label: 'Barangay Clearance', contentBase64: PDF.toString('base64'),
      issuedOn: '2026-08-01', expiresOn: '2026-07-01',
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response.json())).toContain('/expiresOn');
  });

  it('refuses a date that is not a calendar date', async () => {
    const response = await post('/documents', maria, {
      fileName: 'x.pdf', label: 'Barangay Clearance', contentBase64: PDF.toString('base64'),
      issuedOn: '08/01/2026',
    });

    expect(response.statusCode).toBe(400);
  });

  it('attaches an uploaded document to a filing', async () => {
    const upload = await post('/documents', maria, {
      fileName: 'lot-plan.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;

    const filed = await post('/applications', maria, submission({ documentIds: [documentId] }));

    expect(filed.statusCode).toBe(201);
    const applicationId = filed.json<{ id: string }>().id;
    expect(await count(
      'select count(*) as n from documents where application_id = $1', [applicationId],
    )).toBe(1);
  });

  it('refuses to attach someone else’s document', async () => {
    const upload = await post('/documents', jose, {
      fileName: 'jose.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;

    const filed = await post('/applications', maria, submission({ documentIds: [documentId] }));

    expect(filed.statusCode).toBe(422);
    expect(filed.json().detail).toMatch(/not yours/i);
  });

  it('will not hand out a link to someone else’s document', async () => {
    const upload = await post('/documents', jose, {
      fileName: 'jose.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;

    expect((await get(`/documents/${documentId}/content`, maria)).statusCode).toBe(404);
  });
});

describe('downloading a document', () => {
  async function uploaded(): Promise<{ documentId: string; url: string }> {
    const upload = await post('/documents', maria, {
      fileName: 'lot-plan.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    // Checked here, not left to surface three lines later. An upload that fails
    // leaves `documentId` undefined and the failure then arrives as a 404 on
    // `/documents/undefined/content`, which names the wrong step: it reads as a
    // broken download route rather than an upload that never happened.
    if (upload.statusCode !== 201) {
      throw new Error(`upload failed: ${upload.statusCode} ${upload.body}`);
    }
    const documentId = upload.json<{ documentId: string }>().documentId;
    const link = await get(`/documents/${documentId}/content`, maria);
    if (link.statusCode !== 200) {
      throw new Error(`could not mint a link: ${link.statusCode} ${JSON.stringify(link.json())}`);
    }
    return { documentId, url: link.json<{ url: string }>().url };
  }

  it('actually serves the bytes, which the signed link never did', async () => {
    // `signedUrl` has always pointed at `/documents/content` and nothing served
    // it, so every link handed to an applicant answered 404 — no document could
    // be downloaded, and the integrity check behind it had never run outside a
    // test.
    const { url } = await uploaded();

    const response = await app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(PDF)).toBe(true);
  });

  it('needs no bearer token, because the signature IS the authorisation', async () => {
    // That is what a signed URL is for: a download fetched by a browser, an
    // image tag or a download manager, none of which carry one.
    const { url } = await uploaded();

    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
  });

  it('always serves as an attachment, never inline', async () => {
    // These are files an applicant uploaded, served from the API's own origin.
    // An HTML or SVG document rendered inline here is stored cross-site
    // scripting against every officer who opens it.
    const { url } = await uploaded();

    const response = await app.inject({ method: 'GET', url });

    expect(response.headers['content-disposition']).toMatch(/^attachment;/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('does not let a filename rewrite the response headers', async () => {
    // Applicants name their own files. A name containing a quote or a newline
    // would let the rest of the header be rewritten.
    const upload = await post('/documents', maria, {
      fileName: 'plan".pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;
    const url = (await get(`/documents/${documentId}/content`, maria)).json<{ url: string }>().url;

    const disposition = (await app.inject({ method: 'GET', url })).headers['content-disposition'];

    expect(disposition).toBe('attachment; filename="plan_.pdf"');
  });

  it('refuses a forged signature', async () => {
    const { url } = await uploaded();
    const forged = url.replace(/sig=[^&]*/, 'sig=forged');

    expect((await app.inject({ method: 'GET', url: forged })).statusCode).toBe(404);
  });

  it('refuses a link whose key was swapped for another document', async () => {
    // The signature covers the key, so pointing a valid signature at a
    // different object does not verify.
    const mine = await uploaded();
    const theirs = await post('/documents', jose, {
      fileName: 'jose.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const theirId = theirs.json<{ documentId: string }>().documentId;
    const theirKey = (await db.query<{ storage_key: string }>(
      'select storage_key from documents where id = $1', [theirId],
    )).rows[0]!.storage_key;

    const swapped = mine.url.replace(/key=[^&]*/, `key=${encodeURIComponent(theirKey)}`);

    expect((await app.inject({ method: 'GET', url: swapped })).statusCode).toBe(404);
  });

  it('refuses an expired link, and says to open the document again', async () => {
    const { url } = await uploaded();
    const expired = url.replace(/expires=\d+/, `expires=${Math.floor(Date.now() / 1000) - 10}`);

    // Re-signing is impossible without the key, so the signature no longer
    // matches either — both checks refuse it, which is the intended belt and
    // braces.
    expect((await app.inject({ method: 'GET', url: expired })).statusCode).toBe(404);
  });

  it('refuses once the document is quarantined, even inside the link’s window', async () => {
    // A document can be rejected by a rescan in the seconds after a link was
    // issued, and a link that keeps working after that is the one case where
    // these two minutes matter.
    const { documentId, url } = await uploaded();
    await db.query(`update documents set status = 'Rejected' where id = $1`, [documentId]);

    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });

  it('refuses when the stored bytes no longer match their checksum', async () => {
    // Serving them would hand an applicant a document the LGU can no longer
    // vouch for.
    const { documentId, url } = await uploaded();
    await db.query(
      `update documents set sha256 = $2 where id = $1`, [documentId, 'f'.repeat(64)],
    );

    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(500);
  });
});

describe('paying', () => {
  async function filed(): Promise<string> {
    return (await post('/applications', maria, submission())).json<{ id: string }>().id;
  }

  it('refuses before an Order of Payment exists, and says so specifically', async () => {
    // Not 404 and not 400. The application exists and the request is well
    // formed; what is missing is the assessment, and telling the applicant that
    // is the difference between them waiting and them calling the LGU.
    const applicationId = await filed();

    const response = await post(`/applications/${applicationId}/payments`, maria, {
      referenceNumber: 'BT-9931882', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/order of payment/i);
  });

  it('refuses to pay against someone else’s application', async () => {
    const applicationId = await filed();

    const response = await post(`/applications/${applicationId}/payments`, jose, {
      referenceNumber: 'BT-1', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    });

    expect(response.statusCode).toBe(404);
  });

  it('records proof once, however many times it is replayed', async () => {
    const applicationId = await filed();
    const orderId = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-1',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [orderId, applicationId, MARIA],
    );
    const key = randomUUID();
    const proof = {
      referenceNumber: 'BT-9931882', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    };

    await post(`/applications/${applicationId}/payments`, maria, proof, key);
    await post(`/applications/${applicationId}/payments`, maria, proof, key);

    expect(await count('select count(*) as n from payments')).toBe(1);
  });

  it('moves the application to Payment Submitted — the move nothing used to make', async () => {
    // Before this, PaymentService only ever wrote the `payments` row.
    // `Assessed -> Payment Submitted` is declared actors: ['applicant'] in
    // the lifecycle table (lifecycle.ts), so no staff route could ever make
    // this move either — a real payment sat recorded and the application
    // stuck at Assessed forever. See ApplicantWriteController.pay()'s own
    // comment.
    const applicationId = await filed();
    for (const status of ['Received', 'Document Verification', 'Under Evaluation', 'Assessed']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
    }
    const orderId = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-1',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [orderId, applicationId, MARIA],
    );

    const response = await post(`/applications/${applicationId}/payments`, maria, {
      referenceNumber: 'BT-9931882', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    });

    expect(response.statusCode).toBe(201);
    const row = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    );
    expect(row.rows[0]!.lifecycle_status).toBe('Payment Submitted');
  });

  it('still records the payment even when the application is not yet Assessed', async () => {
    // submitProof only requires an in-force Order of Payment, never a
    // particular lifecycle_status — so a payment can be genuinely recorded
    // while an officer has not yet made the separate move to Assessed. The
    // follow-on transition is best-effort and must never turn an already-
    // recorded payment into an error response.
    const applicationId = await filed();
    for (const status of ['Received', 'Document Verification', 'Under Evaluation']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
    }
    const orderId = randomUUID();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-1',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [orderId, applicationId, MARIA],
    );

    const response = await post(`/applications/${applicationId}/payments`, maria, {
      referenceNumber: 'BT-9931882', method: 'Bank Transfer',
      paidOn: '2026-08-20', amountCentavos: 682_000,
    });

    expect(response.statusCode).toBe(201);
    expect(await count('select count(*) as n from payments where application_id = $1', [applicationId])).toBe(1);
    const row = await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    );
    // Unmoved — the illegal-transition refusal was swallowed, not surfaced.
    expect(row.rows[0]!.lifecycle_status).toBe('Under Evaluation');
  });

  it('keeps the date paid and the bank reference, and refuses a future day (owner, ED-25/ED-30)', async () => {
    const applicationId = await filed();
    await db.query(
      `insert into orders_of_payment (id, application_id, number, filing_centavos, processing_centavos,
                                      architectural_centavos, structural_centavos, electrical_centavos,
                                      others_centavos, total_centavos, fee_schedule_version, assessed_by)
       values ($1,$2,'OP-1',50000,120000,0,512000,0,0,682000,'2026.1',$3)`,
      [randomUUID(), applicationId, MARIA],
    );
    const proof = { referenceNumber: 'BT-77', method: 'Bank Transfer', amountCentavos: 682_000 };

    const future = await post(`/applications/${applicationId}/payments`, maria, { ...proof, paidOn: '2999-01-01' });
    expect(future.statusCode).toBe(400);
    expect(JSON.stringify(future.json())).toContain('The date paid cannot be in the future.');
    const notADay = await post(`/applications/${applicationId}/payments`, maria, { ...proof, paidOn: '2026-02-30' });
    expect(notADay.statusCode).toBe(400);
    const onsite = await post(`/applications/${applicationId}/payments`, maria,
      { ...proof, method: 'Onsite', paidOn: '2026-08-20', bankReference: 'BPI 123' });
    expect(onsite.statusCode).toBe(400);

    const response = await post(`/applications/${applicationId}/payments`, maria,
      { ...proof, paidOn: '2026-08-20', bankReference: '  bpi 2026-0001 23 ' });
    expect(response.statusCode).toBe(201);
    const stored = await db.query<{ paid_on: string; bank_reference: string; bank_reference_key: string }>(
      `select to_char(paid_on, 'YYYY-MM-DD') as paid_on, bank_reference, bank_reference_key
         from payments where application_id = $1`, [applicationId]);
    expect(stored.rows[0]).toMatchObject({ paid_on: '2026-08-20', bank_reference_key: 'BPI2026000123' });

    const rows = (await get(`/applications/${applicationId}/payments`, maria))
      .json<ReadonlyArray<{ paidOn: string | null; bankReference: string | null }>>();
    expect(rows[0]).toMatchObject({ paidOn: '2026-08-20', bankReference: stored.rows[0]!.bank_reference });
  });
});

describe('withdrawing', () => {
  it('is allowed before fees are assessed', async () => {
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;

    const response = await post(`/applications/${applicationId}/cancel`, maria, { reason: 'Filed in error' });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('Cancelled');
  });

  it('is refused once fees have been assessed, and says where to go', async () => {
    // Decision E-4: past an Order of Payment, cancelling touches money the
    // applicant may already have transferred, and unwinding it is a treasury
    // operation rather than a button.
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;
    for (const status of ['Received', 'Document Verification', 'Under Evaluation', 'Assessed']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
    }

    const response = await post(`/applications/${applicationId}/cancel`, maria, {});

    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toMatch(/treasury/i);
  });

  it('is refused for someone else’s application', async () => {
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;

    expect((await post(`/applications/${applicationId}/cancel`, jose, {})).statusCode).toBe(404);
  });
});

describe('sending a returned application back to the office', () => {
  // The office returns an application by marking a document Revision Required
  // and moving the status — it never issues a Letter of Instruction — and only
  // the applicant may make the move back. Before this route, nothing could.
  async function returnedApplication(): Promise<{ applicationId: string; returnedId: string }> {
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;
    for (const status of ['Received', 'Document Verification', 'Revision Required']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
    }
    const returnedId = randomUUID();
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type, byte_size,
                              sha256, storage_key, status, requirement_code, review_status, review_remark,
                              reviewed_at)
       values ($1,$2,$3,'Survey Plan','plan.pdf','application/pdf',1024,$4,$5,'Pending','survey-plan',
               'Revision Required','Not signed by a licensed geodetic engineer.',now())`,
      [returnedId, applicationId, MARIA, 'a'.repeat(64), `objects/${returnedId}.pdf`],
    );
    return { applicationId, returnedId };
  }

  async function replace(applicationId: string, returnedId: string): Promise<void> {
    const id = randomUUID();
    await db.query(
      `insert into documents (id, application_id, uploaded_by, label, file_name, content_type, byte_size,
                              sha256, storage_key, status, requirement_code, supersedes_document_id)
       values ($1,$2,$3,'Survey Plan','plan-signed.pdf','application/pdf',2048,$4,$5,'Pending','survey-plan',$6)`,
      [id, applicationId, MARIA, 'b'.repeat(64), `objects/${id}.pdf`, returnedId],
    );
  }

  const statusOf = async (applicationId: string): Promise<string> =>
    (await db.query<{ lifecycle_status: string }>(
      'select lifecycle_status from applications where id = $1', [applicationId],
    )).rows[0]!.lifecycle_status;

  it('is refused while a returned document has not been replaced, and says what to do', async () => {
    const { applicationId } = await returnedApplication();

    const response = await post(`/applications/${applicationId}/resubmit`, maria);

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/not been replaced/i);
    expect(await statusOf(applicationId)).toBe('Revision Required');
  });

  it('puts it back in front of an officer once every returned document is replaced', async () => {
    const { applicationId, returnedId } = await returnedApplication();
    await replace(applicationId, returnedId);

    const response = await post(`/applications/${applicationId}/resubmit`, maria);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('Under Evaluation');
    expect(await statusOf(applicationId)).toBe('Under Evaluation');
  });

  it('is refused for an application the office has not returned', async () => {
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;

    const response = await post(`/applications/${applicationId}/resubmit`, maria);

    expect(response.statusCode).toBe(409);
    expect(response.json().detail).toMatch(/returned for changes/i);
  });

  it('is refused for someone else’s application', async () => {
    const { applicationId, returnedId } = await returnedApplication();
    await replace(applicationId, returnedId);

    expect((await post(`/applications/${applicationId}/resubmit`, jose)).statusCode).toBe(404);
    expect(await statusOf(applicationId)).toBe('Revision Required');
  });
});

describe('registering a business', () => {
  const business = {
    name: 'Aling Nena Sari-Sari Store', category: 'Retail', street: '12 Rizal Street',
    barangay: 'Poblacion Barangay I', city: 'San Jose', province: 'Batangas',
    registrationNumber: 'DTI-2024-004417', dateRegistered: '2024-01-15',
  };

  it('registers it to the caller, whatever the body says', async () => {
    // A body-supplied owner would be an endpoint for registering a business in
    // someone else's name.
    const response = await post('/businesses', maria, { ...business, ownerApplicantId: randomUUID() });

    expect(response.statusCode).toBe(400);
  });

  it('lists only the caller’s businesses', async () => {
    await post('/businesses', maria, business);
    await post('/businesses', jose, { ...business, name: 'Jose Hardware', registrationNumber: 'DTI-2024-000002' });

    const body = (await get('/businesses', maria)).json<{ data: { name: string }[] }>();

    expect(body.data.map((b) => b.name)).toEqual(['Aling Nena Sari-Sari Store']);
  });

  it('lets a filing reference it', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;

    const filed = await post('/applications', maria, submission({ businessId }));

    expect(filed.statusCode).toBe(201);
    expect(filed.json<{ businessName: string }>().businessName).toBe('Aling Nena Sari-Sari Store');
  });

  it('refuses a filing against someone else’s business', async () => {
    const businessId = (await post('/businesses', jose, business)).json<{ id: string }>().id;

    const filed = await post('/applications', maria, submission({ businessId }));

    expect(filed.statusCode).toBe(422);
  });

  it.each(['Construction', 'Transport', 'Agriculture'])(
    'registers a real %s business — the exact category that used to crash at the database',
    async (category) => {
      // Migration 041: `businessShape.category`'s zod enum accepted these
      // three, but the database's own `businesses_category_check` (migration
      // 003) still only knew the original six — so validation passed and the
      // insert then raised a raw "violates check constraint" 500. First
      // caught live, registering a real business through the Citizen Portal.
      const response = await post('/businesses', maria, { ...business, category, name: `${category} Co.` });

      expect(response.statusCode).toBe(201);
      expect(response.json<{ category: string }>().category).toBe(category);
    },
  );
});

describe('editing a business already on file', () => {
  const business = {
    name: 'Aling Nena Sari-Sari Store', category: 'Retail', street: '12 Rizal Street',
    barangay: 'Poblacion Barangay I', city: 'San Jose', province: 'Batangas',
    registrationNumber: 'DTI-2024-004417', dateRegistered: '2024-01-15',
  };

  it('corrects the owner-editable fields', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;

    const response = await patch(`/businesses/${businessId}`, maria, {
      name: 'Nena\'s Sari-Sari Store', category: 'Food Service',
      street: '14 Rizal Street', barangay: 'Poblacion Barangay I', city: 'San Jose', province: 'Batangas',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ name: string; category: string; street: string }>()).toMatchObject({
      name: 'Nena\'s Sari-Sari Store', category: 'Food Service', street: '14 Rizal Street',
    });
  });

  it('refuses a registration number that cannot be one (TC-24)', async () => {
    const response = await post('/businesses', maria, { ...business, registrationNumber: 'x' });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('registration number');
  });

  it('lets the owner correct the registration facts until an application is filed (TC-24)', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;

    const corrected = await patch(`/businesses/${businessId}`, maria, {
      ...business, registrationNumber: 'DTI-2024-004471', dateRegistered: '2024-01-16',
    });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json<{ registrationNumber: string; dateRegistered: string }>())
      .toMatchObject({ registrationNumber: 'DTI-2024-004471', dateRegistered: '2024-01-16' });

    await post('/applications', maria, submission({ businessId }));
    const afterFiling = await patch(`/businesses/${businessId}`, maria, {
      ...business, registrationNumber: 'DTI-2024-009999',
    });
    expect(afterFiling.statusCode).toBe(409);
  });

  it('answers 404, not 403, for someone else’s business', async () => {
    const businessId = (await post('/businesses', jose, business)).json<{ id: string }>().id;

    const response = await patch(`/businesses/${businessId}`, maria, {
      name: 'Hijacked', category: 'Retail', street: 'x', barangay: 'Poblacion Barangay I', city: 'x', province: 'x',
    });

    expect(response.statusCode).toBe(404);
  });
});

describe('deactivating a business', () => {
  const business = {
    name: 'Aling Nena Sari-Sari Store', category: 'Retail', street: '12 Rizal Street',
    barangay: 'Poblacion Barangay I', city: 'San Jose', province: 'Batangas',
    registrationNumber: 'DTI-2024-004417', dateRegistered: '2024-01-15',
  };

  it('marks it Inactive rather than deleting it', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;

    const response = await post(`/businesses/${businessId}/deactivate`, maria);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('Inactive');
    const row = await db.query<{ id: string }>('select id from businesses where id = $1', [businessId]);
    expect(row.rows.length).toBe(1); // still there — never a hard delete
  });

  it('is reversible', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;
    await post(`/businesses/${businessId}/deactivate`, maria);

    const response = await post(`/businesses/${businessId}/reactivate`, maria);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('Active');
  });

  it('refuses while an application against it is still in progress', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;
    await post('/applications', maria, submission({ businessId }));

    const response = await post(`/businesses/${businessId}/deactivate`, maria);

    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/still in progress/i);
  });

  it('allows it once that application reaches a terminal state', async () => {
    const businessId = (await post('/businesses', maria, business)).json<{ id: string }>().id;
    const filed = await post('/applications', maria, submission({ businessId }));
    await post(`/applications/${filed.json<{ id: string }>().id}/cancel`, maria);

    const response = await post(`/businesses/${businessId}/deactivate`, maria);

    expect(response.statusCode).toBe(200);
  });

  it('answers 404, not 403, for someone else’s business', async () => {
    const businessId = (await post('/businesses', jose, business)).json<{ id: string }>().id;

    const response = await post(`/businesses/${businessId}/deactivate`, maria);

    expect(response.statusCode).toBe(404);
  });
});

describe('answering a Letter of Instruction', () => {
  async function underRevision(): Promise<{ applicationId: string; letterId: string; itemId: string }> {
    const applicationId = (await post('/applications', maria, submission())).json<{ id: string }>().id;
    for (const status of ['Received', 'Document Verification', 'Revision Required']) {
      await db.query('update applications set lifecycle_status = $1 where id = $2', [status, applicationId]);
    }
    const officer = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff','e@lgu.gov.ph','e@lgu.gov.ph','scrypt$1$1$1$a$b')`, [officer],
    );
    const letterId = randomUUID();
    await db.query(
      `insert into letters_of_instruction (id, application_id, issued_at, issued_by)
       values ($1,$2,now(),$3)`,
      [letterId, applicationId, officer],
    );
    const itemId = randomUUID();
    await db.query(
      `insert into instruction_items (id, letter_id, subject, remark)
       values ($1,$2,'Lot plan','The lot plan is not signed by a geodetic engineer.')`,
      [itemId, letterId],
    );
    return { applicationId, letterId, itemId };
  }

  it('accepts a resubmission with no body, because handing back the papers IS the response', async () => {
    // At a counter an applicant hands back the corrected papers; they do not
    // annotate each line of the officer's note. The mobile client posts this
    // with no body at all.
    const { applicationId, letterId } = await underRevision();

    const response = await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('Under Evaluation');
  });

  it('restarts the pledge clock, which is the point of being able to reply', async () => {
    // RA 11032 suspends the clock while the applicant holds the application. If
    // they cannot hand it back, it never restarts.
    const { applicationId, letterId } = await underRevision();

    await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria);

    const row = await db.query<{ pledge_suspended_since: Date | null }>(
      'select pledge_suspended_since from applications where id = $1', [applicationId],
    );
    expect(row.rows[0]!.pledge_suspended_since).toBeNull();
  });

  it('keeps a per-item explanation where the applicant gave one', async () => {
    const { applicationId, letterId, itemId } = await underRevision();

    await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria, {
      responses: [{ itemId, response: 'Sheet S-3 is now signed; see the reuploaded plan.' }],
    });

    const row = await db.query<{ response: string | null }>(
      'select response from instruction_items where id = $1', [itemId],
    );
    expect(row.rows[0]!.response).toContain('signed');
  });

  it('refuses a response against an item that is not open on this letter', async () => {
    // Silently dropping it loses work the applicant did, and leaves the item
    // they meant to answer unanswered.
    const { applicationId, letterId } = await underRevision();

    const response = await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria, {
      responses: [{ itemId: randomUUID(), response: 'Done.' }],
    });

    expect(response.statusCode).toBe(422);
  });

  it('refuses a letter belonging to someone else’s application', async () => {
    const { letterId } = await underRevision();
    const mine = (await post('/applications', jose, submission())).json<{ id: string }>().id;

    expect((await post(`/applications/${mine}/instructions/${letterId}/resubmit`, jose)).statusCode)
      .toBe(404);
  });

  it('refuses a second resubmission once everything is answered', async () => {
    const { applicationId, letterId } = await underRevision();
    await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria);

    const again = await post(`/applications/${applicationId}/instructions/${letterId}/resubmit`, maria);

    expect(again.statusCode).toBe(422);
    expect(again.json().detail).toMatch(/already been answered/i);
  });
});

describe('the size of a real building-permit attachment', () => {
  /**
   * Measured because the mobile lane sends 24 attachments on one filing.
   *
   * The upload routes used to share the JSON routes' 1MB `BODY_LIMIT_BYTES`.
   * Base64 inflates by about a third, so the real ceiling on a FILE was
   * roughly 750KB -- and a scanned building plan, or any photo off a phone, is
   * routinely larger. Caught live, 2026-09-26: a citizen's phone was refused
   * with a bare 413 it could not even read, the connection closing mid-send.
   * Upload routes now have `UPLOAD_BODY_LIMIT_BYTES`, sized for the documents
   * service's own 20MB per-file cap.
   */
  const pdfOf = (kilobytes: number): Buffer => Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n'),
    Buffer.alloc(kilobytes * 1024, 0x41),
    Buffer.from('\ntrailer<</Root 1 0 R>>\n%%EOF\n'),
  ]);

  it('accepts a file comfortably under the body limit', async () => {
    const response = await post('/documents', maria, {
      fileName: 'plan.pdf', label: 'Plan', contentBase64: pdfOf(400).toString('base64'),
    });

    expect(response.statusCode).toBe(201);
  });

  it('accepts a scanned plan far bigger than a JSON body may be', async () => {
    // ~3MB of PDF is ~4MB of base64: refused 413 before the upload routes got
    // their own limit.
    const response = await post('/documents', maria, {
      fileName: 'scanned-plan.pdf', label: 'Plan', contentBase64: pdfOf(3 * 1024).toString('base64'),
    });

    expect(response.statusCode).toBe(201);
    expect(await count(
      "select count(*) as n from documents where file_name = 'scanned-plan.pdf' and byte_size > 3000000",
    )).toBe(1);
  });

  it('still refuses the same size on a route that carries no file', async () => {
    // Raising what a file may weigh must not raise what any request may.
    const response = await post('/applications', maria, {
      ...submission(), padding: 'A'.repeat(1_200_000),
    });

    expect(response.statusCode).toBe(413);
  });
});

describe('replacing a rejected document (D-8)', () => {
  /** Files an application carrying one document, and returns both ids. */
  async function filedWithDocument(): Promise<{ applicationId: string; documentId: string }> {
    const upload = await post('/documents', maria, {
      fileName: 'lot-plan.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    if (upload.statusCode !== 201) {
      throw new Error(`upload failed: ${upload.statusCode} ${upload.body}`);
    }
    const documentId = upload.json<{ documentId: string }>().documentId;
    const filed = await post('/applications', maria, submission({ documentIds: [documentId] }));
    if (filed.statusCode !== 201) {
      throw new Error(`filing failed: ${filed.statusCode} ${filed.body}`);
    }
    return { applicationId: filed.json<{ id: string }>().id, documentId };
  }

  /** What an officer's verdict leaves on the record. */
  const reject = (documentId: string): Promise<unknown> => db.query(
    `update documents
        set review_status = 'Rejected', review_reason_code = 'illegible',
            review_remark = 'Page 3 is cut off at the right margin.',
            reviewed_at = now()
      where id = $1`,
    [documentId],
  );

  const replacement = (): Record<string, unknown> => ({
    fileName: 'lot-plan-v2.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
  });

  it('appends the replacement and leaves the rejection standing', async () => {
    // The whole promise. The office keeps every submission: an applicant who
    // resubmits a rejected land title must not lose the record of what was
    // rejected or why, and the officer needs to see what changed.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);

    const sent = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    expect(sent.statusCode).toBe(201);
    expect(sent.json<{ supersedesDocumentId: string }>().supersedesDocumentId).toBe(documentId);

    // Both rows survive, and the old one still carries its verdict.
    const documents = (await get(`/applications/${applicationId}/documents`, maria))
      .json<{ id: string; reviewStatus: string | null; reviewRemark: string | null;
              supersededByDocumentId: string | null }[]>();
    const old = documents.find((d) => d.id === documentId)!;
    expect(documents).toHaveLength(2);
    expect(old.reviewStatus).toBe('Rejected');
    expect(old.reviewRemark).toBe('Page 3 is cut off at the right margin.');
    expect(old.supersededByDocumentId).toBe(sent.json<{ documentId: string }>().documentId);
  });

  it('reports what metadata it stripped, as the upload route does', async () => {
    // The replacement goes through the same pipeline -- inspection, scrubbing,
    // malware scan -- rather than a second path of its own, and says so.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);

    const sent = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    expect(sent.json()).toHaveProperty('removedMetadata');
  });

  it('refuses a second replacement of the same document', async () => {
    // One replacement per superseded document. Two rows both claiming to
    // replace the same one is an ambiguity nothing downstream could resolve,
    // and the applicant is told rather than left with a silent no-op.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);
    await post(`/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    const again = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatch(/already been replaced/i);
  });

  it('refuses to replace a document an officer has accepted', async () => {
    // Replacing it would silently undo an approval without telling anyone. The
    // office can ask for a replacement -- that decision belongs there.
    const { applicationId, documentId } = await filedWithDocument();
    await db.query(
      `update documents set review_status = 'Accepted', reviewed_at = now() where id = $1`,
      [documentId]);

    const sent = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    expect(sent.statusCode).toBe(409);
    expect(sent.json().detail).toMatch(/already been accepted/i);
  });

  it('answers 404 for a document that is not on this application', async () => {
    // Not 403, and not a distinguishable error: a document id that behaves
    // differently on someone else's application is a way to learn it exists.
    const mine = await filedWithDocument();
    const theirs = await post('/documents', jose, {
      fileName: 'jose.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const strangerDocument = theirs.json<{ documentId: string }>().documentId;

    const sent = await post(
      `/applications/${mine.applicationId}/documents/${strangerDocument}/resubmit`,
      maria, replacement());

    expect(sent.statusCode).toBe(404);
  });

  it('answers 404 on someone else’s application', async () => {
    const { applicationId, documentId } = await filedWithDocument();

    const sent = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, jose, replacement());

    expect(sent.statusCode).toBe(404);
  });

  it('does not move the application', async () => {
    // Responding to a Letter of Instruction is what returns an application to
    // Under Evaluation, in one transaction. A second route making the same
    // transition would be two paths to one state.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);
    const before = (await get(`/applications/${applicationId}`, maria))
      .json<{ lifecycleStatus: string }>().lifecycleStatus;

    await post(`/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement());

    const after = (await get(`/applications/${applicationId}`, maria))
      .json<{ lifecycleStatus: string }>().lifecycleStatus;
    expect(after).toBe(before);
  });

  it('replays the same answer for a retry, rather than reporting a conflict', async () => {
    // The case a dropped connection produces: the server committed, the
    // response was lost, the client retries with the same key. Without this it
    // would meet the already-replaced refusal and be told its own success was a
    // conflict -- and an applicant would think their document had not been sent.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);
    const key = randomUUID();

    const first = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement(), key);
    const retry = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria, replacement(), key);

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    // And exactly one replacement was stored: the original plus one.
    expect(await count(
      'select count(*) as n from documents where application_id = $1', [applicationId])).toBe(2);
  });

  it('refuses the same key carrying a different file', async () => {
    // The file is part of the fingerprint. Answering the second request with
    // the first's document id would tell an applicant the wrong file is now on
    // their application.
    const { applicationId, documentId } = await filedWithDocument();
    await reject(documentId);
    const key = randomUUID();
    await post(`/applications/${applicationId}/documents/${documentId}/resubmit`,
      maria, replacement(), key);

    const different = await post(
      `/applications/${applicationId}/documents/${documentId}/resubmit`, maria,
      { ...replacement(), label: 'A completely different document' }, key);

    expect(different.statusCode).toBe(409);
    expect(different.json().detail).toMatch(/already used for a different request/i);
  });

  it('refuses something that is not base64, before storing anything', async () => {
    const { applicationId, documentId } = await filedWithDocument();

    const sent = await post(`/applications/${applicationId}/documents/${documentId}/resubmit`, maria, {
      fileName: 'x.pdf', label: 'Lot plan', contentBase64: '!!!not base64!!!',
    });

    expect(sent.statusCode).toBe(400);
    expect(await count(
      'select count(*) as n from documents where application_id = $1', [applicationId])).toBe(1);
  });
});

describe('which checklist entry a document answers (C-6)', () => {
  const CHECKLIST = {
    documents: [
      { code: 'lot-plan', label: 'Lot plan', description: '', required: true },
      { code: 'tax-clearance', label: 'Tax clearance', description: '', required: true },
      { code: 'photos', label: 'Site photographs', description: '', required: false },
    ],
  };

  /** Publishing a checklist needs `staff:administer`, which is the administrator. */
  const administrator = async (): Promise<string> => {
    const officer = randomUUID();
    await db.query(
      `insert into accounts (id, kind, email, email_normalised, password_hash)
       values ($1,'staff',$2,$2,'scrypt$1$1$1$a$b')`,
      [officer, `admin-${officer.slice(0, 8)}@lgu.gov.ph`]);
    await db.query('insert into account_roles (account_id, role) values ($1,$2)',
      [officer, 'administrator']);
    return (await tokens.issueAccessToken({
      sub: officer, sid: randomUUID(), kind: 'staff',
      scopes: [...scopesFor({ kind: 'staff', roles: ['administrator'] })],
    })).token;
  };

  const publish = async (): Promise<void> => {
    const admin = await administrator();
    const response = await app.inject({
      method: 'PUT', url: '/staff/config/requirements/Fencing%20Permit',
      headers: { authorization: `Bearer ${admin}`, 'idempotency-key': randomUUID() },
      payload: CHECKLIST,
    });
    if (response.statusCode !== 200) {
      throw new Error(`publishing the checklist failed: ${response.statusCode} ${response.body}`);
    }
  };

  const upload = async (code: string | null): Promise<string> => {
    const response = await post('/documents', maria, {
      fileName: 'doc.pdf', label: 'A document', contentBase64: PDF.toString('base64'),
      ...(code === null ? {} : { requirementCode: code }),
    });
    if (response.statusCode !== 201) {
      throw new Error(`upload failed: ${response.statusCode} ${response.body}`);
    }
    return response.json<{ documentId: string }>().documentId;
  };

  it('reports which requirements are answered and which are not', async () => {
    // The whole point of the column. Before it, documents and the checklist
    // were joined by nothing, so no surface could say what was missing without
    // matching on the label -- which is a guess.
    await publish();
    const lotPlan = await upload('lot-plan');
    const filed = await post('/applications', maria, submission({ documentIds: [lotPlan] }));
    expect(filed.statusCode).toBe(201);
    const applicationId = filed.json<{ id: string }>().id;

    const body = (await get(`/applications/${applicationId}/requirements`, maria))
      .json<{ requirements: { code: string; status: string; documentIds: string[] }[];
              unattributedDocuments: number; attributionComplete: boolean }>();

    const byCode = Object.fromEntries(body.requirements.map((r) => [r.code, r]));
    expect(byCode['lot-plan']!.status).toBe('provided');
    expect(byCode['lot-plan']!.documentIds).toEqual([lotPlan]);
    expect(byCode['tax-clearance']!.status).toBe('not-provided');
    expect(body.unattributedDocuments).toBe(0);
    expect(body.attributionComplete).toBe(true);
  });

  it('says attribution is incomplete when a document carries no code', async () => {
    // The honesty rule. A document uploaded before this column existed, or by a
    // client that sends no code, may well answer a requirement -- nobody
    // recorded which. Reporting "not-provided" as certain would tell an
    // applicant to send a document they already sent.
    await publish();
    const anonymous = await upload(null);
    const filed = await post('/applications', maria, submission({ documentIds: [anonymous] }));
    const applicationId = filed.json<{ id: string }>().id;

    const body = (await get(`/applications/${applicationId}/requirements`, maria))
      .json<{ unattributedDocuments: number; attributionComplete: boolean;
              requirements: { status: string }[] }>();

    expect(body.unattributedDocuments).toBe(1);
    expect(body.attributionComplete).toBe(false);
    // And every requirement still reads not-provided — which is exactly why the
    // count has to travel with the list.
    expect(body.requirements.every((r) => r.status === 'not-provided')).toBe(true);
  });

  it('refuses a filing whose document names a requirement this permit has not', async () => {
    // A code naming nothing is a client bug. Dropping it silently would leave
    // the applicant believing they had answered a requirement they had not.
    await publish();
    const wrong = await upload('roof-plan');

    const filed = await post('/applications', maria, submission({ documentIds: [wrong] }));

    expect(filed.statusCode).toBe(422);
    expect(filed.json().detail).toContain('roof-plan');
  });

  it('carries the attribution onto a replacement, so a fix does not read as missing', async () => {
    // A resubmission answers the same checklist entry the rejected document
    // answered. Losing the code here would make a requirement go from provided
    // to not-provided the moment the applicant fixed it.
    await publish();
    const lotPlan = await upload('lot-plan');
    const filed = await post('/applications', maria, submission({ documentIds: [lotPlan] }));
    const applicationId = filed.json<{ id: string }>().id;
    await db.query(
      `update documents set review_status = 'Rejected', review_reason_code = 'illegible',
              reviewed_at = now() where id = $1`, [lotPlan]);

    const replaced = await post(
      `/applications/${applicationId}/documents/${lotPlan}/resubmit`, maria,
      { fileName: 'lot-plan-v2.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64') });
    expect(replaced.statusCode).toBe(201);

    const body = (await get(`/applications/${applicationId}/requirements`, maria))
      .json<{ requirements: { code: string; status: string; documentIds: string[] }[];
              attributionComplete: boolean }>();
    const lot = body.requirements.find((r) => r.code === 'lot-plan')!;
    expect(lot.status).toBe('provided');
    // The REPLACEMENT, not the superseded original.
    expect(lot.documentIds).toEqual([replaced.json<{ documentId: string }>().documentId]);
    expect(body.attributionComplete).toBe(true);
  });

  it('answers 404 for someone else’s application', async () => {
    await publish();
    const filed = await post('/applications', maria, submission({}));

    const response = await get(
      `/applications/${filed.json<{ id: string }>().id}/requirements`, jose);

    expect(response.statusCode).toBe(404);
  });
});

describe('the limits a client must not exceed', () => {
  it('serves them without a token, because an upload screen validates before sign-in', async () => {
    const response = await app.inject({ method: 'GET', url: '/limits' });

    expect(response.statusCode).toBe(200);
  });

  it('derives the file ceiling from the upload body limit rather than stating a constant', async () => {
    // The citizen web lane had hard-coded 750,000 -- correct for a 1MB body
    // limit and wrong the moment it is raised, because a constant on the client
    // refuses files the server would accept. This moves with the config.
    const body = (await app.inject({ method: 'GET', url: '/limits' }))
      .json<{ upload: { maxRequestBytes: number; maxFileBytes: number; encoding: string } }>();

    // The upload routes' limit, not the 1MB every other route keeps.
    expect(body.upload.maxRequestBytes).toBe(29_360_128);
    // A third smaller than the body limit, because base64 inflates by a third
    // -- and never more than the documents service takes per file.
    expect(body.upload.maxFileBytes).toBeLessThan(body.upload.maxRequestBytes);
    expect(body.upload.maxFileBytes).toBe(20 * 1024 * 1024);
    expect(body.upload.encoding).toBe('base64-in-json');
  });

  it('reports a ceiling the server actually accepts', async () => {
    // The number is only worth serving if a file of exactly that size gets
    // through. A ceiling a client obeys and the server still refuses is worse
    // than no ceiling at all -- the applicant is told the file is fine and then
    // sees a bare 413.
    const ceiling = (await app.inject({ method: 'GET', url: '/limits' }))
      .json<{ upload: { maxFileBytes: number } }>().upload.maxFileBytes;
    const atTheLimit = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n'),
      Buffer.alloc(ceiling - 70, 0x41),
      Buffer.from('\ntrailer<</Root 1 0 R>>\n%%EOF\n'),
    ]);

    const response = await post('/documents', maria, {
      fileName: 'plan.pdf', label: 'Plan', contentBase64: atTheLimit.toString('base64'),
    });

    expect(response.statusCode).toBe(201);
  });
});

describe('uploads that were never filed (C-7)', () => {
  it('lists what the citizen left behind, which nothing did before', async () => {
    // POST /documents takes a nullable applicationId because both clients
    // upload before they file. An abandoned wizard leaves real documents
    // belonging to a real person, attached to nothing -- retrievable by id and
    // listed by nothing, so undiscoverable in practice.
    const upload = await post('/documents', maria, {
      fileName: 'abandoned.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    expect(upload.statusCode).toBe(201);

    const body = (await get('/documents/me', maria))
      .json<{ id: string; label: string; fileName: string }[]>();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: upload.json<{ documentId: string }>().documentId,
      label: 'Lot plan', fileName: 'abandoned.pdf',
    });
  });

  it('keeps listing one once it is filed, now naming what it is attached to', async () => {
    // Used to stop listing a filed document, reasoning that
    // GET /applications/:id/documents already answers the question in
    // context. True, but it meant a document was reusable exactly once:
    // filing it removed it from this list, so a second permit could not
    // reuse the same valid ID or tax clearance without a fresh upload, even
    // though the citizen still owns it.
    const upload = await post('/documents', maria, {
      fileName: 'filed.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;
    const filed = await post('/applications', maria, submission({ documentIds: [documentId] }));
    const applicationId = filed.json<{ id: string }>().id;

    const [document] = (await get('/documents/me', maria))
      .json<{ id: string; applicationId: string | null }[]>();

    expect(document!.id).toBe(documentId);
    expect(document!.applicationId).toBe(applicationId);
  });

  it('never lists another citizen’s unfiled uploads', async () => {
    // uploaded_by is the ONLY ownership an unattached document has: it belongs
    // to no application, so there is no applicant to reach it through.
    await post('/documents', jose, {
      fileName: 'jose.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });

    expect((await get('/documents/me', maria)).json()).toEqual([]);
  });

  it('says reviewStatus is null for an unattached document, not merely absent', async () => {
    // Review happens on an application. An unattached document has none to
    // be reviewed against, so this is null rather than a status — never a
    // property left off, which would read as "not yet reviewed" and imply
    // somebody will.
    await post('/documents', maria, {
      fileName: 'abandoned.pdf', label: 'Lot plan', contentBase64: PDF.toString('base64'),
    });

    const [document] = (await get('/documents/me', maria)).json<Record<string, unknown>[]>();

    expect(document).toHaveProperty('reviewStatus', null);
    expect(document).not.toHaveProperty('reviewReason');
  });
});

describe('the reusable document library shows validity, not just age', () => {
  it('carries expiresOn, which is the field reuse depends on', async () => {
    // Raised by the citizen web lane: they show validity on an application's
    // documents, but the library a citizen REUSES from had no expiry at all --
    // so a tax clearance uploaded in March and reused in December could only be
    // described as "uploaded 9 months ago", which is not the same statement as
    // "expired".
    const upload = await post('/documents', maria, {
      fileName: 'tax-clearance.pdf', label: 'Tax clearance',
      contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;
    await db.query(
      "update documents set expires_on = '2026-12-31' where id = $1", [documentId]);

    const [document] = (await get('/documents/me', maria))
      .json<{ expiresOn: string | null }[]>();

    expect(document!.expiresOn).toBe('2026-12-31');
  });

  it('says null when no expiry was recorded, which is not "never expires"', async () => {
    // A client must say it does not know, rather than imply the document is
    // good for ever.
    await post('/documents', maria, {
      fileName: 'photo.pdf', label: 'Site photograph', contentBase64: PDF.toString('base64'),
    });

    const [document] = (await get('/documents/me', maria)).json<{ expiresOn: string | null }[]>();

    expect(document!.expiresOn).toBeNull();
  });
});

describe('the certification date the ruling requires', () => {
  it('carries certifiedOn on the library, distinct from expiry and upload', async () => {
    // The Municipal ruling: the admin note says a document is reused AND the
    // date it was certified. An expiry cannot answer that, and an upload date
    // is when the file reached us -- the citizen web lane had certifiedOn
    // falling back to uploadedAt and removed it, because it would have told an
    // officer a document was certified on the day it was uploaded.
    const upload = await post('/documents', maria, {
      fileName: 'clearance.pdf', label: 'Barangay clearance',
      contentBase64: PDF.toString('base64'),
    });
    const documentId = upload.json<{ documentId: string }>().documentId;
    await db.query(
      "update documents set certified_on = '2024-03-12', expires_on = '2025-03-12' where id = $1",
      [documentId]);

    const [document] = (await get('/documents/me', maria))
      .json<{ certifiedOn: string | null; expiresOn: string | null; uploadedAt: string }[]>();

    expect(document!.certifiedOn).toBe('2024-03-12');
    // Three different dates, none standing in for another.
    expect(document!.expiresOn).toBe('2025-03-12');
    expect(document!.uploadedAt).not.toContain('2024-03-12');
  });

  it('says null when no certification date was recorded', async () => {
    // Nobody supplies this yet -- who does is a workflow decision with the
    // Municipality. Null means NOT RECORDED, never that the document was not
    // certified, and the officer is told exactly that.
    await post('/documents', maria, {
      fileName: 'photo.pdf', label: 'Site photograph', contentBase64: PDF.toString('base64'),
    });

    const [document] = (await get('/documents/me', maria))
      .json<{ certifiedOn: string | null }[]>();

    expect(document!.certifiedOn).toBeNull();
  });
});
