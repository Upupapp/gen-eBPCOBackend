import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AppConfig } from '../../config/app-config';
import {
  CORRELATION_HEADER,
  newCorrelationId,
  runWithCorrelationId,
  sanitiseCorrelationId,
} from '../correlation/correlation';
import { StructuredLogger } from '../logging/logger';
import { PROBLEM_CONTENT_TYPE, ProblemType } from '../problem/problem';
import { isQuietRoute } from './polling-route';
import { isUploadRoute } from './upload-route';

/**
 * The baseline every request passes through, applied to the Fastify instance
 * before any route exists so nothing can be added later that bypasses it.
 */
export async function applySecurity(
  app: FastifyInstance,
  config: AppConfig,
  logger: StructuredLogger,
): Promise<void> {
  await app.register(helmet, {
    // Strict-Transport-Security only where TLS actually terminates in front of
    // us. Sending it from a plain-HTTP development server teaches a browser to
    // refuse the developer's own localhost for the next six months.
    hsts:
      config.EBPCO_ENVIRONMENT === 'development'
        ? false
        : { maxAge: 31_536_000, includeSubDomains: true, preload: false },
    // This service returns JSON and never HTML, so the safest policy is one
    // that permits nothing at all.
    //
    // `useDefaults: false` is the load-bearing part. Helmet's defaults merge in
    // script-src 'self', style-src with 'unsafe-inline', font-src https: and
    // more -- sensible for a web page, meaningless for an API that never emits
    // markup, and each one a permission granted for no reason. A smoke test
    // against the running service is what caught the merge; the unit test had
    // only asserted that default-src 'none' was present, which it was.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'base-uri': ["'none'"],
        'form-action': ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
  });

  // The real browser clients this API serves, and nothing else. Neither
  // is inferred or wildcarded: `PORTAL_BASE_URL`/`USER_PORTAL_BASE_URL`
  // already exist for building the links a password-reset email sends, so
  // they are also already the operator's own statement of exactly which two
  // origins are the real Admin Portal and the real Citizen Portal — reusing
  // them here means a deployment that gets its portal URLs right gets CORS
  // right for free, with no second setting to keep in sync.
  //
  // A same-origin deployment (portal and API behind one gateway) never sends
  // an Origin header that needs this at all; this is what makes the OTHER
  // real topology — portal and API on separate hosts, e.g. two independent
  // Netlify sites calling a separately hosted API — work instead of failing
  // silently in a way only a browser's console ever shows. `credentials:
  // false` because auth here is a bearer token in an Authorization header,
  // never a cookie — there is nothing for the browser to attach automatically
  // that CORS credentials mode exists to gate.
  //
  // Deduped with a Set: a deployment could legitimately serve both portals
  // from the same origin (one app, two routes) and set both variables to
  // match — registering the same origin twice is harmless to
  // `@fastify/cors` but says the config was not thought through. (Local
  // development's own defaults are two different ports, 4200 and 4201, so
  // this is a real possibility to guard, not a hypothetical one.)
  //
  // `methods` is spelled out because `@fastify/cors` defaults to
  // `GET,HEAD,POST` and nothing else. Every route here is one of those or
  // PUT/PATCH/DELETE, and the Admin Portal uses PUT and DELETE — so under
  // the default, the first cross-origin deployment (2026-09-19, the Netlify
  // portal against the Linode API) would have signed in fine and then failed
  // every save that was not a POST, with a preflight rejection only the
  // browser console reports. Local development never saw it because the dev
  // server proxies same-origin and no preflight is ever sent.
  // The origins that are allowed whatever happens: the platform's own consoles
  // and any migration aliases. Exact strings, as before.
  const fixedOrigins = new Set([
    config.PORTAL_BASE_URL,
    config.USER_PORTAL_BASE_URL,
    // Keep the existing citizen address working while custom-domain DNS
    // propagates. This alias is validated as one exact HTTPS origin.
    ...(config.USER_PORTAL_ALIAS_URL ? [config.USER_PORTAL_ALIAS_URL] : []),
    // The admin portal's second address, validated the same way.
    ...(config.PORTAL_ALIAS_URL ? [config.PORTAL_ALIAS_URL] : []),
  ]);

  // One portal deploy now serves every municipality on its own subdomain, so
  // the allowlist cannot be a finite list of strings any more. It stays an
  // allowlist all the same: HTTPS only, a label that is a legal tenant slug,
  // and an apex domain that was explicitly configured. Nothing is reflected
  // back from the Origin header unchecked.
  //
  // The slug shape is the same one `tenants.slug` is constrained to, so an
  // origin that passes here and names no real tenant simply gets a 404 from
  // tenant resolution a moment later.
  const tenantOrigin = /^https:\/\/([a-z][a-z0-9-]{1,38}[a-z0-9])\.([a-z0-9.-]+)$/;
  const tenantDomains = config.TENANT_PORTAL_DOMAINS;

  await app.register(cors, {
    origin: (origin, callback) => {
      // No Origin header at all: a same-origin request or a non-browser client
      // such as the mobile app. `@fastify/cors` allowed these when `origin` was
      // an array, and changing that here would break every curl and every
      // server-to-server call for no security gain -- CORS protects browsers.
      if (origin === undefined || origin === '') {
        callback(null, true);
        return;
      }
      if (fixedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      const match = tenantOrigin.exec(origin.toLowerCase());
      if (match !== null && match[2] !== undefined && tenantDomains.includes(match[2])) {
        callback(null, true);
        return;
      }
      // Refused by answering without the header, not by throwing: a thrown
      // error here becomes a 500, which reads as an outage rather than as the
      // deliberate refusal it is.
      callback(null, false);
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: false,
    exposedHeaders: [CORRELATION_HEADER],
    // A preflight answer the browser may reuse for ten minutes. Every call
    // the portals make carries an Authorization header, so every one needs a
    // preflight -- and without a max-age the browser sends it again before
    // EVERY request, which for a screen asking GET /staff/changes once a
    // second is a second request every second. Ten minutes is inside every
    // browser's own cap (Chromium's is two hours), so it holds as written.
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_MAX,
    timeWindow: config.RATE_LIMIT_WINDOW_MS,
    // Health and readiness are polled continuously by infrastructure that is
    // not an abuse source; rate limiting them would take an instance out of
    // rotation for being monitored.
    //
    // The live-update checks (`@PollingRoute()`: GET /staff/changes, GET
    // /me/changes) are not on this list. They opt out on the route itself,
    // with the plugin's own `config.rateLimit: false`, so they are neither
    // limited nor counted -- see polling-route.ts.
    allowList: (request) => request.url === '/health' || request.url === '/ready',
    // Same shape as every other error the service returns.
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      type: ProblemType.tooManyRequests,
      title: 'Too many requests',
      status: 429,
      detail: `Rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)}s.`,
    }),
  });

  // One id per request, accepted from the caller only if it is plausibly ours,
  // echoed back on the response, and available to every log line in between.
  app.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    const supplied = sanitiseCorrelationId(request.headers[CORRELATION_HEADER]);
    const correlationId = supplied ?? newCorrelationId();
    void reply.header(CORRELATION_HEADER, correlationId);
    // `request.ip` honours trustProxy when it is configured, so this is the
    // caller's address rather than the load balancer's wherever the deployment
    // says so.
    runWithCorrelationId(correlationId, done, request.ip);
  });

  // A route that carries a file (`@UploadRoute()`) gets the upload body limit;
  // every other route keeps the adapter's JSON-sized one. Set as each route is
  // registered — Nest registers them after this runs.
  app.addHook('onRoute', (route) => {
    if (isUploadRoute(route.config)) route.bodyLimit = config.UPLOAD_BODY_LIMIT_BYTES;
  });

  // A request that has not finished within the configured budget is abandoned
  // with a well-formed error rather than being allowed to hold a connection
  // open indefinitely. The budget runs from the first byte, so an upload
  // route's includes receiving the file — its own, longer one.
  app.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    const budget = isUploadRoute(request.routeOptions.config) ? config.UPLOAD_TIMEOUT_MS : config.REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!reply.sent) {
        void reply
          .status(503)
          .header('content-type', PROBLEM_CONTENT_TYPE)
          .send({
            type: ProblemType.serviceUnavailable,
            title: 'The request took too long',
            status: 503,
            instance: request.url,
          });
      }
    }, budget);
    timer.unref();
    void reply.raw.on('finish', () => clearTimeout(timer));
    done();
  });

  app.addHook('onResponse', (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    // A polling route (`@PollingRoute()`) is asked once a second by every open
    // screen, and a line for each answer would be most of the log while
    // saying nothing. Its refusals and failures are still written.
    if (reply.statusCode < 400 && isQuietRoute(request.routeOptions?.config)) {
      done();
      return;
    }
    logger.info('request', {
      method: request.method,
      // The matched route, never the raw URL: a raw URL carries path
      // parameters, and a path parameter is an applicant's application id.
      route: request.routeOptions?.url ?? 'unmatched',
      status: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
    });
    done();
  });
}
