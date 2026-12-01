# The generic API on LGUIDS-SHARED-LINODE

The generic eBPCO API, the one any LGU is set up in through Settings, runs on
**LGUIDS-SHARED-LINODE** (`139.162.51.165`, Linode 2 GB, Singapore), the same
machine as the original single-LGU eBPCO (`/opt/ebpco`), Esperanza and Milagros. It has its **own folder,
`/opt/gen-ebpco`**, and its own containers, database, object store, secrets and
data. Nothing in it is eBPCO's.

| | |
|---|---|
| API (HTTPS) | `https://gen-ebpco.139-162-51-165.sslip.io` — `/health`, `/ready`, `/version` |
| Folder on the host | `/opt/gen-ebpco` |
| Compose project | `gen-ebpco` |
| Database | `gen_ebpco` in this stack's own Postgres, `127.0.0.1:5441` |
| Object store | this stack's own MinIO, bucket `gen-ebpco-documents`, `127.0.0.1:9020` (console `:9021`) |
| API on the host | `127.0.0.1:3110` |
| Environment | `staging` (MinIO for documents, local signature scanner) |

```
public ── :443 ──► Caddy (eBPCO's) ──► gen-ebpco-api:3000 ──► gen-ebpco-postgres:5432 (./data/postgres)
                                               └────────────► gen-ebpco-minio:9000 (./data/minio)
```

## The one thing it shares

Only one program on the machine can answer HTTPS on ports 80 and 443, and that
is the Caddy in eBPCO's stack. Every other project on this machine reaches the
internet the same way, and so does this one:

- its site block, [`sites/gen-ebpco.caddy`](sites/gen-ebpco.caddy), is copied to
  `/opt/ebpco/sites/gen-ebpco.caddy`, where eBPCO's `caddy-assemble.sh` adds
  it to the live Caddyfile. `deploy.sh` does this only when the file changed,
  and never edits any other file in `/opt/ebpco`;
- its API container, and nothing else of this stack, joins a small edge
  network, `gen-ebpco-edge`, under the name `gen-ebpco-api`. eBPCO's Caddy is
  attached to that network too (by `deploy.sh`, every deploy, without a
  restart or reload), so Caddy can reach the API. The database and object
  store stay on this stack's own network.

It is on **no network of eBPCO's**. Until 2026-12-01 the API container sat on
eBPCO's `ebpco_default`, next to eBPCO's database and object store, kept out of
them only by their passwords; now it has no route to them at all. Taytay and
Milagros reach Caddy the same way, each over its own network.

## Files

| here | on the host (`/opt/gen-ebpco`) | |
|---|---|---|
| `docker-compose.yml` | `docker-compose.yml` | the stack |
| `sites/gen-ebpco.caddy` | `sites/gen-ebpco.caddy` | the site block, installed into eBPCO's Caddy |
| `server.env.example` | `server.env` (600, real values) | the API's environment |
| `infra.env.example` | `infra.env` (600, real values) | Postgres / MinIO secrets |
| `deploy.sh` | `deploy.sh` | build → migrate → up → verify, run on the host |
| `push-source.sh` | — | run from a dev machine: sync source + run `deploy.sh` |
| — | `backend/apps/ebpco-api/` | copy of this app's source (not a git clone) |

## First deploy

Once, on the host (`ssh lguids-linode`, see Access):

```sh
mkdir -p /opt/gen-ebpco/sites && cd /opt/gen-ebpco
ss -ltnp | grep -E ':(3110|5441|9020|9021) '   # must print nothing; pick other ports if it does
```

Then from a developer machine, `apps/ebpco-api/deploy/push-source.sh`. It will
stop at "missing server.env". On the host:

```sh
cd /opt/gen-ebpco
cp infra.env.example infra.env && cp server.env.example server.env && chmod 600 *.env
# fill in every blank with NEW secrets (openssl rand -base64 48), never eBPCO's,
# and set PORTAL_BASE_URL / USER_PORTAL_BASE_URL to this deployment's portals
./deploy.sh first
docker compose run --rm -e EBPCO_SUPERADMIN_PASSWORD='≥ 12 characters' \
  migrate npm run seed:super-admin       # prints the TOTP secret ONCE
```

Then set up the LGU (next section).

## Setting up the LGU

Either sign in to the Admin Portal as the super admin and fill in **Settings**
(the portal sends an administrator there while no LGU is set), or load a
prepared preset.

A real LGU's preset (its `preset.json`, seal, photo and blank forms) is not in
this repository and is not shipped by `push-source.sh`: it is kept with the
LGU's other records. Copy its folder to the host, under
`/opt/gen-ebpco/presets/<lgu>`, and seed it from there by mounting that folder
read-only into the one-off `migrate` container:

```sh
# from a developer machine
scp -r path/to/<lgu> lguids-linode:/opt/gen-ebpco/presets/
# on the host
cd /opt/gen-ebpco
docker compose run --rm -v /opt/gen-ebpco/presets:/presets:ro \
  migrate npm run seed:lgu -- /presets/<lgu>
```

It prints the LGU's name and the files it stored, and refuses if an LGU is
already set; add `--replace` after the path to overwrite it. The image only
carries `lgu-presets/sample`, a made-up setup (San Jose, Batangas) for trying a
test deployment: `npm run seed:lgu -- lgu-presets/sample`.

See [`../docs/LGU-SETTINGS.md`](../docs/LGU-SETTINGS.md) for what the
settings hold and how to write a preset for another LGU.

## Deploying a change

From a developer machine with SSH access:

```sh
apps/ebpco-api/deploy/push-source.sh
```

It tars `Dockerfile`, `package*.json`, `tsconfig*.json`, `src/`, `scripts/`,
`db/migrations/`, `lgu-presets/` (the sample only) and this directory to `/opt/gen-ebpco`, then
runs `deploy.sh <label>` there, which:

1. refuses to run from inside `/opt/ebpco`, and checks that eBPCO's network exists;
2. `docker compose build gen-ebpco-api migrate`, with `BUILD_COMMIT=<label>`;
3. `docker compose run --rm migrate`; a failure leaves the old container serving;
4. `docker compose up -d`;
5. installs `sites/gen-ebpco.caddy` into eBPCO's Caddy and reloads it, only if it changed;
6. polls `/ready` until `"status":"ready"`, then checks `/version` names `<label>`.

`<label>` is the short commit, with `-dirty` appended when the working tree
differs from HEAD.

## Access

SSH as `root`, the same machine and keys as eBPCO. An `~/.ssh/config` entry,
which `push-source.sh` defaults to:

```
Host lguids-linode
  HostName 139.162.51.165
  User root
  IdentityFile ~/.ssh/ebpco-linode
  IdentitiesOnly yes
```

## Looking around

```sh
ssh lguids-linode
cd /opt/gen-ebpco
docker compose ps
docker compose logs -f gen-ebpco-api
curl -s https://gen-ebpco.139-162-51-165.sslip.io/ready | jq
docker compose exec postgres psql -U gen_ebpco -d gen_ebpco
```

`docker compose` here only ever sees this stack. Run it from `/opt/ebpco` to
see eBPCO's.

## Backups

```sh
cd /opt/gen-ebpco
docker compose exec -T postgres pg_dump -U gen_ebpco -Fc gen_ebpco > "gen-ebpco-$(date -u +%F).dump"
tar czf "gen-ebpco-minio-$(date -u +%F).tgz" -C data minio
```

Copy both off the host. Restore with `pg_restore -U gen_ebpco -d gen_ebpco --clean`
into a fresh database.

## Memory

The machine has 2 GB, shared by four stacks. This one adds a Postgres, a
MinIO and the API. Check `free -m` before the first deploy, and again after.

## Removing it

```sh
cd /opt/gen-ebpco && docker compose down
rm /opt/ebpco/sites/gen-ebpco.caddy
cd /opt/ebpco && ./caddy-assemble.sh && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
docker network disconnect gen-ebpco-edge ebpco-caddy-1 && docker network rm gen-ebpco-edge
```

`data/` holds the database and documents; delete it only on purpose.
