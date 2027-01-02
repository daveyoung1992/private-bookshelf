import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createDatabase } from "../src/db.ts";
import { ProviderConfigStore } from "../src/provider-config-store.ts";
import { DEFAULT_FORMAT } from "../src/tts/formats.ts";
import { ManagedTtsRouter } from "../src/tts/managed-router.ts";
import { ManagedTtsSettings, TtsSettingsError } from "../src/tts/managed-settings.ts";

const key = "example-tts-fixture";
const quotaPath = "/example/tts-quota-snapshot.json";
const mockVoice = { id: "mock-voice", label: "Mock voice", language: "zh-CN", gender: "neutral", provider_voice_id: "raw-mock" };
const qwenVoice = { id: "qwen-voice", label: "Qwen voice", language: "zh-CN", gender: "neutral", provider_voice_id: "raw-qwen" };
const azureVoice = { id: "azure-voice", label: "Azure voice", language: "zh-TW", gender: "neutral", provider_voice_id: "raw-azure" };
const mock = { id: "mock", label: "Sample", provider: "mock", local: true, voices: [mockVoice] };
const qwen = {
  id: "qwen", label: "Local inference", provider: "qwen", local: true, base_url: "http://127.0.0.1:9999/qwen/",
  free: true, max_parallel: 2, voices: [{ ...qwenVoice, visibility: "group" }],
};
const azure = {
  id: "cloud", label: "Cloud speech", provider: "azure", local: false, region: "eastus", api_key_env: "TTS_FIXTURE_KEY",
  billing: "plan", quota_file: quotaPath, voices: [azureVoice],
};
const groupInput = {
  label: "Narrators", language: "zh", gender: "neutral",
  members: [{ voice_id: azureVoice.id, weight: 2.5 }, { voice_id: qwenVoice.id }],
};

function env(catalog: unknown = [mock, qwen, azure]): NodeJS.ProcessEnv {
  return { PBS_TTS_ACCOUNTS: JSON.stringify(catalog), TTS_FIXTURE_KEY: key };
}

function setupBooks(db: DatabaseSync): void {
  db.exec("CREATE TABLE books (id TEXT PRIMARY KEY); INSERT INTO books VALUES ('book-a'), ('book-b')");
}

function status(expected: number) {
  return (error: unknown) => error instanceof TtsSettingsError && error.status === expected;
}

test('provider metering and pronunciation opt-in are scoped to the configured account and voice', async () => {
  using db = new DatabaseSync(':memory:');
  const store = new ProviderConfigStore(db, ':memory:');
  const fishVoice = { ...mockVoice, id: 'fish-voice', provider_voice_id: 'fish-default',
    pronunciation: { mode: 'fish-pinyin', model: 's3-pro-free', language: 'zh-CN', voice: 'fish-default' } };
  const fish = { id: 'fish', label: 'Fish', provider: 'fish', local: false, api_key_env: 'TTS_FIXTURE_KEY',
    max_request_bytes: 256, speech_meters: [{ unit: 'credits', basis: 'request_bytes', multiplier: 0.5 }], voices: [fishVoice] };
  const settings = new ManagedTtsSettings(db, env([fish]), store);
  const calls: string[] = [];
  const router = new ManagedTtsRouter(db, settings, { async synthesize(_account, request) {
    assert.equal(request.prepared?.payload.kind, 'json');
    if (request.prepared?.payload.kind === 'json') calls.push(JSON.parse(request.prepared.payload.body).text);
    return { audio: Buffer.from('test'), contentType: 'audio/x-wav', provider: 'fish' };
  } });
  const request = { text: '曾牛', rate: 1, format: DEFAULT_FORMAT, voiceId: fishVoice.id, bookId: null, userId: 'reader',
    reading: { start: 0, marks: [{ start: 0, end: 1, original: '曾', pinyin: ['zeng1'], replacement: '增' }] } };
  await router.speak(request);
  settings.saveAccountConfig(fish.id, { model: 's3-pro' });
  await router.speak(request);
  settings.saveVoiceConfig(fish.id, fishVoice.id, { pronunciation: { ...fishVoice.pronunciation, model: 's3-pro' } });
  await router.speak(request);
  assert.deepEqual(calls, ['<|phoneme_start|>zeng1<|phoneme_end|>牛', '增牛', '<|phoneme_start|>zeng1<|phoneme_end|>牛']);
  assert.doesNotMatch(JSON.stringify(settings.publicVoices()), /pronunciation|speech_meters|fish-default/u);
  assert.ok(router.listUsage().attempts.every(({ request_bytes, estimates }) =>
    estimates?.find(({ unit }) => unit === 'credits')?.amount === request_bytes! / 2));
});

test("database startup skips the old voices table and preserves existing rows without publishing them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pbs-voices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ PBS_DB_PATH: join(dir, "state.db"), PBS_DEMO_MODE: "1" });
  {
    using db = createDatabase(config);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'voices'").get(), undefined);
    db.exec(`CREATE TABLE voices (id TEXT PRIMARY KEY, label TEXT, language TEXT, gender TEXT,
      provider TEXT, provider_voice_id TEXT, formats TEXT, enabled INTEGER);
      INSERT INTO voices VALUES ('old', 'Old', 'zh-CN', 'neutral', 'mock', 'private-old', '["audio/x-wav"]', 1)`);
  }
  using reopened = createDatabase(config);
  const settings = new ManagedTtsSettings(reopened, env([]));
  assert.deepEqual(settings.publicVoices(), []);
  assert.equal(settings.resolveTarget("old"), null);
  assert.deepEqual(reopened.prepare("SELECT * FROM voices").all().map(Object.values), [
    ["old", "Old", "zh-CN", "neutral", "mock", "private-old", '["audio/x-wav"]', 1],
  ]);
});

test("managed TTS requires an explicit catalog and an empty catalog is authoritative", () => {
  using db = new DatabaseSync(":memory:");
  const empty = new ManagedTtsSettings(db, env([]));
  assert.equal(empty.managed, true);
  assert.deepEqual(empty.publicVoices(), []);
  assert.equal(empty.resolveTarget(mockVoice.id, { admin: true }), null);
});

test("a read-only catalog file supports more voices than an environment variable and takes precedence", () => {
  using db = new DatabaseSync(":memory:");
  const temp = mkdtempSync(join(tmpdir(), "pbs-managed-tts-file-"));
  try {
    const path = join(temp, "voices.json");
    const voices = Array.from({ length: 2131 }, (_, index) => ({
      ...azureVoice, id: `voice-${index}`, provider_voice_id: `raw-voice-${index}`,
    }));
    const catalog = JSON.stringify([{ ...azure, voices }]);
    assert.ok(Buffer.byteLength(catalog) > 128 * 1024);
    assert.ok(!catalog.includes(key));
    writeFileSync(path, catalog, { mode: 0o444 });

    const fileEnv = { PBS_TTS_ACCOUNTS_FILE: path, TTS_FIXTURE_KEY: key };
    const store = new ProviderConfigStore(db, ":memory:");
    const settings = new ManagedTtsSettings(db, fileEnv, store);
    assert.equal(settings.managed, true);
    assert.equal(settings.publicVoices().length, voices.length);
    assert.equal(settings.resolveTarget("voice-2130")?.candidates[0].voice.providerVoiceId, "raw-voice-2130");
    assert.equal(settings.listRoutingAccounts()[0].connectionKey,
      new ManagedTtsSettings(db, env([{ ...azure, voices: [] }])).listRoutingAccounts()[0].connectionKey);
    const withLegacy = new ManagedTtsSettings(db, { ...fileEnv, PBS_TTS_ACCOUNTS: "invalid legacy config" });
    assert.equal(withLegacy.publicVoices().length, voices.length);
    assert.throws(() => new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS_FILE: path }), /\.api_key_env/);

    settings.setVoiceVisibility("voice-0", { visibility: "off" });
    const edited = settings.saveVoiceConfig(azure.id, "voice-0", { label: "Updated name", provider_voice_id: "private-replacement" });
    assert.equal(edited.label, "Updated name");
    assert.equal(edited.visibility, "off");
    assert.equal(settings.publicVoices().length, voices.length - 1);
    settings.createVoice(azure.id, { id: "extra", label: "New voice", language: "zh-TW", gender: "female", provider_voice_id: "private-extra" });
    const reloaded = new ManagedTtsSettings(db, fileEnv, store);
    assert.equal(reloaded.publicVoices().length, voices.length);
    assert.equal(reloaded.getRoutingVoice("voice-0")?.providerVoiceId, "private-replacement");
    assert.equal(reloaded.getRoutingVoice("voice-2130")?.providerVoiceId, "raw-voice-2130");
    assert.equal(reloaded.getRoutingVoice("extra")?.providerVoiceId, "private-extra");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM managed_tts_voice_configs").get()?.count, 2);
    assert.equal(readFileSync(path, "utf8"), catalog);
    assert.doesNotMatch(JSON.stringify([edited, reloaded.accounts(), reloaded.publicVoices()]), /private-replacement|private-extra|raw-voice/);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});

test("catalog file errors are static and a configured file never falls back to the environment catalog", () => {
  using db = new DatabaseSync(":memory:");
  const temp = mkdtempSync(join(tmpdir(), "pbs-managed-tts-file-"));
  try {
    const path = join(temp, "private-catalog.json");
    const fileEnv = { ...env(), PBS_TTS_ACCOUNTS_FILE: path };
    const invalidFile = { message: "PBS_TTS_ACCOUNTS_FILE must be a readable UTF-8 regular file of at most 4 MiB" };
    assert.throws(() => new ManagedTtsSettings(db, fileEnv), invalidFile);
    assert.throws(() => new ManagedTtsSettings(db, { ...fileEnv, PBS_TTS_ACCOUNTS_FILE: temp }), invalidFile);
    assert.throws(() => new ManagedTtsSettings(db, { ...fileEnv, PBS_TTS_ACCOUNTS_FILE: "" }), invalidFile);
    writeFileSync(path, Buffer.from([0xff]));
    assert.throws(() => new ManagedTtsSettings(db, fileEnv), invalidFile);
    writeFileSync(path, "invalid private file contents");
    assert.throws(() => new ManagedTtsSettings(db, fileEnv), { message: "PBS_TTS_ACCOUNTS_FILE must contain valid JSON" });
    writeFileSync(path, "[]".padEnd(4 * 1024 * 1024));
    const empty = new ManagedTtsSettings(db, fileEnv);
    assert.equal(empty.managed, true);
    assert.deepEqual(empty.accounts(), []);
    appendFileSync(path, " ");
    assert.throws(() => new ManagedTtsSettings(db, fileEnv), invalidFile);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});

test("catalog validates CLI fields and secrets without reporting configured values", () => {
  using db = new DatabaseSync(":memory:");
  for (const raw of ["", " ", "invalid-tts-fixture", "null", "{}"]) {
    assert.throws(() => new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS: raw }), /^Error: PBS_TTS_ACCOUNTS /);
  }
  for (const [catalog, field] of [
    [[{ ...mock, provider: "other" }], /provider/],
    [[{ ...mock, id: "group:unavailable" }], /\.id/],
    [[{ ...azure, local: true }], /Azure accounts are external/],
    [[{ ...mock, local: "true" }], /\.local/],
    [[{ ...mock, base_url: "https://hidden.example.test" }], /mock accounts/],
    [[{ ...azure, region: "hidden.example.test" }], /\.region/],
    [[{ ...azure, region: "bad--region" }], /\.region/],
    [[{ ...azure, api_key_env: "ABSENT_ENV" }], /\.api_key_env/],
    [[{ ...qwen, max_parallel: 0 }], /\.max_parallel/],
    [[{ ...qwen, max_parallel: 1.5 }], /\.max_parallel/],
    [[{ ...qwen, free: "true" }], /\.free/],
    [[{ ...qwen, billing: "subscription" }], /\.billing/],
    [[{ ...qwen, quota_file: false }], /\.quota_file/],
    [[{ ...mock, api_key: key }], /unexpected fields/],
    [[{ ...qwen, voices: [{ ...qwenVoice, visibility: "private" }] }], /\.visibility/],
    [[{ ...qwen, voices: [{ ...qwenVoice, language: "bad language" }] }], /\.language/],
    [[{ ...qwen, voices: [{ ...qwenVoice, gender: "other" }] }], /\.gender/],
    [[mock, { ...qwen, id: mock.id }], /id must be unique/],
    [[mock, { ...qwen, voices: [mockVoice] }], /id must be globally unique/],
    [[{ ...qwen, local: false }], /\.base_url/],
  ] as const) {
    assert.throws(() => new ManagedTtsSettings(db, env(catalog)), (error: Error) => {
      assert.match(error.message, field);
      assert.doesNotMatch(error.message, /hidden\.example\.test|example-tts-fixture|ABSENT_ENV/);
      return true;
    });
  }
  for (const base_url of ["https://@hidden.example.test", "https://hidden.example.test?", "https://hidden.example.test#",
    "https:///hidden.example.test", "https://hidden.example.test\\path", "file:///tmp/tts", "https://:443/tts"]) {
    assert.throws(() => new ManagedTtsSettings(db, env([{ ...qwen, base_url }])), /\.base_url/);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema").get()?.count, 0);
});

test("pre-upgrade allow_storage is ignored in the deployment catalog and stored overlays", () => {
  using db = new DatabaseSync(":memory:");
  const store = new ProviderConfigStore(db, ":memory:");
  // Catalog JSON written before the switch was removed still loads, whatever its old value.
  const catalog = [{ ...mock, allow_storage: false }, { ...azure, allow_storage: true }];
  const settings = new ManagedTtsSettings(db, env(catalog), store);
  assert.deepEqual(settings.accounts().map(({ id }) => id), [mock.id, azure.id]);
  assert.equal(Object.hasOwn(settings.accountConfig(azure.id), "allow_storage"), false);
  assert.throws(() => new ManagedTtsSettings(db, env([{ ...mock, allow_storage: false, unknown_field: true }])),
    /unexpected fields/);

  // A stored overlay patch carrying the removed field loads and applies its other fields.
  store.set("tts", azure.id, { created: false, provider: "azure", patch: { allow_storage: false, label: "Overlay label" } });
  const upgraded = new ManagedTtsSettings(db, env(catalog), store);
  assert.equal(upgraded.accountConfig(azure.id).label, "Overlay label");
  assert.equal(Object.hasOwn(upgraded.accountConfig(azure.id), "allow_storage"), false);
  // Saving afterwards does not write the legacy field back into the stored overlay.
  upgraded.saveAccountConfig(azure.id, { label: "Saved label" });
  assert.doesNotMatch(JSON.stringify(store.get("tts", azure.id)?.config), /allow_storage/);
  assert.equal(new ManagedTtsSettings(db, env(catalog), store).accountConfig(azure.id).label, "Saved label");
  // Accounts created in the admin UI before the removal carry it in their created overlay too.
  store.set("tts", "created-mock", { created: true, provider: "mock",
    patch: { label: "Created", local: true, allow_storage: false } });
  assert.equal(new ManagedTtsSettings(db, env(catalog), store).accountConfig("created-mock").label, "Created");

  // Other unknown overlay fields still fail, and the admin API keeps rejecting the removed field.
  store.set("tts", azure.id, { created: false, provider: "azure", patch: { allow_storage: false, unknown_field: true } });
  assert.throws(() => new ManagedTtsSettings(db, env(catalog), store),
    /Stored TTS configuration: account overlay\.patch contains unexpected fields/);
  store.set("tts", azure.id, { created: false, provider: "azure", patch: {} });
  const current = new ManagedTtsSettings(db, env(catalog), store);
  assert.throws(() => current.saveAccountConfig(azure.id, { allow_storage: false }), status(400));
  assert.throws(() => current.createAccount({ id: "extra", provider: "mock", label: "Extra", local: true, allow_storage: true }),
    status(400));
});

test("catalog and management DTOs expose safe fields and immutable deployment state", () => {
  using db = new DatabaseSync(":memory:");
  const settings = new ManagedTtsSettings(db, env());
  const [mockDto, qwenDto, azureDto] = settings.accounts();
  assert.equal(mockDto.voices[0].max_text_codepoints, 2000);
  assert.equal(qwenDto.voices[0].max_text_codepoints, 240);
  assert.equal(qwenDto.max_parallel, 2);
  assert.equal(qwenDto.free, true);
  assert.equal(azureDto.local, false);
  assert.equal(azureDto.billing, "plan");
  assert.equal(qwenDto.billing, "auto");
  assert.ok(settings.accounts().every(({ voices }) => voices.every(({ formats }) => formats.includes(DEFAULT_FORMAT))));
  assert.ok(azureDto.voices[0].formats.some((format) => format.endsWith("mp3")));
  assert.ok(mockDto.voices[0].formats.every((format) => format.startsWith("riff-")));
  assert.deepEqual(qwenDto.voices[0].formats, [DEFAULT_FORMAT]);
  assert.deepEqual(settings.publicVoices({ lang: "ZH", gender: "neutral", provider: "azure" }).map(({ id, kind }) => [id, kind]),
    [[azureVoice.id, "voice"]]);

  assert.deepEqual(settings.publicVoices({ gender: "male" }), []);

  const cloud = settings.resolveTarget(azureVoice.id)?.candidates[0];
  assert.deepEqual(cloud?.connection, { provider: "azure", region: azure.region, apiKey: key });
  assert.equal(cloud?.account.quotaFile, quotaPath);
  assert.equal(cloud?.voice.providerVoiceId, azureVoice.provider_voice_id);
  const local = settings.resolveTarget(qwenVoice.id, { admin: true })?.candidates[0];
  assert.deepEqual(local?.connection, { provider: "qwen", baseUrl: qwen.base_url.slice(0, -1) });
  assert.deepEqual(settings.resolveTarget(mockVoice.id)?.candidates[0].connection, { provider: "mock" });

  assert.throws(() => settings.updateAccount(azure.id, { enabled: false, max_parallel: 9 }), status(400));
  assert.throws(() => settings.updateAccount(azure.id, { enabled: "false" }), status(400));
  assert.throws(() => settings.setVoiceVisibility(qwenVoice.id, { visibility: "public", api_key: key }), status(400));
  assert.throws(() => settings.setVoiceVisibility("unknown", { visibility: "public" }), status(404));
  assert.throws(() => settings.updateAccount("unknown", { enabled: false }), status(404));
  const exported = JSON.stringify([settings, settings.accounts(), settings.publicVoices(), settings.listGroups(),
    settings.updateAccount(azure.id, { enabled: false }), settings.setVoiceVisibility(qwenVoice.id, { visibility: "public" })]);
  for (const internal of ["providerVoiceId", "provider_voice_id", "raw-", "region", "base_url", qwen.base_url,
    azure.region, key, azure.api_key_env, quotaPath, "quota_file", "quotaFile"]) {
    assert.equal(exported.includes(internal), false, internal);
  }
  assert.equal(settings.resolveTarget(azureVoice.id, { admin: true }), null);
  assert.ok(settings.resolveTarget(qwenVoice.id));
  assert.equal(settings.setVoiceVisibility(qwenVoice.id, { visibility: "off" }).enabled, false);
  assert.equal(settings.resolveTarget(qwenVoice.id, { admin: true }), null);
  assert.deepEqual(settings.publicVoices().map(({ id }) => id), [mockVoice.id]);
});

test("direct Fish and Speechify support book synthesis, default models and safe catalog entries", () => {
  using db = new DatabaseSync(":memory:");
  setupBooks(db);
  const providers = ["fish", "speechify"] as const;
  const direct = providers.map((provider) => ({
    id: provider, provider, label: provider, local: false, api_key_env: "TTS_FIXTURE_KEY",
    voices: [{ ...azureVoice, id: `${provider}-voice`, provider_voice_id: `raw-${provider}` }],
  }));
  for (const account of direct) {
    for (const patch of [{ local: true }, { base_url: "https://private.example.test" }, { region: "eastus" }]) {
      assert.throws(() => new ManagedTtsSettings(db, env([{ ...account, ...patch }])), /fixed HTTPS endpoints/);
    }
    assert.throws(() => new ManagedTtsSettings(db, env([{ ...account, api_key_env: undefined }])), /\.api_key_env/);
    assert.throws(() => new ManagedTtsSettings(db, env([{ ...account, model: "bad\nmodel" }])), /\.model/);
  }

  const settings = new ManagedTtsSettings(db, env(direct));
  const routing = settings.listRoutingAccounts();
  assert.deepEqual(routing.map(({ connection }) => connection), [
    { provider: "fish", apiKey: key, model: "s3-pro-free" },
    { provider: "speechify", apiKey: key, model: "simba-3.5" },
  ]);
  assert.notEqual(routing[0].connectionKey, routing[1].connectionKey);
  for (const provider of providers) {
    assert.equal(settings.canSendBook("book-a", provider), true);
    assert.deepEqual(settings.publicVoices({ provider }).map(({ id, formats, max_text_codepoints }) =>
      [id, formats, max_text_codepoints]), [[`${provider}-voice`, [DEFAULT_FORMAT], 500]]);
  }
  const updated = new ManagedTtsSettings(db, { ...env([
    { ...direct[0], model: "custom-fish-model" }, { ...direct[1], api_key_env: "OTHER_TTS_KEY" },
  ]), OTHER_TTS_KEY: key });
  assert.deepEqual(updated.listRoutingAccounts()[0].connection, { provider: "fish", apiKey: key, model: "custom-fish-model" });
  assert.equal(updated.canSendBook("book-a", "fish"), true);
  assert.equal(updated.canSendBook("book-a", "speechify"), true);
  assert.doesNotMatch(JSON.stringify([updated.accounts(), updated.publicVoices()]),
    /raw-fish|raw-speechify|api\.fish\.audio|api\.speechify\.ai|example-tts-fixture|custom-fish-model|simba-3\.5|OTHER_TTS_KEY/);
});

test("SQLite persists account toggles, voice overrides and ordered group CRUD across restarts", () => {
  const temp = mkdtempSync(join(tmpdir(), "pbs-managed-tts-"));
  const path = join(temp, "settings.sqlite");
  try {
    let groupId: string;
    {
      using db = new DatabaseSync(path);
      const settings = new ManagedTtsSettings(db, env());
      const group = settings.createGroup(groupInput);
      groupId = group.id;
      assert.equal(group.routing, "smart");
      assert.equal(group.enabled, true);
      assert.equal(group.listed, true);
      assert.equal(group.same_voice, false);
      assert.deepEqual(group.members, [{ voice_id: azureVoice.id, weight: 2.5 }, { voice_id: qwenVoice.id, weight: 1 }]);
      assert.equal(settings.updateGroup(groupId, { same_voice: true }).same_voice, true);
      settings.updateAccount(azure.id, { enabled: false });
      settings.setVoiceVisibility(mockVoice.id, { visibility: "group" });
    }
    {
      using db = new DatabaseSync(path);
      const settings = new ManagedTtsSettings(db, env());
      assert.equal(settings.accounts().find(({ id }) => id === azure.id)?.enabled, false);
      assert.equal(settings.accounts().find(({ id }) => id === mock.id)?.voices[0].visibility, "group");
      assert.deepEqual(settings.listGroups().map(({ id, same_voice }) => [id, same_voice]), [[groupId, true]]);
      assert.equal(settings.getRoutingGroup(groupId)?.sameVoice, true);
      const updated = settings.updateGroup(groupId, { routing: "order", members: [...groupInput.members].reverse(), listed: false });
      assert.equal(updated.label, groupInput.label);
      assert.deepEqual(updated.members.map(({ voice_id }) => voice_id), [qwenVoice.id, azureVoice.id]);
      assert.equal(updated.listed, false);
      assert.equal(updated.same_voice, true);
      assert.equal(settings.updateGroup(groupId, { same_voice: false }).same_voice, false);
      assert.equal(settings.getRoutingGroup(groupId)?.sameVoice, false);
      assert.equal(settings.resolveTarget(groupId), null);
      assert.ok(settings.resolveTarget(groupId, { admin: true }));
      assert.ok(settings.publicVoices().every(({ id }) => id !== groupId));
      settings.deleteGroup(groupId);
      assert.deepEqual(db.prepare("SELECT * FROM managed_tts_group_members").all(), []);
      assert.deepEqual(settings.listGroups(), []);
      assert.equal(settings.resolveTarget(groupId), null);
      assert.throws(() => settings.deleteGroup(groupId), status(404));
      assert.throws(() => settings.updateGroup(groupId, {}), status(404));
    }
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});

test("startup adds same_voice to legacy groups with only database-configured accounts", () => {
  using db = new DatabaseSync(":memory:");
  const store = new ProviderConfigStore(db, ":memory:");
  const settings = new ManagedTtsSettings(db, {}, store);
  settings.createAccount({ id: mock.id, label: mock.label, provider: mock.provider, local: mock.local });
  settings.createVoice(mock.id, mockVoice);
  const group = settings.createGroup({ ...groupInput, members: [{ voice_id: mockVoice.id, weight: 2 }] });
  db.exec("ALTER TABLE managed_tts_groups DROP COLUMN same_voice");

  const upgraded = new ManagedTtsSettings(db, {}, store);
  assert.deepEqual(upgraded.listGroups(), [group]);
  assert.equal(upgraded.getRoutingGroup(group.id)?.sameVoice, false);
  assert.equal(upgraded.updateGroup(group.id, { same_voice: true }).same_voice, true);
  assert.equal(new ManagedTtsSettings(db, {}, store).getRoutingGroup(group.id)?.sameVoice, true);
});

test("group members can share a provider voice ID across accounts with distinct internal voice IDs", () => {
  using db = new DatabaseSync(":memory:");
  const backupId = "cloud-backup";
  const backupVoice = { ...azureVoice, id: "azure-backup-voice" };
  const settings = new ManagedTtsSettings(db, env([azure, { ...azure, id: backupId, region: "westus", voices: [] }]));
  settings.createVoice(backupId, backupVoice);
  const group = settings.createGroup({ ...groupInput, same_voice: true,
    members: [{ voice_id: azureVoice.id }, { voice_id: backupVoice.id }] });
  assert.equal(group.same_voice, true);
  assert.equal(settings.getRoutingGroup(group.id)?.sameVoice, true);
  assert.deepEqual(settings.resolveTarget(group.id)?.candidates.map(({ account, voice }) =>
    [account.id, voice.id, voice.providerVoiceId]), [
    [azure.id, azureVoice.id, azureVoice.provider_voice_id],
    [backupId, backupVoice.id, azureVoice.provider_voice_id],
  ]);
});

test("durable TTS accounts activate an already-created router and preserve cast voice IDs", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pbs-managed-tts-durable-"));
  const path = join(temp, "settings.sqlite");
  const accountId = "database-azure";
  const voiceId = "narrator";
  try {
    let groupId: string;
    {
      using db = new DatabaseSync(path);
      using observerDb = new DatabaseSync(path);
      setupBooks(db);
      const settings = new ManagedTtsSettings(db, {}, new ProviderConfigStore(db, path));
      const observer = new ManagedTtsSettings(observerDb, {}, new ProviderConfigStore(observerDb, path));
      assert.equal(settings.managed, false);
      assert.equal(observer.managed, false);
      const calls: unknown[] = [];
      const router = new ManagedTtsRouter(db, settings, {
        async synthesize(account, { voice }) {
          calls.push([account.connection, voice.providerVoiceId]);
          return { audio: Buffer.alloc(0), contentType: "audio/wav", provider: account.provider };
        },
      });
      const config = settings.createAccount({ id: accountId, provider: "azure", label: "Native voice", local: false,
        region: "eastus", api_key: key, max_parallel: 3, model_label: "Neural", background_reserve_chars: 50 });
      assert.equal(config.credential_configured, true);
      assert.equal(config.enabled, true);
      assert.equal(config.background_reserve_chars, 50);
      assert.equal(settings.managed, true);
      assert.equal(observer.managed, true);
      assert.equal(observer.accountConfig(accountId).max_parallel, 3);
      settings.createVoice(accountId, { id: voiceId, label: "Narrator", language: "zh-CN", gender: "female", provider_voice_id: "azure-original" });
      const group = settings.createGroup({ ...groupInput, members: [{ voice_id: voiceId }] });
      groupId = group.id;
      const request = { voiceId: groupId, bookId: "book-a", userId: "reader", text: "测试", rate: 1, format: DEFAULT_FORMAT,
        castAssigned: true, beforeAttempt() {} };
      assert.equal((await router.speak(request)).actualVoiceId, voiceId);
      const voice = settings.saveVoiceConfig(accountId, voiceId, { provider_voice_id: "azure-edited", visibility: "group" });
      assert.equal(voice.id, voiceId);
      assert.equal(voice.label, "Narrator");
      assert.equal(voice.language, "zh-CN");
      assert.equal(observer.getRoutingVoice(voiceId)?.providerVoiceId, "azure-edited");
      assert.equal(settings.resolveTarget(voiceId), null);
      assert.equal((await router.speak(request)).actualVoiceId, voiceId);
      assert.deepEqual(calls, ["azure-original", "azure-edited"].map((id) => [{ provider: "azure", region: "eastus", apiKey: key }, id]));
      assert.doesNotMatch(JSON.stringify([config, voice, settings.accounts(), settings.publicVoices()]), /example-tts-fixture|azure-edited|azure-original/);
      assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM provider_configs").all()), /example-tts-fixture|api_key/);
      settings.updateAccount(accountId, { enabled: false });
      await assert.rejects(router.speak(request), { code: "no_candidate" });
    }
    {
      using db = new DatabaseSync(path);
      const settings = new ManagedTtsSettings(db, {}, new ProviderConfigStore(db, path));
      assert.equal(settings.managed, true);
      assert.equal(settings.accountConfig(accountId).enabled, false);
      assert.equal(settings.getRoutingVoice(voiceId)?.visibility, "group_only");
      assert.equal(settings.getRoutingVoice(voiceId)?.providerVoiceId, "azure-edited");
      assert.deepEqual(settings.getRoutingGroup(groupId)?.members, [{ voiceId, weight: 1 }]);
      assert.deepEqual(settings.listRoutingAccounts()[0].connection, { provider: "azure", region: "eastus", apiKey: key });
    }
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});

test("account and voice patches validate destinations, preserve omitted fields and bind credentials to their target", () => {
  using db = new DatabaseSync(":memory:");
  const store = new ProviderConfigStore(db, ":memory:");
  const settings = new ManagedTtsSettings(db, env(), store);
  const currentAzure = settings.accountConfig(azure.id);
  assert.equal(currentAzure.region, "eastus");
  for (const patch of [{ region: "westus" }, { region: "westus", api_key: null }, { region: "example.invalid" }, { local: true },
    { api_key: "unsafe\nkey" }, { api_key: "x".repeat(4097) }, { api_key_env: "TTS_FIXTURE_KEY" }, { provider: "mock" }]) {
    assert.throws(() => settings.saveAccountConfig(azure.id, patch), status(400));
    assert.deepEqual(settings.accountConfig(azure.id), currentAzure);
  }
  for (const body of [mock, { ...mock, id: "invalid", voices: undefined }, { id: mock.id, provider: "mock", local: true, label: "Duplicate" }]) {
    assert.throws(() => settings.createAccount(body), status(400));
  }
  assert.throws(() => settings.saveAccountConfig("missing", {}), status(404));
  assert.throws(() => settings.createVoice(mock.id, { id: qwenVoice.id }), status(400));
  assert.throws(() => settings.saveVoiceConfig(mock.id, qwenVoice.id, { label: "Wrong account" }), status(404));
  assert.throws(() => settings.saveVoiceConfig(qwen.id, qwenVoice.id, { visibility: null }), status(400));
  assert.throws(() => settings.saveVoiceConfig(qwen.id, qwenVoice.id, { id: "another" }), status(400));
  assert.equal(settings.getRoutingVoice(qwenVoice.id)?.label, qwenVoice.label);

  settings.saveAccountConfig(azure.id, { region: "eastus", label: "SQLite label" });
  const changedLegacy = new ManagedTtsSettings(db, { ...env([mock, qwen, { ...azure, region: "centralus", billing: "payg" }]),
    TTS_FIXTURE_KEY: "rotated-fixture" }, store);
  assert.deepEqual(changedLegacy.resolveTarget(azureVoice.id)?.candidates[0].connection,
    { provider: "azure", region: "centralus", apiKey: "rotated-fixture" });
  assert.equal(changedLegacy.accountConfig(azure.id).label, "SQLite label");
  assert.equal(changedLegacy.accountConfig(azure.id).billing, "payg");

  const azureConfig = settings.saveAccountConfig(azure.id, { region: "westus", api_key: "replacement-fixture" });
  assert.equal(azureConfig.region, "westus");
  assert.equal(azureConfig.billing, "plan");
  settings.saveAccountConfig(azure.id, { label: "Updated Azure", free: true });
  const restarted = new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS: JSON.stringify([mock, qwen, azure]) }, store);
  const candidate = restarted.resolveTarget(azureVoice.id)?.candidates[0];
  assert.deepEqual(candidate?.connection, { provider: "azure", region: "westus", apiKey: "replacement-fixture" });
  assert.equal(candidate?.account.quotaFile, quotaPath);
  assert.equal(candidate?.account.free, true);
  assert.equal(restarted.accountConfig(azure.id).label, "Updated Azure");

  settings.saveAccountConfig(qwen.id, { base_url: "http://127.0.0.1:9998/tts/" });
  const legacyWithKey = env([mock, { ...qwen, api_key_env: "TTS_FIXTURE_KEY" }, azure]);
  const movedQwen = new ManagedTtsSettings(db, legacyWithKey, store);
  assert.equal(movedQwen.accountConfig(qwen.id).credential_configured, false);
  assert.equal(Object.hasOwn(movedQwen.accountConfig(qwen.id), 'base_url'), false);
  assert.deepEqual(movedQwen.listRoutingAccounts().find(({ id }) => id === qwen.id)?.connection,
    { provider: 'qwen', baseUrl: 'http://127.0.0.1:9998/tts' });
  assert.deepEqual(movedQwen.resolveTarget(qwenVoice.id, { admin: true })?.candidates[0].connection,
    { provider: "qwen", baseUrl: "http://127.0.0.1:9998/tts" });
});

test("group routing exposes eligible members and advertises their common formats and smallest limit", () => {
  using db = new DatabaseSync(":memory:");
  setupBooks(db);
  const settings = new ManagedTtsSettings(db, env());
  const group = settings.createGroup(groupInput);
  for (const same_voice of ["true", 0, 1, null, undefined, [], {}]) {
    assert.throws(() => settings.createGroup({ ...groupInput, same_voice }), { status: 400, message: "same_voice must be a boolean" });
    assert.throws(() => settings.updateGroup(group.id, { same_voice }), { status: 400, message: "same_voice must be a boolean" });
  }
  for (const patch of [{ routing: "different" }, { routing: "manual" }, { listed: "false" },
    { members: [{ voice_id: azureVoice.id }, { voice_id: azureVoice.id }] },
    { members: [{ voice_id: azureVoice.id, weight: Infinity }] }, { members: [{ voice_id: azureVoice.id, weight: 0 }] },
    { members: [{ voice_id: group.id, weight: 1 }] }, { manual_voice_id: mockVoice.id }]) {
    assert.throws(() => settings.updateGroup(group.id, patch), status(400));
    assert.deepEqual(settings.listGroups(), [group]);
  }
  assert.equal(settings.resolveTarget(qwenVoice.id), null);
  assert.ok(settings.resolveTarget(qwenVoice.id, { admin: true }));
  assert.equal(settings.resolveTarget(qwenVoice.id, { admin: true, bookId: "book-a" }), null);
  assert.deepEqual(settings.publicVoices({ provider: "group" }), [{
    id: group.id, label: group.label, language: group.language, gender: group.gender,
    provider: "group", kind: "group", enabled: true, formats: [DEFAULT_FORMAT], max_text_codepoints: 240,
  }]);
  const target = settings.resolveTarget(group.id);
  assert.deepEqual(target?.candidates.map(({ voice, weight }) => [voice.id, weight]), [[azureVoice.id, 2.5], [qwenVoice.id, 1]]);
  assert.deepEqual(settings.resolveTarget(group.id, { format: "audio-24khz-48kbitrate-mono-mp3" })?.candidates, []);
  assert.deepEqual(settings.resolveTarget(group.id, { format: DEFAULT_FORMAT, bookId: "book-a" })?.candidates.map(({ voice }) => voice.id),
    [azureVoice.id, qwenVoice.id]);
  settings.updateGroup(group.id, { routing: "manual", manual_voice_id: azureVoice.id });
  assert.deepEqual(settings.resolveTarget(group.id)?.candidates.map(({ voice }) => voice.id), [azureVoice.id]);
  assert.equal(settings.resolveTarget(group.id)?.max_text_codepoints, 2000);
  assert.deepEqual(settings.resolveTarget(group.id, { bookId: "book-a" })?.candidates.map(({ voice }) => voice.id), [azureVoice.id]);
  assert.deepEqual(settings.resolveTarget(group.id, { bookId: "missing" })?.candidates, []);
  settings.setVoiceVisibility(azureVoice.id, { visibility: "off" });
  assert.equal(settings.resolveTarget(group.id), null);
  assert.deepEqual(settings.publicVoices({ provider: 'group' }).map(({ id }) => id), [group.id]);
  settings.updateGroup(group.id, { routing: "free", manual_voice_id: null });
  assert.deepEqual(settings.resolveTarget(group.id)?.candidates.map(({ voice }) => voice.id), [qwenVoice.id]);
  settings.updateGroup(group.id, { enabled: false });
  assert.equal(settings.resolveTarget(group.id, { admin: true }), null);
  assert.equal(settings.resolveTarget(settings.createGroup({ ...groupInput, members: [] }).id), null);
});

test("router projections use live visibility and stable, destination-scoped connection keys", () => {
  using db = new DatabaseSync(":memory:");
  setupBooks(db);
  const settings = new ManagedTtsSettings(db, env());
  const [, qwenRouting, azureRouting] = settings.listRoutingAccounts();
  assert.equal(qwenRouting.maxConcurrency, 2);
  assert.equal(qwenRouting.maxChars, 240);
  assert.equal(qwenRouting.billing, "auto");
  assert.equal(azureRouting.billing, "plan");
  assert.equal(azureRouting.quotaFile, quotaPath);
  assert.equal(settings.getRoutingVoice(qwenVoice.id)?.visibility, "group_only");
  assert.equal(settings.getRoutingVoice(qwenVoice.id)?.free, true);
  assert.equal(settings.getRoutingVoice(azureVoice.id)?.visibility, "standalone");
  const group = settings.createGroup({ ...groupInput, routing: "manual", manual_voice_id: qwenVoice.id });
  assert.deepEqual(settings.getRoutingGroup(group.id), {
    id: group.id, enabled: true, listed: true, routing: "manual", manualVoiceId: qwenVoice.id, sameVoice: false,
    members: [{ voiceId: azureVoice.id, weight: 2.5 }, { voiceId: qwenVoice.id, weight: 1 }],
  });
  settings.setVoiceVisibility(qwenVoice.id, { visibility: "off" });
  settings.updateAccount(azure.id, { enabled: false });
  assert.equal(settings.getRoutingVoice(qwenVoice.id)?.visibility, "disabled");
  assert.equal(settings.getRoutingVoice(azureVoice.id)?.enabled, false);
  assert.equal(settings.listRoutingAccounts()[2].enabled, false);
  assert.equal(settings.canSendBook("book-a", qwen.id), true);
  assert.equal(settings.canSendBook("book-a", azure.id), false);

  const { connectionKey } = azureRouting;
  assert.match(connectionKey, /^[a-f0-9]{64}$/);
  assert.equal(new ManagedTtsSettings(db, { ...env(), TTS_FIXTURE_KEY: "rotated-fixture" })
    .listRoutingAccounts()[2].connectionKey, connectionKey);
  const payg = new ManagedTtsSettings(db, env([mock, qwen, { ...azure, billing: "payg" }]));
  assert.equal(payg.accounts()[2].billing, "payg");
  assert.equal(payg.listRoutingAccounts()[2].billing, "payg");
  assert.equal(payg.listRoutingAccounts()[2].connectionKey, connectionKey);
  const moved = new ManagedTtsSettings(db, env([mock, qwen, { ...azure, region: "westus" }]));
  assert.notEqual(moved.listRoutingAccounts()[2].connectionKey, connectionKey);
  assert.equal(JSON.stringify([settings, settings.accounts(), settings.publicVoices()]).includes(connectionKey), false);
});

test("book synthesis eligibility follows the live account switch and book existence", () => {
  using db = new DatabaseSync(":memory:");
  setupBooks(db);
  const settings = new ManagedTtsSettings(db, env());
  for (const { id } of [mock, qwen, azure]) {
    assert.equal(settings.checkBookAccess("book-a", id), true);
    assert.equal(settings.checkBookAccess("book-b", id), true);
    assert.equal(settings.checkBookAccess("missing", id), false);
    settings.updateAccount(id, { enabled: false });
    assert.equal(settings.checkBookAccess("book-a", id), false);
    settings.updateAccount(id, { enabled: true });
    assert.equal(settings.checkBookAccess("book-a", id), true);
  }
  assert.equal(settings.checkBookAccess("book-a", "missing"), false);
  db.prepare("DELETE FROM books WHERE id = ?").run("book-a");
  assert.equal(settings.checkBookAccess("book-a", azure.id), false);
  assert.equal(settings.checkBookAccess("book-b", azure.id), true);
});

test("existing book grant tables and rows survive settings startup and are ignored", () => {
  using db = new DatabaseSync(":memory:");
  setupBooks(db);
  db.exec(`CREATE TABLE managed_tts_book_grants (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    target_hash TEXT NOT NULL,
    PRIMARY KEY (book_id, account_id)
  ); INSERT INTO managed_tts_book_grants VALUES ('book-a', '${azure.id}', 'old-destination');`);
  const grants = () => db.prepare("SELECT * FROM managed_tts_book_grants").all();
  const original = grants();
  const settings = new ManagedTtsSettings(db, env());
  assert.equal(settings.checkBookAccess("book-a", azure.id), true);
  assert.equal(settings.checkBookAccess("book-b", azure.id), true);
  settings.updateAccount(azure.id, { enabled: false });
  assert.equal(settings.checkBookAccess("book-a", azure.id), false);
  assert.deepEqual(grants(), original);
});

test('V1 model billing capability drives free candidates and rejects conflicting free-only paid accounts', async () => {
  using db = new DatabaseSync(':memory:');
  setupBooks(db);
  const fishVoice = (id: string) => ({ ...mockVoice, id, label: id, provider_voice_id: id });
  const catalog = [
    { id: 'free-model', label: 'Free Fish', provider: 'fish', local: false, model: 's3-pro-free', api_key_env: 'TTS_FIXTURE_KEY',
      voices: [fishVoice('fish-free')] },
    { id: 'paid-model', label: 'Paid Fish', provider: 'fish', local: false, model: 's3-pro', api_key_env: 'TTS_FIXTURE_KEY',
      voices: [fishVoice('fish-paid')] },
  ];
  const store = new ProviderConfigStore(db, ':memory:');
  const settings = new ManagedTtsSettings(db, env(catalog), store);
  assert.equal(settings.getRoutingVoice('fish-free')?.free, true, 'known free model is preferred even when the account free flag is omitted');
  assert.equal(settings.getRoutingVoice('fish-paid')?.free, false);
  for (const [conflictCatalog, pattern] of [
    [[{ ...catalog[1], free: true }], /\.free cannot be enabled for a paid model/],
    [[{ ...catalog[0], free: true, model: 's3-pro' }], /\.free cannot be enabled for a paid model/],
  ] as const) {
    assert.throws(() => new ManagedTtsSettings(db, env(conflictCatalog)), (error: Error) => {
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /s3-pro|example-tts-fixture/);
      return true;
    });
  }
  // Switching a free-only account to a paid model requires explicitly relinquishing free-only mode.
  assert.throws(() => settings.saveAccountConfig('free-model', { free: true, model: 's3-pro' }), status(400));
  assert.equal(settings.saveAccountConfig('free-model', { free: false, model: 's3-pro' }).model, 's3-pro');
  assert.equal(settings.getRoutingVoice('fish-free')?.free, false);

  using routerDb = new DatabaseSync(':memory:');
  setupBooks(routerDb);
  const routerSettings = new ManagedTtsSettings(routerDb, env(catalog), new ProviderConfigStore(routerDb, ':memory:'));
  const group = routerSettings.createGroup({ label: 'Free first', language: 'zh-CN', gender: 'neutral', routing: 'free',
    members: [{ voice_id: 'fish-paid' }, { voice_id: 'fish-free' }] });
  const calls: string[] = [];
  const router = new ManagedTtsRouter(routerDb, routerSettings, {
    async synthesize(_account, request) {
      calls.push(request.voice.id);
      return { audio: Buffer.from('audio'), contentType: 'audio/x-wav', provider: 'fish' };
    },
  });
  await router.speak({ voiceId: group.id, bookId: 'book-a', userId: 'reader', text: '测试', rate: 1,
    format: DEFAULT_FORMAT, castAssigned: true, beforeAttempt() {} });
  assert.deepEqual(calls, ['fish-free']);
  // The group's 'free' strategy is free-first: an explicitly configured paid-only member remains usable.
  routerSettings.updateGroup(group.id, { members: [{ voice_id: 'fish-paid' }] });
  await router.speak({ voiceId: group.id, bookId: 'book-a', userId: 'reader', text: '测试', rate: 1,
    format: DEFAULT_FORMAT, castAssigned: true, beforeAttempt() {} });
  assert.deepEqual(calls, ['fish-free', 'fish-paid']);
});
