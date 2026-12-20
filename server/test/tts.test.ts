import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSsml, rateToSsml } from "../src/tts/ssml.ts";
import { buildSineWav } from "../src/tts/wav.ts";
import { contentTypeFor, FORMAT_CONTENT_TYPE } from "../src/tts/formats.ts";
import { publicVoice, publicVoices } from "../src/tts/catalog.ts";
import { DEFAULT_FORMAT, MockTtsProvider } from "../src/tts/provider.ts";
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { RulesAnalyzer } from "../src/analysis/analyzer.ts";
import type { ProviderVoice } from "../src/types.ts";

test("SSML escapes XML metacharacters and includes prosody", () => {
  const ssml = buildSsml(`<a&b "q">`, { voiceName: "zh-CN-Test", rate: "+20%", pitch: "0%" });
  assert.ok(ssml.includes("&lt;a&amp;b &quot;q&quot;&gt;"));
  assert.ok(ssml.includes('<voice name="zh-CN-Test">'));
  assert.ok(ssml.includes("<prosody"));
  assert.ok(!ssml.includes("<a&b"));
  assert.equal(rateToSsml(1), "default");
  assert.equal(rateToSsml(1.25), "+25%");
  assert.equal(rateToSsml(0.5), "-50%");
  assert.equal(rateToSsml(99), "+100%", "rate is bounded");
});

test("mock WAV is a structurally valid RIFF file", () => {
  const wav = buildSineWav({ sampleRate: 24000, durationMs: 100, frequencyHz: 440 });
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt16LE(22), 1, "mono");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(34), 16, "16-bit PCM");
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
});

test("format mapping and mock provider agree on content type", async () => {
  assert.equal(contentTypeFor("riff-24khz-16bit-mono-pcm"), "audio/x-wav");
  assert.equal(contentTypeFor("audio-24khz-96kbitrate-mono-mp3"), "audio/mpeg");
  assert.equal(contentTypeFor("nope"), null);
  assert.ok(FORMAT_CONTENT_TYPE.size > 10);
  const voice: ProviderVoice = {
    id: "v", label: "v", language: "zh-CN", gender: "female", provider: "mock",
    formats: ["audio/x-wav"], enabled: true, providerVoiceId: "mock-1",
  };
  const result = await new MockTtsProvider().synthesize({
    text: "测试", voice, rate: 1, format: "riff-24khz-16bit-mono-pcm",
  });
  assert.equal(result.contentType, "audio/x-wav");
  assert.equal(result.audio.toString("ascii", 0, 4), "RIFF");
  await assert.rejects(
    () => new MockTtsProvider().synthesize({ text: "测试", voice, rate: 1, format: "audio-24khz-96kbitrate-mono-mp3" }),
    /requires a real provider/,
  );
});

test('Qwen uses the private synthesis interface and exposes only compatible voices', async () => {
  const credential = randomUUID();
  const wav = buildSineWav({ sampleRate: 24000, durationMs: 100, frequencyHz: 440 });
  const requests: unknown[] = [];
  const inference = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
  });
  inference.listen(0, '127.0.0.1');
  await once(inference, 'listening');
  const address = inference.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const app = await startTestServer({
      PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'qwen', label: 'Qwen', provider: 'qwen', local: true, base_url: `http://127.0.0.1:${address.port}/qwen`, api_key_env: 'TTS_FIXTURE_KEY', voices: [{ id: 'qwen-voice', label: 'Qwen', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'qwen' }] }]),
      TTS_FIXTURE_KEY: credential,
    });
    try {
      const token = await app.login('admin', 'test-admin-password');
      const catalog = await (await app.request('/api/voices', auth(token))).json();
      assert.deepEqual(catalog.voices.map(({ provider }: { provider: string }) => provider), ['qwen']);
      const response = await app.request('/api/tts/speak', auth(token, jsonBody({
        text: '这是一段中文。', voice_id: 'qwen-voice', format: DEFAULT_FORMAT,
      })));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-tts-provider'), 'qwen');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav);
      assert.equal(requests.length, 1);
      assert.equal((requests[0] as { url: string }).url, '/qwen/api/synthesis');
      assert.equal((requests[0] as { auth: string }).auth, `Bearer ${credential}`);
      assert.deepEqual((requests[0] as { body: unknown }).body, { text: '这是一段中文。', speaker: 'qwen', language: 'Chinese' });
    } finally { await app.close(); }
  } finally { await new Promise<void>((resolve) => inference.close(() => resolve())); }
});

test("public voice catalog drops all provider internals", () => {
  const voice: ProviderVoice = {
    id: "public-id", label: "女声", language: "zh-CN", gender: "female",
    provider: "azure", formats: ["audio/mpeg"], enabled: true,
    providerVoiceId: "internal-neural-name",
  };
  assert.deepEqual(Object.keys(publicVoice(voice)), ["id", "label", "language", "gender", "provider", "formats", "enabled"]);
  assert.ok(!JSON.stringify(publicVoice(voice)).includes("internal-neural-name"));
  const disabled = { ...voice, id: "off", enabled: false };
  assert.deepEqual(publicVoices([voice, disabled]), [publicVoice(voice)]);
  assert.deepEqual(publicVoices([voice], { gender: "male" }), []);
  assert.deepEqual(publicVoices([voice], { lang: "zh", gender: "female", provider: "azure" }).length, 1);
});

test("RulesAnalyzer produces server-side characters/segments with stable hashes", async () => {
  const analyzer = new RulesAnalyzer("rules-0");
  const output = await analyzer.analyze({
    bookId: "b", contentHash: "h",
    chapters: [{ id: "c1", text: "旁白一句。\n她说：你好。\n旁白一句。" }],
  });
  assert.equal(output.characters[0].characterId, "narrator");
  assert.equal(output.segments.length, 3);
  assert.equal(output.segments[1].isDialogue, true);
  assert.equal(output.segments[0].textHash, output.segments[2].textHash);
  assert.equal(analyzer.version, "rules-0", "version participates in the cache key");
});
