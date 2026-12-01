/**
 * Turns the existing single-LGU database into tenant number one.
 *
 * Every table migrations 001-079 created currently lives in `public`, because
 * until now there was only one municipality. This moves all of it into
 * `lgu_<slug>`, registers that schema in `public.tenants`, and leaves `public`
 * holding only the platform's own tables.
 *
 * ── Why a move and not a copy ───────────────────────────────────────────
 *
 * `alter table ... set schema` is a catalogue update: it rewrites no rows and
 * copies no data, so this is fast and atomic regardless of how many permits the
 * database holds. A copy-then-drop would double the storage, take time
 * proportional to the data, and leave a window where both copies exist and one
 * is being written to.
 *
 * ── What it refuses to do ───────────────────────────────────────────────
 *
 * It stops if the target schema already exists, if `public.tenants` is missing,
 * or if the migration ledger is empty. Each means the database is not in the
 * state this script was written for, and guessing is worse than stopping.
 *
 * ── Order ───────────────────────────────────────────────────────────────
 *
 *   npm run migrate                        # platform 001 creates public.tenants
 *   npm run adopt:tenant -- castilla 056212000 "Municipality of Castilla"
 *
 * Everything happens in ONE transaction. PostgreSQL has transactional DDL, so a
 * failure halfway leaves the database exactly as it was.
 */
import { loadConfig } from '../src/config/app-config';
import { PostgresClient } from '../src/persistence/postgres-client';
import { SqlClient } from '../src/persistence/sql-client';
import { schemaFor } from '../src/modules/tenancy/tenant-context';

/** Stays in `public`. Everything else in `public` belongs to the municipality. */
const PLATFORM_RELATIONS = new Set([
  'tenants', 'platform_accounts', 'platform_audit_events',
  // The platform's own ledger. The TENANT's ledger is `schema_migrations` and
  // travels with the tables, because that history belongs to the tenant.
  'platform_migrations',
]);

/**
 * Double-quoted so a name needing quoting survives, and refused outright if it
 * contains a quote.
 *
 * Catalogue names cannot normally contain one, so this is belt and braces -- but
 * these strings are concatenated into DDL, which is the one place in this
 * codebase where a parameter cannot be used instead, so the check is cheap
 * insurance rather than paranoia.
 */
function quoteIdent(name: string): string {
  if (name.includes('"')) throw new Error(`refusing to move a relation named ${JSON.stringify(name)}`);
  return `"${name}"`;
}

interface Relation { readonly name: string; readonly kind: string }

const KIND_KEYWORD: Record<string, string> = {
  r: 'table',
  p: 'table',
  v: 'view',
  m: 'materialized view',
  S: 'sequence',
};

async function adopt(db: SqlClient, slug: string, psgc: string, displayName: string): Promise<void> {
  const schema = schemaFor(slug);
  const target = quoteIdent(schema);

  await db.transaction(async (tx) => {
    // ── Refuse an unexpected database ────────────────────────────────────
    const already = await tx.query<{ present: boolean }>(
      'select exists (select 1 from information_schema.schemata where schema_name = $1) as present',
      [schema],
    );
    if (already.rows[0]?.present === true) {
      throw new Error(`schema ${schema} already exists; this database has been adopted already`);
    }

    const registry = await tx.query<{ present: boolean }>(
      `select exists (
         select 1 from information_schema.tables
          where table_schema = 'public' and table_name = 'tenants'
       ) as present`,
    );
    if (registry.rows[0]?.present !== true) {
      throw new Error('public.tenants does not exist; run `npm run migrate` first');
    }

    // The ledger is the proof this is a real eBPCO database rather than an empty
    // one the script was pointed at by mistake.
    //
    // Checked for existence BEFORE being counted. Counting a table that is not
    // there throws `relation "public.schema_migrations" does not exist`, which
    // reads like a bug in this script rather than what it is: the database has
    // nothing in it to adopt.
    const ledgerExists = await tx.query<{ present: boolean }>(
      `select exists (
         select 1 from information_schema.tables
          where table_schema = 'public' and table_name = 'schema_migrations'
       ) as present`,
    );
    if (ledgerExists.rows[0]?.present !== true) {
      throw new Error(
        'public.schema_migrations does not exist, so there is no deployment here to adopt. ' +
        'Point this at the database an existing eBPCO is already running against.',
      );
    }

    const ledger = await tx.query<{ n: number }>(
      'select count(*)::int as n from public.schema_migrations',
    );
    const applied = ledger.rows[0]?.n ?? 0;
    if (applied === 0) {
      throw new Error('public.schema_migrations is empty; there is no tenant here to adopt');
    }
    process.stdout.write(`  ${applied} applied migration(s) found in public\n`);

    await tx.exec(`create schema ${target}`);

    // ── Move what belongs to the municipality ────────────────────────────
    //
    // A sequence owned by a table (an identity or serial column) is excluded:
    // it moves with its table automatically, and moving it separately first
    // would fail. `deptype = 'a'` is that ownership link.
    const relations = await tx.query<Relation>(
      `select c.relname as name, c.relkind::text as kind
         from pg_class c
         join pg_namespace ns on ns.oid = c.relnamespace
        where ns.nspname = 'public'
          and c.relkind in ('r', 'p', 'v', 'm', 'S')
          and not exists (
            select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'a')
        order by case c.relkind when 'm' then 0 when 'v' then 1 else 2 end, c.relname`,
    );

    let moved = 0;
    for (const relation of relations.rows) {
      if (PLATFORM_RELATIONS.has(relation.name)) continue;
      const keyword = KIND_KEYWORD[relation.kind];
      if (keyword === undefined) continue;
      await tx.exec(`alter ${keyword} public.${quoteIdent(relation.name)} set schema ${target}`);
      moved += 1;
    }
    process.stdout.write(`  moved ${moved} relation(s)\n`);

    // ── Types the columns use, and the functions the triggers call ───────
    //
    // Both must travel with the tables. A trigger function left in `public`
    // would still resolve -- `public` stays on the search path -- but a tenant
    // provisioned from scratch creates its own copy inside its own schema, and
    // an adopted tenant that differs in shape from a provisioned one is a
    // special case that would have to be remembered forever.
    //
    // Anything owned by an extension (pgcrypto's gen_random_uuid and friends)
    // stays put: it belongs to the extension, not to the municipality.
    const types = await tx.query<{ name: string }>(
      `select t.typname as name
         from pg_type t
         join pg_namespace ns on ns.oid = t.typnamespace
        where ns.nspname = 'public'
          and t.typtype in ('e', 'd')
          and not exists (
            select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')`,
    );
    for (const type of types.rows) {
      await tx.exec(`alter type public.${quoteIdent(type.name)} set schema ${target}`);
    }

    const routines = await tx.query<{ signature: string }>(
      `select p.oid::regprocedure::text as signature
         from pg_proc p
         join pg_namespace ns on ns.oid = p.pronamespace
        where ns.nspname = 'public'
          and p.prokind in ('f', 'p')
          and not exists (
            select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
    );
    for (const routine of routines.rows) {
      await tx.exec(`alter function ${routine.signature} set schema ${target}`);
    }
    process.stdout.write(`  moved ${types.rows.length} type(s), ${routines.rows.length} routine(s)\n`);

    // ── Register it ──────────────────────────────────────────────────────
    await tx.query(
      `insert into public.tenants (slug, schema_name, psgc_code, display_name, status)
       values ($1, $2, $3, $4, 'active')`,
      [slug, schema, psgc, displayName],
    );
    await tx.query(
      `insert into public.platform_audit_events (action, tenant_id, detail)
       select 'tenant.adopted', id,
              jsonb_build_object('schema', $1::text, 'relations', $2::int, 'migrations', $3::int)
         from public.tenants where slug = $4`,
      [schema, moved, applied, slug],
    );
  });
}

function usage(): never {
  process.stderr.write(
    'usage: npm run adopt:tenant -- <slug> <psgc-code> <display name>\n' +
    '  e.g. npm run adopt:tenant -- castilla 056212000 "Municipality of Castilla"\n',
  );
  process.exit(2);
}

async function main(): Promise<number> {
  const [slug, psgc, ...rest] = process.argv.slice(2);
  const displayName = rest.join(' ').trim();
  if (slug === undefined || psgc === undefined || displayName === '') usage();
  if (!/^[0-9]{9}$/.test(psgc)) {
    process.stderr.write(`psgc code must be 9 digits, got ${JSON.stringify(psgc)}\n`);
    return 2;
  }

  const config = loadConfig(process.env);
  const url = new URL(config.DATABASE_URL);
  const db = PostgresClient.fromUrl(config.DATABASE_URL, {
    max: 1,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: 0,
  });

  // Which database, said out loud, with the password left out of the line.
  process.stdout.write(
    `adopting ${url.hostname}:${url.port || '5432'}${url.pathname}\n` +
    `  ${slug} -> ${schemaFor(slug)}\n`,
  );

  try {
    await adopt(db, slug, psgc, displayName);
    process.stdout.write(
      '\nadopted. public now holds only the platform tables.\n' +
      `Requests naming "${slug}" will resolve to it; everything else is refused.\n`,
    );
    return 0;
  } finally {
    await db.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
