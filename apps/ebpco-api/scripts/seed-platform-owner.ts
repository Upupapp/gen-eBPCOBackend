/**
 * Creates the provider's first platform account.
 *
 * The gap this fills: `platform_accounts` existed and the console signed in
 * against it, but nothing could put the first row there — the same chicken and
 * egg `seed-super-admin` solves for a municipality's own first administrator.
 *
 * ── Deliberately not a self-service endpoint ────────────────────────────
 *
 * There is no "register" for a platform account and there should not be. These
 * accounts can create, suspend and set the term of every municipality on the
 * system; the only way to make one is to already have access to the database.
 *
 * Idempotent on the email: running it again resets that account's password
 * rather than failing or quietly creating a second owner.
 */
import { randomBytes } from 'node:crypto';

import { loadConfig } from '../src/config/app-config';
import { PostgresClient } from '../src/persistence/postgres-client';
import { PasswordHasher } from '../src/modules/identity/domain/password-hasher';
import { normaliseEmail } from '../src/modules/identity/application/account.repository';
import { platformScoped } from '../src/modules/tenancy/tenant-sql-client';

function usage(): never {
  process.stderr.write(
    'usage: npm run seed:platform-owner -- <email> [display name]\n' +
    '  A password is generated and printed once. It is not stored anywhere else.\n',
  );
  process.exit(2);
}

async function main(): Promise<number> {
  const [email, ...rest] = process.argv.slice(2);
  if (email === undefined || !email.includes('@')) usage();
  const displayName = rest.join(' ').trim() || email.split('@')[0] || 'Platform Owner';

  const config = loadConfig(process.env);
  const db = PostgresClient.fromUrl(config.DATABASE_URL, {
    max: 1,
    connectionTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
  });

  try {
    const plain = platformScoped(db);

    const exists = await plain.query<{ present: boolean }>(
      `select exists (
         select 1 from information_schema.tables
          where table_schema = 'public' and table_name = 'platform_accounts'
       ) as present`,
    );
    if (exists.rows[0]?.present !== true) {
      process.stderr.write('public.platform_accounts does not exist; run `npm run migrate` first\n');
      return 1;
    }

    // Generated, never chosen here: a password typed into a terminal ends up in
    // shell history, and one passed as an argument is visible to every other
    // process on the machine via the process list.
    const password = randomBytes(18).toString('base64url');
    const hasher = new PasswordHasher(undefined, config.PASSWORD_PEPPER);
    const hash = await hasher.hash(password);

    await plain.query(
      `insert into public.platform_accounts (email_normalised, password_hash, display_name, role)
       values ($1, $2, $3, 'platform-owner')
       on conflict (email_normalised)
         do update set password_hash = excluded.password_hash,
                       display_name  = excluded.display_name,
                       disabled_at   = null`,
      [normaliseEmail(email), hash, displayName],
    );

    process.stdout.write(
      '\nplatform owner ready\n' +
      `  email    ${email}\n` +
      `  password ${password}\n` +
      '\nShown once. It is stored only as a hash; losing it means running this again.\n',
    );
    return 0;
  } finally {
    await db.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
