import { ContentVersions } from './cache';

/**
 * Changes made OUTSIDE the API process, and the ETags they must expire.
 *
 * `forms:import`, `search:reindex` and the seeder write to the database from
 * processes of their own. ContentVersions is a counter in the API's memory, so
 * none of them could bump it, and a client revalidating /forms after an import
 * kept getting 304 for the superseded revision until someone restarted the API.
 *
 * So they say so, on a Postgres channel, after their work is written; the API
 * listens on a connection of its own and expires EVERY tag. Everything rather
 * than a list of keys: these are rare, bulk changes, and a wasted revalidation
 * is the safe direction to be wrong in.
 */
export const CONTENT_CHANGED = 'castilla_portal_content_changed';

interface Sql {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Called by a script once its writes are in. Inside a transaction, Postgres
 * delivers the notice at COMMIT and drops it on ROLLBACK, which is the right
 * behaviour for free.
 */
export async function announceContentChanged(db: Sql, what: string): Promise<void> {
  // pg_notify rather than NOTIFY: the payload is a parameter, not SQL text.
  await db.query('select pg_notify($1, $2)', [CONTENT_CHANGED, what]);
}

/** The slice of `pg.Client` a listener needs. */
export interface ListeningClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  on(event: 'notification', listener: (message: { channel: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  end(): Promise<unknown>;
}

export interface Listening {
  stop(): Promise<void>;
}

/**
 * Listens for `announceContentChanged` and expires every ETag on each notice.
 *
 * A dropped connection is reconnected after `retryMs`, and every (re)connection
 * expires everything as well: a notice sent while nobody was listening is lost,
 * so whatever changed in the gap has to be assumed to have changed.
 */
export function listenForContentChanges(
  connect: () => ListeningClient,
  versions: ContentVersions,
  log: (message: string) => void,
  retryMs = 5000,
): Listening {
  let stopped = false;
  let current: ListeningClient | undefined;
  let timer: NodeJS.Timeout | undefined;

  const retry = (from: ListeningClient): void => {
    // Only the live connection may schedule its successor, and only once.
    if (stopped || from !== current || timer !== undefined) return;
    current = undefined;
    from.end().catch(() => undefined);
    timer = setTimeout(() => {
      timer = undefined;
      start();
    }, retryMs);
    timer.unref();
  };

  const start = (): void => {
    if (stopped) return;
    const client = connect();
    current = client;
    client.on('notification', (message) => {
      if (message.channel === CONTENT_CHANGED) versions.bumpAll();
    });
    client.on('error', (error) => {
      log(`content-change listener: ${error.message}; reconnecting`);
      retry(client);
    });
    client.on('end', () => retry(client));

    client.connect()
      .then(() => client.query(`listen ${CONTENT_CHANGED}`))
      .then(() => {
        if (client === current) versions.bumpAll();
      })
      .catch((error: unknown) => {
        log(`content-change listener could not listen: ${String(error)}; retrying`);
        retry(client);
      });
  };

  start();

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      const client = current;
      current = undefined;
      await client?.end().catch(() => undefined);
    },
  };
}
