import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { startTestServer, type TestApp } from "./helpers.ts";

test("config accepts only exact http(s) origins", () => {
  const config = loadConfig({ PBS_CORS_ORIGINS: "http://127.0.0.1:3001,https://books.example.org" });
  assert.deepEqual(config.corsOrigins, ["http://127.0.0.1:3001", "https://books.example.org"]);
  assert.deepEqual(loadConfig({ PBS_CORS_ORIGINS: "" }).corsOrigins, []);
  for (const bad of ["*", "http://example.org/path", "https://u:p@example.org", "ftp://example.org"]) {
    assert.throws(() => loadConfig({ PBS_CORS_ORIGINS: bad }), /PBS_CORS_ORIGINS/);
  }
});

test("CORS headers are emitted only for an allowlisted origin", async () => {
  const app = await startTestServer({ PBS_CORS_ORIGINS: "http://127.0.0.1:3001" });
  try {
    const allowed = await app.request("/api/capabilities", {
      headers: { origin: "http://127.0.0.1:3001" },
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://127.0.0.1:3001");
    assert.equal(allowed.headers.get("access-control-allow-headers"), "Authorization, Content-Type");
    assert.equal(allowed.headers.get("access-control-allow-credentials"), null,
      "cookies/credentials must not be allowed");

    const denied = await app.request("/api/capabilities", {
      headers: { origin: "https://evil.example.org" },
    });
    assert.equal(denied.headers.get("access-control-allow-origin"), null);

    const preflight = await app.request("/api/tts/speak", {
      method: "OPTIONS",
      headers: {
        origin: "http://127.0.0.1:3001",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, PUT, DELETE, OPTIONS");
  } finally {
    await app.close();
  }
});

test("unauthenticated requests remain blocked even with an allowed origin", async () => {
  const app = await startTestServer({ PBS_CORS_ORIGINS: "http://127.0.0.1:3001" });
  try {
    const res = await app.request("/api/books", { headers: { origin: "http://127.0.0.1:3001" } });
    assert.equal(res.status, 401);
  } finally {
    await app.close();
  }
});
