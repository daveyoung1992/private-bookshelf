/**
 * Zero-copy virtual PCM WAV core.
 *
 * The project stores TTS output as RIFF/WAVE files containing 24 kHz, mono,
 * signed 16-bit little-endian PCM. This module validates those files and lets
 * callers expose several data chunks behind one virtual WAV header without
 * concatenating (or even reading) the audio bytes.
 *
 * `indexWav` returns an absolute byte range in the source WAV. `virtualWav`
 * accepts such ranges and describes how to read the virtual file:
 * - synthesized header bytes are returned as small Buffer slices;
 * - audio bytes are returned as { index, start, end } descriptors, where
 *   `index` identifies the source range and `start`/`end` are absolute byte
 *   offsets in that original WAV file.
 */

const SAMPLE_RATE = 24_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BLOCK_ALIGN = (CHANNELS * BITS_PER_SAMPLE) / 8;
const BYTE_RATE = SAMPLE_RATE * BLOCK_ALIGN;
const HEADER_BYTES = 44;
const BYTES_PER_MS = BYTE_RATE / 1000;

// The RIFF chunk size is a uint32 and covers everything after the first 8
// bytes. With a 44-byte header the largest representable even data length is
// 0xffffffff - 36 rounded down to a 16-bit sample boundary.
const MAX_DATA_BYTES = 0xff_ff_ff_da;

export type WavDataRange = {
  offset: number;
  length: number;
  /** Synthetic silence belongs to the plan. Source offsets and lengths stay physical. */
  pause_after_ms?: number;
};

export type WavSlice = {
  index: number;
  start: number;
  end: number;
};

export type VirtualWav = {
  byteLength: number;
  durationMs: number;
  startsMs: number[];
  slices(start: number, end: number): Iterable<Buffer | WavSlice>;
};

function assertInteger(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(`invalid virtual WAV ${name}: ${String(value)}`);
  }
}

/**
 * Validate the RIFF/WAVE container and return the absolute byte range of its
 * first data chunk. Non-44-byte headers (JUNK/LIST/fmt extensions, etc.) are
 * handled by walking the RIFF chunk list. The whole declared RIFF chunk must
 * be present; trailing bytes outside it are rejected as a size mismatch.
 */
export function indexWav(bytes: Buffer): WavDataRange {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('WAV input must be a Buffer');
  if (bytes.length < 12) throw new RangeError('truncated WAV: missing RIFF/WAVE header');
  if (bytes.toString('latin1', 0, 4) !== 'RIFF') throw new Error('invalid WAV: expected RIFF signature');
  if (bytes.toString('latin1', 8, 12) !== 'WAVE') throw new Error('invalid WAV: expected WAVE form');

  const riffSize = bytes.readUInt32LE(4);
  if (riffSize !== bytes.length - 8) {
    throw new RangeError('invalid WAV: RIFF size does not match input length');
  }

  let fmt: {
    audioFormat: number;
    channels: number;
    sampleRate: number;
    byteRate: number;
    blockAlign: number;
    bitsPerSample: number;
  } | undefined;
  let data: WavDataRange | undefined;

  for (let position = 12; position < bytes.length;) {
    if (bytes.length - position < 8) {
      throw new RangeError('truncated WAV: incomplete chunk header');
    }
    const id = bytes.toString('latin1', position, position + 4);
    const size = bytes.readUInt32LE(position + 4);
    const body = position + 8;
    const end = body + size;
    if (end > bytes.length) {
      throw new RangeError(`truncated WAV: ${id} chunk exceeds input`);
    }
    const next = end + (size & 1);
    if (next > bytes.length) {
      throw new RangeError(`truncated WAV: ${id} chunk padding is missing`);
    }

    if (id === 'fmt ') {
      if (fmt) throw new Error('invalid WAV: duplicate fmt chunk');
      if (size < 16) throw new RangeError('truncated WAV: fmt chunk is shorter than 16 bytes');
      fmt = {
        audioFormat: bytes.readUInt16LE(body),
        channels: bytes.readUInt16LE(body + 2),
        sampleRate: bytes.readUInt32LE(body + 4),
        byteRate: bytes.readUInt32LE(body + 8),
        blockAlign: bytes.readUInt16LE(body + 12),
        bitsPerSample: bytes.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (data) throw new Error('invalid WAV: duplicate data chunk');
      if (size % BLOCK_ALIGN !== 0) {
        throw new Error('unsupported WAV: data length is not aligned to 16-bit mono samples');
      }
      data = { offset: body, length: size };
    }

    position = next;
  }

  if (!fmt) throw new Error('invalid WAV: missing fmt chunk');
  if (fmt.audioFormat !== 1 || fmt.channels !== CHANNELS || fmt.sampleRate !== SAMPLE_RATE ||
      fmt.byteRate !== BYTE_RATE || fmt.blockAlign !== BLOCK_ALIGN ||
      fmt.bitsPerSample !== BITS_PER_SAMPLE) {
    throw new Error('unsupported WAV: expected 24000 Hz, 16-bit, mono PCM');
  }
  if (!data) throw new Error('invalid WAV: missing data chunk');
  return data;
}

function buildHeader(dataLength: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTE_RATE, 28);
  header.writeUInt16LE(BLOCK_ALIGN, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLength, 40);
  return header;
}

/** Preview the exact playback padding without touching the provider response or inventory. */
export function withPlaybackPause(audio: Buffer, pauseAfterMs?: number): Buffer {
  if (!pauseAfterMs) return audio;
  const wav = virtualWav([{ ...indexWav(audio), pause_after_ms: pauseAfterMs }]);
  return Buffer.concat(Array.from(wav.slices(0, wav.byteLength), slice =>
    Buffer.isBuffer(slice) ? slice : audio.subarray(slice.start, slice.end)));
}

/**
 * Build a virtual WAV from source data ranges. Audio bytes are never copied;
 * `slices` emits descriptors that can be served with ranged reads against the
 * original files. Byte ranges and part indices are zero-based, and `end` is
 * exclusive for both `slices` and each descriptor.
 */
export function virtualWav(parts: WavDataRange[]): VirtualWav {
  if (!Array.isArray(parts)) throw new TypeError('WAV parts must be an array');

  const ranges: WavDataRange[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let dataLength = 0;

  for (let index = 0; index < parts.length; index++) {
    const part: unknown = parts[index];
    if (!part || typeof part !== 'object') {
      throw new TypeError(`invalid WAV part ${index}: expected an object`);
    }
    const { offset, length, pause_after_ms = 0 } = part as WavDataRange;
    assertInteger(pause_after_ms, 'pause', 600);
    if (pause_after_ms !== 0 && pause_after_ms !== 200 && pause_after_ms !== 600) {
      throw new RangeError(`invalid virtual WAV pause: ${pause_after_ms}`);
    }
    const padding = pause_after_ms * BYTES_PER_MS;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError(`invalid WAV part ${index}: offset ${String(offset)}`);
    }
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      throw new RangeError(`invalid WAV part ${index}: length ${String(length)}`);
    }
    if (!Number.isSafeInteger(offset + length)) {
      throw new RangeError(`invalid WAV part ${index}: byte range exceeds safe integers`);
    }
    if (length % BLOCK_ALIGN !== 0) {
      throw new RangeError(`invalid WAV part ${index}: length is not 16-bit mono aligned`);
    }
    if (dataLength + length + padding > MAX_DATA_BYTES) {
      throw new RangeError('virtual WAV exceeds the RIFF uint32 size limit');
    }
    ranges.push({ offset, length });
    starts.push(dataLength);
    dataLength += length + padding;
    ends.push(dataLength);
  }

  const header = buildHeader(dataLength);
  const byteLength = HEADER_BYTES + dataLength;
  const startsMs = starts.map((start) => start / BYTES_PER_MS);

  function sliceRange(start: number, end: number): Iterable<Buffer | WavSlice> {
    assertInteger(start, 'slice start', byteLength);
    assertInteger(end, 'slice end', byteLength);
    if (end < start) throw new RangeError(`invalid virtual WAV slice: ${start} > ${end}`);

    return (function* walk(): Generator<Buffer | WavSlice> {
      if (start === end) return;

      const headerEnd = Math.min(end, HEADER_BYTES);
      if (start < headerEnd) {
        yield Buffer.from(header.subarray(start, headerEnd));
      }
      if (end <= HEADER_BYTES) return;

      const bodyStart = Math.max(start, HEADER_BYTES) - HEADER_BYTES;
      const bodyEnd = end - HEADER_BYTES;

      // Find the first part ending after bodyStart. Searching ends rather
      // than starts handles zero-length parts sharing a boundary: a preceding
      // non-empty part must not be skipped just because of a later empty one.
      let low = 0;
      let high = ends.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (ends[middle]! <= bodyStart) low = middle + 1;
        else high = middle;
      }
      let index = low;

      while (index < ranges.length) {
        const partStart = starts[index]!;
        if (partStart >= bodyEnd) break;
        const part = ranges[index]!;
        const partEnd = partStart + part.length;
        const from = Math.max(bodyStart, partStart);
        const to = Math.min(bodyEnd, partEnd);
        if (to > from) {
          yield {
            index,
            start: part.offset + (from - partStart),
            end: part.offset + (to - partStart),
          };
        }
        const silence = Math.min(bodyEnd, ends[index]!) - Math.max(bodyStart, partEnd);
        if (silence > 0) yield Buffer.alloc(silence);
        index++;
      }
    })();
  }

  return {
    byteLength,
    durationMs: dataLength / BYTES_PER_MS,
    startsMs,
    slices: sliceRange,
  };
}
