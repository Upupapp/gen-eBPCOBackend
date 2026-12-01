import { SqlClient } from '../../persistence/sql-client';
import { assertSchemaName, currentTenant } from './tenant-context';

/**
 * The one place tenancy is enforced.
 *
 * Wraps the real SqlClient and, when a tenant is bound, puts that tenant's
 * schema on the search path before the statement runs. Every repository in the
 * application already injects SQL_CLIENT and writes unqualified SQL
 * (`select ... from applications`), so wrapping the singleton makes all of them
 * tenant-scoped without a single call site changing.
 *
 * ## Why `set_config(..., is_local => true)` and never `SET search_path`
 *
 * This is the failure mode that makes schema-per-tenant dangerous when it is
 * done casually. A session-level `SET search_path` outlives the statement. With
 * a connection pool the connection goes back to the pool still carrying it, and
 * the NEXT request -- quite possibly another municipality's -- inherits a
 * search path nobody set for it. That is a silent cross-tenant data leak, and
 * nothing fails loudly when it happens.
 *
 * `set_config(..., true)` is the transaction-local form: PostgreSQL reverts it
 * on commit or rollback, so a connection cannot carry it anywhere. It requires
 * a transaction to be open, which is why even a single `query` is wrapped in
 * one here.
 *
 * ## The cost, stated plainly
 *
 * A standalone `query` outside a caller's own transaction now costs a BEGIN and
 * a COMMIT it did not cost before. That is one extra round trip. It is paid
 * knowingly: the alternative designs either pin a pooled connection for the
 * whole request (capping concurrency at the pool size) or set the path at the
 * session level (the leak above). Callers that already use `transaction` pay it
 * once for the whole transaction, which is most of the write paths.
 */
export class ScopedSqlClient implements SqlClient {
  /**
   * @param resolve returns the schema to scope to, or undefined for none.
   *   Undefined means run as-is against `public` -- used by the health probe,
   *   the platform's own tables, and the migrator before any tenant exists.
   */
  constructor(
    private readonly base: SqlClient,
    private readonly resolve: () => string | undefined,
  ) {}

  private scope(): string | undefined {
    const schema = this.resolve();
    return schema === undefined ? undefined : assertSchemaName(schema);
  }

  async query<Row = Record<string, unknown>>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<{ rows: Row[]; rowCount: number }> {
    const schema = this.scope();
    if (schema === undefined) return this.base.query<Row>(text, values);
    return this.base.transaction(async (tx) => {
      await applySearchPath(tx, schema);
      return tx.query<Row>(text, values);
    });
  }

  async exec(sql: string): Promise<void> {
    const schema = this.scope();
    if (schema === undefined) return this.base.exec(sql);
    await this.base.transaction(async (tx) => {
      await applySearchPath(tx, schema);
      await tx.exec(sql);
    });
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    const schema = this.scope();
    if (schema === undefined) return this.base.transaction(fn);
    return this.base.transaction(async (tx) => {
      // Once per transaction, not once per statement: everything `fn` runs on
      // `tx` inherits it, including nested `transaction` calls, which the
      // pooled connection flattens onto the same connection.
      await applySearchPath(tx, schema);
      return fn(tx);
    });
  }

  close(): Promise<void> {
    // The wrapper does not own the pool; whoever built the base client closes it.
    return Promise.resolve();
  }
}

/**
 * The schema name travels as a bound PARAMETER, not as interpolated text.
 *
 * `set_config` takes its value as a string, which means the schema name never
 * has to be spliced into SQL as an identifier -- so there is no quoting
 * question to get wrong, and a hostile value could at worst produce a search
 * path that resolves to nothing.
 *
 * `public` stays on the path, after the tenant, so shared extensions and types
 * still resolve. It is second, so a tenant's own table always wins over a
 * same-named one in public.
 */
async function applySearchPath(tx: SqlClient, schema: string): Promise<void> {
  await tx.query('select set_config($1, $2, true)', ['search_path', `${schema}, public`]);
}

/** The request-scoped client: follows whichever tenant the current request bound. */
export function tenantScoped(base: SqlClient): SqlClient {
  return new ScopedSqlClient(base, () => currentTenant()?.schema);
}

/**
 * A client pinned to one schema regardless of request context.
 *
 * For work that runs outside a request and therefore has no async context to
 * read: provisioning a new tenant, migrating every tenant in turn, scheduled
 * jobs sweeping tenant by tenant.
 */
export function pinnedToSchema(base: SqlClient, schema: string): SqlClient {
  const checked = assertSchemaName(schema);
  return new ScopedSqlClient(base, () => checked);
}

/** A client that explicitly ignores tenancy: the platform's own tables in `public`. */
export function platformScoped(base: SqlClient): SqlClient {
  return new ScopedSqlClient(base, () => undefined);
}
