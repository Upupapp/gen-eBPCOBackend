import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { StructuredLogger } from '../../common/logging/logger';
import { enterTenant } from './tenant-context';
import { TenantRecord, TenantRegistry, servesTraffic } from './tenant-registry';

/** The header the portals send, derived from their own hostname. */
export const TENANT_HEADER = 'x-ebpco-tenant';

/**
 * Paths that need no tenant at all.
 *
 * The operational probes. They answer about this PROCESS, not about any
 * municipality, and they must keep answering when the tenant table itself is
 * unreachable -- otherwise a database blip takes the instance out of rotation
 * for a reason the probe can no longer report.
 */
const TENANT_FREE = [
  '/health', '/ready', '/version',
  // The provider's own console. These routes are ABOUT tenants, so they cannot
  // be scoped to one: `GET /platform/tenants` has to read the registry in
  // `public`, and `POST /platform/tenants` runs before the schema it is
  // creating exists. They are gated instead by a platform token, whose JWT
  // audience differs from a staff token's -- so a municipality's own
  // credentials cannot reach them whatever subdomain they arrive on.
  '/platform',
  // Which municipalities exist. Asked by the mobile app on first launch, before
  // any tenant has been chosen -- resolving a tenant to answer it would be
  // circular.
  '/municipalities',
];

/**
 * Paths that still answer for a tenant that is suspended or expired.
 *
 * A building permit is a legal document. Someone who holds one, or a bank or
 * contractor checking one, is not a party to a billing dispute between an LGU
 * and the provider -- and a permit that stops verifying because an invoice is
 * late is a real-world problem for a person who did nothing wrong.
 *
 * So verification survives suspension. Everything else does not.
 */
const SURVIVES_SUSPENSION = ['/public/permits'];

function matches(prefixes: readonly string[], path: string): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * The slug for this request.
 *
 * The header first, because that is what the portals send and it is explicit.
 * The Host header second, so a direct call to `castilla.api.ebpco.ph` or a
 * curl against the subdomain still resolves -- useful in operations and in
 * tests, and harmless because neither is trusted after sign-in.
 *
 * Neither is trusted AFTER sign-in: the access token carries a `tid` claim and
 * AuthenticationGuard rejects a request whose token disagrees with what was
 * resolved here. Before sign-in the only reachable endpoints are public
 * branding and the token endpoint itself, and an account exists only inside its
 * own schema -- so pointing at the wrong tenant simply fails to find it.
 */
function slugFrom(request: FastifyRequest): string | null {
  const header = request.headers[TENANT_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.trim() !== '') {
    return fromHeader.trim().toLowerCase();
  }

  const host = request.headers.host;
  if (typeof host === 'string') {
    const label = host.split(':')[0]?.split('.')[0];
    if (label !== undefined && label !== '' && label !== 'localhost') {
      return label.toLowerCase();
    }
  }
  return null;
}

function problem(
  reply: FastifyReply,
  status: number,
  type: string,
  title: string,
  detail: string,
): void {
  void reply
    .status(status)
    .header('content-type', 'application/problem+json')
    .send({ type: `/problems/${type}`, title, status, detail });
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: TenantRecord;
  }
}

/**
 * Binds a tenant to every request before anything else runs.
 *
 * Registered as `onRequest`, the earliest hook Fastify offers, so that by the
 * time a guard, a controller or a repository runs there is already a tenant in
 * the async context and every query it makes is scoped.
 */
export function applyTenantResolution(
  app: FastifyInstance,
  registry: TenantRegistry,
  logger: StructuredLogger,
): void {
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split('?')[0] ?? '/';
    if (matches(TENANT_FREE, path)) return;

    // Before any tenant exists, this hook does nothing at all -- see
    // TenantRegistry.enabled(). That is what makes adding tenancy a no-op for a
    // deployment that has not been split up yet.
    let multiTenant: boolean;
    try {
      multiTenant = await registry.enabled();
    } catch (error) {
      logger.error('could not determine tenancy mode', {
        error: error instanceof Error ? error : { message: String(error) },
      });
      problem(
        reply, 503, 'tenant-lookup-failed', 'The service is temporarily unavailable',
        'The municipality could not be identified right now. Please try again shortly.',
      );
      return;
    }
    if (!multiTenant) return;

    const slug = slugFrom(request);
    if (slug === null) {
      problem(
        reply, 400, 'tenant-not-identified', 'No municipality was identified',
        'The request carried no tenant header and no recognisable subdomain.',
      );
      return;
    }

    let tenant: TenantRecord | null;
    try {
      tenant = await registry.bySlug(slug);
      if (tenant === null) {
        // Not a subdomain of the root domain, so try the whole hostname: an LGU
        // on `permits.castilla.gov.ph` has no label this could have read, and
        // `permits` is what slugFrom would have guessed.
        const host = request.headers.host;
        if (typeof host === 'string') tenant = await registry.byHost(host);
      }
    } catch (error) {
      // The registry being unreachable is an outage, not a missing tenant, and
      // saying "no such municipality" would send an operator looking for the
      // wrong problem entirely.
      logger.error('could not resolve tenant', {
        slug,
        error: error instanceof Error ? error : { message: String(error) },
      });
      problem(
        reply, 503, 'tenant-lookup-failed', 'The service is temporarily unavailable',
        'The municipality could not be identified right now. Please try again shortly.',
      );
      return;
    }

    if (tenant === null) {
      problem(
        reply, 404, 'tenant-not-found', 'No such municipality',
        `There is no municipality registered as "${slug}".`,
      );
      return;
    }

    // Bound BEFORE the status check, so that the paths which survive suspension
    // still run with a scoped search path.
    enterTenant({ id: tenant.id, slug: tenant.slug, schema: tenant.schema });
    request.tenant = tenant;

    if (servesTraffic(tenant.status)) return;
    if (request.method === 'GET' && matches(SURVIVES_SUSPENSION, path)) return;

    if (tenant.status === 'provisioning') {
      problem(
        reply, 503, 'tenant-provisioning', 'This municipality is being set up',
        'The service for this municipality is not ready yet. Please try again shortly.',
      );
      return;
    }

    // One message for suspended, expired and closed. The distinction is the
    // provider's business, not something to explain to a citizen at a door they
    // cannot open either way -- and "expired" would invite them to chase an
    // invoice that is not theirs.
    problem(
      reply, 403, 'tenant-not-active', 'Temporarily unavailable',
      'The eBPCO service for this municipality is paused. Permits already issued remain ' +
        'valid and can still be verified. Please contact the Office of the Building Official.',
    );
  });
}
