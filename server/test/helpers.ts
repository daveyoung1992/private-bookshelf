import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.ts";

export type TestApp = Awaited<ReturnType<typeof startTestServer>>;

export async function startTestServer(env: NodeJS.ProcessEnv = {}) {
  const app = createApp({
    PBS_DB_PATH: ":memory:",
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'test-mock', label: 'Test Mock', provider: 'mock', local: true,
      allow_storage: true, voices: [
        { id: 'test-voice', label: 'Test Voice', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'test-voice' },
        { id: 'zh-female-1', label: 'Test Female', language: 'zh-CN', gender: 'female', provider_voice_id: 'zh-female-1' },
        { id: 'zh-male-1', label: 'Test Male', language: 'zh-CN', gender: 'male', provider_voice_id: 'zh-male-1' },
        { id: 'zh-neutral-1', label: 'Test Neutral', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'zh-neutral-1' },
      ] }]),
    PBS_ADMIN_PASSWORD: "test-admin-password",
    PBS_SOURCE_URL: "https://example.org/source",
    ...env,
  });
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  return {
    ...app,
    base,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => app.server.close((error) => error ? reject(error) : resolve()));
      app.db.close();
    },
    async request(path: string, init: RequestInit = {}): Promise<Response> {
      return fetch(`${base}${path}`, init);
    },
    async login(username: string, password: string): Promise<string> {
      const response = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      if (!response.ok) throw new Error(`login failed for ${username}: ${response.status}`);
      return ((await response.json()) as { access_token: string }).access_token;
    },
  };
}

export function auth(token: string, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

export function jsonBody(value: unknown, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  return { ...init, method: init.method ?? "POST", headers, body: JSON.stringify(value) };
}
