import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AdminInputError } from "../src/admin.ts";
import { AiJobs } from "../src/analysis/ai-jobs.ts";
import { AiModelCatalogError } from "../src/analysis/ai-model-catalog.ts";
import { AiSettings, AiSettingsNotFoundError } from "../src/analysis/ai-settings.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, listBooks } from "../src/db.ts";
import { ProviderConfigStore } from "../src/provider-config-store.ts";
import { auth, jsonBody, startTestServer } from "./helpers.ts";

const localAccount = {
  id: "local",
  label: "Local analysis",
  base_url: "http://192.168.1.40:11434/v1/",
  local: true,
  models: [{ id: "small:latest", label: "Small", structured: true }],
};
const cloudAccount = {
  id: "cloud",
  label: "Cloud analysis",
  base_url: "https://upstream.example.test/openai/v1/",
  api_key_env: "PBS_AI_TEST_KEY",
  local: false,
  models: [
    { id: "team/structured", label: "Structured", structured: true },
    { id: "plain", label: "Plain", structured: false },
  ],
};
const fixtureKey = "example-provider-fixture";
const cloudSelection = { account_id: "cloud", model_id: "team/structured" };

function fixtureEnv(accounts: unknown = [localAccount, cloudAccount]): NodeJS.ProcessEnv {
  return { PBS_AI_ACCOUNTS: JSON.stringify(accounts), PBS_AI_TEST_KEY: fixtureKey };
}

function fixtureDb(path = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE books (id TEXT PRIMARY KEY); INSERT INTO books VALUES ('a'), ('b')");
  return db;
}

test("deployment catalog keeps resolved connection settings out of management DTOs and SQLite", () => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv());
  assert.deepEqual(settings.getAccounts(), [
    {
      id: "local", label: "Local analysis", local: true, enabled: true,
      models: [{ id: "small:latest", label: "Small", structured: true, enabled: true }],
      last_test: null, usage: { quota: "unknown", balance: "unknown" },
    },
    {
      id: "cloud", label: "Cloud analysis", local: false, enabled: true,
      models: [
        { id: "team/structured", label: "Structured", structured: true, enabled: true },
        { id: "plain", label: "Plain", structured: false, enabled: true },
      ],
      last_test: null, usage: { quota: "unknown", balance: "unknown" },
    },
  ]);
  const local = settings.resolveModel("local", "small:latest");
  const cloud = settings.resolveModel("cloud", "team/structured");
  assert.ok(local);
  assert.ok(cloud);
  assert.match(local.connectionKey, /^[a-f0-9]{64}$/);
  assert.match(cloud.connectionKey, /^[a-f0-9]{64}$/);
  assert.notEqual(local.connectionKey, cloud.connectionKey);
  assert.deepEqual(local, {
    accountId: "local", modelId: "small:latest", baseUrl: "http://192.168.1.40:11434/v1",
    apiKey: undefined, connectionKey: local.connectionKey, local: true, structured: true,
  });
  assert.deepEqual(cloud, {
    accountId: "cloud", modelId: "team/structured", baseUrl: "https://upstream.example.test/openai/v1",
    apiKey: fixtureKey, connectionKey: cloud.connectionKey, local: false, structured: true,
  });
  assert.equal(JSON.stringify(settings.getAccounts()).includes(cloud.connectionKey), false);
  assert.deepEqual(new AiSettings(db, {}).getAccounts(), []);
  settings.setBookPolicy("a", { allowed_account_ids: ["cloud"] });
  settings.persistTest("cloud", "ok");
  const saved = JSON.stringify([
    settings, settings.getAccounts(), settings.getBookPolicy("a"),
    db.prepare("SELECT * FROM ai_account_settings").all(), db.prepare("SELECT * FROM ai_book_grants").all(),
  ]);
  for (const confidential of [cloudAccount.base_url, "upstream.example.test", cloudAccount.api_key_env, fixtureKey]) {
    assert.equal(saved.includes(confidential), false);
  }
});

test("invalid deployment settings fail with messages that omit supplied values", () => {
  using db = fixtureDb();
  assert.throws(() => new AiSettings(db, { PBS_AI_ACCOUNTS: "raw-private-config" }), /^Error: PBS_AI_ACCOUNTS must contain valid JSON$/);
  const invalidUrls = [
    "http://upstream.example.test/v1",
    "https://upstream.example.test/v1#",
    "https://upstream.example.test/v1?",
    "https://upstream.example.test/v1?credential=private-value",
    "https://user:private-value@upstream.example.test/v1",
    "https://@upstream.example.test/v1",
    "https:///upstream.example.test/v1",
    "https://upstream.example.test\\v1",
    "file:///provider/socket",
  ];
  for (const base_url of invalidUrls) {
    assert.throws(() => new AiSettings(db, fixtureEnv([{ ...cloudAccount, base_url }])), (error: Error) => {
      assert.match(error.message, /PBS_AI_ACCOUNTS \[0\]\.base_url/);
      assert.doesNotMatch(error.message, /upstream\.example|private-value/);
      return true;
    });
  }
  assert.throws(() => new AiSettings(db, fixtureEnv({})), /catalog must be an array/);
  assert.throws(() => new AiSettings(db, fixtureEnv([localAccount, localAccount])), /id must be unique/);
  assert.throws(() => new AiSettings(db, fixtureEnv([{ ...cloudAccount, api_key_env: "not a variable" }])), /api_key_env must be/);
  assert.throws(() => new AiSettings(db, fixtureEnv([{ ...cloudAccount, local: "false" }])), /local must be a boolean/);
  assert.throws(() => new AiSettings(db, fixtureEnv([{ ...cloudAccount, models: [cloudAccount.models[0], cloudAccount.models[0]] }])), /id must be unique within the account/);
  assert.throws(() => new AiSettings(db, fixtureEnv([{ ...cloudAccount, models: [{ ...cloudAccount.models[0], structured: 1 }] }])), /structured must be a boolean/);
});

test("local HTTP allows loopback and private LAN or overlay literals", () => {
  using db = fixtureDb();
  for (const host of ["localhost", "127.0.0.1", "10.1.0.4", "172.16.0.3", "100.64.2.3", "[::1]", "[fd00::3]", "[::ffff:192.168.1.2]"]) {
    const base_url = `http://${host}:11434/v1`;
    const settings = new AiSettings(db, fixtureEnv([{ ...localAccount, base_url }]));
    assert.equal(settings.resolveModel("local", "small:latest")?.local, true);
  }
  for (const host of ["example.test", "ollama", "8.8.8.8", "172.32.0.3", "100.128.0.3", "169.254.169.254", "[2001:db8::1]"]) {
    const base_url = `http://${host}/v1`;
    assert.throws(() => new AiSettings(db, fixtureEnv([{ ...localAccount, base_url }])), /HTTP must use localhost or a private IP address/);
  }
  assert.throws(() => new AiSettings(db, fixtureEnv([{ ...localAccount, base_url: 'https://public.example.test/v1' }])),
    /local accounts must use localhost or a private IP address/);
});

test("missing or invalid referenced credentials make models unavailable", () => {
  using db = fixtureDb();
  const env = fixtureEnv();
  delete env.PBS_AI_TEST_KEY;
  const settings = new AiSettings(db, env);
  assert.equal(settings.resolveModel("cloud", "team/structured"), null);
  env.PBS_AI_TEST_KEY = "bad\nvalue";
  assert.equal(settings.resolveModel("cloud", "team/structured"), null);
  env.PBS_AI_TEST_KEY = `  ${fixtureKey}  `;
  assert.equal(settings.resolveModel("cloud", "team/structured")?.apiKey, fixtureKey);
  assert.equal(settings.resolveModel("cloud", "invented"), null);
  assert.equal(settings.resolveModel("unknown", "team/structured"), null);
});

test("toggle methods reject catalog edits and the default requires an enabled structured model", () => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv());
  assert.equal(settings.getDefault(), null);
  assert.throws(() => settings.updateAccount("cloud", { enabled: "false" }), AdminInputError);
  assert.throws(() => settings.updateAccount("cloud", { enabled: true, base_url: "http://elsewhere.test/v1" }), AdminInputError);
  assert.throws(() => settings.updateModel("cloud", "team/structured", { enabled: true, structured: false }), AdminInputError);
  assert.throws(() => settings.updateAccount("unknown", { enabled: true }), AiSettingsNotFoundError);
  assert.throws(() => settings.updateModel("cloud", "unknown", { enabled: true }), AiSettingsNotFoundError);
  assert.throws(() => settings.setDefault({ account_id: "cloud", model_id: "plain" }), AdminInputError);
  assert.deepEqual(settings.setDefault(cloudSelection), cloudSelection);

  assert.equal(settings.updateAccount("cloud", { enabled: false }).enabled, false);
  assert.equal(settings.resolveModel("cloud", "team/structured"), null);
  assert.throws(() => settings.setDefault(cloudSelection), AdminInputError);
  assert.deepEqual(settings.getDefault(), cloudSelection);
  settings.updateAccount("cloud", { enabled: true });
  assert.equal(settings.updateModel("cloud", "team/structured", { enabled: false }).enabled, false);
  assert.equal(settings.resolveModel("cloud", "team/structured"), null);
  assert.throws(() => settings.setDefault(cloudSelection), AdminInputError);
  assert.equal(settings.resolveModel("cloud", "plain")?.structured, false);
  assert.equal(settings.setDefault(null), null);
  assert.equal(settings.getDefault(), null);
});

test("the previous singleton migrates once, including when the list is later cleared", async () => {
  using db = fixtureDb();
  db.exec(`CREATE TABLE ai_default_model (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    account_id TEXT NOT NULL, model_id TEXT NOT NULL);
    INSERT INTO ai_default_model VALUES (1, 'cloud', 'team/structured')`);
  const settings = new AiSettings(db, fixtureEnv());
  assert.deepEqual(settings.getModels(), [{ ...cloudSelection, enabled: true }]);
  assert.deepEqual(settings.getDefault(), cloudSelection);
  await settings.selectCatalogModels({ models: [] });
  assert.deepEqual(new AiSettings(db, fixtureEnv()).getModels(), []);
  assert.equal(settings.getDefault(), null);
});

test('reasoning effort is negotiated from the selected catalog, persists and follows refresh', async t => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env);
  let low = true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'a', reasoning_levels: low ? ['low', 'high'] : ['high'] },
    { id: 'b', supported_reasoning_levels: [{ effort: 'low' }] },
    { id: 'c', reasoning: false, reasoning_levels: ['low'] },
  ] }));
  const models = ['a', 'b', 'c'].map(model_id => ({ account_id: 'cloud', model_id, enabled: true }));
  await settings.selectCatalogModels({ models });
  const reopened = new AiSettings(db, env);
  assert.equal(reopened.resolveModel('cloud', 'a')?.lowEffort, true);
  assert.equal(reopened.resolveModel('cloud', 'b')?.lowEffort, true);
  assert.equal(reopened.resolveModel('cloud', 'c')?.lowEffort, undefined);
  low = false;
  await reopened.availableModels('cloud');
  assert.equal(reopened.resolveModel('cloud', 'a')?.lowEffort, undefined);
  assert.deepEqual(reopened.getModels(), models);
});

test("ordered models share account lookups and retain every configured catalog entry offline", async (t) => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env);
  const a = { account_id: "cloud", model_id: "shared", enabled: false };
  const b = { account_id: "local", model_id: "shared", enabled: true };
  const c = { account_id: "cloud", model_id: "other", enabled: true };
  const models = [a, b, c];
  let data = [{ id: "shared", name: "Shared" }, { id: "other", name: "Other" }];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  await settings.selectCatalogModels({ models });
  assert.equal(fetch.mock.callCount(), 2);
  const reopened = new AiSettings(db, env);
  assert.deepEqual(reopened.getModels(), models);
  assert.deepEqual(reopened.getDefault(), { account_id: "local", model_id: "shared" });
  assert.equal(reopened.resolveModel("cloud", "other")?.structured, true);
  await reopened.selectCatalogModels({ models: [a, c, b] });
  assert.deepEqual(reopened.getDefault(), { account_id: "cloud", model_id: "other" });
  assert.equal(fetch.mock.callCount(), 2);
  data = [];
  const catalog = await reopened.catalog();
  assert.deepEqual(catalog[1].models, [
    { id: "shared", label: "Shared", enabled: false, source: "saved" },
    { id: "other", label: "Other", enabled: false, source: "saved" },
  ]);
  const disabled = [a, { ...c, enabled: false }];
  await reopened.selectCatalogModels({ models: disabled });
  assert.equal(reopened.getDefault(), null);
  assert.deepEqual(reopened.getModels(), disabled);
  await assert.rejects(reopened.selectCatalogModels({ models: [{ ...a, enabled: true }] }), /listed in/);
  await assert.rejects(reopened.selectCatalogDefault({ account_id: "cloud", model_id: "shared" }), /listed in/);
  assert.deepEqual(reopened.getModels(), disabled);
  assert.equal(await reopened.selectCatalogDefault(null), null);
  assert.deepEqual(reopened.getModels(), []);
});

test("retained entries need no directory or enabled account, additions and reactivation do", async (t) => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const initial = new AiSettings(db, env);
  const a = { account_id: "cloud", model_id: "retired", enabled: true };
  const b = { account_id: "cloud", model_id: "offline", enabled: true };
  const healthy = { account_id: "local", model_id: "available", enabled: true };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: a.model_id }, { id: b.model_id }] }));
  await initial.selectCatalogModels({ models: [a, b] });
  fetch.mock.mockImplementation(async (url: string) => url.startsWith(localAccount.base_url)
    ? Response.json({ data: [{ id: healthy.model_id }] }) : new Response(null, { status: 503 }));
  const settings = new AiSettings(db, env);
  await settings.selectCatalogModels({ models: [b, a, healthy] });
  assert.equal(fetch.mock.callCount(), 2);
  const paused = { ...a, enabled: false };
  const models = [paused, healthy, b];
  settings.updateAccount("cloud", { enabled: false });
  await settings.selectCatalogModels({ models });
  assert.deepEqual(settings.getModels(), models);
  await assert.rejects(settings.selectCatalogModels({ models: [a, healthy, b] }), /enabled/);
  await assert.rejects(settings.selectCatalogDefault({ account_id: b.account_id, model_id: b.model_id }), /enabled/);
  await assert.rejects(settings.selectCatalogModels({ models: [...models, { ...paused, model_id: "new" }] }), /enabled/);
  assert.equal(fetch.mock.callCount(), 2);
  settings.updateAccount("cloud", { enabled: true });
  await assert.rejects(settings.selectCatalogModels({ models: [a, healthy, b] }), { code: "unavailable" });
  assert.deepEqual(settings.getModels(), models);
  await settings.selectCatalogModels({ models: [healthy, b] });
  await assert.rejects(settings.selectCatalogModels({ models }), { code: "unavailable" });
  assert.equal(fetch.mock.callCount(), 4);
  const missingAccount = new AiSettings(db, fixtureEnv([localAccount]));
  await missingAccount.selectCatalogModels({ models: [{ ...b, enabled: false }, healthy] });
  await assert.rejects(missingAccount.selectCatalogModels({ models: [b, healthy] }), /configured AI account/);
  assert.equal(fetch.mock.callCount(), 4);
});

test("an edit during catalog verification cannot silently re-enable a retained model", async (t) => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv());
  const retained = { ...cloudSelection, enabled: true };
  settings.setDefault(cloudSelection);
  const next = { account_id: "local", model_id: "remote", enabled: true };
  const disabled = [{ ...retained, enabled: false }];
  t.mock.method(globalThis, "fetch", async () => {
    await settings.selectCatalogModels({ models: disabled });
    return Response.json({ data: [{ id: next.model_id }] });
  });
  await assert.rejects(settings.selectCatalogModels({ models: [retained, next] }), /settings changed/);
  assert.deepEqual(settings.getModels(), disabled);
  assert.equal(settings.resolveModel("local", next.model_id), null);
});

test("invalid or interrupted multi-account saves leave both the catalog and order untouched", async (t) => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env);
  settings.setDefault(cloudSelection);
  const local = { account_id: "local", model_id: "first", enabled: true };
  const cloud = { account_id: "cloud", model_id: "second", enabled: false };
  const body = { models: [local, cloud] };
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    { id: "first" }, { id: "second" }, { id: "plain", structured: false },
  ] }));
  for (const invalid of [
    { models: null }, { ...body, ...cloudSelection }, { models: [null] }, { models: [cloudSelection] },
    { models: [{ ...cloud, enabled: 0 }] }, { models: [{ ...cloud, active: true }] },
    { models: [local, { ...local, enabled: false }] }, { models: [local, { ...cloud, account_id: "missing" }] },
    { models: [local, { ...cloud, model_id: "missing" }] }, { models: [local, { ...cloud, model_id: "plain" }] },
  ]) await assert.rejects(settings.selectCatalogModels(invalid), AdminInputError);
  await assert.rejects(settings.selectCatalogModels(body, undefined, () => {
    env.PBS_AI_TEST_KEY = "changed-credential";
  }), /connection changed/);
  await assert.rejects(settings.selectCatalogModels(body, undefined, () => {
    settings.updateAccount("cloud", { enabled: false });
  }), /enabled/);
  const controller = new AbortController();
  await assert.rejects(settings.selectCatalogModels(body, controller.signal, () => controller.abort()), { name: "AbortError" });
  await assert.rejects(settings.selectCatalogModels({ models: [] }, undefined, () => { throw new Error("revoked"); }), /revoked/);
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON ai_analysis_models WHEN NEW.position = 1
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  await assert.rejects(settings.selectCatalogModels(body), /write failed/);
  assert.deepEqual(settings.getModels(), [{ ...cloudSelection, enabled: true }]);
  assert.equal(settings.resolveModel("local", "first"), null);
  assert.equal(settings.resolveModel("cloud", "second"), null);
});

test("settings HTTP returns model status and wakes jobs for changes beyond the first model", async (t) => {
  const app = await startTestServer(fixtureEnv());
  t.after(() => app.close());
  const wake = t.mock.method(AiJobs.prototype, "modelSelectionChanged");
  const admin = await app.login("admin", "test-admin-password");
  const path = "/api/admin/ai/settings";
  const get = () => app.request(path, auth(admin));
  const put = (body: unknown, url = path) => app.request(url, auth(admin, jsonBody(body, { method: "PUT" })));
  const local = { account_id: "local", model_id: "small:latest", enabled: true };
  const cloud = { ...cloudSelection, enabled: true };
  const status = { cooldown_until: null, reason: null, active: false };
  assert.deepEqual(await (await get()).json(), { selection: null, models: [] });
  assert.deepEqual(await (await put(cloudSelection)).json(), {
    selection: cloudSelection, models: [{ ...cloud, ...status, active: true }],
  });
  const body = { models: [cloud, local] };
  const response = { selection: cloudSelection, models: [{ ...cloud, ...status, active: true }, { ...local, ...status }] };
  assert.deepEqual(await (await put(body)).json(), response);
  assert.deepEqual(await (await get()).json(), response);
  assert.equal(wake.mock.callCount(), 2);
  assert.equal((await put(body)).status, 200);
  assert.equal((await put({ models: [cloud, cloud] })).status, 400);
  assert.equal(wake.mock.callCount(), 2);
  assert.equal((await put({ models: [cloud, { ...local, enabled: false }] })).status, 200);
  assert.equal((await put(body)).status, 200);
  assert.equal((await put({ enabled: false }, "/api/admin/ai/accounts/cloud")).status, 200);
  assert.equal(wake.mock.callCount(), 5);
  assert.deepEqual(await (await get()).json(), { selection: cloudSelection, models: [
    { ...cloud, ...status, reason: "model_unavailable" }, { ...local, ...status, active: true },
  ] });
  assert.deepEqual(await (await put({ models: [] })).json(), { selection: null, models: [] });
  assert.equal(wake.mock.callCount(), 6);
});

test("external access requires a grant for this book and this destination", () => {
  using db = fixtureDb();
  const accounts = [localAccount, cloudAccount, { ...cloudAccount, id: "other" }];
  const settings = new AiSettings(db, fixtureEnv(accounts));
  assert.deepEqual(settings.getBookPolicy("a"), { book_id: "a", allowed_account_ids: [] });
  assert.equal(settings.checkBookAccess("a", "local"), true);
  assert.equal(settings.checkBookAccess("missing", "local"), false);
  assert.equal(settings.checkBookAccess("a", "cloud"), false);
  assert.equal(settings.checkBookAccess("a", "missing"), false);
  assert.throws(() => settings.getBookPolicy("missing"), AiSettingsNotFoundError);
  assert.throws(() => settings.setBookPolicy("missing", { allowed_account_ids: ["cloud"] }), AiSettingsNotFoundError);
  assert.throws(() => settings.setBookPolicy("a", { allowed_account_ids: ["local"] }), AdminInputError);
  assert.deepEqual(settings.setBookPolicy("a", { allowed_account_ids: ["cloud", "cloud"] }), {
    book_id: "a", allowed_account_ids: ["cloud"],
  });
  assert.throws(() => settings.setBookPolicy("a", { allowed_account_ids: ["other", "missing"] }), AdminInputError);
  assert.equal(settings.checkBookAccess("a", "cloud"), true);
  assert.equal(settings.checkBookAccess("b", "cloud"), false);
  assert.equal(settings.checkBookAccess("a", "other"), false);

  const result = settings.persistTest("cloud", "ok");
  const previousConnection = settings.resolveModel("cloud", "team/structured");
  assert.ok(previousConnection);
  const rotated = new AiSettings(db, { ...fixtureEnv(accounts), PBS_AI_TEST_KEY: "rotated-fixture" });
  assert.equal(rotated.checkBookAccess("a", "cloud"), true);
  assert.equal(rotated.resolveModel("cloud", "team/structured")?.connectionKey, previousConnection.connectionKey);
  assert.deepEqual(rotated.getAccounts()[1].last_test, result);
  const changedTarget = new AiSettings(db, fixtureEnv([localAccount, { ...cloudAccount, base_url: "https://different.example.test/v1" }]));
  assert.deepEqual(changedTarget.getBookPolicy("a"), { book_id: "a", allowed_account_ids: [] });
  assert.equal(changedTarget.checkBookAccess("a", "cloud"), false);
  assert.equal(changedTarget.getAccounts()[1].last_test, null);
  const replacementConnection = changedTarget.resolveModel("cloud", "team/structured");
  assert.ok(replacementConnection);
  assert.notEqual(replacementConnection.connectionKey, previousConnection.connectionKey);

  settings.setBookPolicy("a", { allowed_account_ids: [] });
  assert.equal(rotated.checkBookAccess("a", "cloud"), false);
  settings.setBookPolicy("a", { allowed_account_ids: ["cloud"] });
  db.exec("DELETE FROM books WHERE id = 'a'; INSERT INTO books VALUES ('a')");
  assert.equal(settings.checkBookAccess("a", "cloud"), false);
});

test("overlays preserve environment IDs, toggles, defaults and connection identity across restarts", () => {
  const directory = mkdtempSync(join(tmpdir(), "pbs-ai-overlay-"));
  const path = join(directory, "settings.sqlite");
  const replacementKey = "replacement-provider-fixture";
  const { id: accountId, base_url, local } = cloudAccount;
  const { model_id: modelId } = cloudSelection;
  try {
    const { connectionKey, probe } = (() => {
      using db = fixtureDb(path);
      const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, path));
      const connection = settings.resolveModel(accountId, modelId);
      assert.ok(connection);
      const probe = settings.persistTest(accountId, "ok", connection.connectionKey);
      settings.setDefault(cloudSelection);
      settings.setBookPolicy("a", { allowed_account_ids: [accountId] });
      assert.deepEqual(settings.saveModelConfig(accountId, modelId, { id: modelId, label: "Updated model", structured: true }), {
        id: modelId, label: "Updated model", structured: true, enabled: true,
      });
      assert.equal(settings.resolveModel(accountId, modelId)?.connectionKey, connection.connectionKey);
      assert.equal(settings.accountConfig(accountId).label, cloudAccount.label);
      assert.deepEqual(settings.saveAccountConfig(accountId, { label: "Updated account", base_url, local }), {
        id: accountId, label: "Updated account", base_url: base_url.slice(0, -1), local, credential_configured: true,
      });
      assert.equal(settings.resolveModel(accountId, modelId)?.apiKey, fixtureKey);
      assert.equal(settings.resolveModel(accountId, modelId)?.connectionKey, connection.connectionKey);
      settings.saveAccountConfig(accountId, { label: "Updated account", base_url, local, api_key: replacementKey });
      assert.equal(settings.resolveModel(accountId, modelId)?.connectionKey, connection.connectionKey);
      assert.equal(settings.resolveModel(accountId, modelId)?.apiKey, replacementKey);
      settings.createModel(accountId, { id: "team/new", label: "New", structured: false });
      settings.updateAccount(accountId, { enabled: false });
      settings.updateModel(accountId, modelId, { enabled: false });
      const rows = db.prepare("SELECT config, credential FROM provider_configs WHERE kind = 'ai'").all();
      assert.equal(rows.length, 1);
      assert.ok(rows[0].credential);
      assert.equal(JSON.stringify(rows).includes(replacementKey), false);
      assert.equal(JSON.stringify(rows).includes(fixtureKey), false);
      return { connectionKey: connection.connectionKey, probe };
    })();
    using db = new DatabaseSync(path);
    const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, path));
    const account = settings.getAccounts().find((entry) => entry.id === accountId);
    assert.ok(account);
    assert.equal(account.label, "Updated account");
    assert.equal(account.enabled, false);
    assert.deepEqual(account.last_test, probe);
    assert.deepEqual(account.models.map(({ id, enabled }) => [id, enabled]), [[modelId, false], ["plain", true], ["team/new", true]]);
    assert.deepEqual(settings.getDefault(), cloudSelection);
    assert.equal(settings.checkBookAccess("a", accountId), true);
    settings.updateAccount(accountId, { enabled: true });
    assert.equal(settings.resolveModel(accountId, modelId), null);
    settings.updateModel(accountId, modelId, { enabled: true });
    assert.equal(settings.resolveModel(accountId, modelId)?.apiKey, replacementKey);
    assert.equal(settings.resolveModel(accountId, modelId)?.connectionKey, connectionKey);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("changing the destination requires a credential decision and fences grants, probes and jobs", () => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env, new ProviderConfigStore(db, ":memory:"));
  const { id, base_url, label, local } = cloudAccount;
  const original = { base_url, label, local };
  const moved = { ...original, base_url: "https://other.example.test/v1" };
  const modelId = cloudSelection.model_id;
  const initial = settings.resolveModel(id, modelId);
  assert.ok(initial);
  settings.setBookPolicy("a", { allowed_account_ids: [id] });
  const probe = settings.persistTest(id, "ok", initial.connectionKey);
  assert.throws(() => settings.saveAccountConfig(id, moved), /api_key must be explicitly set or cleared/);
  assert.deepEqual(settings.resolveModel(id, modelId), initial);
  assert.equal(settings.checkBookAccess("a", id), true);
  assert.deepEqual(settings.getAccounts()[1].last_test, probe);

  assert.equal(settings.saveAccountConfig(id, { ...moved, api_key: "" }).credential_configured, false);
  const movedConnection = settings.resolveModel(id, modelId);
  assert.ok(movedConnection);
  assert.equal(movedConnection.baseUrl, moved.base_url);
  assert.equal(movedConnection.apiKey, undefined);
  assert.notEqual(movedConnection.connectionKey, initial.connectionKey);
  assert.equal(settings.checkBookAccess("a", id), false);
  settings.persistTest(id, "ok", initial.connectionKey);
  assert.equal(settings.getAccounts()[1].last_test, null);

  settings.saveAccountConfig(id, { ...original, api_key: fixtureKey });
  const restored = settings.resolveModel(id, modelId);
  assert.ok(restored);
  assert.equal(restored.apiKey, fixtureKey);
  assert.notEqual(restored.connectionKey, initial.connectionKey);
  assert.equal(settings.checkBookAccess("a", id), false);
  delete env.PBS_AI_TEST_KEY;
  assert.equal(settings.resolveModel(id, modelId)?.apiKey, fixtureKey);
  assert.throws(() => settings.saveAccountConfig(id, moved), /api_key must be explicitly set or cleared/);
  assert.equal(settings.saveAccountConfig(id, { ...original, api_key: null }).credential_configured, false);
  assert.equal(settings.resolveModel(id, modelId)?.apiKey, undefined);
  assert.notEqual(settings.resolveModel(id, modelId)?.connectionKey, restored.connectionKey);
});

test("admin can add accounts and models with redacted DTOs", () => {
  using db = fixtureDb();
  const store = new ProviderConfigStore(db, ":memory:");
  const settings = new AiSettings(db, fixtureEnv(), store);
  const account = { id: "created", label: "Created", local: true, base_url: "http://127.0.0.1:11434/v1" };
  assert.deepEqual(settings.createAccount({ ...account, api_key: fixtureKey }), {
    id: account.id, label: account.label, local: account.local, base_url: account.base_url, credential_configured: true,
  });
  const model = { id: "team/new:latest", label: "New", structured: true };
  assert.deepEqual(settings.createModel(account.id, model), { ...model, enabled: true });
  const reopened = new AiSettings(db, {}, store);
  assert.equal(reopened.resolveModel(account.id, model.id)?.apiKey, fixtureKey);
  assert.deepEqual(reopened.accountConfig(account.id), settings.accountConfig(account.id));
  assert.deepEqual(reopened.getAccounts()[0].models, [{ ...model, enabled: true }]);

  assert.throws(() => settings.createAccount(account), AdminInputError);
  assert.throws(() => settings.createAccount({ ...account, id: localAccount.id }), AdminInputError);
  assert.throws(() => settings.createModel(account.id, model), AdminInputError);
  assert.throws(() => settings.accountConfig("missing"), AiSettingsNotFoundError);
  assert.throws(() => settings.saveModelConfig(account.id, "missing", { label: "Other", structured: false }), AiSettingsNotFoundError);
  assert.throws(() => settings.saveAccountConfig(account.id, { ...account, id: "renamed" }), AdminInputError);
  assert.throws(() => settings.saveAccountConfig(account.id, { ...account, api_key: `${fixtureKey}\n` }), (error: Error) => {
    assert.ok(error instanceof AdminInputError);
    assert.equal(error.message.includes(fixtureKey), false);
    return true;
  });
  assert.throws(() => settings.saveAccountConfig(account.id, { ...account, base_url: "http://public.example.test/v1" }), AdminInputError);
  assert.equal(settings.resolveModel(account.id, model.id)?.apiKey, fixtureKey);
});

test("editing an ID adds an overlay model and moves only a compatible default", () => {
  using db = fixtureDb();
  const store = new ProviderConfigStore(db, ":memory:");
  const settings = new AiSettings(db, fixtureEnv(), store);
  const { account_id: accountId, model_id: previousId } = cloudSelection;
  const nextId = "group/fast";
  const next = { id: nextId, label: "Fast", structured: true };
  const original = settings.resolveModel(accountId, previousId);
  settings.setDefault(cloudSelection);
  settings.setBookPolicy("a", { allowed_account_ids: [accountId] });

  assert.throws(() => settings.saveModelConfig(accountId, previousId, { ...next, id: "plain" }), /already exists/);
  assert.throws(() => settings.saveModelConfig(accountId, previousId, { ...next, id: "https://elsewhere.test" }), /invalid AI model id/);
  assert.throws(() => settings.saveModelConfig(accountId, previousId, { ...next, structured: false }), /must support structured output/);
  assert.equal(store.get("ai", accountId), null);
  assert.equal(db.prepare("SELECT enabled FROM ai_model_settings WHERE model_id = ?").get(nextId), undefined);
  assert.deepEqual(settings.getDefault(), cloudSelection);

  assert.deepEqual(settings.saveModelConfig(accountId, previousId, next), { ...next, enabled: true });
  const reopened = new AiSettings(db, fixtureEnv(), store);
  assert.deepEqual(reopened.getDefault(), { account_id: accountId, model_id: nextId });
  assert.deepEqual(reopened.resolveModel(accountId, previousId), original);
  assert.equal(reopened.resolveModel(accountId, nextId)?.apiKey, fixtureKey);
  assert.equal(reopened.checkBookAccess("a", accountId), true);

  reopened.updateModel(accountId, previousId, { enabled: false });
  assert.deepEqual(reopened.saveModelConfig(accountId, previousId, { label: "Offline edit", structured: true }), {
    id: previousId, label: "Offline edit", structured: true, enabled: false,
  });
  assert.equal(reopened.saveModelConfig(accountId, previousId, { id: "auto/other", label: "Other", structured: false }).enabled, true);
  assert.equal(reopened.resolveModel(accountId, previousId), null);
  assert.equal(reopened.getDefault()?.model_id, nextId);
});

test("renaming a secondary legacy model preserves its position and switch and rejects a catalog collision", async (t) => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, ":memory:"));
  const first = { account_id: "cloud", model_id: "remote", enabled: true };
  const second = { ...cloudSelection, enabled: false };
  settings.setDefault(cloudSelection);
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: first.model_id }] }));
  await settings.selectCatalogModels({ models: [first, second] });
  const rename = (id: string) => settings.saveModelConfig("cloud", second.model_id, { id, label: "Updated", structured: true });
  assert.throws(() => rename(first.model_id), AdminInputError);
  assert.deepEqual(settings.getModels(), [first, second]);
  rename("renamed");
  assert.deepEqual(settings.getModels(), [first, { ...second, model_id: "renamed" }]);
});

test("a resumed job keeps its checkpoint and uses the newly selected directory model", async (t) => {
  using db = createDatabase(loadConfig({ PBS_DB_PATH: ":memory:", PBS_DEMO_MODE: "1" }));
  const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, ":memory:"));
  const next = { account_id: "local", model_id: "auto/fast" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: next.model_id }] }));
  settings.setDefault(cloudSelection);
  const [book] = listBooks(db);
  const candidate = { characters: [], dialogue: [] };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, calls: 1 };
  let jobId: string;
  let pausedAtChapter: number | undefined;
  let reusedCheckpoint = false;
  const jobs = new AiJobs(db, settings, {
    autoStart: false,
    async analyzeChapter(input) {
      input.beforeRequest();
      if (pausedAtChapter === undefined) {
        assert.equal(input.model.modelId, cloudSelection.model_id);
        input.checkpoint.save(-1, candidate, usage);
        pausedAtChapter = input.chapter.ordinal;
        jobs.action(jobId, "pause");
      } else {
        assert.equal(input.model.modelId, next.model_id);
        assert.equal(input.model.accountId, next.account_id);
        if (input.chapter.ordinal === pausedAtChapter) {
          assert.deepEqual(input.checkpoint.get(-1), candidate);
          reusedCheckpoint = true;
        }
      }
      return { ...candidate, usage };
    },
  });
  async function waitFor(status: "paused" | "ready") {
    for (let attempt = 0; attempt < 200 && jobs.get(jobId)?.status !== status; attempt++) await delay(5);
    assert.equal(jobs.get(jobId)?.status, status);
  }
  try {
    jobId = jobs.start(book.id, "admin").id;
    jobs.startScheduler();
    await waitFor("paused");
    await settings.selectCatalogDefault(next);
    jobs.modelSelectionChanged();
    jobs.action(jobId, "resume");
    await waitFor("ready");
    assert.equal(jobs.get(jobId)?.modelId, next.model_id);
    assert.equal(reusedCheckpoint, true);
  } finally {
    jobs.close();
  }
});

test("available models use saved credentials and preserve Gateway IDs with a narrow DTO", async (t) => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, ":memory:"));
  const savedKey = "saved-catalog-fixture";
  const account = { id: "saved", label: "Saved", local: true, base_url: "http://127.0.0.1:11434/v1/", api_key: savedKey };
  settings.createAccount(account);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, `${account.base_url}models`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${savedKey}`);
    return Response.json({ data: [
      { id: "auto/Claude-Sonnet", name: "  自动 · Claude  ", owned_by: "private-owner" },
      { id: "group/fast", display_name: `echoed ${savedKey}` },
      { id: "group/fast", name: "duplicate" },
      { id: "team/plain:latest", display_name: "\u202eunsafe" },
      { id: savedKey }, { id: " padded" }, { id: "bad\n" }, { id: "https://elsewhere.test" }, { id: 12 },
    ] });
  });
  assert.deepEqual(await settings.availableModels(account.id), [
    { id: "auto/Claude-Sonnet", label: "自动 · Claude" },
    { id: "group/fast", label: "group/fast" },
    { id: "team/plain:latest", label: "team/plain:latest" },
  ]);
  await assert.rejects(settings.availableModels("unknown"), AiSettingsNotFoundError);
  assert.equal(fetch.mock.callCount(), 1);
});

test("catalog errors are bounded and leave configured models editable offline", async (t) => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env, new ProviderConfigStore(db, ":memory:"));
  const { account_id: accountId, model_id: modelId } = cloudSelection;
  const privateBody = "provider-error-body-fixture";
  const replies = [
    new Response(privateBody, { status: 403 }),
    new Response("x".repeat(512 * 1024 + 1)),
    Response.json({ models: [] }),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${fixtureKey}`);
    return replies.shift()!;
  });
  for (const code of ["auth", "invalid_response", "invalid_response"]) {
    await assert.rejects(settings.availableModels(accountId), (error) =>
      error instanceof AiModelCatalogError && error.code === code && !error.message.includes(privateBody));
  }
  await assert.rejects(settings.availableModels(accountId, AbortSignal.abort()), { name: "AbortError" });
  delete env.PBS_AI_TEST_KEY;
  await assert.rejects(settings.availableModels(accountId), { code: "auth" });
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(settings.getAccounts()[1].models[0].id, modelId);
  assert.equal(settings.saveModelConfig(accountId, modelId, { label: "Saved offline", structured: true }).label, "Saved offline");
});

test("aggregated catalogs bound parallel requests and preserve deployment models for a failing account", async (t) => {
  using db = fixtureDb();
  const accounts = [localAccount, cloudAccount, ...Array.from({ length: 10 }, (_, index) => ({
    ...cloudAccount, id: `provider-${index}`, base_url: `https://provider-${index}.example.test/v1`, models: [],
  }))];
  const settings = new AiSettings(db, fixtureEnv(accounts));
  settings.updateAccount("provider-0", { enabled: false });
  let active = 0;
  let peak = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    active++;
    peak = Math.max(peak, active);
    await delay(5);
    active--;
    return url.startsWith(cloudAccount.base_url) ? new Response("private error", { status: 403 }) : Response.json({ data: [
      { id: "auto/new", name: "New" },
      { id: "plain", supports_structured_outputs: false },
    ] });
  });

  const catalog = await settings.catalog();
  assert.deepEqual(catalog.map((account) => account.account_id), accounts.map((account) => account.id));
  assert.equal(fetch.mock.callCount(), accounts.length);
  assert.ok(peak > 1 && peak <= 8);
  assert.deepEqual(catalog[1], {
    account_id: "cloud", label: cloudAccount.label, enabled: true, error: "auth",
    models: cloudAccount.models.map((model) => ({ ...model, enabled: model.structured, source: "deployment" })),
  });
  assert.equal(catalog[2].enabled, false);
  assert.ok(catalog[2].models.every((model) => !model.enabled));
  assert.deepEqual(catalog[3].models, [
    { id: "auto/new", label: "New", enabled: true },
    { id: "plain", label: "plain", enabled: false, structured: false },
  ]);
  await assert.rejects(settings.selectCatalogDefault({ account_id: "provider-1", model_id: "plain" }), /structured output/);
  await assert.rejects(settings.selectCatalogDefault({ account_id: "provider-1", model_id: "invented" }), /listed in/);
  await assert.rejects(settings.selectCatalogDefault({ account_id: "provider-0", model_id: "auto/new" }), /enabled/);
  assert.equal(fetch.mock.callCount(), accounts.length);
});

test("a verified directory model persists across restart and can be reselected offline", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pbs-ai-catalog-"));
  const path = join(directory, "settings.sqlite");
  const selection = { account_id: "new", model_id: "auto/remote" };
  const account = { id: "new", label: "New provider", local: true, base_url: "http://127.0.0.1:11434/v1" };
  let online = true;
  const fetch = t.mock.method(globalThis, "fetch", async () => online
    ? Response.json({ data: [{ id: selection.model_id, name: "Remote model" }] })
    : new Response(null, { status: 503 }));
  try {
    {
      using db = fixtureDb(path);
      const settings = new AiSettings(db, {}, new ProviderConfigStore(db, path));
      settings.createAccount(account);
      await settings.availableModels(account.id);
      assert.equal(settings.resolveModel(account.id, selection.model_id), null);
      await assert.rejects(settings.selectCatalogDefault(selection, undefined, () => { throw new Error("authorization revoked"); }),
        /authorization revoked/);
      assert.equal(settings.getDefault(), null);
      assert.equal(settings.resolveModel(account.id, selection.model_id), null);
      assert.deepEqual(await settings.selectCatalogDefault(selection), selection);
      assert.equal(settings.resolveModel(account.id, selection.model_id)?.structured, true);
      assert.deepEqual(settings.getAccounts()[0].models, []);
      assert.equal(fetch.mock.callCount(), 1);
    }
    online = false;
    using db = new DatabaseSync(path);
    const settings = new AiSettings(db, {}, new ProviderConfigStore(db, path));
    assert.deepEqual(settings.getDefault(), selection);
    assert.equal(settings.resolveModel(account.id, selection.model_id)?.structured, true);
    assert.deepEqual(await settings.selectCatalogDefault(selection), selection);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await settings.catalog(), [{
      account_id: account.id, label: account.label, enabled: true, error: "unavailable",
      models: [{ id: selection.model_id, label: "Remote model", enabled: true, source: "saved" }],
    }]);
    settings.saveAccountConfig(account.id, { ...account, base_url: "http://127.0.0.1:11435/v1" });
    assert.deepEqual(settings.getDefault(), selection);
    assert.equal(settings.resolveModel(account.id, selection.model_id), null);
    await assert.rejects(settings.selectCatalogDefault(selection), { code: "unavailable" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("live selection bypasses legacy model toggles and retains only the current retired model in the catalog", async (t) => {
  using db = fixtureDb();
  const settings = new AiSettings(db, fixtureEnv(), new ProviderConfigStore(db, ":memory:"));
  const { account_id: accountId, model_id: oldId } = cloudSelection;
  const current = { account_id: accountId, model_id: "team/current" };
  let advertised = [{ id: oldId, name: "Former choice" }, { id: current.model_id, name: "Current choice" }];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: advertised }));
  settings.setDefault(cloudSelection);
  settings.updateModel(accountId, oldId, { enabled: false });
  assert.equal(settings.resolveModel(accountId, oldId), null);
  assert.deepEqual(await settings.availableModels(accountId), [
    { id: oldId, label: "Former choice" }, { id: current.model_id, label: "Current choice" },
  ]);
  const live = (await settings.catalog()).find(({ account_id }) => account_id === accountId)!;
  assert.equal(live.models.find(({ id }) => id === oldId)?.enabled, true);
  await settings.selectCatalogDefault(cloudSelection);
  assert.equal(settings.resolveModel(accountId, oldId)?.modelId, oldId);
  assert.equal(settings.getAccounts()[1].models.find(({ id }) => id === oldId)?.enabled, false);
  settings.saveModelConfig(accountId, oldId, { id: "legacy/rename", label: "Legacy rename", structured: false });
  assert.deepEqual(settings.getDefault(), cloudSelection);
  await settings.selectCatalogDefault(current);

  advertised = [{ id: "team/live", name: "Live" }];
  const refreshed = (await settings.catalog()).find(({ account_id }) => account_id === accountId)!;
  assert.deepEqual(refreshed.models, [
    { id: "team/live", label: "Live", enabled: true },
    { id: current.model_id, label: "Current choice", enabled: false, source: "saved" },
  ]);
  const beforeReplay = fetch.mock.callCount();
  await assert.rejects(settings.selectCatalogDefault(cloudSelection), /listed in/);
  assert.deepEqual(await settings.selectCatalogDefault(current), current);
  assert.equal(fetch.mock.callCount(), beforeReplay);
  settings.updateAccount(accountId, { enabled: false });
  await assert.rejects(settings.selectCatalogDefault(current), /enabled/);
  assert.equal(settings.resolveModel(accountId, current.model_id), null);
});

test("directory verification is fenced by the account credential and request cancellation", async (t) => {
  using db = fixtureDb();
  const env = fixtureEnv();
  const settings = new AiSettings(db, env);
  const selection = { account_id: "cloud", model_id: "auto/new" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: selection.model_id }] }));
  await settings.availableModels(selection.account_id);
  env.PBS_AI_TEST_KEY = "rotated-provider-fixture";
  await assert.rejects(settings.selectCatalogDefault(selection, undefined, () => {
    env.PBS_AI_TEST_KEY = "changed-again";
  }), /connection changed/);
  assert.equal(fetch.mock.callCount(), 2);
  const controller = new AbortController();
  await assert.rejects(settings.selectCatalogDefault(selection, controller.signal, () => controller.abort()), { name: "AbortError" });
  assert.equal(settings.getDefault(), null);
  assert.equal(settings.resolveModel(selection.account_id, selection.model_id), null);
});

test("SQLite persists toggles, default selection, grants and last probe across restarts", () => {
  const directory = mkdtempSync(join(tmpdir(), "pbs-ai-settings-"));
  const path = join(directory, "settings.sqlite");
  try {
    const probe = (() => {
      using db = fixtureDb(path);
      const settings = new AiSettings(db, fixtureEnv());
      settings.setDefault(cloudSelection);
      settings.setBookPolicy("a", { allowed_account_ids: ["cloud"] });
      settings.updateAccount("cloud", { enabled: false });
      settings.updateModel("cloud", "team/structured", { enabled: false });
      settings.persistTest("cloud", "ok");
      return settings.persistTest("cloud", "failed");
    })();
    using db = new DatabaseSync(path);
    const settings = new AiSettings(db, fixtureEnv());
    const account = settings.getAccounts()[1];
    assert.equal(account.enabled, false);
    assert.equal(account.models[0].enabled, false);
    assert.deepEqual(account.last_test, probe);
    assert.equal(probe.checked_at, new Date(probe.checked_at).toISOString());
    assert.deepEqual(settings.getDefault(), cloudSelection);
    assert.equal(settings.checkBookAccess("a", "cloud"), true);
    assert.equal(settings.updateAccount("cloud", { enabled: true }).enabled, true);
    assert.equal(settings.resolveModel("cloud", "team/structured"), null);
    assert.equal(settings.updateModel("cloud", "team/structured", { enabled: true }).enabled, true);
    assert.equal(settings.resolveModel("cloud", "team/structured")?.modelId, "team/structured");
    assert.deepEqual(settings.getAccounts()[1].last_test, probe);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
