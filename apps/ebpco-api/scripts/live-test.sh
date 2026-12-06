#!/bin/sh
# End-to-end tenancy test against a REAL PostgreSQL server.
#
# What the unit suite cannot prove, because PGlite is one in-process
# connection: that the adoption actually relocates ~60 tables on a real
# server, that provisioning builds a second tenant from nothing, that one
# tenant cannot read another, and -- the one that matters most -- that the
# search path does not leak between requests sharing a POOLED connection.
#
# Reads DATABASE_URL from .env.livetest. Every script it calls refuses a
# database whose name does not look like a throwaway.
set -e
cd "$(dirname "$0")/.."

if [ ! -f .env.livetest ]; then
  echo "missing .env.livetest — create it with a DATABASE_URL for a scratch database" >&2
  exit 2
fi
# shellcheck disable=SC1091
DATABASE_URL=$(grep -E '^DATABASE_URL=' .env.livetest | head -1 | cut -d= -f2-)
export DATABASE_URL
[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL empty in .env.livetest" >&2; exit 2; }

# Everything the API's config validator insists on, so the scripts boot.
export EBPCO_ENVIRONMENT=development
export JWT_SIGNING_KEY=livetest-signing-key-at-least-32-chars-long
export PASSWORD_PEPPER=livetest-pepper-at-least-32-characters-long
export TOTP_ENCRYPTION_KEY=livetest-totp-key-at-least-32-characters
export PUSH_TOKEN_ENCRYPTION_KEY=livetest-push-key-at-least-32-characters
export OBJECT_STORE_DRIVER=filesystem
export OBJECT_STORE_LOCAL_PATH=./.livetest-objects
# Required by the config schema even on the filesystem driver. The config
# validator refusing to boot without them is the behaviour under test
# elsewhere; here they just have to be present and well-formed.
export OBJECT_STORE_ENDPOINT=http://127.0.0.1:9000
export OBJECT_STORE_BUCKET=livetest-documents
export MALWARE_SCANNER_DRIVER=local
export MALWARE_SCANNER_URL=http://127.0.0.1:3310
export MAIL_DRIVER=console

say() { printf '\n\033[1m── %s\033[0m\n' "$1"; }

say "1. a database as it looked BEFORE tenancy"
npx ts-node --transpile-only scripts/live-test-seed-pretenancy.ts

say "2. npm run migrate  (platform ledger into public)"
npx ts-node --transpile-only scripts/migrate.ts

say "3. npm run adopt:tenant  (move public -> lgu_san_jose)"
npx ts-node --transpile-only scripts/adopt-existing-tenant.ts san-jose 041022000 "Municipality of San Jose"

say "4. npm run provision:tenant  (build a SECOND tenant from nothing)"
npx ts-node --transpile-only scripts/provision-tenant.ts naga 051724000 "City of Naga"

say "5. migrate again — applies 080+ to the adopted tenant (its data), then each tenant's place backfill"
npx ts-node --transpile-only scripts/migrate.ts

say "5b. migrate a third time — must be a no-op for both tenants"
npx ts-node --transpile-only scripts/migrate.ts

say "6. assertions"
npx ts-node --transpile-only scripts/live-test-assert.ts
