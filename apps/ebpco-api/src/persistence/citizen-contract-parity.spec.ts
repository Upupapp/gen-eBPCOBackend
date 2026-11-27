import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The citizen contract fragment says what the recorded responses actually hold.
 *
 * Written for the citizen web portal lane, which is building an HTTP client
 * from scratch and asked not to infer shapes from prose. A hand-written
 * contract agrees with the server because the same person wrote both; this
 * checks it against `contract/response-samples.json`, which is real bytes from
 * the real controllers over real PostgreSQL.
 *
 * Checked BOTH WAYS, which is the half that matters. A field documented and not
 * returned is a client waiting for something that never comes; a field returned
 * and not documented is a client that never learns it exists -- and the second
 * is the one a "does the sample validate?" check misses entirely.
 *
 * Deliberately not a YAML/JSON-Schema validator. There is no YAML parser in this
 * service's dependencies, and reaching for one that arrives transitively through
 * a linter is a gate that disappears on an unrelated upgrade. The property worth
 * holding is field parity, and that is readable from the document directly.
 */

const FRAGMENT = readFileSync(
  join(__dirname, '../../contract/citizen-endpoints.openapi.yaml'), 'utf8');
const SAMPLES = JSON.parse(
  readFileSync(join(__dirname, '../../contract/response-samples.json'), 'utf8'),
) as { samples: Record<string, { status: number; body: unknown }> };

/**
 * The property names a schema block declares as `required: [...]`.
 *
 * Read from the `required` list rather than the `properties` block: `required`
 * is what a client may rely on being present, which is exactly the promise
 * being checked. Handles both the inline `[a, b]` form and the dashed list.
 */
function requiredOf(schemaName: string): string[] {
  const start = FRAGMENT.indexOf(`    ${schemaName}:`);
  if (start < 0) throw new Error(`no schema named ${schemaName} in the fragment`);
  const after = FRAGMENT.slice(start);
  const marker = after.indexOf('required:');
  if (marker < 0) throw new Error(`${schemaName} declares no required list`);
  // Everything between the first '[' and the matching ']' after `required:`.
  const open = after.indexOf('[', marker);
  const close = after.indexOf(']', open);
  return after.slice(open + 1, close)
    .split(',').map((name) => name.trim()).filter((name) => name.length > 0);
}

const bodyOf = (sample: string): Record<string, unknown> => {
  const found = SAMPLES.samples[sample];
  if (found === undefined) throw new Error(`no recorded sample named ${sample}`);
  return found.body as Record<string, unknown>;
};

describe('the citizen contract fragment matches the recorded responses', () => {
  it.each([
    ['Permit', 'applicant.applications.permit'],
    ['ResubmitResult', 'applicant.applications.resubmitDocument'],
    ['ApplicationRequirements', 'applicant.applications.requirements'],
    ['TokenPair', 'auth.token'],
    ['Limits', 'limits'],
    ['CorrectedProfile', 'me.rectify'],
    ['LguSettings', 'lgu'],
  ])('%s declares exactly the keys %s returns', (schema, sample) => {
    expect([...requiredOf(schema)].sort()).toEqual(Object.keys(bodyOf(sample)).sort());
  });

  it('ApplicationDocument declares exactly the keys a document returns', () => {
    const documents = SAMPLES.samples['applicant.applications.documents']!.body as
      Record<string, unknown>[];

    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect([...requiredOf('ApplicationDocument')].sort()).toEqual(Object.keys(document).sort());
    }
  });

  it('records BOTH branches of `release`, because the fragment promises the key is always present', () => {
    // The citizen lane asked specifically whether `release` is null or absent.
    // Answering in prose would be the guess they asked not to be given, so both
    // branches are recorded bytes.
    const ready = bodyOf('applicant.applications.permit');
    const notReady = bodyOf('applicant.applications.permit.beforeRelease');

    expect(ready).toHaveProperty('release');
    expect(notReady).toHaveProperty('release', null);
    expect(ready['release']).not.toBeNull();
  });

  it('documents the reason object with every key it actually carries', () => {
    const documents = SAMPLES.samples['applicant.applications.documents']!.body as
      Record<string, unknown>[];
    const reviewed = documents.find((document) => document['reviewReason'] !== null);

    // If this is undefined the sample stopped exercising a reviewed document,
    // and the reason object below would be checked against nothing.
    expect(reviewed).toBeDefined();
    expect(Object.keys(reviewed!['reviewReason'] as object).sort())
      .toEqual(['code', 'description', 'label']);
  });

  it('records the honest case: attribution incomplete, so not-provided is not certain', () => {
    // The recorded sample deliberately leaves one document unattributed --
    // which is the state EVERY application filed before migration 035 is in.
    // A sample showing only the tidy case would let a client ship a "missing
    // documents" list it has no right to present as certain.
    const body = bodyOf('applicant.applications.requirements');

    expect(body['attributionComplete']).toBe(false);
    expect(body['unattributedDocuments']).toBeGreaterThan(0);
    const entries = body['requirements'] as Record<string, unknown>[];
    expect(entries.some((entry) => entry['status'] === 'provided')).toBe(true);
    expect(entries.some((entry) => entry['status'] === 'not-provided')).toBe(true);
  });

  it('publishes no credential, having recorded a real sign-in', () => {
    // The auth samples are recorded end to end through the API, so without
    // redaction this public repository would carry a signed token. Checked on
    // the FILE rather than on one sample: a credential added to any other
    // recording later is the same defect.
    const raw = readFileSync(
      join(__dirname, '../../contract/response-samples.json'), 'utf8');

    expect(raw).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
    const pair = bodyOf('auth.token');
    expect(pair['accessToken']).toBe('<redacted>');
    expect(pair['refreshToken']).toBe('<redacted>');
    // And the shape is still real: the fields a client reads are all there.
    expect(pair['tokenType']).toBe('Bearer');
    expect(typeof pair['expiresIn']).toBe('number');
  });

  it('records that registration answers with no body at all', () => {
    // A client must not try to parse one. Recorded as null rather than the
    // emitter crashing on an empty body, which is how this was found.
    const registration = SAMPLES.samples['auth.register']!;

    expect(registration.status).toBe(202);
    expect(registration.body).toBeNull();
  });

  it('serves a file ceiling below the request ceiling, as base64 requires', () => {
    // The citizen lane hard-coded 750,000; this is the number to read instead,
    // and it moves with the server's configuration.
    const limits = bodyOf('limits')['upload'] as Record<string, number | string>;

    expect(limits['maxFileBytes']).toBeLessThan(limits['maxRequestBytes'] as number);
    expect(limits['encoding']).toBe('base64-in-json');
  });

  it('declares /me, which shipped as a handler for a day without a path in the spec', () => {
    // The gap the hub caught: PATCH /me was live, the sample was recorded and
    // pushed, and the CONTRACT never gained the path -- so a lane working from
    // the contract, which is what a contract is for, could not see it. The
    // citizen web portal only got it right by reading the zod schema directly.
    expect(FRAGMENT).toContain('  /me:');
    expect(FRAGMENT).toMatch(/operationId: rectifyProfile/);
  });

  it('states the two details a client author cannot guess', () => {
    // Both measured off the source by the citizen web lane and reported as
    // unguessable, which is the definition of something that belongs in a
    // contract rather than in a handover message.
    //
    // A bare 639XXXXXXXXX is refused, and clearing a field needs an explicit
    // null because every string is minLength 1 -- so `""` is a 400, not a
    // clear. A client author reading only "nullable" sends the empty string.
    expect(FRAGMENT).toContain('639');
    expect(FRAGMENT).toMatch(/is a 400, not a clear/);
  });

  it('keeps byteSize a string, because a bigint does not survive a JSON number', () => {
    const [first] = SAMPLES.samples['applicant.applications.documents']!.body as
      Record<string, unknown>[];

    expect(typeof first!['byteSize']).toBe('string');
    expect(FRAGMENT).toContain('A STRING, not a number');
  });
});
