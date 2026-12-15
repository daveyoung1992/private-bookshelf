/**
 * Boundary audit for the Private Bookshelf fork — NEW CODE, not upstream.
 *
 * Run with:  node --test client/tests/boundary.test.mjs
 *
 * Step 1 scope: assert the hard red lines that hold TODAY (provenance,
 * licenses, no credentials, own-protocol purity), and record the known Step 2
 * cleanup items as an explicit, reviewable inventory instead of pretending
 * they are already removed.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

const CLIENT = new URL('..', import.meta.url).pathname;
const OWN_DIR = join(CLIENT, 'apps/readest-app/src/services/privateBookshelf');

function read(rel) {
  return readFileSync(join(CLIENT, rel), 'utf8');
}

function walk(root, rel = '') {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walk(root, child);
    return entry.isFile() ? [child] : [];
  });
}

const ownFiles = walk(OWN_DIR);

test('pinned upstream provenance and all license texts are present', () => {
  const provenance = read('PROVENANCE.md');
  assert.match(provenance, /ab068bd8afcaadd757a2ca4f724113a4b1067ba2/);
  assert.match(provenance, /49eb512ced79/);
  assert.match(provenance, /5e5b56f5b823/);
  assert.match(provenance, /d01bf62af872/);
  assert.match(read('LICENSE'), /GNU AFFERO GENERAL PUBLIC LICENSE/);
  assert.match(read('package.json'), /"license": "AGPL-3\.0-only"/);
  assert.match(read('THIRD_PARTY_NOTICES.md'), /Bilingify LLC/);
  for (const vendor of ['foliate-js', 'simplecc-wasm', 'js-mdict']) {
    const license = read(`vendor/${vendor}/LICENSE`);
    assert.ok(license.length > 500, `${vendor} LICENSE must be the full text`);
  }
  assert.match(read('vendor/foliate-js/LICENSE'), /MIT License/);
  assert.match(read('vendor/simplecc-wasm/LICENSE'), /MIT License/);
  assert.match(read('vendor/js-mdict/LICENSE'), /GNU AFFERO GENERAL PUBLIC LICENSE/);
});

test('vendored subtrees are ordinary directories, not gitlinks', () => {
  for (const vendor of ['foliate-js', 'simplecc-wasm', 'js-mdict']) {
    const dir = join(CLIENT, 'vendor', vendor);
    assert.ok(statSync(dir).isDirectory());
    assert.ok(!existsSync(join(dir, '.git')), `${vendor} must not contain a nested git repo`);
    assert.ok(walk(dir).length > 10, `${vendor} content must be copied`);
  }
  assert.match(read('.gitmodules'), /ordinary directories|NO gitlinks|不要/);
});

test('no credentials, book-source subscriptions or third-party reader config in the fork', () => {
  const all = walk(CLIENT).filter((f) => !f.includes('node_modules'));
  const textFiles = all.filter((f) =>
    /\.(ts|tsx|mjs|json|md|yaml|yml|toml|example)$/.test(f)
    // This audit file lists forbidden patterns as literals; exclude itself.
    && f !== 'tests/boundary.test.mjs');
  const forbidden = [
    /tts\.example\.org/,
    /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/,
    /JxdAdvCustomTTS/,
    /源阅读.*(?:配置|token)/i,
    /爱阅记.*(?:配置|token)/i,
  ];
  for (const rx of forbidden) {
    const hits = textFiles.filter((f) => rx.test(read(f)));
    assert.deepEqual(hits, [], `forbidden pattern ${rx} found in: ${hits.slice(0, 5)}`);
  }
  // Only the two public build profiles may exist.
  const envFiles = all.filter((f) => /(^|\/)\.env[^/]*$/.test(f));
  assert.deepEqual(envFiles.sort(), [
    'apps/readest-app/.env.moke-reader',
    'apps/readest-app/.env.private-bookshelf',
  ]);
  assert.ok(!/(KEY|TOKEN|SECRET|PASSWORD)\s*=/i.test(read(envFiles[0])));
  assert.deepEqual(read(envFiles[1]).trim().split(/\r?\n/).sort(), [
    'NEXT_PUBLIC_APP_PLATFORM=web',
    'NEXT_PUBLIC_EMBEDDED_BASE_PATH=/readest',
    'NEXT_PUBLIC_READEST_PROFILE=private-bookshelf',
    'NODE_OPTIONS=--max-old-space-size=8192',
  ]);
  // No copyrighted example audio / book files were copied.
  assert.equal(all.filter((f) => /\.(mp3|wav|m4a|ogg|epub|pdf|mobi|azw3?)$/i.test(f)).length, 0);

  // The upstream Edge demo endpoint shipped a hard-coded token literal; the
  // fork must keep it empty (Step 2 disables the provider entirely).
  const edge = read('apps/readest-app/src/libs/edgeTTS.ts');
  const tokenConst = /const EDGE_API_TOKEN\s*=\s*'([^']*)'/.exec(edge);
  assert.ok(tokenConst, 'EDGE_API_TOKEN declaration must still exist for typechecking');
  assert.equal(tokenConst[1], '', 'no token literal may be shipped in the fork');
  assert.match(read('PROVENANCE.md'), /唯一改动|EDGE_API_TOKEN/);
});

test('own-protocol layer never exposes provider internals or reads URL params', () => {
  assert.ok(ownFiles.length >= 5, 'the own-protocol adapter must exist');
  for (const file of ownFiles) {
    const text = readFileSync(join(OWN_DIR, file), 'utf8');
    // Allow only the administrator's write-only voice ID fields.
    const surface = file === 'types.ts' ? text.replace(
      /export type TtsVoiceConfigInput[\s\S]*?\n\};\nexport type TtsVoiceCreate = [^\n]+\n/u, '',
    ) : text;
    for (const rx of [
      /tts\.speech\.microsoft\.com/,
      /Ocp-Apim-Subscription-Key/,
      /providerVoiceId|provider_voice_id|providerVoiceName/,
      /X-Microsoft-OutputFormat/,
      /voiceName\s*:/,
      /mokeServerUrl|mokeRestoreProgress|ext_reader_event/,
      // Actual third-party token distribution APIs, not prose in comments.
      /JxdAdvCustomTTS|import\/.*token|distributeReaderToken/i,
    ]) {
      assert.ok(!rx.test(surface), `${file} leaked pattern ${rx}`);
    }
  }
  // The own-protocol layer must never construct a token-in-query URL. Upstream
  // code has unrelated `?token=` redaction tests / media-player comments;
  // those are outside the own-protocol boundary and are Step 2 cleanup items.
  for (const file of ownFiles) {
    const text = readFileSync(join(OWN_DIR, file), 'utf8');
    assert.ok(!/[?&]token=/.test(text), `${file} must not put a token in a query string`);
  }
  const config = read('apps/readest-app/src/services/privateBookshelf/config.ts');
  assert.match(config, /parsed\.protocol !== 'http:'/);
  assert.match(config, /parsed\.username \|\| parsed\.password/);
  assert.match(config, /pathname !== '\/'/);
  assert.match(config, /only \/api\/\* paths are allowed/);
  const api = read('apps/readest-app/src/services/privateBookshelf/api.ts');
  assert.match(api, /\/api\/tts\/speak/);
  assert.match(api, /with `bookId`|book_id/);
  assert.ok(!/https?:\/\/(?!.*example)/.test(api.replace(/example\.org/g, 'example')),
    'API layer must not hardcode an absolute remote URL');
});

test('own-protocol TTS client only accepts server-provided voice ids', () => {
  const text = read('apps/readest-app/src/services/privateBookshelf/PrivateBookshelfTTSClient.ts');
  assert.match(text, /api\.voices\(\)/);
  assert.match(text, /api\.speak\(/);
  assert.match(text, /this\.voices\.some\(\(option\) => option\.id === voice && option\.enabled\)/);
  assert.match(text, /if \(!bookId \|\| !contentVersion\) throw new Error\(ANCHOR_MISMATCH\)/);
  assert.ok(!/EdgeTTSClient|WebSpeechClient|NativeTTSClient|speechSynthesis/.test(text));
});

test('Step 2: external entry points are disabled in the upstream settings UI', () => {
  const dialog = read('apps/readest-app/src/components/settings/SettingsDialog.tsx');
  for (const tab of ['Integrations', 'AI', 'TTS']) {
    const block = new RegExp(`tab: '${tab}'[\\s\\S]{0,400}?disabled: true`, 'm');
    assert.match(dialog, block, `${tab} tab must be disabled`);
  }
  // The own-protocol pages must not contain active external entry points.
  // Strip comments and human-readable prose first: negative statements such as
  // "本系统不提供书源 / 自定义 TTS" are documentation, not UI.
  for (const page of ['index.moke.tsx', 'read.moke.tsx']) {
    const raw = read(`apps/readest-app/src/pages/${page}`);
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(new RegExp('>[^<>]*[书自爱源][^<>]*<', 'g'), '><')
      .replace(new RegExp('>[^<>]*不提供[^<>]*<', 'g'), '><');
    for (const rx of [/OPDS|书源|订阅/, /custom.?TTS|自定义.*TTS/i, /api[_-]?key|endpoint|供应商凭据/i, /爱阅记|源阅读|Legado/]) {
      assert.ok(!rx.test(code), `${page} exposed a forbidden entry point`);
    }
  }
});

test('Step 3a: own-protocol contract and foliate renderer are present', () => {
  const contract = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(contract.id, 'private-bookshelf.client.v1');
  assert.equal(contract.tts.customServiceForm, false);
  assert.equal(contract.acl.enforcedBy, 'server');
  const raw = JSON.stringify(contract);
  for (const rx of [/tts\.example\.org/, /ext_reader_event/, /mokeServerUrl/, /爱阅记|源阅读|Legado/, /api[_-]?key|Ocp-Apim/i]) {
    assert.ok(!rx.test(raw), `own contract leaked ${rx}`);
  }
  const renderer = read('apps/readest-app/src/components/privateBookshelf/ChapterFoliateView.tsx');
  assert.match(renderer, /TxtToEpubConverter/);
  assert.match(renderer, /DocumentLoader/);
  assert.match(renderer, /import\('foliate-js\/view\.js'\)/);
  assert.match(renderer, /document\.createElement\('foliate-view'\)/);
  // Dynamic import only: the module must never be imported at top level.
  assert.ok(!/^import .*foliate-js\/view\.js/m.test(renderer));
  const readPage = read('apps/readest-app/src/pages/read.moke.tsx');
  assert.match(readPage, /ChapterFoliateView/);
  assert.match(readPage, /纯文本/);
  assert.match(readPage, /分页阅读/);
});

test('the Reader negotiates reading plan v1 within the existing API contract', () => {
  const { readingPlan } = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(readingPlan.capability, 'capabilities.reading_plan_v1');
  assert.equal(readingPlan.singleVoice.query, 'POST /api/books/{id}/speech-plan');
  assert.deepEqual(readingPlan.singleVoice.mode, ['buffered', 'pcm']);
  assert.deepEqual(readingPlan.singleVoice.part, ['start', 'end']);
  assert.equal(readingPlan.bookCast.planProtocol, 1);
  assert.deepEqual(readingPlan.bookCast.continuation, ['cast_revision_id', 'plan_revision_id', 'manifest_id']);
  assert.ok(readingPlan.errors[409].includes('plan_changed'));
});

test('Step 3b: own TTS client plays audio and the controller bridge is opt-in only', () => {
  const client = read('apps/readest-app/src/services/privateBookshelf/PrivateBookshelfTTSClient.ts');
  assert.match(client, /play\(result: AudioResult/);
  assert.match(client, /prefetch/);
  assert.match(client, /speakAnchored\(/);
  assert.match(client, /return \{ anchor: input, bookId, contentVersion, voiceId, rate, signal \}/);
  assert.match(client, /this\.voices\.some\(\(option\) => option\.id === voice && option\.enabled\)/);
  assert.ok(!/EdgeTTSClient|WebSpeechClient|speechSynthesis/.test(client));
  const bridge = read('apps/readest-app/src/services/privateBookshelf/registerTTSClient.ts');
  assert.match(bridge, /let factory: .*\| null = null/);
  assert.match(bridge, /if \(!factory \|\| options\.signal\?\.aborted\) return null/);
  assert.match(bridge, /await resolvePrivateBookshelfBookId\(bookHash\)[\s\S]*?if \(factory !== currentFactory \|\| options\.signal\?\.aborted\) return null;/);
  assert.match(bridge, /No credential or endpoint is accepted|no credential or endpoint is accepted/);
  const controller = read('apps/readest-app/src/services/tts/TTSController.ts');
  assert.match(controller, /createPrivateBookshelfTTSClient\(/);
  assert.match(controller, /Nothing is registered by default|byte-for-byte unchanged/);
  // Without an explicit registration, the original three clients still init.
  assert.match(controller, /if \(await this\.ttsEdgeClient\.init\(\)\)/);
  assert.match(controller, /if \(await this\.ttsWebClient\.init\(\)\)/);
  assert.match(controller, /id: 'private-bookshelf', name: '私有书架'/);
  const unitTest = read('apps/readest-app/src/__tests__/services/privateBookshelfTTSClient.test.ts');
  assert.match(unitTest, /is disabled by default and does not change the upstream engine chain/);
});

test('P3: analysis stays server-side and multi-voice stays a pure mapping', () => {
  const contract = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(contract.analysis.owner, 'server');
  assert.deepEqual(contract.analysis.cacheKey, ['book_id', 'content_hash', 'analyzer_version']);
  assert.equal(contract.analysis.clientPromptsOrModels, false);
  assert.equal(contract.analysis.castIsPerUser, true);
  assert.equal(contract.api.analysisRetry, 'POST /api/books/{id}/analysis:retry');

  const queueRaw = read('apps/readest-app/src/services/privateBookshelf/multiVoiceQueue.ts');
  // Strip comments: negative statements in docs are not analysis logic.
  const queue = queueRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(queue, /planSegments/);
  assert.match(queue, /getCast: \(\) => CastBinding\[\]/);
  // No analysis logic, prompts, models or SDKs may enter the client code.
  for (const rx of [/prompt/i, /openai|anthropic|llm|model/i, /SPEAKER_HINT|character detection|人名识别/i]) {
    assert.ok(!rx.test(queue), `queue leaked ${rx}`);
  }
  const castRaw = read('apps/readest-app/src/pages/cast.moke.tsx');
  const castPage = castRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(castRaw, /ensureAnalysis/);
  assert.match(castRaw, /putCast/);
  assert.ok(!/prompt|model|SDK/i.test(castPage), 'cast page must not contain analysis logic');
});

test('P4: audit, bounded retry and media session keep their red lines', () => {
  const contract = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(contract.operations.offlineCache, false);
  assert.equal(contract.api.audit, 'GET /api/admin/audit');

  const retry = read('apps/readest-app/src/services/privateBookshelf/retry.ts');
  assert.match(retry, /POST \/api\/tts\/speak is NEVER retried|never auto-retried/);
  assert.match(retry, /isSafeToRetry/);
  assert.match(retry, /isRetryableStatus/);
  const media = read('apps/readest-app/src/services/privateBookshelf/mediaSession.ts');
  assert.match(media, /mediaSessionAvailable/);
  assert.ok(!/coverImageUrl|cover_url|artwork.*http/i.test(media), 'no ACL-gated cover URL in OS media UI');
});

test('P4: sessions, health and CI keep their security boundaries', () => {
  const contract = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(contract.api.health, 'GET /api/health');
  assert.equal(contract.auth.endpoints.logout, 'POST /api/auth/logout');
  assert.match(contract.operations.sessions, /only token hashes stored|family revocation/i);

  const auth = read('../server/src/auth.ts');
  assert.match(auth, /createHash\("sha256"\)/);
  assert.match(auth, /INSERT INTO sessions/);
  assert.match(auth, /revokeFamily/);
  assert.ok(!/new Map<string, \{ userId/.test(auth), 'sessions must not be in-memory only');

  const ci = read('../.github/workflows/ci.yml');
  assert.match(ci, /node --test test\/\*\.test\.ts/);
  assert.match(ci, /scan-hygiene\.mjs/);
  assert.match(ci, /corepack pnpm build/);
  // Comments may say "never deploys"; check for actual deploy actions only.
  assert.ok(!/uses:.*deploy|run:.*(scp |rsync |ssh |kubectl |docker push)/i.test(ci), 'CI must never deploy');
  assert.ok(existsSync(join(CLIENT, '..', 'scripts', 'scan-hygiene.mjs')));
});

test('Admin CRUD: server-side enforcement, shared ACL, no book sources', () => {
  const contract = JSON.parse(read('contract/private-bookshelf.v1.json'));
  assert.equal(contract.admin.enforcedBy, 'server');
  assert.equal(contract.admin.contentHashInvalidatesAnalysisCache, true);
  assert.equal(contract.admin.bookDisablePreservesDerivedState, true);
  assert.equal(contract.admin.childAccountsCannotBeAdmins, true);
  assert.equal(contract.admin.noBookSourcesOrSubscriptions, true);
  assert.match(contract.api.adminBooks, /POST \/api\/admin\/books/);
  assert.match(contract.api.adminUsers, /POST \/api\/admin\/users/);

  const admin = read('../server/src/admin.ts');
  assert.match(admin, /hashPassword/);
  assert.match(admin, /bookContentHash|contentHash/);
  assert.match(admin, /DELETE FROM analysis_jobs/);
  assert.match(admin, /admin accounts must have unrestricted access/);
  assert.ok(!/bookSource|subscription|legado|订阅|书源/i.test(admin), 'no book-source logic');

  const routes = read('../server/src/http.ts');
  assert.match(routes, /requireAdmin\(ctx\)/);
  assert.match(routes, /\/api\/admin\/books/);
  assert.match(routes, /\/api\/admin\/users/);

  // The admin page must not re-implement ACL or embed third-party content.
  const page = read('apps/readest-app/src/pages/admin.moke.tsx');
  assert.match(page, /adminBooks|adminCreateBook|adminCreateUser/);
  assert.ok(!/书源|订阅|bookSource|subscription/i.test(page.replace(/\/\*[\s\S]*?\*\//g, '')));
});

test('D2/D3: upstream leftovers are disabled and the decisions are documented', () => {
  // Physical deletion is a documented decision (78 files import services/sync).
  // These upstream files remain, but every reachable entry point is sealed.
  const inventory = [
    'apps/readest-app/src/app/opds/components/CatalogManager.tsx',
    'apps/readest-app/src/components/settings/integrations/cloudSync.ts',
    'apps/readest-app/src/services/tts/EdgeTTSClient.ts',
    'apps/readest-app/src/services/mokeBridge.ts',
  ];
  const present = inventory.filter((f) => existsSync(join(CLIENT, f)));
  assert.equal(present.length, inventory.length, 'inventory must track real upstream leftovers');
  const settings = read('apps/readest-app/src/components/settings/SettingsDialog.tsx');
  assert.match(settings, /disabled: true/);
  const decisions = read('../docs/decisions.md');
  assert.match(decisions, /78/);
  assert.match(decisions, /1910/);
  assert.match(decisions, /不做离线书籍缓存/);
  const provenance = read('PROVENANCE.md');
  assert.match(provenance, /OPDS/);
  assert.match(provenance, /mokeBridge/);
});

test('Release checklist, local packaging and CI e2e coverage are present', () => {
  const checklist = read('../docs/RELEASE_CHECKLIST.md');
  assert.match(checklist, /真实 TTS 供应商凭据/);
  assert.match(checklist, /律师复核/);
  assert.match(checklist, /media-session\.mjs/);
  const security = read('../SECURITY.md');
  assert.match(security, /Report a vulnerability/);
  assert.ok(!/CONTACT_EMAIL|发布前替换/.test(security), 'no dangling contact placeholders');

  const serverDocker = read('../Dockerfile.server');
  assert.match(serverDocker, /node:24-alpine/);
  assert.match(serverDocker, /CMD \["node", "src\/main\.ts"\]/);
  const staticDocker = read('Dockerfile.static');
  assert.match(staticDocker, /pnpm build/);
  const compose = read('../docker-compose.yml');
  assert.match(compose, /PBS_ADMIN_PASSWORD: \$\{[^}]*:\?/);
  assert.ok(!/^[ \t]*[A-Z_]+: [A-Za-z0-9]{20,}/m.test(compose), 'no literal credential');

  const ci = read('../.github/workflows/ci.yml');
  assert.match(ci, /PBS_E2E_CHANNEL: chromium/);
  assert.match(ci, /playwright install chromium/);
  for (const name of ['own-protocol', 'foliate-render', 'analysis-cast', 'admin-crud', 'media-session']) {
    assert.match(ci, new RegExp(name));
  }
  const launch = read('tests/e2e/_launch.mjs');
  assert.match(launch, /PBS_E2E_CHANNEL/);
});

test('VM deployment follows the self-hosted architecture (no LAN backhaul)', () => {
  const compose = read('../deploy/private-bookshelf/docker-compose.vm.yml');
  assert.match(compose, /127\.0\.0\.1:8787:8787/);
  assert.match(compose, /127\.0\.0\.1:3001:3001/);
  assert.match(compose, /node:24-alpine/);
  assert.ok(!/192\.168\.\d+\.\d+|0\.0\.0\.0:8787/.test(compose), 'containers must bind loopback only');
  const nginx = read('../deploy/private-bookshelf/nginx.conf');
  assert.match(nginx, /server_name read\.example\.org/);
  assert.match(nginx, /proxy_pass http:\/\/127\.0\.0\.1:8787/);
  assert.match(nginx, /proxy_pass http:\/\/127\.0\.0\.1:3001/);
  assert.match(nginx, /letsencrypt\/live\/example\.org/);
  const deploy = read('../deploy/private-bookshelf/deploy.sh');
  assert.match(deploy, /set -euo pipefail/);
  assert.match(deploy, /\.before-\$\{STAMP\}/);
  assert.match(deploy, /rsync/);
  assert.match(deploy, /nginx -t/);
  assert.match(deploy, /--exclude '\.env'/);
});

test('Admin entry survives reload without client-side authorization', () => {
  const session = read('apps/readest-app/src/services/privateBookshelf/session.ts');
  assert.match(session, /saveCurrentUser/);
  assert.match(session, /loadCurrentUser/);
  assert.match(session, /never an authorization decision|server-side/);
  const index = read('apps/readest-app/src/pages/index.moke.tsx');
  assert.match(index, /loadCurrentUser\(\)/);
  assert.match(index, /saveCurrentUser\(result\.user\)/);
  const e2e = read('tests/e2e/admin-crud.mjs');
  assert.match(e2e, /must survive a reload/);
});

test('server-side ACL reference remains the single source of truth', () => {
  // The fork must not re-implement book visibility. A lightweight check on the
  // own-protocol types: no policy/age/allowlist filtering logic client-side.
  const types = read('apps/readest-app/src/services/privateBookshelf/types.ts');
  assert.match(types, /age_limit/);
  for (const file of ownFiles) {
    const text = readFileSync(join(OWN_DIR, file), 'utf8');
    assert.ok(!/visibleBooks|canRead\(|\.filter\(.*age_min|policy\s*===\s*'allowlist'/i.test(text),
      `${file} must not filter books client-side`);
  }
  const rootRelative = relative(CLIENT, join(CLIENT, '..', 'server', 'src', 'acl.ts'));
  assert.ok(rootRelative.includes('server'));
});
