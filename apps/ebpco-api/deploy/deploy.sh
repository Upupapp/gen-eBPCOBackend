#!/usr/bin/env sh
# Build, migrate, roll out, verify the generic eBPCO API. Runs ON THE HOST, in
# /opt/gen-ebpco, after push-source.sh has put the source and this directory's
# files there. Normally invoked BY push-source.sh, not by hand.
#
#   ./deploy.sh <build-label>      e.g. ./deploy.sh 6199992-dirty
#
# Touches only /opt/gen-ebpco and this stack's containers, with one exception:
# when sites/gen-ebpco.caddy changed, it installs that file into eBPCO's Caddy
# the way every other project on this machine does (/opt/ebpco/README: "Other
# projects on this host") and reloads Caddy. It never edits /opt/ebpco's own
# files, never restarts eBPCO's containers.
#
# Stops at the first failure: a failed migration leaves the old container
# serving; a /ready that never says `ready` leaves the new one running for
# inspection and exits 1. No automatic rollback.
set -eu

cd "$(dirname "$0")"

EBPCO_DIR=/opt/ebpco
SITE=sites/gen-ebpco.caddy

case "$(pwd)" in
  "$EBPCO_DIR"|"$EBPCO_DIR"/*)
    echo "refusing to run inside $EBPCO_DIR: this is the generic stack, it lives in /opt/gen-ebpco" >&2
    exit 78 ;;
esac

for f in server.env infra.env "$SITE" docker-compose.yml backend/apps/ebpco-api/Dockerfile; do
  if [ ! -e "$f" ]; then
    echo "missing $f — see deploy/README.md" >&2
    exit 78
  fi
done

# eBPCO's Caddy answers HTTPS on this machine. It reaches this stack's API over
# `gen-ebpco-edge`, a network only the two of them join — never eBPCO's own
# ebpco_default, where eBPCO's database and object store are. Created and
# attached here, every deploy, so a Caddy that eBPCO's stack ever recreates
# (which drops networks attached by hand) is put back on it. Attaching a
# network to a running container does not restart or reload it.
CADDY_CONTAINER=ebpco-caddy-1
EDGE_NET=gen-ebpco-edge
if ! docker inspect "$CADDY_CONTAINER" >/dev/null 2>&1; then
  echo "eBPCO's Caddy ($CADDY_CONTAINER) is not running: it is what serves HTTPS on this machine" >&2
  exit 78
fi
if ! docker network inspect "$EDGE_NET" >/dev/null 2>&1; then
  echo "==> creating $EDGE_NET"
  docker network create "$EDGE_NET" >/dev/null
fi
if ! docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$EDGE_NET" | grep -qw "$CADDY_CONTAINER"; then
  echo "==> attaching $CADDY_CONTAINER to $EDGE_NET"
  docker network connect "$EDGE_NET" "$CADDY_CONTAINER"
fi

BUILD_COMMIT="${1:-unknown}"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export BUILD_COMMIT BUILD_TIME

API_HOST="$(grep -oE '^[a-z0-9.-]+\.sslip\.io' "$SITE" | head -n1)"
: "${API_HOST:?no site address found in $SITE}"

echo "==> building ${BUILD_COMMIT} (${BUILD_TIME})"
docker compose build gen-ebpco-api migrate

echo "==> migrating"
docker compose run --rm migrate

echo "==> rolling out"
docker compose up -d --remove-orphans

if ! cmp -s "$SITE" "$EBPCO_DIR/$SITE"; then
  echo "==> installing $SITE into eBPCO's Caddy"
  mkdir -p "$EBPCO_DIR/sites"
  # Keep what was there, so a site Caddy refuses never stays behind in
  # eBPCO's folder to break eBPCO's own next reload. (A refused reload leaves
  # Caddy serving its previous config, so eBPCO stays up either way.)
  PREV=""
  if [ -f "$EBPCO_DIR/$SITE" ]; then PREV="$(mktemp)"; cp "$EBPCO_DIR/$SITE" "$PREV"; fi
  cp "$SITE" "$EBPCO_DIR/$SITE"
  if ! (cd "$EBPCO_DIR" && ./caddy-assemble.sh && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile); then
    echo "!! eBPCO's Caddy refused $SITE; putting back what was there before" >&2
    if [ -n "$PREV" ]; then cp "$PREV" "$EBPCO_DIR/$SITE"; else rm -f "$EBPCO_DIR/$SITE"; fi
    (cd "$EBPCO_DIR" && ./caddy-assemble.sh) || true
    exit 1
  fi
fi

echo "==> waiting for https://${API_HOST}/ready"
i=0
until READY_JSON="$(curl -fsS "https://${API_HOST}/ready" 2>/dev/null)"; do
  i=$((i + 1))
  if [ "$i" -ge 45 ]; then
    echo "!! /ready did not answer 200 in 90 s (a first deploy also waits for the certificate). Inspect with:" >&2
    echo "     docker compose logs --tail=100 gen-ebpco-api" >&2
    echo "     (cd $EBPCO_DIR && docker compose logs --tail=50 caddy)" >&2
    exit 1
  fi
  sleep 2
done

case "$READY_JSON" in
  *'"status":"ready"'*) ;;
  *)
    echo "!! /ready answered, but not 'ready':" >&2
    echo "   $READY_JSON" >&2
    exit 1
    ;;
esac

echo "==> verifying /version reports ${BUILD_COMMIT}"
VERSION_JSON="$(curl -fsS "https://${API_HOST}/version")"
case "$VERSION_JSON" in
  *"$BUILD_COMMIT"*) ;;
  *)
    echo "!! /version does not mention ${BUILD_COMMIT}:" >&2
    echo "   $VERSION_JSON" >&2
    exit 1
    ;;
esac

echo "==> deployed ${BUILD_COMMIT}"
echo "    $VERSION_JSON"
