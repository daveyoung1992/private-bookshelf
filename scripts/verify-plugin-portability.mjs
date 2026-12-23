/**
 * node scripts/verify-plugin-portability.mjs [--build] [--browser]
 * Requires installed server and client dependencies. All generators, tests and
 * optional Next exports run in a disposable copy of the current working tree.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const root = dirname(import.meta.dirname);
const app = 'client/apps/readest-app';
const probe = 'portability-probe';
const mobileProbe = `${probe}-mobile`;
const probeLabel = id => id === mobileProbe ? 'Mobile probe' : 'Portability probe';
const fixture = `scripts/fixtures/${probe}`;
const registry = `${app}/build/reader-plugins`;
const protocol = 'client/contract/private-bookshelf.v1.json';
const types = `${app}/src/contract-types/generatedApiTypes.ts`;
const panelMarker = 'PORTABILITY_PANEL_8F6C';
const read = file => readFileSync(file, 'utf8');
const remove = dir => rmSync(dir, { force: true, recursive: true, maxRetries: 3 });

// Start from an allowlist. Never copy installed plugin packages or local site configuration.
const inputs = [
  'scripts/plugin-contracts.mjs', 'scripts/fixtures/portability-http.mjs', fixture,
  'server/package.json', 'server/tsconfig.json', 'server/src', 'server/vendor',
  'server/test/helpers.ts', 'server/test/openapi.ts', 'contract', protocol,
  'client/package.json', 'client/tsconfig.json', 'client/pnpm-workspace.yaml',
  'client/pnpm-lock.yaml', 'client/patches', 'client/vendor/foliate-js',
  'client/vendor/js-mdict/src', 'client/vendor/simplecc-wasm/dist/web',
  ...['src', 'public', 'src-tauri/plugins/tauri-plugin-turso/guest-js', 'package.json',
    'tsconfig.json', 'i18n-langs.json', 'raw-loader.d.ts', 'generate-reader-plugins.mjs',
    'next.config.mjs', 'postcss.config.mjs', 'tailwind.config.ts'].map(file => `${app}/${file}`),
];

function copySource(work) {
  // Git supplies names only. Read actual files, including unstaged edits and new files.
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...inputs],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  for (const file of files.split('\0')) {
    if (!/\.(?:[cm]?[jt]sx?|css|json|ya?ml|md|patch|wasm|bcmap|png|jpe?g|svg|ico|webmanifest|mp4)$/.test(file)) continue;
    if (/(^|\/)(?:\.|node_modules\/|out\/|build\/|target\/|coverage\/|public\/vendor\/|backups?\/|state\/|data\/)/.test(file)) continue;
    if (/\/dist(-[^/]*)?\//.test(file) && !file.startsWith('client/vendor/simplecc-wasm/dist/web/')) continue;
    if (/(?:^|[./_-])(?:credentials?|secrets?|tokens?|private[-_]?keys?|certs?|env)(?:[./_-]|$)/i.test(file)) continue;
    const source = join(root, file);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
    assert.equal(realpathSync(source), source, `Refusing symlinked source directory for ${file}`);
    const dest = join(work, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
  }
  // Only public build settings are needed by the Reader's dotenv command.
  writeFileSync(join(work, app, '.env.private-bookshelf'), [
    'NEXT_PUBLIC_APP_PLATFORM=web', 'NEXT_PUBLIC_READEST_PROFILE=private-bookshelf',
    'NEXT_PUBLIC_EMBEDDED_BASE_PATH=/readest', '',
  ].join('\n'));
}

function copyDependencies(work) {
  // A symlink to live node_modules also exposes the original workspace packages
  // and writable build caches. Clone files and preserve pnpm's relative links.
  for (const dir of ['server', 'client', app, 'client/vendor/foliate-js']) {
    const source = join(root, dir, 'node_modules');
    const dest = join(work, dir, 'node_modules');
    assert.ok(existsSync(source) && realpathSync(source) === source, `Expected local dependencies in ${dir}/node_modules`);
    cpSync(source, dest, {
      recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      filter(file) {
        if (/^(?:\.cache|\.vite|\.next|\.turbo|\.npmrc|\.env(?:\..*)?)$/.test(basename(file))) return false;
        if (lstatSync(file).isSymbolicLink()) {
          const link = readlinkSync(file);
          assert.ok(!isAbsolute(link) && resolve(dirname(file), link).startsWith(root + sep),
            `Dependency link leaves workspace at ${file}`);
        }
        return true;
      },
    });
    // pnpm's shell wrappers can include absolute NODE_PATH entries.
    const bin = join(dest, '.bin');
    if (!existsSync(bin)) continue;
    for (const entry of readdirSync(bin, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(bin, entry.name);
      const script = read(file);
      if (script.startsWith('#!') && script.includes(root)) writeFileSync(file, script.replaceAll(root, work));
    }
  }
}

function copyProbe(work, id) {
  const dest = join(work, 'server/plugins', id);
  cpSync(join(work, fixture), dest, { recursive: true });
  for (const name of ['plugin.json', 'openapi.yaml']) {
    const file = join(dest, name);
    writeFileSync(file, read(file).replaceAll(probe, id));
  }
  if (id === mobileProbe) {
    const manifest = join(dest, 'plugin.json');
    writeFileSync(manifest, read(manifest).replace('Portability probe', probeLabel(id)));
    const spec = join(dest, 'openapi.yaml');
    writeFileSync(spec, read(spec).replaceAll('PortabilityProbeBooks', 'PortabilityProbeMobileBooks'));
  }
}

function install(work, id) {
  const plugins = join(work, 'server/plugins');
  remove(plugins);
  mkdirSync(plugins);
  if (id) copyProbe(work, id);
}

function checkGenerated(work, ids) {
  const load = file => read(join(work, file));
  const bundled = Object.fromEntries(ids.map(id => [id, ['GET inspect', 'POST save'].map(route => {
    const [method, resource] = route.split(' ');
    return `${method} /api/plugins/${id}/books/{bookId}/${resource}`;
  })]));
  const operations = Object.values(bundled).flat();
  assert.deepEqual(JSON.parse(load(protocol)).readerPlugins.bundledOperations, bundled);
  const inventory = [...load('contract/endpoints.md').matchAll(/^\| (\w+) \| `(\/api\/plugins\/[^`]+)`/gm)];
  assert.deepEqual(inventory.map(([, method, path]) => `${method} ${path}`), operations);
  const typed = [...load(types).matchAll(/^\s*"(\/api\/plugins\/[^"\n]+)": \{/gm)];
  assert.deepEqual(typed.map(match => match[1]), operations.map(operation => operation.split(' ')[1]));
  const entries = readdirSync(join(work, registry)).sort();
  assert.deepEqual(entries, [...ids, 'registry.ts'].sort());
  const code = load(`${registry}/registry.ts`);
  const metadata = [...code.matchAll(/readerPlugin\((\{.*\}),/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(metadata, ids.map(id => ({
    id, label: probeLabel(id), actions: ['toolbar'], selection: false, routes: ['GET inspect', 'POST save'],
  })));
  for (const id of ids) {
    assert.ok(code.includes(`./${id}/index`));
    assert.deepEqual(readdirSync(join(work, registry, id)), ['index.tsx']);
    assert.ok(load(`${registry}/${id}/index.tsx`).includes(panelMarker));
  }
  const files = ['contract/openapi.yaml', 'contract/endpoints.md', protocol, types, `${registry}/registry.ts`,
    ...ids.map(id => `${registry}/${id}/index.tsx`)];
  return Object.fromEntries(files.map(file => [file, createHash('sha256').update(load(file)).digest('hex')]));
}

function checkExport(work, id) {
  const output = join(work, 'client/out/readest');
  assert.ok(existsSync(join(output, 'reader.html')), 'Missing Reader export');
  const chunks = join(output, '_next/static/chunks');
  let panel = false;
  for (const file of readdirSync(chunks, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const code = read(join(chunks, file));
    assert.ok(!code.includes('PORTABILITY_SERVER_8F6C'), `Server code in ${file}`);
    panel ||= code.includes(panelMarker);
  }
  assert.equal(panel, Boolean(id), 'Unexpected panel presence in Reader chunks');
}

function verify(work, build, browser) {
  const env = {
    PATH: process.env.PATH, HOME: work, TMPDIR: work, CI: '1', NEXT_TELEMETRY_DISABLED: '1',
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'node/corepack'),
    COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', PNPM_CONFIG_OFFLINE: 'true',
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', NODE_OPTIONS: '--max-old-space-size=8192',
  };
  const run = (cwd, command, args, extra) => execFileSync(command, args, {
    cwd: join(work, cwd), stdio: 'inherit', env: { ...env, ...extra },
  });
  const node = (...args) => run('.', process.execPath, args);
  // Keep nested pnpm commands on the project's cached version even with an isolated HOME.
  const manager = JSON.parse(read(join(work, 'client/package.json'))).packageManager;
  const version = manager.match(/^pnpm@([\d.]+)/)?.[1];
  if (version && existsSync(join(env.COREPACK_HOME, 'v1/pnpm', version))) {
    const bin = join(work, 'bin');
    mkdirSync(bin);
    run('client', 'corepack', ['enable', '--install-directory', bin, 'pnpm']);
    env.PATH = `${bin}:${env.PATH}`;
  }
  const pnpm = script => run('client', 'pnpm', [script]);
  const original = join(root, 'server/plugins');
  const stale = existsSync(original) ? readdirSync(original, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-z][a-z0-9-]{0,63}$/.test(entry.name))
    .map(entry => entry.name) : [];
  const alternate = `${probe}-alternate`;
  const snapshots = new Map();
  if (!build) pnpm('setup:vendors');
  // Each phase starts a new server process with the same disposable SQLite file.
  for (const [phase, id] of [['empty', ''], ['write', probe], ['swap', alternate], ['removed', ''], ['restore', probe]]) {
    console.log(`\n[portability] ${phase} (${id || 'no plugins'})`);
    install(work, id);
    node('scripts/plugin-contracts.mjs');
    node(`${app}/generate-reader-plugins.mjs`);
    const ids = id ? [id] : [];
    const snapshot = checkGenerated(work, ids);
    if (snapshots.has(id)) assert.deepEqual(snapshot, snapshots.get(id), `Stale output after ${phase}`);
    snapshots.set(id, snapshot);
    if (phase === 'empty' || phase === 'write') {
      pnpm('gen:api-types');
      node(`${app}/generate-reader-plugins.mjs`);
      assert.deepEqual(checkGenerated(work, ids), snapshot, 'Repeated generation changed the output');
      run('server', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
      if (build) {
        remove(join(work, 'client/out'));
        remove(join(work, app, '.next'));
        // Bundle two independent samples in the existing write export. Each browser
        // run starts a fresh server with its own enabled set and in-memory storage.
        const dual = browser && phase === 'write';
        if (dual) {
          copyProbe(work, mobileProbe);
          node('scripts/plugin-contracts.mjs');
          node(`${app}/generate-reader-plugins.mjs`);
          checkGenerated(work, [...ids, mobileProbe]);
        }
        pnpm('build');
        checkExport(work, id);
        if (browser) {
          const runBrowser = enabled => execFileSync(process.execPath, [join(root, 'scripts/fixtures/portability-browser.mjs')], {
            cwd: work, stdio: 'inherit', env: { ...env, HOME: homedir(), PROBE_BROWSER_IDS: enabled.join(','),
              PBS_E2E_CHANNEL: process.env.PBS_E2E_CHANNEL, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH },
          });
          runBrowser(ids);
          if (dual) {
            runBrowser([...ids, mobileProbe]);
            // Restore single-plugin generation before the persistent HTTP phases.
            install(work, id);
            node('scripts/plugin-contracts.mjs');
            node(`${app}/generate-reader-plugins.mjs`);
            assert.deepEqual(checkGenerated(work, ids), snapshot, 'Dual sample left stale generated output');
          }
        }
      } else {
        // A clean checkout has no next-env.d.ts until Next emits its ambient types.
        run('client', 'pnpm', ['--filter', '@readest/readest-app', 'exec', 'next', 'typegen']);
        pnpm('typecheck');
      }
    }
    run('.', process.execPath, ['--test', 'scripts/fixtures/portability-http.mjs'], {
      PROBE_PHASE: phase, PROBE_ID: id, PROBE_OTHER: id === probe ? alternate : probe,
      PROBE_STALE: stale.filter(key => key !== id).join(','),
    });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { build: { type: 'boolean' }, browser: { type: 'boolean' } } });
  const work = mkdtempSync(join(tmpdir(), 'bookshelf-portability-'));
  try {
    copySource(work);
    copyDependencies(work);
    verify(work, values.build || values.browser, values.browser);
    console.log('\nPlugin portability checks passed.');
  } finally {
    remove(work);
  }
}
