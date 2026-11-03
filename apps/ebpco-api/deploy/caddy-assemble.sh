#!/usr/bin/env sh
# Build the live Caddyfile from eBPCO's own (Caddyfile.ebpco, this directory's
# Caddyfile as push-source.sh sends it) plus every other project's site blocks
# in sites/*.caddy, which live only on the host. Runs ON THE HOST, in
# /opt/ebpco; deploy.sh calls it before reloading Caddy.
#
#   ./caddy-assemble.sh            assemble, validate, install
#   ./caddy-assemble.sh --check    assemble and validate only
#
# Why: other projects share this Caddy (Esperanza staging, Milagros). Copying
# the repo's Caddyfile over the live one dropped their site blocks on every
# eBPCO deploy (2026-11-03: Esperanza was unreachable for ~5 h). A project adds
# or changes its block in sites/<project>.caddy, never in the live Caddyfile.
#
# A live Caddyfile edited by hand since the last install is kept as
# Caddyfile.bak-<time>, and a site added that way is not lost: it is moved
# into sites/rescued-<site>.caddy and named in the output (--check only names it).
# An invalid result leaves the live file untouched and exits 1.
set -eu

cd "$(dirname "$0")"

OWN=Caddyfile.ebpco
LIVE=Caddyfile
LAST=Caddyfile.assembled # exactly what this script last installed
NEXT=Caddyfile.next
CHECK=""
[ "${1:-}" = "--check" ] && CHECK=1

[ -e "$OWN" ] || { echo "missing $OWN - push-source.sh sends it" >&2; exit 78; }
mkdir -p sites

assemble() {
  {
    cat "$OWN"
    for f in sites/*.caddy; do
      [ -e "$f" ] || continue
      printf '\n# ---- %s: kept on every eBPCO deploy (caddy-assemble.sh)\n' "$f"
      cat "$f"
    done
  } > "$NEXT"
}

# Site addresses start a line and open a block; directives inside are indented.
sites_of() { grep -E '^[^#[:space:]{][^{]*\{' "$1" | sed 's/[[:space:]]*{.*//' || true; }

# One site's block in the live file: its first line to the brace that closes it.
block_of() {
  awk -v s="$1" '
    !on && index($0, s " {") == 1 { on = 1; depth = 0 }
    on { print; depth += gsub(/\{/, "{") - gsub(/\}/, "}"); if (depth <= 0) exit }
  ' "$LIVE"
}

assemble
if [ -e "$LIVE" ] && ! cmp -s "$LIVE" "$NEXT" && { [ ! -e "$LAST" ] || ! cmp -s "$LIVE" "$LAST"; }; then
  dropped=""
  for site in $(sites_of "$LIVE"); do
    sites_of "$NEXT" | grep -qxF "$site" || dropped="$dropped $site"
  done
  if [ -n "$CHECK" ]; then
    [ -z "$dropped" ] || echo "!! added to the live Caddyfile by hand:$dropped - a real run moves each into sites/rescued-<site>.caddy" >&2
  else
    BAK="${LIVE}.bak-$(date -u +%Y%m%d%H%M%S)"
    [ ! -e "$BAK" ] || BAK="$BAK-$$"
    cp "$LIVE" "$BAK"
    if [ -z "$dropped" ]; then
      echo "    the live Caddyfile differed from the last install (edited by hand?); it is kept as $BAK"
    else
      for site in $dropped; do
        f="sites/rescued-$(printf '%s' "$site" | tr -c 'A-Za-z0-9.-' '_').caddy"
        { printf '# Added to the live Caddyfile by hand; moved here by caddy-assemble.sh %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"; block_of "$site"; } > "$f"
      done
      echo "!! added to the live Caddyfile by hand:$dropped - moved into sites/rescued-*.caddy so it stays (old file: $BAK); give it its own sites/<project>.caddy" >&2
      assemble
    fi
  fi
fi

# Validate with the running Caddy (its own version) before anything goes live.
if [ -n "$(docker compose ps -q caddy 2>/dev/null)" ]; then
  if ! docker compose exec -T caddy sh -c 'cat > /tmp/Caddyfile.next && caddy validate --adapter caddyfile --config /tmp/Caddyfile.next' < "$NEXT" > /dev/null 2>&1; then
    echo "!! the assembled Caddyfile is invalid; the live one is untouched. See $NEXT and:" >&2
    echo "     docker compose exec -T caddy caddy validate --adapter caddyfile --config /dev/stdin < $NEXT" >&2
    exit 1
  fi
fi

n=$(ls sites/*.caddy 2>/dev/null | wc -l)
if [ -n "$CHECK" ]; then
  echo "    Caddyfile.next valid: $OWN + $n site file(s) (check only, nothing installed)"
  exit 0
fi

# Write in place: compose bind-mounts this single file, which pins its inode.
cat "$NEXT" > "$LIVE"
cp "$NEXT" "$LAST"
rm -f "$NEXT"
echo "    Caddyfile assembled: $OWN + $n site file(s)"
