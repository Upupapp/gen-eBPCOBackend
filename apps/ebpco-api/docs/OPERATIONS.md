# Running this service

What an operator has to set, what the process promises in return, and — the
part that matters most — **what has not been verified and cannot be from a
developer machine**.

Nothing here is aspirational. Every behaviour described is enforced by a test in
this repository, except where it says otherwise, and where it says otherwise it
says so plainly.

---

## 1. Configuration

Every value comes from the environment and from nowhere else. There is **no
default for any backing service**: the process refuses to start rather than boot
half-configured, and exits `78` (`EX_CONFIG`) with the missing name on stderr in
plain text — an operator reading a crash loop should not have to parse JSON to
find out what is missing.

### Required

| Variable | Notes |
|---|---|
| `EBPCO_ENVIRONMENT` | `development` \| `staging` \| `production` |
| `DATABASE_URL` | PostgreSQL connection string |
| `OBJECT_STORE_ENDPOINT`, `OBJECT_STORE_BUCKET` | Document storage |
| `MALWARE_SCANNER_URL` | See §5 — the shipped scanner is a stand-in |
| `JWT_SIGNING_KEY` | ≥32 characters |
| `PASSWORD_PEPPER` | ≥32 characters. **Rotating it invalidates every password.** |

### Operational, with defaults

| Variable | Default | What it costs to get wrong |
|---|---|---|
| `PORT` | `3000` | — |
| `DB_POOL_MAX` | `10` | **Per process.** Too high and the replicas together exhaust the server's global connection limit, taking down every other client of the same database — including whatever an operator is using to diagnose it. Multiply by the replica count and compare against `max_connections` before raising it. |
| `DB_CONNECTION_TIMEOUT_MS` | `5000` | Too high and requests queue behind an unavailable database, turning a fast failure into a timeout for every caller at once. |
| `DB_STATEMENT_TIMEOUT_MS` | `30000` | Enforced by the server, so it applies even if this process stops waiting. |
| `SHUTDOWN_DRAIN_MS` | `12000` | **Must exceed the load balancer's health-check interval times its failure threshold.** Below that the balancer never notices the instance went unready, and every request it routes during the gap is a 502 an applicant sees. |
| `SHUTDOWN_DEADLINE_MS` | `20000` | **Must stay below the orchestrator's termination grace period**, or the process is SIGKILLed mid-transaction and the deadline never fires. Kubernetes' default `terminationGracePeriodSeconds` is 30, and `12 + 20 = 32` exceeds it — raise the grace period or lower these. |
| `BODY_LIMIT_BYTES` | `1048576` | An unbounded body is a denial-of-service surface. Applies to every route **except** the ones that carry a file (below). |
| `UPLOAD_BODY_LIMIT_BYTES` | `29360128` | Only the routes marked `@UploadRoute()` (document upload and replacement, profile photo). Sized for the documents service's own 20MB per-file cap once base64 adds a third. **Too low and a scanned plan or a phone photo is refused with a bare 413 that a phone, still sending, sees only as a dropped connection** — the ceiling was ~750KB while this shared the 1MB above. `GET /limits` publishes the resulting file ceiling, so the clients follow it without a release. |
| `UPLOAD_TIMEOUT_MS` | `300000` | Only the upload routes. The request budget runs from the first byte, so it includes receiving the file; a 20MB file over a phone's mobile data takes minutes, and the 20s JSON budget would cut it off mid-send. |
| `RATE_LIMIT_MAX` | `300` | Per client address per `RATE_LIMIT_WINDOW_MS`. **Not counted:** `/health`, `/ready`, and the two live-update checks `GET /staff/changes` and `GET /me/changes`, which every open screen asks once a second (`@PollingRoute()`). Those need a valid token, keep each answer for half a second, and write no request-log line unless they refuse. |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | **The default sits at the ceiling deliberately.** The mobile client refreshes *reactively* — it learns a token expired by getting a 401, then refreshes and retries — so halving this does not halve a risk window and stop; it triples the round trips on exactly the connections the offline queue exists for. Since sign-out now revokes access tokens directly (§3a), the stolen-token window is bounded by an explicit revocation rather than by expiry. Lower it where the trade is worth it — shared kiosk hardware in a city hall, good network, device not the applicant's. The 900s ceiling is enforced in code and is not a tuning knob. |
| `SCHEDULER_ENABLED` | `false` | Off by default. See §4a. |
| `SCHEDULER_TICK_SECONDS` | `15` | Must stay well below the shortest job interval, or a job due every minute waits for the next tick. |
| `DOCUMENT_RETENTION_DAYS` | *(unset)* | The LGU's number (M-15). Unset means retention runs and deletes nothing. |
| `TRUST_PROXY` | `false` | **Set it only behind a proxy you control.** Trusting `X-Forwarded-For` from the open internet lets any caller spoof their address, which defeats rate limiting and poisons the audit trail. |
| `PORTAL_BASE_URL` | `http://localhost:4200` | The Admin Portal's origin — **also the CORS allowlist** (§1a). Get this wrong in production and a browser refuses the portal's own requests with a CORS error that never reaches this service's logs at all. |
| `USER_PORTAL_BASE_URL` | `http://localhost:4201` | The Citizen Portal's origin. Same CORS role as `PORTAL_BASE_URL` above. |

---

## 1a. Cross-origin requests (CORS)

The two portals are separate applications and, in most real deployments, separate
origins from this API — so a browser will not send their requests at all unless
this service explicitly says it trusts them. It does, for exactly two origins:
whatever `PORTAL_BASE_URL` and `USER_PORTAL_BASE_URL` are set to (§1), and nothing
else. There is no third `ALLOWED_ORIGINS` setting to keep in sync with those two —
see `security.ts`'s own doc comment for why reusing them was the point.

`Access-Control-Allow-Credentials` is never sent. Both portals authenticate with a
bearer token in an `Authorization` header, never a cookie, so there is nothing for
a browser to attach automatically that CORS credentials mode exists to gate.

That header makes every portal call need a preflight, so the preflight answer
carries `Access-Control-Max-Age: 600`: a browser asks once per URL every ten
minutes instead of before every request. Without it, a screen polling
`GET /staff/changes` once a second would send two requests a second.

**If a portal and this API end up on the same origin instead** (one gateway in
front of both, `API_BASE_URL` left empty in the portal's own `public/config.js`),
the browser never treats the request as cross-origin in the first place, so this
allowlist is simply never consulted regardless of what it contains. The two
topologies are not mutually exclusive to support at once — CORS being configured
costs a same-origin deployment nothing.

---

## 2. Migrations run in the pipeline, not on boot

The service does **not** migrate on start. N replicas racing to alter the same
schema is a rollback that has to guess what was applied.

What it does instead is refuse to report ready when the schema is not one it
understands. Three states, and they are not the same:

- **Behind** — migrations this build expects have not been applied. **503.** The
  code expects tables that are not there, and every request touching them fails
  with an error that looks like an application bug.
- **Divergent** — a migration was applied from *different content* than this
  build carries. **503**, and the message says that running them again will not
  fix it, because the instinct on seeing a schema complaint is to run the
  migrations. This is the case a count-based check cannot see, and editing a
  migration after it has run is a thing people do.
- **Ahead** — the database has migrations this build does not know about.
  **200, and logged at warn.** This is deliberate and is the decision most worth
  arguing about: it is the normal state of every rolling deploy that migrates
  before it rolls, and of every rollback. A build that refused whenever the
  schema was newer than itself would take the service down at exactly the moment
  someone was recovering it.

  **This is only safe because migrations are expand-then-contract**: a release
  adds, and a later release removes once nothing reads the old shape. If that
  discipline is broken, this behaviour becomes wrong.

Deploy order: **migrate, then roll.**

---

## 3. Shutdown

On `SIGTERM` or `SIGINT`:

1. **Report not ready** — `/ready` answers 503 immediately.
2. **Keep serving for `SHUTDOWN_DRAIN_MS`** so the balancer has time to act on
   it. Reporting unready and then closing tells the balancer something it has no
   time to use.
3. **Close**, waiting up to `SHUTDOWN_DEADLINE_MS` for in-flight work.
4. **Exit**, with a code that says what happened: `0` clean, `75` the deadline
   fired with work still in flight, `70` closing itself failed.

The distinct codes exist so a crash loop can be diagnosed from logs alone. A
shutdown that failed to close the pool but exited `0` is how a broken shutdown
goes unnoticed for months.

---

## 4. The three probes

| Path | Purpose | Fails when |
|---|---|---|
| `/health` | Liveness. **Touches nothing.** | Never, short of the process being wedged |
| `/ready` | Rotation | Database down, schema behind or divergent, or draining |
| `/version` | Build identity | — |

Liveness deliberately does not check the database. If it did, a database outage
would fail every instance's liveness, the orchestrator would restart all of
them, and a recoverable dependency outage would become a total one.

`/ready` answers 503 with the same body it answers 200 with — the one deliberate
exception to the contract's `problem+json` rule, because the only question the
consumer asks is *which* dependency is down, and a Problem Details document
cannot say. It names dependencies and never their hostnames, versions or
connection strings.

**Critical vs not:** the database and the object store are critical — without
either, every request fails. The malware scanner is **not**. Taking an instance
out of rotation because the scanner is down converts a partial outage (uploads
held unscanned) into a total one.

---

## 3a. One query per authenticated request

The authentication guard resolves the caller's account on every request that is
not `@Public()` — one indexed primary-key lookup.

That cost is deliberate. A verified signature says the token was issued here and
has not expired; it says nothing about whether the account still exists or is
still allowed to act, and both can change inside a token's fifteen-minute life.
Before this, `disabled_at` was consulted at sign-in and at refresh and nowhere
else, so an account disabled a moment after either kept full access for up to
fifteen minutes — a window that covers a staff member just offboarded and an
account suspended for suspected fraud.

The health and readiness probes are `@Public()` and skip the guard, so nothing
an orchestrator polls pays for this.

**A short-lived cache would cut the cost and reintroduce exactly the staleness
this removes.** Deliberately not added: with no load test yet it would trade a
known correctness property for an unmeasured saving. If load testing (M-34)
shows the lookup matters, the cache TTL becomes the revocation window and should
be chosen as such rather than for throughput.

The same query also asks whether the token's session has been signed out.
Revoking a refresh token stops NEW access tokens being minted and does nothing
to one already issued — so "sign out of every device" did not sign anyone out of
anything for up to fifteen minutes, which on a lost or shared handset is the
whole window in which signing out was the thing to do.

`revoked_sessions` records the sign-out, and the record expires after the
access-token lifetime because past that the token has expired on its own. That
is what keeps the table small enough to consult on every request. The
`operational-data-purge` job sweeps it.

Shortening `ACCESS_TOKEN_TTL_SECONDS` also shortens how long each revocation
record must be kept, since the record only has to outlive the tokens it refers
to. The two are the same number by construction rather than by coincidence.

**A session with no record is allowed through, deliberately.** The table records
sessions that HAVE been signed out; it is not a register of every session that
exists. Inferring liveness from the absence of a row would couple authentication
to the retention behaviour of a background purge — the day that job's WHERE
clause changes, every session in the system would end.

---

## 4a. Scheduled work

Every replica runs a scheduler; they coordinate through the database. A job is
claimed by one UPDATE whose WHERE only matches an unheld lock, so exactly one
replica runs it — no leader election, no coordinator to be down.

**Off by default.** Set `SCHEDULER_ENABLED=true` on deployments that should run
jobs. A one-off process or a test should not start deleting documents as a side
effect of booting.

| Job | Interval | What it does |
|---|---|---|
| `document-retention` | hourly | Deletes documents whose application closed longer ago than `DOCUMENT_RETENTION_DAYS`. **Unset means it deletes nothing and says so** — the period is the LGU's (M-15), and one invented here would be a data-minimisation decision made by the wrong party. |
| `audit-chain-verification` | daily | Reads every audit row and checks every link. Fails loudly on a break; does **not** take the instance out of rotation, because the evidence is historical and refusing traffic would not protect it. What it needs is a person. |
| `notification-dispatch` | every minute | Plans delivery, then sends what is due: **push** over FCM when `FCM_SERVICE_ACCOUNT_JSON_BASE64` is set; **email** (only the six must-act notices in `EMAILED_NOTICE_TYPES` — Order of Payment, revision required, payment reversed/refunded, not approved, permit ready to claim; every other notice is bell and push only; at most 50 a run, verified addresses only, backoff 5/30/120/360 min, failed after 5 tries) through the account mailer when `NOTIFICATION_EMAIL_ENABLED=true` and `MAIL_DRIVER=smtp` — while off, planned emails are marked `skipped`, never sent later (migration 077 did the same to the backlog). **SMS** has no provider and stays queued. The detail line says, per channel, what was sent and what was `NOT SENT`. |
| `operational-data-purge` | daily | Idempotency keys past 48h, expired or consumed refresh tokens, used password-reset tickets. |

**Every job must be safe to run twice.** The lease expires so a SIGKILLed
replica does not hold a job for ever, and an expiry cannot tell a dead replica
from a slow one — so a job that overruns its lease will be joined by another.

**The schedule lives in the database.** Changing how often retention runs, or
switching a job off, is an UPDATE to `scheduled_jobs` rather than a deploy.

**"Did it run?"** — `select name, last_finished_at, last_outcome,
consecutive_failures from scheduled_jobs`. That is half the reason it is a
table rather than an advisory lock. `consecutive_failures` is the number to
alert on: one failure is noise, nine is an outage nobody has noticed.

---

## 4c. Running the gate

`./scripts/verify.sh` — typecheck, lint, tests, secret scan, build.

**The test run is bounded to two workers on purpose.** Almost every suite spins
up PGlite, which is real PostgreSQL in-process and carries its own memory per
instance; Jest's default of one worker per core ran fifty-two of them in
parallel and the whole run was OOM-killed. That is the worst failure a gate can
have — it looks like a crash rather than a result, and the next person runs it
less often. Two is slower and finishes.

---

## 4b. Contract evidence

`contract/` holds two generated files: the responses the server really produces,
and the route table it really registers. `npm run emit:samples` regenerates
both, and the diff is the record of what changed on the wire — so **run it after
any change to a response shape and commit the result.**

It writes into this repository. Handing the files to the contract repository,
which validates them against its OpenAPI schemas, is an explicit command:
`npm run emit:samples -- ../ebpco-contract/reconciliation`. That used to be the
default, which meant regenerating this repository's evidence silently edited a
sibling one.

See `contract/README.md` for why the ids and timestamps are fixed, and for the
rule that keeps that from hiding a real defect.

---

## 5. NOT verified, and not verifiable from a developer machine

This is the section to read before a pilot.

- **Nothing here has run against a real PostgreSQL server.** Every persistence
  test uses PGlite — real PostgreSQL compiled to WebAssembly, so the query
  planner, the constraints and the triggers are real — but it is **not a
  pool**. Connection acquisition under contention, `max` exhaustion, server-side
  `statement_timeout` actually firing, TLS, failover and replica lag are all
  unexercised. The pooled adapter's own behaviour (release on error, error
  preservation, idempotent close) is tested against a fake pool; that is a
  different and much smaller claim.
- **No load test.** `DB_POOL_MAX`, `RATE_LIMIT_MAX` and both shutdown timings
  are reasoned defaults, not measured ones.
- **The shutdown sequence has never run under an orchestrator.** The ordering,
  the deadline and the exit codes are tested as a function; whether
  `SHUTDOWN_DRAIN_MS` actually exceeds the balancer's detection window depends
  on a balancer nobody has configured yet.
- **The malware scanner is a local signature stand-in.** Replace it with ClamAV
  or an ICAP service before any real upload (ADR 0009).
- **The object store is a filesystem adapter.** Deploying it means documents
  living on one replica's disk, which is wrong the moment there are two
  replicas (ADR referenced in `documents.module.ts`).
- **No backup or restore procedure has been written or rehearsed.** An untested
  restore is not a backup.
- **Nothing alerts on `consecutive_failures`.** The number is recorded and
  nothing watches it, so a job that has been failing for a week looks exactly
  like one that has been working.
- **No SMS is ever sent**, and email only once `NOTIFICATION_EMAIL_ENABLED` is
  switched on. Push goes out over FCM; SMS has no provider and its attempts
  stay queued. Notice emails are tested against a stand-in mailer only; their
  real deliverability (SPF/DKIM on the sending domain, spam folders) is the
  provider's and has not been measured.
- **No log aggregation, metrics or alerting.** The service emits structured JSON
  with correlation ids; nothing collects it.
- **Hosting is undecided** (E-1/E-2, M-27). Everything above assumes a
  container, a reverse proxy and a managed PostgreSQL, and none of that is
  chosen.
- **CORS (§1a) is tested only in-process**, via Fastify's `.inject()` against a
  real `Origin` header — real request/response objects, a real header check, but
  not a real browser. Preflight caching, credential-mode edge cases and anything
  specific to one browser's own CORS implementation are unexercised until a real
  deployed portal, on its real origin, is actually clicked through by hand.
- **The `migrate` Docker target (see `docs/DEPLOYMENT.md`) has never been built.**
  The Dockerfile's stage graph is correct by inspection and the deployment-contract
  test asserts what it can from the outside, but no `docker build --target migrate`
  has actually been run — there is no Docker daemon on the machine this was written
  on. Run it once against a real disposable database before trusting it in a real
  deploy.
