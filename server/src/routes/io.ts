import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SynthesisResult } from '../tts/provider.ts';
import { responseBody } from '../http-response.ts';
import type { Ctx } from './context.ts';

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(responseBody(status, value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

export function binary(res: ServerResponse, status: number, contentType: string, data: Buffer): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

export async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > limit) throw new HttpError(413, "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

export async function readBody(req: IncomingMessage): Promise<unknown> {
  const limit = req.url?.split('?')[0]?.endsWith('/playback-quality/batches') ? 16 : 64;
  const bytes = await readBytes(req, limit * 1024);
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

export function objectBody(ctx: Ctx): Record<string, unknown> {
  if (typeof ctx.body !== "object" || ctx.body === null || Array.isArray(ctx.body)) {
    throw new HttpError(400, "body must be a JSON object");
  }
  return ctx.body as Record<string, unknown>;
}

export function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'invalid URL encoding');
  }
}

export const PREVIEW_VOICE_LABEL_HEADER = 'X-PBS-Preview-Voice-Label';

export function replyAudio(res: ServerResponse, result: SynthesisResult, previewVoiceLabel?: string) {
  if (previewVoiceLabel) {
    const label = previewVoiceLabel.length > 256 ? `${previewVoiceLabel.slice(0, 255)}…` : previewVoiceLabel;
    res.setHeader(PREVIEW_VOICE_LABEL_HEADER, encodeURIComponent(label.toWellFormed()));
  }
  res.setHeader('X-TTS-Provider', result.provider);
  binary(res, 200, result.contentType, result.audio);
}

export function responseSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}
