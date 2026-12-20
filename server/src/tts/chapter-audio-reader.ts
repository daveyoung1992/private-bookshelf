import { once } from 'node:events';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import type { VirtualWav } from './virtual-wav.ts';

const MAX_CHUNK_BYTES = 64 * 1024;

type AudioRange =
  | { status: 200 | 206; start: number; end: number }
  | { status: 400 | 416 };

export function selectRange(header: string | undefined, length: number): AudioRange {
  if (header === undefined) return { status: 200, start: 0, end: length };

  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return { status: 400 };
  const [, first, last] = match;
  const start = Number(first);
  const end = Number(last);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { status: 400 };

  if (!first) {
    if (end === 0) return { status: 416 };
    return { status: 206, start: Math.max(0, length - end), end: length };
  }
  if (last && end < start) return { status: 400 };
  if (start >= length) return { status: 416 };
  return { status: 206, start, end: last ? Math.min(end, length - 1) + 1 : length };
}

async function readUntilCancelled(pending: Promise<Buffer>, signal: AbortSignal): Promise<Buffer> {
  // The read callback owns its I/O. Stop waiting on disconnect and still observe a late rejection.
  const { promise, reject } = Promise.withResolvers<never>();
  const cancel = () => reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    return await Promise.race([pending, promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function serveChapterAudio(
  req: IncomingMessage,
  res: ServerResponse,
  wav: VirtualWav,
  read: (index: number, start: number, end: number) => Promise<Buffer>,
  authorize: () => void,
): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  const onTimeout = () => {
    cancel();
    res.destroy();
  };
  const checkAuthorization = () => {
    if (res.destroyed) cancel();
    signal.throwIfAborted();
    authorize();
  };
  res.once('close', cancel);
  res.once('timeout', onTimeout);

  try {
    checkAuthorization();
    const isHead = req.method === 'HEAD';
    const range = isHead || req.method === 'GET'
      ? selectRange(isHead ? undefined : req.headers.range, wav.byteLength)
      : { status: 405 as const };
    const headers: OutgoingHttpHeaders = {
      'Content-Type': 'audio/wav',
      'Accept-Ranges': 'bytes',
      'Content-Length': 'start' in range ? range.end - range.start : 0,
      'Cache-Control': 'private, no-store, no-transform',
    };
    if (range.status === 206) headers['Content-Range'] = `bytes ${range.start}-${range.end - 1}/${wav.byteLength}`;
    if (range.status === 416) headers['Content-Range'] = `bytes */${wav.byteLength}`;
    if (range.status === 405) headers.Allow = 'GET, HEAD';

    if (isHead || !('start' in range)) {
      res.writeHead(range.status, headers);
    } else {
      for (const slice of wav.slices(range.start, range.end)) {
        const isHeader = Buffer.isBuffer(slice);
        const sliceEnd = isHeader ? slice.length : slice.end;
        for (let start = isHeader ? 0 : slice.start; start < sliceEnd;) {
          const end = start + Math.min(MAX_CHUNK_BYTES, sliceEnd - start);
          checkAuthorization();
          const chunk = isHeader ? slice.subarray(start, end)
            : await readUntilCancelled(read(slice.index, start, end), signal);
          if (!isHeader) checkAuthorization();
          if (!Buffer.isBuffer(chunk) || chunk.length !== end - start) {
            throw new Error('invalid chapter audio read length');
          }
          if (!res.headersSent) res.writeHead(range.status, headers);
          if (!res.write(chunk)) {
            await once(res, 'drain', { signal });
            checkAuthorization();
          }
          start = end;
        }
      }
    }
    res.end();
    await finished(res, { cleanup: true });
  } catch (error) {
    if (signal.aborted || res.destroyed) return;
    if (!res.headersSent) throw error;
    res.destroy();
  } finally {
    res.off('close', cancel);
    res.off('timeout', onTimeout);
  }
}
