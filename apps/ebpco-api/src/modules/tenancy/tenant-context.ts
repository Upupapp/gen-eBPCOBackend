import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which tenant the current request belongs to.
 *
 * Held in AsyncLocalStorage rather than passed down through every signature,
 * and that is a deliberate trade worth stating. Threading a tenant argument
 * through ~32 controllers and every service beneath them would be explicit, but
 * it would also be ~500 call sites where one missed parameter is a cross-tenant
 * read. The async context is implicit, but it is implicit in exactly ONE place
 * -- the SqlClient wrapper -- and it cannot be forgotten at a call site because
 * no call site mentions it.
 *
 * The safety property that matters: a request with no tenant in context does
 * NOT silently fall back to some default schema. It runs against `public`,
 * where none of the tenant tables exist, so the failure mode of a missing
 * context is a loud "relation does not exist" rather than a quiet read of the
 * wrong municipality's data.
 */
export interface TenantContext {
  readonly id: string;
  readonly slug: string;
  readonly schema: string;
}

const storage = new AsyncLocalStorage<TenantContext>();

/**
 * The shape a schema name must have before it is allowed near the search path.
 *
 * `set_config` takes the schema as a parameterised VALUE, so this is not the
 * thing standing between the system and SQL injection -- the parameter is. This
 * is the second lock: it means that even if someone later rewrites that call
 * with string concatenation, the only strings that can reach it are ones that
 * cannot carry a quote, a semicolon or a space.
 */
const SCHEMA_SHAPE = /^lgu_[a-z0-9_]{1,40}$/;

export class TenantError extends Error {}

export function assertSchemaName(schema: string): string {
  if (!SCHEMA_SHAPE.test(schema)) {
    throw new TenantError(`refusing to use ${JSON.stringify(schema)} as a schema name`);
  }
  return schema;
}

/** The schema name a slug maps to. The single place this derivation happens. */
export function schemaFor(slug: string): string {
  return assertSchemaName(`lgu_${slug.replace(/-/g, '_')}`);
}

/**
 * Binds the tenant for the rest of this request.
 *
 * `enterWith` rather than `run` because Fastify's hooks are callback-shaped:
 * there is no continuation to wrap. It sets the store for the current async
 * execution context, and every `await` after it inherits it.
 */
export function enterTenant(context: TenantContext): void {
  storage.enterWith(context);
}

/** Wraps `fn` so everything inside it reads one tenant. Used off the request path. */
export function runInTenant<T>(context: TenantContext, fn: () => T): T {
  return storage.run(context, fn);
}

/**
 * Runs `fn` with NO tenant bound.
 *
 * The platform's own tables live in `public` and must be read without a tenant
 * search path in front of them -- otherwise `tenants` could resolve to a table
 * a tenant created in its own schema with that name.
 */
export function runWithoutTenant<T>(fn: () => T): T {
  return storage.exit(fn);
}

export function currentTenant(): TenantContext | undefined {
  return storage.getStore();
}

export function requireTenant(): TenantContext {
  const context = storage.getStore();
  if (context === undefined) {
    throw new TenantError('no tenant is bound to this request');
  }
  return context;
}

/**
 * The tenant claim, shaped for spreading into a token's claims.
 *
 * Returns an empty object rather than `{ tid: undefined }` because the build
 * runs with `exactOptionalPropertyTypes`, under which an explicitly-undefined
 * optional property is not the same as an absent one -- and here the
 * distinction is the right one to keep: a token with no tid names no tenant,
 * which is a real state on a deployment that has not been split up yet.
 */
export function tenantIdClaim(): { tid: string } | Record<string, never> {
  const context = currentTenant();
  return context === undefined ? {} : { tid: context.id };
}

/**
 * The object-store key prefix for the current tenant, or '' when there is none.
 *
 * Two tenants must not share a key namespace. Keys are UUIDs, so an accidental
 * collision is not the worry -- the worry is that one flat namespace makes
 * "whose object is this?" a question the store cannot answer, which matters for
 * per-tenant retention, for export, and for the day an LGU leaves and wants its
 * documents back.
 *
 * Empty on a single-tenant deployment, so existing objects keep their existing
 * keys and nothing has to be moved in the bucket.
 */
export function tenantObjectPrefix(): string {
  const context = currentTenant();
  return context === undefined ? '' : `t/${context.slug}/`;
}
