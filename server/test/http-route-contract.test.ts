import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ROUTES } from "./route-manifest.ts";

// 路由清單對賬：防「加了端點沒寫契約」與「契約寫了但代碼沒有」。
// 倉庫無路由註冊表（http.ts if 鏈 + 子路由函數），故用靜態提取對賬：
// 1. 源碼中出現的 /api/ 路徑字面量，必須被清單某條模板覆蓋（前綴匹配）；
// 2. 清單每條模板的靜態段必須在路由源碼中出現（防清單寫了不存在的端點）；
// 3. contract/endpoints.md 存在時，其表格與清單必須完全一致。
// 已知限制：parts 切分的子路由段（如 admin ai/tts 的 section 名）靠第 2 條
// 的靜態段出現檢查兜底，無法靜態證明 method 組合；method 由盤點人工核實。

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const ROUTE_SOURCES = [
  "server/src/http.ts",
  "server/src/admin-tasks.ts",
  "server/src/admin-book-tasks.ts",
  "server/src/tts/admin-reading-plan.ts",
  "server/src/tts/playback-sessions.ts",
];

function readSources(): string {
  return ROUTE_SOURCES.map((file) => readFileSync(join(repoRoot, file), "utf8")).join("\n");
}

// 模板 /api/books/{bookId}/chapters -> 正則，參數段匹配單段
function templatePattern(path: string): RegExp {
  const escaped = path
    .split("/")
    .map((segment) => (segment.startsWith("{") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${escaped}$`);
}

test("route manifest has no duplicates", () => {
  const seen = new Set<string>();
  for (const route of ROUTES) {
    const key = `${route.method} ${route.path}`;
    assert.ok(!seen.has(key), `duplicate route in manifest: ${key}`);
    seen.add(key);
  }
  assert.ok(ROUTES.length >= 150, `manifest suspiciously small: ${ROUTES.length}`);
});

test("every /api/ literal in route sources is covered by the manifest", () => {
  const source = readSources();
  const literals = new Set<string>();
  for (const match of source.matchAll(/['"`](\/api\/[A-Za-z0-9\-_/:.]+)['"`]/g)) {
    literals.add(match[1]!.replace(/\/$/, ""));
  }
  // 正則路由字面量形如 /api/admin/imports(?:/...，提取其靜態前綴
  for (const match of source.matchAll(/\\\/(api(?:\\\/[A-Za-z0-9\-_:.]+)+)/g)) {
    literals.add("/" + match[1]!.replace(/\\\//g, "/"));
  }
  const patterns = ROUTES.map((route) => templatePattern(route.path));
  const uncovered: string[] = [];
  for (const literal of literals) {
    if (literal === "/api/capabilities" || patterns.some((pattern) => pattern.test(literal))) continue;
    // 前綴字面量（如 /api/admin/tts/ 切片前綴）：清單有以它開頭的模板即覆蓋
    const prefix = literal.endsWith("/") ? literal : `${literal}/`;
    if (ROUTES.some((route) => route.path.startsWith(prefix))) continue;
    uncovered.push(literal);
  }
  assert.deepEqual(uncovered.sort(), [], `route literals not in manifest: ${uncovered.join(", ")}`);
});

test("every manifest template's static segments appear in route sources", () => {
  const source = readSources();
  const missing: string[] = [];
  for (const route of ROUTES) {
    const segments = route.path.split("/").filter((s) => s && !s.startsWith("{") && s !== "api");
    // 最後一個靜態段最能代表端點；parts 分派時段名以字串字面量出現
    const tail = segments[segments.length - 1]!;
    if (!source.includes(tail)) missing.push(`${route.method} ${route.path} (segment ${tail})`);
  }
  assert.deepEqual(missing, [], `manifest routes not found in sources: ${missing.join(", ")}`);
});

test("contract/endpoints.md matches the manifest when present", (t) => {
  const docPath = join(repoRoot, "contract", "endpoints.md");
  if (!existsSync(docPath)) {
    t.skip("contract/endpoints.md not present yet");
    return;
  }
  const doc = readFileSync(docPath, "utf8");
  const documented = new Set<string>();
  for (const match of doc.matchAll(/^\| (GET|POST|PUT|DELETE|HEAD) \| `(\/api\/[^`]+)` \|/gm)) {
    documented.add(`${match[1]} ${match[2]}`);
  }
  const manifest = new Set(ROUTES.map((route) => `${route.method} ${route.path}`));
  assert.deepEqual([...documented].sort(), [...manifest].sort(),
    "contract/endpoints.md and server/test/route-manifest.ts drifted");
});
