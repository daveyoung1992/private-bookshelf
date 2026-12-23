import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const deploy = new URL('../../deploy/private-bookshelf/', import.meta.url);
const rsync = spawnSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).stdout.trim();
const staticPath = 'out/readest/_next/static/chunks';
const oldChunk = `${staticPath}/shelf-1234567890abcdef.js`;
const newChunk = `${staticPath}/shelf-abcdef1234567890.js`;

async function put(base, path, body, mode) {
  const file = join(base, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body, { mode });
}

async function simulate(t, { args = [], fail = '', fresh = false, overrides = false, interrupt = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pbs-deploy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const vm = join(root, 'vm');
  const binaries = join(root, 'bin');
  const eventLog = join(root, 'events');
  await cp(fileURLToPath(deploy), join(repo, 'deploy/private-bookshelf'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) await put(repo, `server/${file}`, '{}\n');
  for (const file of ['mobi.js', 'LICENSE']) await put(repo, `client/vendor/foliate-js/${file}`, 'fixture\n');
  await put(repo, 'client/scripts/serve-reader.mjs', '// static fixture\n');
  await put(repo, 'server/worker.ts', 'new worker\n');
  if (overrides) {
    await put(root, 'site/docker-compose.vm.yml', 'site base\n');
    await put(root, 'site/docker-compose.extra.yml', 'site override\n');
  }
  for (const page of ['index', 'reader']) {
    await put(repo, `client/out/readest/${page}.html`, `new ${page}\n`);
    if (!fresh) await put(vm, `out/readest/${page}.html`, `old ${page}\n`);
  }
  await put(repo, `client/${newChunk}`, 'new chunk\n');
  if (!fresh) {
    await put(vm, oldChunk, 'old chunk\n');
    await put(vm, 'server/worker.ts', 'old worker\n');
    await put(vm, '.env', '# existing test configuration\n');
  }
  if (fail === 'lock') await put(vm, '.deploy-lock/in-progress', 'other release\n');
  await writeFile(eventLog, '');

  const stub = (name, source) => put(binaries, name, `#!/usr/bin/env bash\nset -eu\n${source}\n`, 0o755);
  await Promise.all([
    stub('ssh', `[[ $1 == mock ]]
shift
if [[ $1 == *'/etc/nginx/'* ]]; then
  printf 'nginx\\n' >> "$PBS_SIM_EVENTS"
  [[ $PBS_SIM_FAIL != nginx ]]
elif [[ $1 == bash ]]; then
  exec "$@"
else
  exec bash -c "$1"
fi`),
    stub('rsync', `if [[ $1 == --server ]]; then exec "$PBS_SIM_RSYNC" "$@"; fi
args=()
for arg in "$@"; do args+=("\${arg#mock:}"); done
case "\${!#}" in
  "mock:$PBS_VM_DIR/.deploy-lock/out/") event=stage ;;
  "$PBS_VM_DIR/out/")
    if [[ $* == *--delay-updates* ]]; then
      test -f "$PBS_VM_DIR/$PBS_SIM_NEW"
      event=html
    else
      event=assets
    fi
    if [[ $PBS_SIM_FRESH == false ]]; then
      grep -qx 'old index' "$PBS_VM_DIR/out/readest/index.html"
      grep -qx 'old reader' "$PBS_VM_DIR/out/readest/reader.html"
    fi ;;
  *) event=sync ;;
esac
printf '%s\\n' "$event" >> "$PBS_SIM_EVENTS"
exec "$PBS_SIM_RSYNC" "\${args[@]}"`),
    stub('docker', `case $1 in
  ps) printf 'mock-api\\n' ;;
  exec)
    cat >/dev/null
    if [[ $PBS_SIM_FRESH == false ]]; then grep -qx 'old worker' "$PBS_VM_DIR/server/worker.ts"; fi
    printf 'idle\\n' >> "$PBS_SIM_EVENTS" ;;
  run) : ;;
  compose)
    if [[ -n $PBS_COMPOSE_OVERRIDES ]]; then [[ $* == *'-f docker-compose.vm.yml -f docker-compose.extra.yml'* ]]; fi
    if [[ $* == *' up '* ]]; then
      grep -qx 'new worker' "$PBS_VM_DIR/server/worker.ts"
      service="\${!#}"
      printf '%s\\n' "$service" >> "$PBS_SIM_EVENTS"
      [[ $PBS_SIM_FAIL != "$service" ]]
    fi ;;
  *) exit 2 ;;
esac`),
    stub('curl', `case "\${!#}" in
  */api/*)
    endpoint="\${!#}"
    endpoint="\${endpoint##*/}"
    printf '%s\\n' "$endpoint" >> "$PBS_SIM_EVENTS"
    if [[ $PBS_SIM_FAIL == "$endpoint" ]]; then printf '503'; exit 22; fi
    if [[ $endpoint == capabilities ]]; then
      if [[ $PBS_SIM_FAIL == old-api ]]; then printf '{}'; else printf '{"capabilities":{"reader_open_v1":true}}'; fi
    else printf '200'; fi ;;
  */readest/) test -s "$PBS_VM_DIR/out/readest/index.html" ;;
  */readest/*.html)
    page="\${!#}"
    cat "$PBS_VM_DIR/out/readest/\${page##*/}" ;;
  *) exit 2 ;;
esac`),
    stub('sleep', ':'),
  ]);

  const result = spawnSync('bash', [join(repo, 'deploy/private-bookshelf/deploy.sh'), ...args], {
    env: { ...process.env, PATH: `${binaries}:${process.env.PATH}`, PBS_VM_HOST: 'mock',
      PBS_SITE_HOST: 'fixture.example', PBS_VM_DIR: vm, PBS_SIM_EVENTS: eventLog,
      PBS_COMPOSE_DIR: overrides ? join(root, 'site') : '', PBS_COMPOSE_OVERRIDES: overrides ? 'docker-compose.extra.yml' : '',
      PBS_DEPLOY_ALLOW_PLAYBACK_INTERRUPT: interrupt ? '1' : '0',
      PBS_SIM_FAIL: fail, PBS_SIM_FRESH: String(fresh), PBS_SIM_NEW: newChunk, PBS_SIM_RSYNC: rsync },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status === 0, !fail, `${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(join(vm, '.deploy-lock')), fail === 'lock');
  const events = (await readFile(eventLog, 'utf8')).trim().split('\n').filter((event) => event && event !== 'sync');
  if (!fresh) {
    assert.equal(await readFile(join(vm, oldChunk), 'utf8'), 'old chunk\n');
    assert.equal(await readFile(join(vm, '.env'), 'utf8'), '# existing test configuration\n');
  }
  for (const page of ['index', 'reader']) {
    assert.equal(await readFile(join(vm, `out/readest/${page}.html`), 'utf8'), `${fail ? 'old' : 'new'} ${page}\n`);
  }
  assert.equal(existsSync(join(vm, newChunk)), !fail);
  return { events, vm };
}

const options = { skip: rsync ? false : 'rsync unavailable' };

test('external site configuration is preserved for both services', options, async t => {
  const { vm } = await simulate(t, { overrides: true });
  assert.equal(await readFile(join(vm, 'docker-compose.vm.yml'), 'utf8'), 'site base\n');
  assert.equal(await readFile(join(vm, 'docker-compose.extra.yml'), 'utf8'), 'site override\n');
});

test('full deploy stages the export, verifies the API and publishes assets before HTML', options, async (t) => {
  const { events } = await simulate(t);
  assert.deepEqual(events, ['stage', 'idle', 'idle', 'api', 'health', 'capabilities', 'web', 'nginx', 'assets', 'html']);
});

test('a site may skip both playback waits without skipping health or publication checks', options, async t => {
  const { events } = await simulate(t, { interrupt: true });
  assert.deepEqual(events, ['stage', 'api', 'health', 'capabilities', 'web', 'nginx', 'assets', 'html']);
});

test('first install starts the web server after the first static export is published', options, async (t) => {
  const { events } = await simulate(t, { fresh: true });
  assert.deepEqual(events, ['stage', 'idle', 'idle', 'api', 'health', 'capabilities', 'nginx', 'assets', 'html', 'web']);
});

test('web-only keeps the previous export and skips both service restarts', options, async (t) => {
  const { events, vm } = await simulate(t, { args: ['--web-only'] });
  assert.deepEqual(events, ['stage', 'health', 'capabilities', 'assets', 'html']);
  const backup = (await readdir(vm)).find((name) => name.startsWith('out.before-web-'));
  assert.ok(backup);
  assert.equal(await readFile(join(vm, backup, 'readest/index.html'), 'utf8'), 'old index\n');
});

for (const fail of ['api', 'health', 'capabilities', 'old-api', 'nginx', 'lock']) {
  test(`${fail} failure leaves the active export untouched`, options, async (t) => {
    const { events } = await simulate(t, { fail });
    assert.ok(!events.includes('html'));
    if (fail === 'lock') assert.deepEqual(events, []);
    else assert.ok(events.includes(fail === 'old-api' ? 'capabilities' : fail));
    if (['api', 'health', 'capabilities', 'old-api'].includes(fail)) assert.ok(!events.includes('web'));
  });
}
