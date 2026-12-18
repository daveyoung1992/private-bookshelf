import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const contract = JSON.parse(readFileSync('contract/moke-reader.v1.json', 'utf8'));
const ownContract = JSON.parse(readFileSync('contract/private-bookshelf.v1.json', 'utf8'));
const rootPackage = JSON.parse(readFileSync('package.json', 'utf8'));
const appPackage = JSON.parse(readFileSync('apps/readest-app/package.json', 'utf8'));
const nextConfig = readFileSync('apps/readest-app/next.config.mjs', 'utf8');
const readerBackend = readFileSync('apps/readest-app/src-tauri/src/lib.rs', 'utf8');
const readerBuild = readFileSync('apps/readest-app/src-tauri/build.rs', 'utf8');
const gitmodules = readFileSync('.gitmodules', 'utf8');

function listFilesRecursive(root, relative = '') {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFilesRecursive(root, child) : [child];
  });
}

test('publishes the versioned Moke reader contract', () => {
  assert.equal(contract.id, 'moke.readest.embed.v1');
  assert.equal(contract.readerRoute, '/readest/reader');
  assert.equal(contract.progressApi.credentials, 'include');
  assert.equal(contract.progressApi.transport, '@tauri-apps/plugin-http');
  assert.ok(contract.readerEvents.includes('reader:error'));
  assert.ok(contract.nativeLibrary.registrationFunctions.includes('reader_invoke_handler'));
});

test('exports the Reader plus the Private Bookshelf own-protocol pages', () => {
  assert.match(nextConfig, /pageExtensions: \['moke\.tsx'\]/);
  assert.match(nextConfig, /output: isDev \? undefined : 'export'/);
  assert.match(appPackage.scripts['build:reader'], /setup-vendors/);
  assert.match(appPackage.scripts['build:reader'], /\.env\.private-bookshelf/);
  assert.match(appPackage.scripts['build:moke-reader'], /\.env\.moke-reader/);
  assert.match(appPackage.scripts['build:reader'], /next build --webpack/);
  assert.match(readerBackend, /http:\/\/localhost:3001\/readest\/reader/);
  assert.match(readerBackend, /WebviewUrl::App\("readest\/reader\.html"\.into\(\)\)/);
  const pages = listFilesRecursive('apps/readest-app/src/pages').filter((path) =>
    /\.(?:js|jsx|ts|tsx)$/.test(path),
  );
  // The fork adds own-protocol pages for login/book list, chapter reading,
  // character casting and admin management; upstream Reader stays untouched.
  assert.deepEqual(pages, [
    '_app.moke.tsx', 'admin.moke.tsx', 'cast.moke.tsx', 'index.moke.tsx', 'read.moke.tsx', 'reader.moke.tsx',
  ]);
  for (const excluded of [
    'apps/readest-app/src/app/api',
    'apps/readest-app/src/pages/api',
    'apps/readest-app/workers',
    'apps/readest-app/extensions',
  ]) {
    assert.equal(existsSync(excluded), false, `${excluded} must stay outside the Reader boundary`);
  }
});

test('embedded Windows library builds do not require standalone packaging assets', () => {
  assert.match(readerBuild, /CARGO_FEATURE_STANDALONE/);
  assert.match(readerBuild, /CARGO_CFG_TARGET_OS[\s\S]*Ok\("windows"\)/);
  assert.match(readerBuild, /if embedded_windows \{[\s\S]*emit_embedded_windows_cfg\(\)/);
  assert.match(readerBuild, /else \{[\s\S]*tauri_build::try_build/);
  assert.match(readerBuild, /cargo:rustc-cfg=desktop/);
});

test('publishes the Private Bookshelf own-protocol contract', () => {
  assert.equal(ownContract.id, 'private-bookshelf.client.v1');
  assert.equal(ownContract.license, 'AGPL-3.0-only');
  assert.equal(ownContract.routes.shelf, '/readest/index.html');
  assert.equal(ownContract.routes.chapterReader, '/readest/read.html');
  assert.equal(ownContract.hostConfig.field, 'base_url');
  assert.deepEqual(ownContract.hostConfig.protocols, ['http', 'https']);
  assert.equal(ownContract.auth.credentialsInLaunchUrl, false);
  assert.equal(ownContract.auth.readerTokenDistribution, false);
  assert.equal(ownContract.acl.enforcedBy, 'server');
  assert.equal(ownContract.acl.bookIdRequiredForBookTextSynthesis, true);
  assert.equal(ownContract.acl.clientSideBookFiltering, false);
  assert.equal(ownContract.tts.customServiceForm, false);
  assert.equal(ownContract.tts.providerEndpointExposed, false);
  assert.equal(ownContract.tts.readerTokenExposed, false);
  assert.equal(ownContract.tts.bookSources, false);
  assert.equal(ownContract.tts.upstreamSources, false);
  assert.match(ownContract.chapterRendering.foliatePath, /TxtToEpubConverter/);
  assert.equal(ownContract.chapterRendering.dynamicImport, true);
  assert.equal(ownContract.progressApi.method, 'PUT');
  assert.equal(ownContract.progressApi.credentials, 'omit');
  assert.ok(ownContract.securityBoundaries.length >= 5);
  assert.ok(!('billing' in ownContract.readingPlan.admin));
  assert.deepEqual(ownContract.readingPlan.errors['409'], ['plan_changed', 'layout_mismatch']);
  assert.match(ownContract.managedTts.attemptUsage, /uncertain.*result unknown/i);
  assert.match(ownContract.managedTts.recovery, /bounded automatic retries/i);
  assert.match(ownContract.managedTts.recovery, /never automatically resend an uncertain attempt, including after restart/i);
  assert.doesNotMatch(JSON.stringify(ownContract), /reconcile|redispatch/i);
});

test('publishes the admin per-book task board contract', () => {
  assert.match(ownContract.api.taskBooks, /GET \/api\/admin\/tasks\/books/);
  assert.equal(ownContract.taskBoard.endpoint, 'GET /api/admin/tasks/books');
  assert.equal(ownContract.taskBoard.adminOnly, true);
  assert.equal(ownContract.taskBoard.readOnly, true);
  assert.deepEqual(ownContract.taskBoard.stages, [
    'analysis', 'cast', 'synthesis', 'replenishment', 'immediate', 'playback',
  ]);
  assert.match(ownContract.taskBoard.stale, /stale|disconnected/i);
  assert.match(ownContract.taskBoard.unreported, /unreported/);
  assert.match(ownContract.taskBoard.privacy, /No book text/);
});

test('publishes isolated playback quality endpoints and opaque delivery correlation', () => {
  const quality = ownContract.playbackQuality;
  assert.equal(quality.capability, 'capabilities.playback_quality_v1');
  assert.ok(quality.batch.includes('POST /api/books/{id}/playback-quality/batches'));
  assert.ok(quality.diagnostics.includes('media_state_desync'));
  assert.ok(quality.diagnostics.includes('inventory_recovery'));
  assert.ok(ownContract.bookCast.inventoryRecovery.includes('GET /api/books/{id}/book-cast/available-audio'));
  assert.ok(ownContract.bookCast.inventoryRecovery.includes('X-PBS-Cast-Range'));
  assert.match(quality.reports, /GET \/api\/admin\/playback-quality/);
  assert.match(quality.delivery, /X-PBS-Delivery-Id/);
  assert.ok(quality.fields.includes('observed_ms') && quality.fields.includes('batch_seq'));
});

test('publishes inventory controls, targeted generation, and playback activity fields', () => {
  assert.match(ownContract.bookCast.inventory.read, /GET \/api\/admin\/tts\/inventory/);
  assert.match(ownContract.bookCast.inventory.control, /\/inventory\/\{bookId\}\/pause or \/resume/);
  assert.deepEqual(Object.keys(ownContract.bookCast.inventory.item), [
    'book_id', 'priority', 'positions', 'focus_ordinal', 'continuous_ready', 'continuous_end',
    'target', 'allocated', 'playable_ms', 'next_ordinal', 'paused', 'reason', 'chapter_titles',
  ]);
  assert.match(ownContract.bookCast.inventory.item.focus_ordinal, /most recent actual playback/);
  assert.match(ownContract.bookCast.inventory.item.continuous_end, /ahead of focus_ordinal.*first-chapter/);
  assert.match(ownContract.bookCast.inventory.item.chapter_titles, /catalog ordinals as strings.*original chapter titles/);
  assert.match(ownContract.bookCast.generation, /kind: range, start, end/);
  assert.match(ownContract.bookCast.activity, /Optional fields are sequence, rate, remaining_ms, played_ms, cache_hit and clip/);
  assert.deepEqual(ownContract.bookCast.generationErrors, [
    'invalid_input', 'invalid_request', 'voice_unavailable', 'model_unavailable', 'dispatch_limit',
  ]);
  assert.match(ownContract.chapterPlayback.activity, /optional rate/);
});

test('pins self-contained Reader vendors and public provenance', () => {
  assert.equal(rootPackage.license, 'AGPL-3.0-only');
  assert.equal(appPackage.license, 'AGPL-3.0-only');
  assert.match(gitmodules, /vendor\/foliate-js/);
  assert.match(gitmodules, /vendor\/simplecc-wasm/);
  assert.match(gitmodules, /vendor\/js-mdict/);
  assert.ok(existsSync('LICENSE'));
  assert.ok(existsSync('THIRD_PARTY_NOTICES.md'));
});
