import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexWav, virtualWav, type VirtualWav, type WavDataRange } from '../src/tts/virtual-wav.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const SAMPLE_RATE = 24_000;
const HEADER_BYTES = 44;
const BLOCK_ALIGN = 2;

type FormatOverrides = Partial<{
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
}>;

function pcm(frames: number, seed = 0): Buffer {
  const bytes = Buffer.alloc(frames * BLOCK_ALIGN);
  for (let frame = 0; frame < frames; frame++) {
    bytes.writeInt16LE(((seed + frame * 7919) % 65_536) - 32_768, frame * BLOCK_ALIGN);
  }
  return bytes;
}

function chunk(id: string, body: Buffer, pad = true): Buffer {
  assert.equal(Buffer.byteLength(id), 4);
  const header = Buffer.alloc(8);
  header.write(id, 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  if (pad && body.length % 2) return Buffer.concat([header, body, Buffer.alloc(1)]);
  return Buffer.concat([header, body]);
}

function fmtBody(overrides: FormatOverrides = {}, extraBytes = 0): Buffer {
  const body = Buffer.alloc(16 + extraBytes);
  const channels = overrides.channels ?? 1;
  const sampleRate = overrides.sampleRate ?? SAMPLE_RATE;
  const blockAlign = overrides.blockAlign ?? channels * 2;
  body.writeUInt16LE(overrides.audioFormat ?? 1, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(overrides.byteRate ?? sampleRate * blockAlign, 8);
  body.writeUInt16LE(blockAlign, 12);
  body.writeUInt16LE(overrides.bitsPerSample ?? 16, 14);
  if (extraBytes >= 2) body.writeUInt16LE(extraBytes - 2, 16);
  return body;
}

function rawWav(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function makeWav(options: {
  data?: Buffer;
  prefix?: Buffer[];
  between?: Buffer[];
  suffix?: Buffer[];
  format?: FormatOverrides;
  fmtExtraBytes?: number;
} = {}): Buffer {
  const data = options.data ?? pcm(240);
  return rawWav([
    ...(options.prefix ?? []),
    chunk('fmt ', fmtBody(options.format, options.fmtExtraBytes)),
    ...(options.between ?? []),
    chunk('data', data),
    ...(options.suffix ?? []),
  ]);
}

function findChunk(bytes: Buffer, wanted: string): number {
  for (let position = 12; position + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', position, position + 4);
    const size = bytes.readUInt32LE(position + 4);
    if (id === wanted) return position;
    position += 8 + size + (size & 1);
  }
  throw new Error(`missing ${wanted} chunk`);
}

function mutate(bytes: Buffer, offset: number, write: (copy: Buffer) => void): Buffer {
  const copy = Buffer.from(bytes);
  write(copy);
  return copy;
}

function readVirtual(
  virtual: VirtualWav,
  sources: Buffer[],
  ranges: WavDataRange[],
  start = 0,
  end = virtual.byteLength,
): Buffer {
  const pieces: Buffer[] = [];
  for (const piece of virtual.slices(start, end)) {
    if (Buffer.isBuffer(piece)) {
      pieces.push(piece);
      continue;
    }
    assert.ok(piece.index >= 0 && piece.index < sources.length);
    assert.ok(piece.start >= ranges[piece.index]!.offset);
    assert.ok(piece.end <= ranges[piece.index]!.offset + ranges[piece.index]!.length);
    assert.ok(piece.start < piece.end);
    pieces.push(sources[piece.index]!.subarray(piece.start, piece.end));
  }
  return Buffer.concat(pieces);
}

function fixture() {
  const sources = [
    makeWav({ data: pcm(240, 3), prefix: [chunk('JUNK', Buffer.from([1, 2, 3]))] }),
    makeWav({ data: pcm(96, 17), fmtExtraBytes: 2, between: [chunk('LIST', Buffer.from('INFOIART', 'ascii'))] }),
    makeWav({ data: pcm(264, 31), suffix: [chunk('LIST', Buffer.from('INFOISFT', 'ascii'))] }),
  ];
  const ranges = sources.map((source) => indexWav(source));
  const expectedBody = Buffer.concat(ranges.map((range, index) => sources[index]!.subarray(range.offset, range.offset + range.length)));
  return { sources, ranges, expectedBody, virtual: virtualWav(ranges) };
}

test('indexWav finds data behind a non-44-byte header', () => {
  const data = pcm(371);
  const wav = makeWav({
    data,
    prefix: [chunk('JUNK', Buffer.from([9, 8, 7, 6, 5]))],
    between: [chunk('LIST', Buffer.from('INFOIART', 'ascii'))],
    suffix: [chunk('LIST', Buffer.from('INFO', 'ascii'))],
    fmtExtraBytes: 4,
  });
  const range = indexWav(wav);
  assert.ok(range.offset > HEADER_BYTES);
  assert.equal(range.length, data.length);
  assert.deepEqual(wav.subarray(range.offset, range.offset + range.length), data);
});

test('indexWav accepts canonical, zero-length and existing synthesized WAVs', () => {
  const data = pcm(240);
  const canonical = makeWav({ data });
  assert.deepEqual(indexWav(canonical), { offset: HEADER_BYTES, length: data.length });

  const empty = makeWav({ data: Buffer.alloc(0) });
  assert.deepEqual(indexWav(empty), { offset: HEADER_BYTES, length: 0 });

  const sine = buildSineWav({ sampleRate: SAMPLE_RATE, durationMs: 20, frequencyHz: 440 });
  const sineRange = indexWav(sine);
  assert.equal(sineRange.offset, HEADER_BYTES);
  assert.equal(sineRange.length, sine.length - HEADER_BYTES);
});

test('indexWav rejects truncated and malformed RIFF containers', () => {
  const valid = makeWav({ data: pcm(8) });

  assert.throws(() => indexWav(Buffer.alloc(0)), /truncated/);
  assert.throws(() => indexWav(Buffer.alloc(11)), /truncated/);
  assert.throws(() => indexWav(mutate(valid, 0, (wav) => wav.write('RIFX', 0, 'ascii'))), /RIFF/);
  assert.throws(() => indexWav(mutate(valid, 8, (wav) => wav.write('AVI ', 8, 'ascii'))), /WAVE/);
  assert.throws(() => indexWav(valid.subarray(0, valid.length - 1)), /RIFF size/);
  assert.throws(() => indexWav(Buffer.concat([valid, Buffer.from([0])])), /RIFF size/);
  assert.throws(() => indexWav(mutate(valid, 4, (wav) => wav.writeUInt32LE(wav.readUInt32LE(4) + 1, 4))), /RIFF size/);

  const incompleteChunkHeader = Buffer.concat([
    Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WAVE', 'ascii'), Buffer.from([1, 2, 3, 4]),
  ]);
  incompleteChunkHeader.writeUInt32LE(incompleteChunkHeader.length - 8, 4);
  assert.throws(() => indexWav(incompleteChunkHeader), /incomplete chunk header/);

  const dataChunk = findChunk(valid, 'data');
  assert.throws(
    () => indexWav(mutate(valid, dataChunk + 4, (wav) => wav.writeUInt32LE(wav.readUInt32LE(dataChunk + 4) + 2, dataChunk + 4))),
    /chunk exceeds input/,
  );

  const missingPadding = rawWav([chunk('fmt ', fmtBody()), chunk('JUNK', Buffer.from([1, 2, 3]), false)]);
  assert.throws(() => indexWav(missingPadding), /padding is missing/);
});

test('indexWav rejects incomplete chunk bodies without reading out of bounds', () => {
  const shortChunkBody = Buffer.concat([
    Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WAVE', 'ascii'),
    Buffer.from('JUNK', 'ascii'), Buffer.alloc(4), Buffer.from([1, 2]),
  ]);
  shortChunkBody.writeUInt32LE(8, 16);
  shortChunkBody.writeUInt32LE(shortChunkBody.length - 8, 4);
  assert.throws(() => indexWav(shortChunkBody), /chunk exceeds input/);

  assert.throws(() => indexWav(rawWav([chunk('data', pcm(1))])), /missing fmt/);
  assert.throws(() => indexWav(rawWav([chunk('fmt ', fmtBody())])), /missing data/);
  assert.throws(() => indexWav(rawWav([chunk('fmt ', Buffer.alloc(15)), chunk('data', pcm(1))])), /fmt chunk is shorter/);
  assert.throws(
    () => indexWav(rawWav([chunk('fmt ', fmtBody()), chunk('fmt ', fmtBody()), chunk('data', pcm(1))])),
    /duplicate fmt/,
  );
  assert.throws(
    () => indexWav(rawWav([chunk('fmt ', fmtBody()), chunk('data', pcm(1)), chunk('data', pcm(1))])),
    /duplicate data/,
  );
});

test('indexWav accepts only 24 kHz, 16-bit, mono PCM', () => {
  const badFormats: FormatOverrides[] = [
    { audioFormat: 3 },
    { audioFormat: 0xfffe },
    { channels: 2 },
    { sampleRate: 16_000 },
    { sampleRate: 48_000 },
    { byteRate: 24_000 },
    { blockAlign: 4 },
    { bitsPerSample: 8 },
    { bitsPerSample: 24 },
  ];
  for (const format of badFormats) {
    assert.throws(() => indexWav(makeWav({ format })), /unsupported WAV/);
  }
  assert.throws(() => indexWav(makeWav({ data: Buffer.alloc(3) })), /not aligned/);
});

test('virtualWav exposes timing, a compact header and byte-exact concatenation', () => {
  const { sources, ranges, expectedBody, virtual } = fixture();
  const totalData = ranges.reduce((sum, range) => sum + range.length, 0);

  assert.equal(virtual.byteLength, HEADER_BYTES + totalData);
  assert.equal(virtual.durationMs, 25);
  assert.deepEqual(virtual.startsMs, [0, 10, 14]);

  const full = readVirtual(virtual, sources, ranges);
  assert.equal(full.length, virtual.byteLength);
  assert.deepEqual(indexWav(full), { offset: HEADER_BYTES, length: totalData });
  assert.deepEqual(full.subarray(HEADER_BYTES), expectedBody);

  assert.equal(full.toString('ascii', 0, 4), 'RIFF');
  assert.equal(full.readUInt32LE(4), full.length - 8);
  assert.equal(full.toString('ascii', 8, 12), 'WAVE');
  assert.equal(full.toString('ascii', 12, 16), 'fmt ');
  assert.equal(full.readUInt16LE(20), 1);
  assert.equal(full.readUInt16LE(22), 1);
  assert.equal(full.readUInt32LE(24), SAMPLE_RATE);
  assert.equal(full.readUInt32LE(28), 48_000);
  assert.equal(full.readUInt16LE(32), BLOCK_ALIGN);
  assert.equal(full.readUInt16LE(34), 16);
  assert.equal(full.toString('ascii', 36, 40), 'data');
  assert.equal(full.readUInt32LE(40), totalData);
});

test('slices respects header/body and part boundaries with exclusive ends', () => {
  const { ranges, virtual } = fixture();
  const first = ranges[0]!;
  const second = ranges[1]!;

  assert.deepEqual([...virtual.slices(0, 0)], []);
  assert.deepEqual([...virtual.slices(virtual.byteLength, virtual.byteLength)], []);

  const headerOnly = [...virtual.slices(0, HEADER_BYTES)];
  assert.equal(headerOnly.length, 1);
  assert.ok(Buffer.isBuffer(headerOnly[0]));
  assert.equal((headerOnly[0] as Buffer).length, HEADER_BYTES);

  const middleHeader = [...virtual.slices(10, 30)];
  assert.equal(middleHeader.length, 1);
  assert.ok(Buffer.isBuffer(middleHeader[0]));
  assert.equal((middleHeader[0] as Buffer).length, 20);

  const acrossBoundary = [...virtual.slices(HEADER_BYTES - 1, HEADER_BYTES + 2)];
  assert.equal(acrossBoundary.length, 2);
  assert.ok(Buffer.isBuffer(acrossBoundary[0]));
  assert.equal((acrossBoundary[0] as Buffer).length, 1);
  assert.deepEqual(acrossBoundary[1], { index: 0, start: first.offset, end: first.offset + 2 });

  const firstPart = [...virtual.slices(HEADER_BYTES, HEADER_BYTES + first.length)];
  assert.deepEqual(firstPart, [{ index: 0, start: first.offset, end: first.offset + first.length }]);

  const exactNextPart = [...virtual.slices(HEADER_BYTES + first.length, HEADER_BYTES + first.length + 4)];
  assert.deepEqual(exactNextPart, [{ index: 1, start: second.offset, end: second.offset + 4 }]);

  const spanning = [...virtual.slices(HEADER_BYTES + first.length - 6, HEADER_BYTES + first.length + 6)];
  assert.deepEqual(spanning, [
    { index: 0, start: first.offset + first.length - 6, end: first.offset + first.length },
    { index: 1, start: second.offset, end: second.offset + 6 },
  ]);

  const lastByte = [...virtual.slices(virtual.byteLength - 1, virtual.byteLength)];
  assert.equal(lastByte.length, 1);
  assert.ok(!Buffer.isBuffer(lastByte[0]));

  const body = [...virtual.slices(HEADER_BYTES, virtual.byteLength)];
  assert.ok(body.length > 0);
  assert.ok(body.every((piece) => !Buffer.isBuffer(piece)));
});

test('slices supports byte-by-byte and deterministic random reads', () => {
  const { sources, ranges, virtual } = fixture();
  const expected = readVirtual(virtual, sources, ranges);

  for (let offset = 0; offset < expected.length; offset++) {
    assert.deepEqual(readVirtual(virtual, sources, ranges, offset, offset + 1), expected.subarray(offset, offset + 1));
  }

  let seed = 0x5eed_1234;
  const next = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed;
  };

  for (let iteration = 0; iteration < 2_000; iteration++) {
    const a = next() % (virtual.byteLength + 1);
    const b = next() % (virtual.byteLength + 1);
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    assert.deepEqual(readVirtual(virtual, sources, ranges, start, end), expected.subarray(start, end),
      `random range ${iteration}: ${start}..${end}`);
  }

  for (let iteration = 0; iteration < 1_000; iteration++) {
    const offset = next() % virtual.byteLength;
    assert.deepEqual(readVirtual(virtual, sources, ranges, offset, offset + 1), expected.subarray(offset, offset + 1),
      `random byte ${iteration}: ${offset}`);
  }
});

test('virtualWav keeps fractional milliseconds and zero-length parts', () => {
  const oneFrame = makeWav({ data: pcm(1) });
  const fortyEightBytes = makeWav({ data: pcm(24) });
  const emptyPart = indexWav(makeWav({ data: Buffer.alloc(0) }));
  const first = indexWav(oneFrame);
  const second = indexWav(fortyEightBytes);
  const virtual = virtualWav([emptyPart, first, second]);

  assert.deepEqual(virtual.startsMs, [0, 0, 1000 / SAMPLE_RATE]);
  assert.equal(virtual.durationMs, 1000 / SAMPLE_RATE + 1);
  assert.deepEqual([...virtual.slices(HEADER_BYTES, HEADER_BYTES + 1)], [
    { index: 1, start: first.offset, end: first.offset + 1 },
  ]);
  assert.deepEqual([...virtual.slices(HEADER_BYTES + first.length, HEADER_BYTES + first.length + 1)], [
    { index: 2, start: second.offset, end: second.offset + 1 },
  ]);
});

test('slices does not skip data before zero-length parts at the same boundary', () => {
  const parts = [
    { offset: 100, length: 6 },
    { offset: 200, length: 0 },
    { offset: 300, length: 0 },
    { offset: 400, length: 4 },
    { offset: 500, length: 0 },
    { offset: 600, length: 2 },
  ];
  const virtual = virtualWav(parts);
  assert.deepEqual(virtual.startsMs, [0, 0.125, 0.125, 0.125, 10 / 48, 10 / 48]);
  assert.deepEqual([...virtual.slices(HEADER_BYTES, HEADER_BYTES + 4)], [
    { index: 0, start: 100, end: 104 },
  ]);
  assert.deepEqual([...virtual.slices(HEADER_BYTES, HEADER_BYTES + 10)], [
    { index: 0, start: 100, end: 106 },
    { index: 3, start: 400, end: 404 },
  ]);
  assert.deepEqual([...virtual.slices(HEADER_BYTES + 10, HEADER_BYTES + 12)], [
    { index: 5, start: 600, end: 602 },
  ]);
});

test('virtualWav handles an empty part list as a valid silent WAV', () => {
  const virtual = virtualWav([]);
  assert.equal(virtual.byteLength, HEADER_BYTES);
  assert.equal(virtual.durationMs, 0);
  assert.deepEqual(virtual.startsMs, []);

  const pieces = [...virtual.slices(0, virtual.byteLength)];
  assert.equal(pieces.length, 1);
  assert.ok(Buffer.isBuffer(pieces[0]));
  const wav = pieces[0] as Buffer;
  assert.deepEqual(indexWav(wav), { offset: HEADER_BYTES, length: 0 });
  assert.equal(wav.readUInt32LE(40), 0);
  assert.deepEqual([...virtual.slices(0, 0)], []);
});

test('virtualWav copies part metadata and rejects invalid ranges', () => {
  const part = { offset: 100, length: 4 };
  const virtual = virtualWav([part]);
  part.offset = 0;
  part.length = 0;
  assert.deepEqual([...virtual.slices(HEADER_BYTES, HEADER_BYTES + 4)], [{ index: 0, start: 100, end: 104 }]);

  assert.throws(() => virtualWav(null as unknown as WavDataRange[]), /must be an array/);
  assert.throws(() => virtualWav([null as unknown as WavDataRange]), /expected an object/);
  for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => virtualWav([{ offset, length: 2 }]), /offset/, `offset ${String(offset)}`);
  }
  for (const length of [-2, 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => virtualWav([{ offset: 0, length }]), /length|aligned/, `length ${String(length)}`);
  }
  assert.throws(() => virtualWav([{ offset: Number.MAX_SAFE_INTEGER - 1, length: 4 }]), /safe integers/);
  assert.throws(() => virtualWav([{ offset: 0, length: 0xff_ff_ff_dc }]), /RIFF uint32/);

  for (const [start, end] of [
    [-1, 0], [0, virtual.byteLength + 1], [2, 1], [0.5, 2], [Number.NaN, 2],
    [0, Number.POSITIVE_INFINITY], [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1],
  ] as const) {
    assert.throws(() => virtual.slices(start, end), RangeError, `slice ${String(start)}..${String(end)}`);
  }
});
