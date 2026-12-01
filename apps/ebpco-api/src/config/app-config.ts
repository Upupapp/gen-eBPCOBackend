import { z } from 'zod';

/**
 * Every value that varies between deployments, read from the environment and
 * from nowhere else.
 *
 * Twelve-factor, and for a reason beyond orthodoxy: this service will hold
 * applicant personal data under RA 10173, and a checked-in configuration file
 * is how a staging hostname or a credential reaches a repository. There is no
 * default for any backing service. The application must be able to start with
 * no local file present but its environment set, and must refuse to start at
 * all if something it needs is missing -- a service that boots half-configured
 * fails later, in production, in front of an applicant.
 */

const Environment = z.enum(['development', 'staging', 'production']);
export type Environment = z.infer<typeof Environment>;

/**
 * Coerce a decimal string to a bounded integer, rejecting anything else.
 *
 * The fallback is required rather than optional so the parsed type is `number`
 * and never `number | undefined`. Under `exactOptionalPropertyTypes` that
 * distinction is load-bearing: a maybe-undefined body limit would be accepted
 * by the type checker and then silently mean "no limit" at runtime.
 */
const intFromEnv = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d+$/, 'must be a whole number')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .optional()
    .transform((value) => value ?? fallback);

const boolFromEnv = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? fallback : value === 'true'));

/** An unfilled environment variable is not a value. */
const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value;

const schema = z
  .object({
    EBPCO_ENVIRONMENT: Environment,
    PORT: intFromEnv(1, 65535, 3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).optional(),

    // Backing services. No defaults, deliberately: a default database URL is a
    // service that silently starts talking to the wrong thing.
    DATABASE_URL: z.string().min(1, 'required — no default is provided for a backing service'),
    OBJECT_STORE_ENDPOINT: z.string().min(1, 'required — no default is provided for a backing service'),
    OBJECT_STORE_BUCKET: z.string().min(1, 'required — no default is provided for a backing service'),
    MALWARE_SCANNER_URL: z.string().min(1, 'required — uploads must not be servable unscanned'),

    // Security-critical, and therefore treated exactly like a backing service:
    // no default. A signing key with a fallback is a signing key that is the
    // same in every deployment that forgot to set one, and anyone who has read
    // the source can then mint a token for any account.
    JWT_SIGNING_KEY: z
      .string()
      .min(32, 'required — at least 32 characters of secret material, from the secret manager'),

    // Mixed into every password verifier and held outside the database, so a
    // database-only leak does not yield crackable verifiers. Optional because
    // development has no secret manager; required outside it, below.
    PASSWORD_PEPPER: z.string().optional().transform((v) => v ?? ''),

    // Encrypts the TOTP secrets at rest. A SEPARATE key from the signing key,
    // not a derivation of it: rotating a signing key is a routine act, and if
    // the two shared material that rotation would make every officer's second
    // factor undecryptable at once. Optional in development, required outside
    // it, below.
    TOTP_ENCRYPTION_KEY: z.string().optional().transform((v) => v ?? ''),

    /**
     * Encrypts push tokens at rest.
     *
     * A separate key from TOTP's on purpose. Reusing one would mean a
     * compromise of either purpose is a compromise of both, and these protect
     * different things: TOTP guards an officer's second factor, this guards the
     * ability to send a notification to a citizen's phone in the LGU's name.
     *
     * The column has been called `push_token_encrypted` since the day it was
     * created and held the raw token, because no key-management service had
     * been chosen. `SecretBox` -- already encrypting TOTP secrets at rest --
     * settled that; this key is what made the column's name true, 2026-08-30.
     */
    PUSH_TOKEN_ENCRYPTION_KEY: z.string().optional().transform((v) => v ?? ''),

    // The Firebase service-account JSON (the deployment's own project), base64 on one
    // line so it survives an env file. Unset means push is not sent and the
    // dispatch job says so on every run — the queue keeps filling regardless,
    // so setting it later delivers what is still due rather than losing it.
    FCM_SERVICE_ACCOUNT_JSON_BASE64: z.string().optional().transform((v) => v ?? ''),

    // Request handling. Bounded by construction: an unbounded body or an
    // unbounded request lifetime is a denial-of-service surface.
    REQUEST_TIMEOUT_MS: intFromEnv(1_000, 120_000, 20_000),
    BODY_LIMIT_BYTES: intFromEnv(1_024, 52_428_800, 1_048_576),
    RATE_LIMIT_MAX: intFromEnv(1, 100_000, 300),

    // The routes that carry a file (`@UploadRoute()`), and only those. The
    // 1MB above is right for JSON and was left on the upload routes too, so
    // the real ceiling on an attachment was ~750KB while the documents
    // service's own per-file cap is 20MB (content-inspection MAX_BYTES) — a
    // phone photo or a scanned plan was refused with a bare 413 the phone
    // could not even read, as the connection closed mid-send.
    //
    // The default fits that 20MB cap: base64 is 4/3 of it (~26.7MB) plus the
    // JSON envelope. The time budget is separate for the same reason — it runs
    // from the first byte, so it includes receiving the file, and a large file
    // over a phone's mobile data takes minutes, not the 20s a JSON call gets.
    UPLOAD_BODY_LIMIT_BYTES: intFromEnv(1_024, 67_108_864, 29_360_128),
    UPLOAD_TIMEOUT_MS: intFromEnv(1_000, 900_000, 300_000),

    // Connection pool. Fixed at 10 in code until now, which is a number that
    // was right for nothing in particular: too many for a small managed
    // Postgres shared by several replicas, too few for one instance under load.
    // It has to be tuned against the deployment, and a value that requires a
    // rebuild to change is a value nobody tunes.
    //
    // The ceiling is deliberately low. `max` is PER PROCESS, and the failure
    // mode is not this service slowing down: it is exhausting the server's
    // global connection limit and taking down every other client of the same
    // database, including whatever an operator is using to diagnose it.
    DB_POOL_MAX: intFromEnv(1, 100, 10),

    // A connection that cannot be obtained quickly is a dependency outage, and
    // a request should fail fast rather than queue behind one -- a queue in
    // front of an unavailable database converts a fast failure into a timeout
    // for every caller at once.
    DB_CONNECTION_TIMEOUT_MS: intFromEnv(100, 60_000, 5_000),

    // A query that has not returned in this long is not going to. Enforced by
    // the server, so it applies even if this process stops waiting.
    DB_STATEMENT_TIMEOUT_MS: intFromEnv(1_000, 300_000, 30_000),

    // Where the FILESYSTEM object store writes, which is not the same thing as
    // OBJECT_STORE_ENDPOINT — that is the S3 adapter's setting. Passing the
    // endpoint here wrote documents into a directory named after a URL, under
    // whatever the process working directory happened to be.
    //
    // Development and tests only. A deployment with more than one replica needs
    // the S3 adapter, because a filesystem store means documents live on one
    // replica's disk.
    OBJECT_STORE_LOCAL_PATH: z.string().min(1).optional()
      .transform((value) => value ?? '.data/objects'),

    /**
     * Which object store to build. Explicit, not inferred.
     *
     * Inferring it from whether an endpoint is set was the obvious design and
     * is the wrong one: an operator who mistypes the variable name gets the
     * filesystem store, silently, and finds out when documents disappear on the
     * next redeploy. A driver that must be named cannot be chosen by accident.
     */
    OBJECT_STORE_DRIVER: z.enum(['filesystem', 's3']).optional()
      .transform((value) => value ?? 'filesystem'),

    /**
     * Which malware scanner to build. Named, not inferred, for the same reason
     * the object store's driver is: a mistyped variable must not silently
     * select the stub, because the stub says every file is clean.
     */
    MALWARE_SCANNER_DRIVER: z.enum(['local', 'clamav']).optional()
      .transform((value) => value ?? 'local'),

    /**
     * The region an S3-compatible endpoint expects.
     *
     * No default. Linode Object Storage, MinIO and AWS all want different
     * values here, and a default would be one of them being right and the rest
     * failing in a way that looks like a credential problem.
     */
    // Empty is treated as UNSET, not as an invalid value. A hosting platform
    // that renders an unfilled variable as "" is common, and refusing to boot
    // over it would report a validation failure for something the operator
    // never set.
    OBJECT_STORE_REGION: z.preprocess(blankToUndefined, z.string().min(1).optional())
      .transform((value) => value ?? ''),

    /**
     * The base URL an ANONYMOUS request would use to reach the bucket, for the
     * public-readability probe. Usually the same as OBJECT_STORE_ENDPOINT.
     *
     * Separate because they are not always the same thing: a service reaching
     * storage over a private network has an endpoint no stranger can use, and
     * probing that one would prove nothing about what the internet can see.
     */
    OBJECT_STORE_PUBLIC_PROBE_URL: z.preprocess(blankToUndefined, z.string().url().optional())
      .transform((value) => value ?? ''),

    // How long an access token lives, in seconds.
    //
    // The 900-second ceiling is a security property and is enforced in
    // TokenService, not here: it bounds how long a session that has been signed
    // out could keep working if the revocation record were ever lost. The
    // default sits AT that ceiling deliberately, and the reason is a
    // measurement nobody has taken.
    //
    // The mobile client refreshes REACTIVELY — it discovers expiry by getting a
    // 401 and then refreshes and retries. Halving this does not halve a risk
    // window and then stop; it triples the round trips on exactly the
    // connections the offline queue exists for, and an applicant on a rural
    // link pays for that on every screen. Since revocation now works, the
    // stolen-token window is bounded by an explicit sign-out rather than by
    // expiry, which is the stronger of the two mechanisms and the one that
    // improved.
    //
    // Lower it where the trade is worth it — shared kiosk hardware in a city
    // hall, say, where the network is good and the device is not the
    // applicant's. That is a deployment decision, which is why it is here.
    //
    // The floor is 60 seconds. Below that a client can spend more time
    // refreshing than working, and the mobile client's single-flight refresh
    // stops being an optimisation and becomes the critical path.
    ACCESS_TOKEN_TTL_SECONDS: intFromEnv(60, 900, 900),

    // Periodic work. Off by default so a test or a one-off process does not
    // start deleting documents as a side effect of booting; every deployment
    // that should run jobs sets it explicitly.
    SCHEDULER_ENABLED: boolFromEnv(false),

    // Must be well below the shortest job interval, or a job due every minute
    // waits for the next tick instead.
    SCHEDULER_TICK_SECONDS: intFromEnv(1, 3_600, 15),

    // How long documents are kept after their application CLOSES. No default:
    // a retention period invented by this service would be a data-minimisation
    // decision made by the wrong party (M-15). Unset means retention runs and
    // deletes nothing, saying so.
    DOCUMENT_RETENTION_DAYS: z
      .string()
      .regex(/^\d+$/, 'must be a whole number of days')
      .transform(Number)
      .pipe(z.number().int().min(1).max(36_500))
      .optional()
      .transform((value) => value ?? null),

    // How long to keep serving after reporting not-ready, so the load balancer
    // has time to stop sending. Below its own check interval this achieves
    // nothing; the default assumes a 5s interval and two failed checks.
    SHUTDOWN_DRAIN_MS: intFromEnv(0, 120_000, 12_000),

    // How long to wait for in-flight work after that. Must stay under the
    // orchestrator's own termination grace period, or the process is SIGKILLed
    // mid-transaction and the deadline never fires.
    SHUTDOWN_DEADLINE_MS: intFromEnv(1_000, 120_000, 20_000),
    RATE_LIMIT_WINDOW_MS: intFromEnv(1_000, 3_600_000, 60_000),

    // True only behind a proxy that is known to set X-Forwarded-For, because
    // trusting that header without one lets a caller forge their own source
    // address and defeat per-source rate limiting.
    TRUST_PROXY: boolFromEnv(false),

    // The contract this build implements, surfaced at /version so a bug report
    // names a contract as well as a build.
    CONTRACT_VERSION: z.string().min(1).optional().transform((v) => v ?? '0.1.0'),
    BUILD_COMMIT: z.string().min(1).optional().transform((v) => v ?? 'unknown'),
    BUILD_TIME: z.string().min(1).optional(),

    DOCS_ENABLED: boolFromEnv(false),

    /**
     * Which mailer sends account-recovery email (the password-reset link, and
     * only that, today). `console` — the default — prints the message and the
     * link instead of delivering it, which is what every environment gets
     * until an operator deliberately opts into `smtp`. Unlike
     * `OBJECT_STORE_DRIVER`/`MALWARE_SCANNER_DRIVER`, production has no forced
     * value: a citizen document served from the wrong disk or an unscanned
     * upload are safety properties this service must not boot without, but an
     * officer who never receives a reset email can still be helped by an
     * administrator directly, so choosing `smtp` is a deployment decision
     * rather than a floor this service enforces.
     */
    MAIL_DRIVER: z.enum(['smtp', 'console']).optional().transform((v) => v ?? 'console'),
    SMTP_HOST: z.string().optional().transform((v) => v ?? ''),
    SMTP_PORT: intFromEnv(1, 65535, 587),
    // 587/STARTTLS is the common default; 465 wants this true.
    SMTP_SECURE: boolFromEnv(false),
    SMTP_USER: z.string().optional().transform((v) => v ?? ''),
    SMTP_PASS: z.string().optional().transform((v) => v ?? ''),
    MAIL_FROM: z.string().optional().transform((v) => v ?? 'E-BPCO <no-reply@ebpco.local>'),
    /**
     * Where mail for TEST accounts goes — accounts on the reserved `.test`
     * domain, which no real inbox can have (see test-inbox-mailer.ts). Unset,
     * such mail goes nowhere; set, it is delivered here, marked with who it
     * was for. Every other address is untouched either way.
     */
    MAIL_TEST_INBOX: z.string().email().optional(),
    /**
     * Citizen notices ("Order of Payment ready", "Permit ready to claim") go
     * out by email through the mailer above (migration 077,
     * EmailDeliveryService). Off by default, and off means each planned email
     * is set aside as 'skipped' rather than kept: switching this on later
     * starts with the next notice and never sends a backlog. Needs
     * MAIL_DRIVER=smtp too; the console mailer sends nothing.
     */
    NOTIFICATION_EMAIL_ENABLED: boolFromEnv(false),
    /**
     * Sign-in stops asking TEST accounts — staff on the reserved `.test`
     * domain, never a super admin — for an authenticator code (see
     * domain/test-accounts.ts). For testing positions quickly; refused in
     * production, where every account the role requires it of keeps it.
     */
    MFA_EXEMPT_TEST_ACCOUNTS: boolFromEnv(false),
    /**
     * Named accounts sign-in stops asking for an authenticator code, super
     * admins included: comma-separated emails. The owner's temporary
     * switch-off for the testing period (6 Oct 2026); empty by default and
     * refused in production. Remove the line and restart to restore the code.
     */
    MFA_EXEMPT_ACCOUNTS: z.string().optional().transform((v) =>
      (v ?? '').split(',').map((email) => email.trim().toLowerCase()).filter((email) => email.length > 0)),

    /**
     * Who takes GCash payments (migration 071). `test`: a simulated checkout
     * on the citizen portal, where no money moves -- for testing the payment
     * step. `off`: GCash is not offered. Unset, `test` outside production and
     * `off` in production, which refuses `test`. A live provider needs the
     * LGU's own merchant account and is not built yet.
     */
    GCASH_PROVIDER: z.preprocess(blankToUndefined, z.enum(['test', 'off']).optional()),

    /**
     * Where the admin portal is reachable, for building a link a browser can
     * open. Not inferred from the request: the API and the portal are
     * different origins, and a link built from the API's own host would send
     * an officer to the API.
     */
    PORTAL_BASE_URL: z.string().optional().transform((v) => v ?? 'http://localhost:4200'),

    /**
     * Where the CITIZEN portal is reachable — the applicant-facing site, a
     * different application, a different origin, and (since this connection
     * work) a different repository from the admin portal above. Did not
     * exist until an applicant's password-reset email was found still
     * pointing at `PORTAL_BASE_URL` — the admin portal's own link — meaning
     * every citizen who ever reset a password landed on the staff sign-in
     * page. See `AccountRecoveryMailer`, which is the only reader.
     */
    USER_PORTAL_BASE_URL: z.string().optional().transform((v) => v ?? 'http://localhost:4201'),

    // A second address for the same citizen portal during a domain migration.
    // Exact HTTPS origin only; never accept wildcard hosts or URL paths.
    // Password-reset links continue to use USER_PORTAL_BASE_URL.
    USER_PORTAL_ALIAS_URL: exactHttpsOrigin(),

    // The same, for the admin portal (first needed when a deployment moved its
    // admin portal to a new domain, 1 Oct 2026). Without it the browser refused every sign-in from the new
    // domain: the API answered the preflight without allowing the origin, so
    // officers saw the request fail although their passwords were right.
    // Links the API builds for officers continue to use PORTAL_BASE_URL.
    PORTAL_ALIAS_URL: exactHttpsOrigin(),

    /**
     * Apex domains beneath which a tenant's own subdomain is a legitimate
     * browser origin. Comma-separated, no scheme: `ebpco.ph` admits
     * `https://castilla.ebpco.ph` and `https://naga.ebpco.ph`.
     *
     * Needed because the CORS allowlist used to be two exact origins, and with
     * one portal deploy serving every municipality on its own subdomain there
     * is no longer a finite list to write down. The alternative -- reflecting
     * whatever Origin arrives -- is not an allowlist at all.
     *
     * Deliberately NOT inferred by stripping a label off PORTAL_BASE_URL. That
     * would turn a deployment on `admin.example.com` into one that quietly
     * accepts every subdomain of `example.com`, including whatever else is
     * hosted there. The domains a tenant may appear under are a decision, so
     * they are configured.
     *
     * Empty (the default) means no tenant subdomain is accepted and CORS
     * behaves exactly as it did before tenancy.
     */
    TENANT_PORTAL_DOMAINS: z
      .string()
      .optional()
      .transform((value) =>
        (value ?? '')
          .split(',')
          .map((entry) => entry.trim().toLowerCase().replace(/^\.+/, ''))
          .filter((entry) => entry !== ''),
      ),
  })
  .superRefine((config, ctx) => {
    // An invariant, not a preference. Serving the contract as live documentation
    // in production publishes the shape of every endpoint, including the ones a
    // caller is not authorised to reach, to anyone who asks.
    if (config.EBPCO_ENVIRONMENT !== 'development' && config.TOTP_ENCRYPTION_KEY.length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TOTP_ENCRYPTION_KEY'],
        message:
          'required outside development — without it a leaked database yields every officer\'s '
          + 'second factor, which is the one thing standing between a stolen password and an approval',
      });
    }

    if (config.EBPCO_ENVIRONMENT !== 'development'
      && config.PUSH_TOKEN_ENCRYPTION_KEY.length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PUSH_TOKEN_ENCRYPTION_KEY'],
        message:
          'required outside development — without it a leaked database yields live push tokens, '
          + "and a push token is the ability to send a notification to a citizen's phone in the "
          + "LGU's name",
      });
    }

    if (config.EBPCO_ENVIRONMENT !== 'development' && config.PASSWORD_PEPPER.length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSWORD_PEPPER'],
        message:
          'required outside development — without it, a leaked database yields directly crackable password verifiers',
      });
    }

    // The filesystem store means documents live on ONE container's disk: lost
    // on the next deploy, invisible to every other replica, and written against
    // a root filesystem the Dockerfile expects to be read-only. That is
    // acceptable in development and in a staging environment somebody has
    // chosen it for. It is not acceptable for citizens' identity documents and
    // land titles, so production refuses to boot rather than accepting them
    // somewhere they will not survive.
    // `LocalSignatureScanner` has no signature database and no heuristics: it
    // detects EICAR and a few executable magic numbers, and would not recognise
    // a weaponised PDF. An unauthenticated public uploads these files and LGU
    // officers open them on government workstations, so production refuses to
    // boot on the stub rather than acting as a delivery channel into the LGU
    // network with a green tick on every file.
    if (config.EBPCO_ENVIRONMENT === 'production' && config.MALWARE_SCANNER_DRIVER !== 'clamav') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MALWARE_SCANNER_DRIVER'],
        message: 'must be "clamav" in production — the local scanner has no signature database '
          + 'and reports every file it does not recognise as clean',
      });
    }

    if (config.EBPCO_ENVIRONMENT === 'production' && config.OBJECT_STORE_DRIVER !== 's3') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OBJECT_STORE_DRIVER'],
        message: 'must be "s3" in production — the filesystem store keeps documents on one '
          + "container's disk, where a redeploy destroys them and no other replica can read them",
      });
    }

    if (config.OBJECT_STORE_DRIVER === 's3') {
      // Named individually rather than as one "S3 is misconfigured": an
      // operator reading a crash loop needs the variable, not the subsystem.
      for (const [key, value] of [
        ['OBJECT_STORE_ENDPOINT', config.OBJECT_STORE_ENDPOINT],
        ['OBJECT_STORE_BUCKET', config.OBJECT_STORE_BUCKET],
        ['OBJECT_STORE_REGION', config.OBJECT_STORE_REGION],
      ] as const) {
        if (value.trim().length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'required when OBJECT_STORE_DRIVER is "s3"',
          });
        }
      }
    }

    if (config.MAIL_DRIVER === 'smtp') {
      // Named individually, same as the S3 block above: an operator reading a
      // crash loop needs the variable, not "SMTP is misconfigured".
      for (const [key, value] of [
        ['SMTP_HOST', config.SMTP_HOST],
        ['SMTP_USER', config.SMTP_USER],
        ['SMTP_PASS', config.SMTP_PASS],
      ] as const) {
        if (value.trim().length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'required when MAIL_DRIVER is "smtp"',
          });
        }
      }
    }

    if (config.EBPCO_ENVIRONMENT === 'production' && config.MFA_EXEMPT_TEST_ACCOUNTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MFA_EXEMPT_TEST_ACCOUNTS'],
        message: 'must be false in production — every account whose role requires a second factor keeps it',
      });
    }

    if (config.EBPCO_ENVIRONMENT === 'production' && config.MFA_EXEMPT_ACCOUNTS.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MFA_EXEMPT_ACCOUNTS'],
        message: 'must be empty in production — every account whose role requires a second factor keeps it',
      });
    }

    if (config.EBPCO_ENVIRONMENT === 'production' && config.GCASH_PROVIDER === 'test') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GCASH_PROVIDER'],
        message: 'must not be "test" in production — a simulated checkout would let an applicant report a '
          + 'GCash payment no money stands behind',
      });
    }

    if (config.EBPCO_ENVIRONMENT === 'production' && config.DOCS_ENABLED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DOCS_ENABLED'],
        message: 'must be false in production — the contract is not published from a production host',
      });
    }
  });

export type AppConfig = Readonly<z.infer<typeof schema>>;

/** Which GCash provider is in use (migration 071): as set, or by default `test` outside production and `off` in it. */
export function gcashProviderOf(config: AppConfig): 'test' | 'off' {
  return config.GCASH_PROVIDER ?? (config.EBPCO_ENVIRONMENT === 'production' ? 'off' : 'test');
}

export class ConfigurationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(
      `refusing to start: ${issues.length} configuration problem(s)\n` +
        issues.map((issue) => `  - ${issue}`).join('\n'),
    );
    this.name = 'ConfigurationError';
  }
}

/**
 * Validate the environment once, at boot.
 *
 * Reports every problem at once rather than the first: an operator bringing up
 * a new environment should learn everything that is missing in one run, not
 * discover it one restart at a time.
 */
/**
 * One extra browser origin the API accepts during a domain move: an exact
 * HTTPS origin (scheme and host, nothing after it), never a wildcard. Blank
 * means none.
 */
function exactHttpsOrigin() {
  return z.preprocess(
    blankToUndefined,
    z.string().url().refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.origin === value && !url.hostname.includes('*');
      } catch {
        return false;
      }
    }, 'must be an exact HTTPS origin without credentials, path, query or fragment').optional(),
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigurationError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return Object.freeze(result.data);
}

export const CONFIG = Symbol('EBPCO_CONFIG');
