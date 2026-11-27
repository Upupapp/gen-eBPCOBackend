#!/usr/bin/env sh
# Ship this checkout's API source to the generic stack's folder on the shared
# Linode and deploy it. Run from a developer machine, anywhere in the repo:
#
#   apps/ebpco-api/deploy/push-source.sh              # host alias "lguids-linode"
#   apps/ebpco-api/deploy/push-source.sh root@139.162.51.165
#
# The host is LGUIDS-SHARED-LINODE, the same machine eBPCO runs on, but this
# writes only to /opt/gen-ebpco. It never sends anything to /opt/ebpco.
#
# What it sends — what the Dockerfile COPYs, plus this directory:
#   Dockerfile package.json package-lock.json tsconfig.json tsconfig.build.json
#   src/ scripts/ db/migrations/ lgu-presets/ deploy/
# lgu-presets/ holds only the sample, which the migrate image copies; a real
# LGU's preset is kept outside the repo and seeded on the host (README.md).
# What it never sends: node_modules, dist, .env*, test/, *.spec.ts.
# The host's server.env / infra.env are never touched.
set -eu

HOST="${1:-lguids-linode}"
REMOTE_DIR=/opt/gen-ebpco

REPO_ROOT="$(git rev-parse --show-toplevel)"
API_DIR="$REPO_ROOT/apps/ebpco-api"
cd "$API_DIR"

LABEL="$(git rev-parse --short HEAD)"
if ! git diff --quiet HEAD -- . ; then LABEL="${LABEL}-dirty"; fi

echo "==> syncing apps/ebpco-api to ${HOST}:${REMOTE_DIR}/backend (label ${LABEL})"
tar -cf - \
    --exclude='*.spec.ts' --exclude='*.e2e-spec.ts' \
    Dockerfile package.json package-lock.json tsconfig.json tsconfig.build.json \
    src scripts db/migrations lgu-presets deploy \
  | ssh "$HOST" "set -e
      mkdir -p ${REMOTE_DIR}/backend/apps/ebpco-api ${REMOTE_DIR}/sites
      cd ${REMOTE_DIR}/backend/apps/ebpco-api
      rm -rf src scripts db/migrations lgu-presets deploy
      tar -xf -
      cp deploy/docker-compose.yml deploy/deploy.sh ${REMOTE_DIR}/
      cp deploy/sites/gen-ebpco.caddy ${REMOTE_DIR}/sites/
      cp deploy/server.env.example deploy/infra.env.example ${REMOTE_DIR}/
      chmod +x ${REMOTE_DIR}/deploy.sh
      echo '    synced' \$(find src -type f | wc -l) 'src files,' \$(ls db/migrations | wc -l) 'migrations'"

echo "==> deploying on ${HOST}"
ssh "$HOST" "cd ${REMOTE_DIR} && ./deploy.sh ${LABEL}"
