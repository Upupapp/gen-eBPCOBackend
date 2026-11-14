import { RouteConfig } from '@nestjs/platform-fastify';

/**
 * Marks a route that every open screen asks about once a second -- the
 * live-update checks, `GET /staff/changes` and `GET /me/changes`.
 *
 * Two things follow, both read from the route's Fastify `config`:
 *
 * - `rateLimit: false` is @fastify/rate-limit's own per-route switch, so these
 *   calls are neither limited nor counted against the per-IP budget every other
 *   route shares (security.ts). That budget is sized for people clicking: one
 *   tab polling spends 60 of it a minute, and a municipal office behind one NAT
 *   address would spend all of it asking "anything new?" and then be refused
 *   the save it was waiting to make. What keeps such a route cheap instead is
 *   that it needs a valid token and that its answer is kept for half a second
 *   (ChangeCheckService).
 * - `quietLog: true` keeps its successful answers out of the request log
 *   (security.ts). A line a second for every open screen would bury every
 *   other line; a refusal or a failure is still written.
 *
 * A marker on the handler, like `@UploadRoute()`, rather than a list of paths
 * in the bootstrap that has to be kept in step with the controllers.
 */
export const PollingRoute = (): MethodDecorator => RouteConfig({ rateLimit: false, quietLog: true });

/** Whether a Fastify route's `config` is a polling route's, whose successful answers are not logged. */
export function isQuietRoute(config: unknown): boolean {
  return typeof config === 'object' && config !== null && (config as { quietLog?: unknown }).quietLog === true;
}
