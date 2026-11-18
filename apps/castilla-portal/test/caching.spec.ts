import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AnnouncementsService } from '../src/announcements/announcements.service';
import { ContentVersions } from '../src/http/cache';
import {
  CONTENT_CHANGED, announceContentChanged, listenForContentChanges,
} from '../src/http/external-changes';
import { ConfirmationService } from '../src/workflow/confirmation.service';
import { Harness, harness } from './http-harness';

/** TAB 13 — caching, invalidation, and the measured budgets. */

let api: Harness;
let versions: ContentVersions;

interface Res { statusCode: number; headers: Record<string, string>; body: string }

const call = (url: string, headers: Record<string, string> = {}): Promise<Res> =>
  (api.app.getHttpAdapter().getInstance() as {
    inject: (o: { method: string; url: string; headers: Record<string, string> }) => Promise<Res>;
  }).inject({ method: 'GET', url, headers });

beforeAll(async () => {
  api = await harness();
  versions = api.app.get(ContentVersions);
}, 180000);

afterAll(async () => { await api.close(); });

describe('every public GET carries a strong ETag and a stated policy', () => {
  const PUBLIC = [
    '/offices', '/offices/municipal-engineering', '/officials', '/municipality/profile',
    '/permits', '/permits/demolition-permit', '/pages', '/pages/mission', '/forms',
    '/search?q=zoning', '/announcements',
  ];

  it.each(PUBLIC)('%s', async (url) => {
    const response = await call(url);

    expect(response.statusCode).toBe(200);
    // Strong, not weak: no W/ prefix. A weak tag would forbid range requests
    // and tells a cache the bytes may differ, which here they do not.
    expect(response.headers['etag']).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(response.headers['cache-control']).toMatch(/max-age=\d+/);
    expect(response.headers['cache-control']).toMatch(/stale-while-revalidate=\d+/);
  });

  it('gives announcements a far shorter window than offices', async () => {
    // TAB 13's guard, as a number rather than an intention.
    const offices = (await call('/offices')).headers['cache-control']!;
    const announcements = (await call('/announcements')).headers['cache-control']!;

    const maxAge = (header: string) => Number(/max-age=(\d+)/.exec(header)![1]);

    expect(maxAge(announcements)).toBeLessThan(maxAge(offices));
    expect(maxAge(announcements)).toBeLessThanOrEqual(60);
  });
});

describe('a repeat request revalidates without touching the database', () => {
  it('returns 304 and runs no query at all', async () => {
    // TAB 13's criterion, and the reason the ETag comes from a version counter
    // rather than a hash of the body: hashing the body means producing it,
    // which means the query, which means 304 saves only bandwidth.
    const first = await call('/offices/municipal-engineering');
    const etag = first.headers['etag']!;

    let queries = 0;
    const original = api.db.query.bind(api.db);
    (api.db as unknown as { query: unknown }).query = (...args: unknown[]) => {
      queries += 1;
      return (original as (...a: unknown[]) => unknown)(...args);
    };

    const second = await call('/offices/municipal-engineering', { 'if-none-match': etag });

    (api.db as unknown as { query: unknown }).query = original;
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
    expect(queries).toBe(0);
  });

  it('returns 200 when the tag does not match', async () => {
    const response = await call('/offices', { 'if-none-match': '"not-the-current-tag"' });

    expect(response.statusCode).toBe(200);
  });

  it('honours a list of tags, and the wildcard', async () => {
    const etag = (await call('/permits')).headers['etag']!;

    expect((await call('/permits',
      { 'if-none-match': `"other", ${etag}` })).statusCode).toBe(304);
    expect((await call('/permits', { 'if-none-match': '*' })).statusCode).toBe(304);
  });
});

describe('invalidation happens at the three moments content changes', () => {
  const workflow = () => new ConfirmationService(api.db, () => new Date(), versions);

  const officeId = async (slug: string): Promise<string> =>
    (await api.db.query<{ id: string }>(
      'select id from offices where slug = $1', [slug])).rows[0]!.id;

  const confirm = async (slug: string, field: string, value: string): Promise<void> => {
    const proposed = await workflow().propose({
      entityType: 'office', entityId: await officeId(slug), fieldName: field,
      proposedValue: value,
      sourceDescription: "the LGU Citizen's Charter, page 12, read at the counter",
      sourcedOn: '2026-08-31', method: 'official-document', proposedBy: 'ana@castilla.gov.ph',
    });
    if (!proposed.ok) throw new Error(`propose failed: ${proposed.reason}`);
    const done = await workflow().confirm(proposed.value, 'ben@castilla.gov.ph');
    if (!done.ok) throw new Error(`confirm failed: ${done.reason}`);
  };

  it('expires the confirmed office, and no other office', async () => {
    // TAB 13's criterion, stated exactly.
    const target = (await call('/offices/municipal-treasurer')).headers['etag']!;
    const bystander = (await call('/offices/municipal-assessor')).headers['etag']!;

    await confirm('municipal-treasurer', 'contact.telephone', '(056) 555-0101');

    expect((await call('/offices/municipal-treasurer')).headers['etag']).not.toBe(target);
    expect((await call('/offices/municipal-assessor')).headers['etag']).toBe(bystander);
  });

  it('does NOT expire anything when a proposal is merely made', async () => {
    // A proposal changes nothing a citizen can read. Expiring on one would make
    // the cache noisy enough that nobody trusts it.
    const before = (await call('/offices/municipal-budget')).headers['etag']!;
    const list = (await call('/offices')).headers['etag']!;

    const proposed = await workflow().propose({
      entityType: 'office', entityId: await officeId('municipal-budget'),
      fieldName: 'contact.email', proposedValue: 'budget@castilla.gov.ph',
      sourceDescription: "the LGU Citizen's Charter, page 12, read at the counter",
      sourcedOn: '2026-08-31', method: 'official-document', proposedBy: 'ana@castilla.gov.ph',
    });
    expect(proposed.ok).toBe(true);

    expect((await call('/offices/municipal-budget')).headers['etag']).toBe(before);
    expect((await call('/offices')).headers['etag']).toBe(list);
  });

  it('expires the office again when a field is reverted', async () => {
    // Reverting removes a fact from public view — arguably the moment where a
    // stale cache does the most harm.
    await confirm('municipal-civil-registrar', 'contact.location', 'Ground floor');
    const after = (await call('/offices/municipal-civil-registrar')).headers['etag']!;

    await workflow().revert(
      'office', await officeId('municipal-civil-registrar'), 'contact.location', 'ben@x.ph');

    expect((await call('/offices/municipal-civil-registrar')).headers['etag']).not.toBe(after);
  });
});

describe('the running application expires what its workflow changes', () => {
  // The caching tests above build the workflow with the cache themselves.
  // The application's own module built it WITHOUT one until 2026-11-18, so in
  // production a confirm or a revert expired nothing at all.
  it('expires the office and re-indexes search when confirmed through the app', async () => {
    const app = api.app.get(ConfirmationService);
    const office = (await api.db.query<{ id: string }>(
      "select id from offices where slug = 'general-services'")).rows[0]!.id;
    const before = (await call('/offices/general-services')).headers['etag']!;
    const searchBefore = (await call('/search?q=0917-555-0177')).headers['etag']!;

    const proposed = await app.propose({
      entityType: 'office', entityId: office, fieldName: 'contact.telephone',
      proposedValue: '0917-555-0177',
      sourceDescription: "the LGU Citizen's Charter, page 12, read at the counter",
      sourcedOn: '2026-11-18', method: 'official-document', proposedBy: 'ana@castilla.gov.ph',
    });
    if (!proposed.ok) throw new Error(proposed.reason);
    expect((await app.confirm(proposed.value, 'ben@castilla.gov.ph')).ok).toBe(true);

    const after = await call('/offices/general-services', { 'if-none-match': before });
    expect(after.statusCode).toBe(200);
    expect((JSON.parse(after.body) as { contact?: Record<string, string> }).contact?.['telephone'])
      .toBe('0917-555-0177');

    const search = await call('/search?q=0917-555-0177', { 'if-none-match': searchBefore });
    expect(search.statusCode).toBe(200);
    expect((JSON.parse(search.body) as { results: { slug: string }[] }).results
      .map((r) => r.slug)).toContain('general-services');
  });
});

describe('an announcement’s own page expires with it', () => {
  const HOUR = 60 * 60 * 1000;
  const announcements = () => api.app.get(AnnouncementsService);

  afterEach(() => { versions.now = () => Date.now(); });

  it('stops answering 304 for a withdrawn notice', async () => {
    // Withdrawal bumped only the list. The detail tag never moved, so anyone
    // who had read the notice was told by 304 to keep showing it.
    await announcements().draft({
      slug: 'cache-withdrawn', title: 'Road closure', category: 'advisory',
      body: 'The road to the port is closed.',
    }, 'ana@castilla.gov.ph');
    await announcements().publish(
      'cache-withdrawn', 'ana@castilla.gov.ph', new Date(Date.now() - HOUR));
    const seen = await call('/announcements/cache-withdrawn');
    expect(seen.statusCode).toBe(200);

    await announcements().withdraw('cache-withdrawn', 'ben@castilla.gov.ph', 'wrong road');

    const again = await call('/announcements/cache-withdrawn',
      { 'if-none-match': seen.headers['etag']! });
    expect(again.statusCode).toBe(404);
  });

  it('changes the tags when a scheduled notice goes live, with nobody acting', async () => {
    await announcements().draft({
      slug: 'cache-scheduled', title: 'Typhoon advisory', category: 'advisory',
      body: 'Signal No. 2 from 6 PM.',
    }, 'ana@castilla.gov.ph');
    const goLive = new Date(Date.now() + HOUR);
    await announcements().publish('cache-scheduled', 'ana@castilla.gov.ph', goLive);

    const list = (await call('/announcements')).headers['etag']!;
    const detail = versions.etagFor('announcement:cache-scheduled');

    // The clock passes the moment. Nothing else happens.
    versions.now = () => goLive.getTime() + 1;

    expect((await call('/announcements')).headers['etag']).not.toBe(list);
    expect(versions.etagFor('announcement:cache-scheduled')).not.toBe(detail);
  });

  it('sends no tag and no public caching with an error', async () => {
    // A 404 carrying the resource's tag and a public max-age is kept by 304
    // after the resource exists.
    const missing = await call('/announcements/not-yet-or-never');

    expect(missing.statusCode).toBe(404);
    expect(missing.headers['etag']).toBeUndefined();
    expect(missing.headers['cache-control']).toBe('no-store');
  });
});

describe('deadlines', () => {
  it('bumps the named keys once the moment passes, and not before', () => {
    const own = new ContentVersions();
    let now = 1_000;
    own.now = () => now;
    own.expireAt(new Date(2_000), 'announcements');
    const before = own.etagFor('announcements');
    const offices = own.etagFor('offices');

    now = 1_999;
    expect(own.etagFor('announcements')).toBe(before);
    now = 2_000;
    expect(own.etagFor('announcements')).not.toBe(before);
    expect(own.etagFor('offices')).toBe(offices);
  });

  it('ignores a moment already past, which the caller bumps itself', () => {
    const own = new ContentVersions();
    own.now = () => 5_000;
    const before = own.etagFor('announcements');
    own.expireAt(new Date(4_000), 'announcements');

    expect(own.etagFor('announcements')).toBe(before);
  });
});

describe('changes made outside the API process', () => {
  // forms:import, search:reindex and the seeder run in processes of their
  // own, and could not bump this process's counters: clients kept getting 304
  // for the superseded form until somebody restarted the API.
  class FakeClient extends EventEmitter {
    readonly queries: string[] = [];
    ended = false;
    connect(): Promise<void> { return Promise.resolve(); }
    query(sql: string): Promise<void> { this.queries.push(sql); return Promise.resolve(); }
    end(): Promise<void> { this.ended = true; return Promise.resolve(); }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('is announced on a channel the database delivers', async () => {
    const heard: string[] = [];
    const unlisten = await api.db.listen(CONTENT_CHANGED, (payload) => { heard.push(payload); });

    await announceContentChanged(api.db, 'forms');
    await settle();
    await unlisten();

    expect(heard).toEqual(['forms']);
  });

  it('expires every tag when a notice arrives, and listens again after a drop', async () => {
    const own = new ContentVersions();
    const clients: FakeClient[] = [];
    const listening = listenForContentChanges(() => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    }, own, () => undefined, 5);
    await settle();
    expect(clients[0]!.queries).toEqual([`listen ${CONTENT_CHANGED}`]);

    const forms = own.etagFor('forms');
    clients[0]!.emit('notification', { channel: CONTENT_CHANGED, payload: 'forms' });
    expect(own.etagFor('forms')).not.toBe(forms);

    const unrelated = own.etagFor('forms');
    clients[0]!.emit('notification', { channel: 'somebody_else', payload: 'x' });
    expect(own.etagFor('forms')).toBe(unrelated);

    // A dropped connection: whatever was announced in the gap is lost, so
    // reconnecting expires everything too.
    const beforeDrop = own.etagFor('search');
    clients[0]!.emit('end');
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[1]!.queries).toEqual([`listen ${CONTENT_CHANGED}`]);
    expect(own.etagFor('search')).not.toBe(beforeDrop);

    await listening.stop();
    expect(clients[1]!.ended).toBe(true);
  });
});

describe('nothing that varies by authorisation is shared-cacheable', () => {
  it('marks staff routes private and no-store', async () => {
    // TAB 13's guard. A shared cache holding one editor's view of pending
    // content and handing it to the next caller is the failure this prevents.
    for (const url of ['/staff/workflow/backlog', '/staff/history/office/anything']) {
      const response = await call(url);

      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.headers['etag']).toBeUndefined();
    }
  });

  it('marks the session endpoint no-store', async () => {
    expect((await call('/session')).headers['cache-control']).toBe('private, no-store');
  });
});

describe('the measured budgets', () => {
  // `endpoint` is the DOCUMENTED shape and `sample` the URL actually called, so
  // the published table and the measured one are the same table rather than two
  // that happen to agree today.
  const BUDGETS: { endpoint: string; sample: string; budget: number }[] = [
    { endpoint: '/offices', sample: '/offices', budget: 60 },
    { endpoint: '/offices/{slug}', sample: '/offices/municipal-engineering', budget: 120 },
    { endpoint: '/officials', sample: '/officials', budget: 60 },
    { endpoint: '/municipality/profile', sample: '/municipality/profile', budget: 60 },
    { endpoint: '/permits', sample: '/permits', budget: 80 },
    { endpoint: '/permits/{slug}', sample: '/permits/demolition-permit', budget: 80 },
    { endpoint: '/pages', sample: '/pages', budget: 120 },
    { endpoint: '/forms', sample: '/forms', budget: 80 },
    { endpoint: '/search?q=…', sample: '/search?q=zoning', budget: 100 },
    { endpoint: '/announcements', sample: '/announcements', budget: 80 },
    { endpoint: '/announcements/count', sample: '/announcements/count', budget: 40 },
  ];

  it('publishes a budget for every endpoint it measures', () => {
    // The table in docs and the table in this test must be the same table, or
    // the published budget is decoration.
    const published = readFileSync(join(__dirname, '../docs/RESPONSE-BUDGETS.md'), 'utf8');

    for (const { endpoint, budget } of BUDGETS) {
      expect(published).toContain(`\`GET ${endpoint}\` | ${String(budget)} ms`);
    }
  });

  it.each(BUDGETS.map((b) => [b.sample, b.budget] as const))(
    '%s under a cold cache', async (url, budget) => {
    // Cold: a unique tag every time, so nothing revalidates and every query
    // runs. A budget met only when warm is a budget met only when it does not
    // matter.
    const started = process.hrtime.bigint();
    const response = await call(url, { 'if-none-match': '"deliberately-stale"' });
    const elapsed = Number(process.hrtime.bigint() - started) / 1_000_000;

    expect(response.statusCode).toBe(200);
    expect(elapsed).toBeLessThan(budget);
  });

  it('answers a 304 far faster than a miss', async () => {
    const etag = (await call('/offices/municipal-engineering')).headers['etag']!;

    const started = process.hrtime.bigint();
    const response = await call('/offices/municipal-engineering', { 'if-none-match': etag });
    const elapsed = Number(process.hrtime.bigint() - started) / 1_000_000;

    expect(response.statusCode).toBe(304);
    // If a revalidation ever approaches the cost of a miss, the short-circuit
    // has been lost and the ETag is doing nothing but saving bandwidth.
    expect(elapsed).toBeLessThan(15);
  });
});
