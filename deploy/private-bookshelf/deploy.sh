#!/usr/bin/env bash
# Deploy local source to a self-hosted instance.
# Usage (from the repo root): bash deploy/private-bookshelf/deploy.sh [--web-only]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
VM_HOST="${PBS_VM_HOST:?Set PBS_VM_HOST}"
SITE="${PBS_SITE_HOST:?Set PBS_SITE_HOST}"
CERT="${PBS_CERT_NAME:-$SITE}"
for host in "$SITE" "$CERT"; do
  [[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
done
VM_DIR="${PBS_VM_DIR:-/srv/private-bookshelf}"
# Sites can keep their compose overrides outside Git. Only named YAML files are synced.
compose_dir="${PBS_COMPOSE_DIR:-$HERE}"
compose_files=(docker-compose.vm.yml)
if [[ -n ${PBS_COMPOSE_OVERRIDES:-} ]]; then
  IFS=, read -r -a overrides <<< "$PBS_COMPOSE_OVERRIDES"
  for file in "${overrides[@]}"; do
    [[ $file =~ ^docker-compose\.[a-zA-Z0-9_-]+\.yml$ ]] || exit 2
    compose_files+=("$file")
  done
fi
if [[ $# == 0 ]]; then
  for file in "${compose_files[@]}"; do test -s "$compose_dir/$file"; done
fi
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
echo "[pbs] target ${VM_HOST}:${VM_DIR} (stamp ${STAMP})"

if [[ $# != 0 && ( $# != 1 || $1 != --web-only ) ]]; then
  echo 'Usage: deploy.sh [--web-only]' >&2
  exit 2
fi

test -s "$REPO_ROOT/client/out/readest/index.html"
test -s "$REPO_ROOT/client/out/readest/reader.html"
test -d "$REPO_ROOT/client/out/readest/_next/static"

# Both modes write to the same live tree and must run one at a time.
LOCK_DIR="$VM_DIR/.deploy-lock"
STAGE="$LOCK_DIR/out"
if ! ssh "$VM_HOST" "mkdir -p '$VM_DIR' && mkdir '$LOCK_DIR'"; then
  echo "[pbs] could not acquire $LOCK_DIR on $VM_HOST" >&2
  exit 1
fi
cleanup_stage() {
  ssh "$VM_HOST" "rm -rf -- '$STAGE' '$LOCK_DIR/server' && rmdir '$LOCK_DIR'"
}
trap cleanup_stage EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ssh "$VM_HOST" "mkdir '$STAGE'"
rsync -az "$REPO_ROOT/client/out/" "$VM_HOST:$STAGE/"

verify_api() {
  ssh "$VM_HOST" bash -s <<'REMOTE'
set -euo pipefail
api_ok() {
  local status
  status=$(curl -fs -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:8787/api/$1") &&
    [[ "$status" == 200 ]]
}
for attempt in {1..20}; do
  if api_ok health && curl -fsS --max-time 3 http://127.0.0.1:8787/api/capabilities |
      grep -Eq '"reader_open_v1"[[:space:]]*:[[:space:]]*true'; then
    exit 0
  fi
  sleep 1
done
echo '[pbs] API health or capabilities check failed' >&2
exit 1
REMOTE
}

publish_web() {
  echo '[pbs] publishing static assets, then HTML'
  ssh "$VM_HOST" bash -s -- "$VM_DIR" "$STAGE" <<'REMOTE'
set -euo pipefail
mkdir -p "$1/out"
# Keep previous chunks for open tabs. Checksums also catch same-size updates
# built within the same second. Delay the HTML renames until its sync completes.
rsync -ac --exclude '*.html' "$2/" "$1/out/"
rsync -ac --delay-updates --include '*/' --include '*.html' --exclude '*' "$2/" "$1/out/"
REMOTE
}

verify_web() {
  local page
  for page in index reader; do
    ssh "$VM_HOST" "curl -fsS --retry 5 --retry-connrefused --max-time 2 'http://127.0.0.1:3001/readest/$page.html'" |
      cmp - "$REPO_ROOT/client/out/readest/$page.html"
  done
}

if [[ $# == 1 ]]; then
  ssh "$VM_HOST" "test -s '$VM_DIR/out/readest/reader.html'"
  verify_api
  ssh "$VM_HOST" "cp -a '$VM_DIR/out' '$VM_DIR/out.before-web-$STAMP'"
  publish_web
  verify_web
  echo '[pbs] verified static Reader without service restarts'
  exit 0
fi

# A full update replaces the API process. Check before syncing any source, and
# again immediately before replacement, since dependency setup can take time.
wait_for_playback_idle() {
  if [[ ${PBS_DEPLOY_ALLOW_PLAYBACK_INTERRUPT:-0} == 1 ]]; then
    echo '[pbs] playback interruption permitted by site deployment settings'
    return 0
  fi
  ssh "$VM_HOST" bash -s <<'CHECK'
set -euo pipefail
[[ -n "$(docker ps -q --filter 'name=^/private-bookshelf-api$')" ]] || exit 0
docker exec -i private-bookshelf-api node --no-warnings --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
// Allow a short concurrent write to finish. A persistent lock still stops deployment.
const db = new DatabaseSync(process.env.PBS_DB_PATH, { readOnly: true, timeout: 10000 });
const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
const checks = [
  ['media_processes', 'closed=0 AND touched > ?'],
  ['book_cast_reader_leases', "state='playing' AND expires_at > ?", 0],
  ['managed_tts_attempts', "source='immediate' AND (started_at > ? OR (status='pending' AND lease_until > unixepoch('now')*1000))"],
  ['playback_quality_sessions', "updated_at > ? AND state IN ('starting','playing','waiting')"],
  ['playback_quality_batches', "state='pending' AND received_at > ?"],
  ['playback_quality_deliveries', 'created_at > ?'],
].filter(([table]) => exists.get(table)).map(([table, predicate, windowMs = 90000]) => {
  const query = db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + predicate + ' LIMIT 1');
  return () => query.get(Date.now() - windowMs);
});
let waiting = false;
while (checks.some(active => active())) {
  if (!waiting) console.log('[pbs] recent playback detected, waiting for 90s of inactivity before API restart');
  waiting = true;
  await delay(10000);
}
db.close();
NODE
CHECK
}
wait_for_playback_idle

ssh "$VM_HOST" "mkdir -p '${VM_DIR}/server' '${VM_DIR}/scripts'"

# Back up only files we manage. NEVER back up or overwrite .env: it may hold
# real provider credentials entered by the operator.
for f in "${compose_files[@]}" nginx.conf; do
  ssh "$VM_HOST" "if [ -f '${VM_DIR}/${f}' ]; then cp -a '${VM_DIR}/${f}' '${VM_DIR}/${f}.before-${STAMP}'; fi"
done

# Prepare pinned parser dependencies before replacing the running source or web UI.
ssh "$VM_HOST" "mkdir -p '$VM_DIR/dependencies/manifests'"
rsync -az "${REPO_ROOT}/server/"package{,-lock}.json "${VM_HOST}:${VM_DIR}/dependencies/manifests/"
ssh "$VM_HOST" bash -s -- "$VM_DIR" <<'REMOTE'
set -euo pipefail
cd "$1"
# Install for the VM architecture, without mounting credentials or runtime data.
# Keep the running container's modules intact until a new install passes a smoke test.
lock=$(sha256sum dependencies/manifests/package-lock.json | cut -d' ' -f1)
modules="dependencies/$lock"
if [[ ! -f "$modules/.ready" ]]; then
  mkdir -p "$modules"
  cp dependencies/manifests/package{,-lock}.json "$modules/"
  docker run --rm -v "$PWD/$modules:/deps" -w /deps node:24-alpine \
    sh -ec 'npm ci --ignore-scripts --omit=dev --no-audit --no-fund && node --input-type=module -e "import \"jsdom\"; import \"marked\"; import \"@napi-rs/canvas\"; import \"pdfjs-dist/legacy/build/pdf.mjs\";"'
  touch "$modules/.ready"
fi
REMOTE

# Running workers still read from the old bind mount until API recreation.
rsync -az --exclude '.env' --exclude '.env.*' --exclude 'node_modules/' --exclude 'state/' --exclude 'backups/' --exclude '*.before-*' "${REPO_ROOT}/server/" "${VM_HOST}:${LOCK_DIR}/server/"
ssh "$VM_HOST" "mkdir -p '$VM_DIR/client/vendor/foliate-js' '$LOCK_DIR/server/node_modules'"
rsync -az "${REPO_ROOT}/client/vendor/foliate-js/"{mobi.js,LICENSE} "${VM_HOST}:${VM_DIR}/client/vendor/foliate-js/"
rsync -az "${REPO_ROOT}/client/scripts/serve-reader.mjs" "${VM_HOST}:${VM_DIR}/scripts/serve-reader.mjs"
for file in "${compose_files[@]}"; do
  rsync -az "$compose_dir/$file" "$VM_HOST:$VM_DIR/$file"
done
sed -e "s/read[.]example[.]org/$SITE/g" -e "s@live/example[.]org/@live/$CERT/@g" "$HERE/nginx.conf" | ssh "$VM_HOST" "cat > '$VM_DIR/nginx.conf'"
rsync -az "${HERE}/.env.example" "${VM_HOST}:${VM_DIR}/.env.example"

ssh "$VM_HOST" "if [ ! -f '${VM_DIR}/.env' ]; then cp '${VM_DIR}/.env.example' '${VM_DIR}/.env'; fi"

wait_for_playback_idle
echo '[pbs] starting API'
ssh "$VM_HOST" bash -s -- "$VM_DIR" "$STAMP" "${compose_files[@]}" <<'REMOTE'
set -euo pipefail
cd "$1"
previous="server.before-$2"
test ! -e "$previous"
lock=$(sha256sum .deploy-lock/server/package-lock.json | cut -d' ' -f1)
test -f "dependencies/$lock/.ready"
shift 2
compose=(docker compose)
for file in "$@"; do compose+=(-f "$file"); done
"${compose[@]}" config -q
mv server "$previous"
if ! mv .deploy-lock/server server; then
  mv "$previous" server
  exit 1
fi
ln -sfn "$lock" dependencies/current
"${compose[@]}" up -d --force-recreate api
REMOTE
verify_api

start_web() {
  ssh "$VM_HOST" bash -s -- "$VM_DIR" "${compose_files[@]}" <<'REMOTE'
set -euo pipefail
cd "$1"
shift
compose=(docker compose)
for file in "$@"; do compose+=(-f "$file"); done
"${compose[@]}" up -d --no-deps --force-recreate web
REMOTE
  ssh "$VM_HOST" "curl -fsS --retry 5 --retry-connrefused --max-time 2 -o /dev/null http://127.0.0.1:3001/readest/"
}

# On upgrades the new static server can be checked against the old entry first.
# A fresh install needs its first export before the static server can start.
existing_web=$(ssh "$VM_HOST" "if test -s '$VM_DIR/out/readest/index.html'; then printf yes; fi")
if [[ "$existing_web" == yes ]]; then
  start_web
fi

echo '[pbs] installing nginx vhost'
ssh "$VM_HOST" "cp '${VM_DIR}/nginx.conf' /etc/nginx/sites-available/${SITE}.conf \
 && ln -sfn /etc/nginx/sites-available/${SITE}.conf /etc/nginx/sites-enabled/${SITE}.conf \
 && nginx -t && systemctl reload nginx"

publish_web
if [[ "$existing_web" != yes ]]; then
  start_web
fi
verify_web
echo '[pbs] verified API and static Reader'
