import { PgliteClient } from '../../persistence/pglite-client';
import { SqlClient } from '../../persistence/sql-client';
import { TenantError, assertSchemaName, runInTenant, schemaFor } from './tenant-context';
import { pinnedToSchema, platformScoped, tenantScoped } from './tenant-sql-client';

/**
 * The isolation property, executed rather than asserted in a comment.
 *
 * PGlite is real PostgreSQL and, importantly here, runs on ONE connection. That
 * makes the leak test meaningful rather than decorative: if the search path
 * were set at session level instead of transaction level, the value really
 * would survive into the next statement on this very client, and the test would
 * catch it. On a pooled server the same bug shows up as another municipality's
 * request inheriting a search path nobody set for it.
 */
describe('tenant-scoped SQL client', () => {
  let base: SqlClient;

  beforeAll(async () => {
    base = await PgliteClient.create();
    await base.exec(`
      create schema lgu_alpha;
      create schema lgu_beta;
      create table lgu_alpha.widgets (name text primary key);
      create table lgu_beta.widgets  (name text primary key);
      insert into lgu_alpha.widgets (name) values ('alpha-only');
      insert into lgu_beta.widgets  (name) values ('beta-only');
    `);
  });

  afterAll(async () => {
    await base.close();
  });

  async function searchPath(client: SqlClient): Promise<string> {
    const result = await client.query<{ search_path: string }>('show search_path');
    return result.rows[0]?.search_path ?? '';
  }

  it('reads the schema it is pinned to, with unqualified SQL', async () => {
    const alpha = await pinnedToSchema(base, 'lgu_alpha').query<{ name: string }>(
      'select name from widgets',
    );
    expect(alpha.rows.map((row) => row.name)).toEqual(['alpha-only']);

    const beta = await pinnedToSchema(base, 'lgu_beta').query<{ name: string }>(
      'select name from widgets',
    );
    expect(beta.rows.map((row) => row.name)).toEqual(['beta-only']);
  });

  it('does not leave the search path behind it', async () => {
    const before = await searchPath(base);
    await pinnedToSchema(base, 'lgu_alpha').query('select name from widgets');
    const after = await searchPath(base);

    // The property that makes this design safe on a pooled connection.
    expect(after).toBe(before);
    expect(after).not.toContain('lgu_alpha');
  });

  it('follows the tenant bound to the current async context', async () => {
    const scoped = tenantScoped(base);

    const alpha = await runInTenant(
      { id: 'a', slug: 'alpha', schema: 'lgu_alpha' },
      () => scoped.query<{ name: string }>('select name from widgets'),
    );
    expect(alpha.rows[0]?.name).toBe('alpha-only');

    const beta = await runInTenant(
      { id: 'b', slug: 'beta', schema: 'lgu_beta' },
      () => scoped.query<{ name: string }>('select name from widgets'),
    );
    expect(beta.rows[0]?.name).toBe('beta-only');
  });

  it('fails loudly with no tenant bound, rather than reading a default', async () => {
    // The whole point: an unscoped query lands in `public`, where none of the
    // tenant tables exist. A missing context is a crash, never a silent read of
    // whichever municipality happened to be first.
    await expect(tenantScoped(base).query('select name from widgets')).rejects.toThrow(
      /widgets/i,
    );
  });

  it('keeps one search path for every statement in a transaction', async () => {
    const result = await pinnedToSchema(base, 'lgu_beta').transaction(async (tx) => {
      await tx.query("insert into widgets (name) values ('beta-second')");
      return tx.query<{ count: number }>('select count(*)::int as count from widgets');
    });
    expect(result.rows[0]?.count).toBe(2);

    // and it still did not escape
    expect(await searchPath(base)).not.toContain('lgu_beta');
  });

  it('rolls back inside the scoped transaction', async () => {
    await expect(
      pinnedToSchema(base, 'lgu_alpha').transaction(async (tx) => {
        await tx.query("insert into widgets (name) values ('doomed')");
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');

    const after = await pinnedToSchema(base, 'lgu_alpha').query<{ count: number }>(
      'select count(*)::int as count from widgets',
    );
    expect(after.rows[0]?.count).toBe(1);
  });

  it('runs platform queries with no tenant schema in front of them', async () => {
    const platform = platformScoped(base);
    await platform.exec('create table if not exists public.registry (slug text primary key)');
    await platform.query("insert into public.registry (slug) values ('alpha') on conflict do nothing");
    const result = await platform.query<{ slug: string }>('select slug from public.registry');
    expect(result.rows.map((row) => row.slug)).toContain('alpha');
  });
});

describe('schema names', () => {
  it('derives a schema from a slug, turning hyphens into underscores', () => {
    expect(schemaFor('castilla')).toBe('lgu_castilla');
    expect(schemaFor('sorsogon-city')).toBe('lgu_sorsogon_city');
  });

  it('refuses anything that is not a plain lgu_ identifier', () => {
    for (const hostile of [
      'public',
      'lgu_alpha; drop table widgets',
      'lgu_alpha, public',
      'lgu_"alpha"',
      "lgu_alpha'",
      'LGU_ALPHA',
      '',
    ]) {
      expect(() => assertSchemaName(hostile)).toThrow(TenantError);
    }
  });
});
