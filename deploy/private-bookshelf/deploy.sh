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
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
echo "[pbs] target ${VM_HOST}:${VM_DIR} (stamp ${STAMP})"

if [[ $# == 1 && $1 == --web-only ]]; then
  # The running web service bind-mounts out/. Publish assets before entry pages so
  # listeners can finish their current chapter without restarting either container.
  test -s "$REPO_ROOT/client/out/readest/reader.html"
  test -d "$REPO_ROOT/client/out/readest/_next/static"
  ssh "$VM_HOST" "test -s '$VM_DIR/out/readest/reader.html' && curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:8787/api/health"
  ssh "$VM_HOST" "cp -a '$VM_DIR/out' '$VM_DIR/out.before-web-$STAMP'"
  rsync -az --exclude '*.html' "$REPO_ROOT/client/out/" "$VM_HOST:$VM_DIR/out/"
  rsync -az --include '*/' --include '*.html' --exclude '*' "$REPO_ROOT/client/out/" "$VM_HOST:$VM_DIR/out/"
  curl_path=http://127.0.0.1:3001/readest/reader.html
  ssh "$VM_HOST" "curl -fsS --max-time 10 '$curl_path'" | cmp - "$REPO_ROOT/client/out/readest/reader.html"
  echo "[pbs] verified static Reader without service restarts"
  exit 0
elif [[ $# != 0 ]]; then
  echo 'Usage: deploy.sh [--web-only]' >&2
  exit 2
fi

# A full update replaces the API process. Check before syncing any source, and
# again immediately before replacement, since dependency setup can take time.
wait_for_playback_idle() {
  ssh "$VM_HOST" bash -s <<'CHECK'
set -euo pipefail
[[ -n "$(docker ps -q --filter 'name=^/private-bookshelf-api$')" ]] || exit 0
docker exec -i private-bookshelf-api node --no-warnings --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
const db = new DatabaseSync(process.env.PBS_DB_PATH, { readOnly: true });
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

ssh "$VM_HOST" "mkdir -p '${VM_DIR}/server' '${VM_DIR}/out' '${VM_DIR}/scripts'"

# Back up only files we manage. NEVER back up or overwrite .env: it may hold
# real provider credentials entered by the operator.
for f in docker-compose.vm.yml nginx.conf; do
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

rsync -az --exclude '.env' --exclude 'node_modules/' --exclude '*.before-*' "${REPO_ROOT}/server/" "${VM_HOST}:${VM_DIR}/server/"
ssh "$VM_HOST" "mkdir -p '$VM_DIR/client/vendor/foliate-js' '$VM_DIR/server/node_modules'"
rsync -az "${REPO_ROOT}/client/vendor/foliate-js/"{mobi.js,LICENSE} "${VM_HOST}:${VM_DIR}/client/vendor/foliate-js/"
rsync -az "${REPO_ROOT}/client/out/" "${VM_HOST}:${VM_DIR}/out/"
rsync -az "${REPO_ROOT}/client/scripts/serve-reader.mjs" "${VM_HOST}:${VM_DIR}/scripts/serve-reader.mjs"
rsync -az "${HERE}/docker-compose.vm.yml" "${VM_HOST}:${VM_DIR}/docker-compose.vm.yml"
sed -e "s/read[.]example[.]org/$SITE/g" -e "s@live/example[.]org/@live/$CERT/@g" "$HERE/nginx.conf" | ssh "$VM_HOST" "cat > '$VM_DIR/nginx.conf'"
rsync -az "${HERE}/.env.example" "${VM_HOST}:${VM_DIR}/.env.example"

ssh "$VM_HOST" "if [ ! -f '${VM_DIR}/.env' ]; then cp '${VM_DIR}/.env.example' '${VM_DIR}/.env'; fi"

wait_for_playback_idle
echo "[pbs] starting containers"
ssh "$VM_HOST" bash -s -- "$VM_DIR" <<'REMOTE'
set -euo pipefail
cd "$1"
lock=$(sha256sum server/package-lock.json | cut -d' ' -f1)
test -f "dependencies/$lock/.ready"
ln -sfn "$lock" dependencies/current
compose=(docker compose -f docker-compose.vm.yml)
"${compose[@]}" config -q
"${compose[@]}" up -d --force-recreate
REMOTE

echo "[pbs] installing nginx vhost"
ssh "$VM_HOST" "cp '${VM_DIR}/nginx.conf' /etc/nginx/sites-available/${SITE}.conf \
 && ln -sfn /etc/nginx/sites-available/${SITE}.conf /etc/nginx/sites-enabled/${SITE}.conf \
 && nginx -t && systemctl reload nginx"

echo "[pbs] verifying"
ssh "$VM_HOST" bash -s <<'REMOTE'
set -euo pipefail
for attempt in {1..20}; do
  if curl -fs -o /dev/null --max-time 2 http://127.0.0.1:8787/api/health &&
     curl -fs -o /dev/null --max-time 2 http://127.0.0.1:3001/readest/; then
    printf 'api=200 web=200\n'
    exit 0
  fi
  sleep 1
done
exit 1
REMOTE
echo "[pbs] done"
