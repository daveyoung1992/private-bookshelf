import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { EpubZipError, readEpubZip, writeEpubZip } from '../src/epub-zip.ts';

const MIME = Buffer.from('application/epub+zip');
const CONTAINER = 'META-INF/container.xml';
const XML = Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>');
const MIB = 1024 ** 2;

type FixtureEntry = {
  name: string | Buffer;
  data?: Buffer;
  payload?: Buffer;
  method?: number;
  flags?: number;
  expanded?: number;
  crc?: number;
  descriptor?: 'signed' | 'unsigned' | 'zip64';
  localExtra?: Buffer;
  centralExtra?: Buffer;
};

const markers: FixtureEntry[] = [{ name: 'mimetype', data: MIME }, { name: CONTAINER, data: XML }];

function fixture(entries: FixtureEntry[], archiveComment = Buffer.alloc(0), reverseDirectory = false): Buffer {
  const records: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? Buffer.from(entry.name) : entry.name;
    const data = entry.data ?? Buffer.alloc(0);
    const method = entry.method ?? 0;
    const payload = entry.payload ?? (method === 8 ? deflateRawSync(data) : data);
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 8 : 0);
    const checksum = entry.crc ?? crc32(data);
    const expanded = entry.expanded ?? data.length;
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const centralExtra = entry.centralExtra ?? Buffer.alloc(0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!entry.descriptor) {
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(payload.length, 18);
      local.writeUInt32LE(expanded, 22);
    }
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const parts = [local, name, localExtra, payload];
    if (entry.descriptor) {
      const fieldOffset = entry.descriptor === 'unsigned' ? 0 : 4;
      const fieldSize = entry.descriptor === 'zip64' ? 8 : 4;
      const descriptor = Buffer.alloc(fieldOffset + 4 + 2 * fieldSize);
      if (fieldOffset) descriptor.writeUInt32LE(0x08074b50);
      descriptor.writeUInt32LE(checksum, fieldOffset);
      descriptor.writeUInt32LE(payload.length, fieldOffset + 4);
      descriptor.writeUInt32LE(expanded, fieldOffset + 4 + fieldSize);
      parts.push(descriptor);
    }
    records.push(Buffer.concat(parts));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(expanded, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(Buffer.concat([central, name, centralExtra]));
    offset += records[records.length - 1].length;
  }
  const central = Buffer.concat(reverseDirectory ? directory.reverse() : directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(archiveComment.length, 20);
  return Buffer.concat([...records, central, end, archiveComment]);
}

function epub(...entries: FixtureEntry[]): Buffer {
  return fixture([...markers, ...entries]);
}

const centralStart = (zip: Buffer) => zip.readUInt32LE(zip.length - 6);

test('reads UTF-8, stored and deflated entries, both descriptor layouts, extras and ZIP comments', () => {
  const xhtml = Buffer.from('<p>合成测试 😀</p>');
  const timestampExtra = Buffer.from('555405000101000000', 'hex');
  // This payload has CRC 0x08074b50, the optional descriptor signature.
  const signatureCrc = Buffer.from('ac0a7ad5', 'hex');
  assert.equal(crc32(signatureCrc), 0x08074b50);
  const archive = fixture([
    markers[0],
    { name: 'META-INF/' },
    { ...markers[1], localExtra: timestampExtra, centralExtra: timestampExtra },
    { name: 'OEBPS/第一章.xhtml', method: 8, flags: 0x0802, descriptor: 'signed', data: xhtml },
    { name: 'OEBPS/签名.bin', descriptor: 'unsigned', data: signatureCrc },
    { name: 'OEBPS/empty', method: 8 },
  ], Buffer.concat([Buffer.from('synthetic PK\x05\x06 comment'), Buffer.alloc(30, 0x61)]), true);
  const view = new Uint8Array(Buffer.concat([Buffer.alloc(2), archive, Buffer.alloc(3)])).subarray(2, -3);
  const files = readEpubZip(view);
  assert.deepEqual(files, new Map([
    ['mimetype', MIME], [CONTAINER, XML], ['OEBPS/第一章.xhtml', xhtml],
    ['OEBPS/签名.bin', signatureCrc], ['OEBPS/empty', Buffer.alloc(0)],
  ]));
  view.fill(0);
  assert.deepEqual(files.get('mimetype'), MIME);
  assert.deepEqual(files.get('OEBPS/第一章.xhtml'), xhtml);
});

test('writes deterministic EPUBs with first, stored mimetype and round-trips file bytes', () => {
  const backing = new Uint8Array([0xff, 0x04, 0x80, 0xfe]);
  const files = new Map<string, Uint8Array>([
    ['OEBPS/章.xhtml', Buffer.from('<p>合成章节</p>'.repeat(100))],
    [CONTAINER, XML],
    ['OEBPS/empty', Buffer.alloc(0)],
    ['mimetype', new Uint8Array(MIME)],
    ['OEBPS/raw.bin', backing.subarray(1, -1)],
  ]);
  const archive = writeEpubZip(files);
  assert.deepEqual(archive, writeEpubZip(new Map([...files].reverse())));
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.equal(archive.readUInt16LE(8), 0);
  assert.equal(archive.readUInt16LE(26), 8);
  assert.equal(archive.readUInt16LE(28), 0);
  assert.equal(archive.toString('ascii', 30, 38), 'mimetype');
  assert.deepEqual(archive.subarray(38, 38 + MIME.length), MIME);
  let offset = 0;
  const methods = new Map<string, number>();
  while (offset < centralStart(archive)) {
    const nameEnd = offset + 30 + archive.readUInt16LE(offset + 26);
    methods.set(archive.toString('utf8', offset + 30, nameEnd), archive.readUInt16LE(offset + 8));
    offset = nameEnd + archive.readUInt16LE(offset + 28) + archive.readUInt32LE(offset + 18);
  }
  assert.equal(methods.get('OEBPS/章.xhtml'), 8);
  assert.equal(methods.get('OEBPS/raw.bin'), 0);
  assert.deepEqual(readEpubZip(archive), new Map([...files].map(([name, data]) => [name, Buffer.from(data)])));
});

test('recognizes EPUB markers regardless of the input order and compression', () => {
  const files = readEpubZip(fixture([markers[1], { ...markers[0], method: 8 }]));
  assert.deepEqual(files.get('mimetype'), MIME);
  assert.throws(() => readEpubZip(fixture([{ name: 'other.txt' }])), /valid EPUB mimetype/);
  assert.throws(() => readEpubZip(fixture([markers[0]])), /container\.xml/);
  assert.throws(() => readEpubZip(fixture([markers[0], { name: CONTAINER }])), /container\.xml/);
  assert.throws(() => readEpubZip(fixture([{ ...markers[0], data: Buffer.alloc(MIME.length, 0x61) }, markers[1]])), /incorrect EPUB mimetype/);
  assert.throws(() => writeEpubZip(new Map([['mimetype', MIME]])), /container\.xml/);
});

test('rejects unsafe, invalid UTF-8 and duplicate paths without exposing the name', () => {
  for (const name of ['../synthetic', 'OEBPS/../synthetic', './synthetic', '/synthetic', 'C:synthetic', 'OEBPS\\synthetic', 'OEBPS//synthetic', 'synthetic\0.txt', '']) {
    assert.throws(() => readEpubZip(epub({ name })), { constructor: EpubZipError, message: 'EPUB ZIP contains an unsafe path' });
    assert.throws(() => writeEpubZip(new Map([['mimetype', MIME], [CONTAINER, XML], [name, MIME]])), /unsafe path/);
  }
  assert.throws(() => readEpubZip(epub({ name: Buffer.from([0xc0, 0xaf]) })), /not valid UTF-8/);
  assert.throws(() => writeEpubZip(new Map([['mimetype', MIME], [CONTAINER, XML], ['\ud800', MIME]])), /invalid UTF-8/);
  assert.throws(() => readEpubZip(epub({ name: CONTAINER, data: XML })), /duplicate path/);
  assert.throws(() => readEpubZip(epub({ name: 'OEBPS/' }, { name: 'OEBPS' })), /duplicate path/);
  assert.throws(() => readEpubZip(epub({ name: 'OEBPS/', data: Buffer.of(1) })), /directory entry with file data/);
});

test('rejects encryption, unsupported methods and flags, split ZIPs and ZIP64', () => {
  for (const flags of [1, 0x40, 0x2000]) {
    assert.throws(() => readEpubZip(epub({ name: 'file', flags })), /encrypted/);
  }
  assert.throws(() => readEpubZip(epub({ name: 'file', method: 12 })), /compression method 12/);
  assert.throws(() => readEpubZip(epub({ name: 'file', flags: 0x20 })), /unsupported entry flags/);
  const extra = Buffer.from('01000000', 'hex');
  assert.throws(() => readEpubZip(epub({ name: 'file', centralExtra: extra })), /ZIP64/);
  assert.throws(() => readEpubZip(epub({ name: 'file', localExtra: extra })), /ZIP64/);
  assert.throws(() => readEpubZip(epub({ name: 'file', descriptor: 'zip64' })), /ZIP64 data descriptors/);
  const archive = epub();
  const end = archive.length - 22;
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  assert.throws(() => readEpubZip(Buffer.concat([archive.subarray(0, end), locator, archive.subarray(end)])), /ZIP64/);
  archive.writeUInt16LE(0xffff, end + 10);
  assert.throws(() => readEpubZip(archive), /ZIP64/);
  archive.writeUInt16LE(2, end + 10);
  archive.writeUInt16LE(1, end + 4);
  assert.throws(() => readEpubZip(archive), /multi-disk/);
});

test('checks local and central ranges, metadata, descriptors and EOF', () => {
  const archive = epub({ name: 'file', method: 8, descriptor: 'signed', data: Buffer.from('synthetic') });
  for (const bytes of [archive.subarray(0, -1), Buffer.concat([archive, Buffer.of(0)]), Buffer.alloc(0)]) {
    assert.throws(() => readEpubZip(bytes), /central-directory record at EOF/);
  }
  const start = centralStart(archive);
  const badOffset = Buffer.from(archive);
  badOffset.writeUInt32LE(start, start + 42);
  assert.throws(() => readEpubZip(badOffset), /local header offset/);
  const overlap = Buffer.from(archive);
  overlap.writeUInt32LE(1, start + 46 + 'mimetype'.length + 42);
  assert.throws(() => readEpubZip(overlap), /local header/);
  const badName = Buffer.from(archive);
  badName[30] ^= 1;
  assert.throws(() => readEpubZip(badName), /inconsistent local and central paths/);
  const badDescriptor = Buffer.from(archive);
  badDescriptor[start - 12] ^= 1;
  assert.throws(() => readEpubZip(badDescriptor), /data descriptor/);
  const badStoredLength = Buffer.from(archive);
  badStoredLength.writeUInt32LE(MIME.length + 1, start + 20);
  assert.throws(() => readEpubZip(badStoredLength), /stored entry lengths/);
  const badExtra = Buffer.from('5554050001', 'hex');
  assert.throws(() => readEpubZip(epub({ name: 'file', localExtra: badExtra })), /truncated extra field/);
});

test('verifies CRC and exact deflate input and output lengths', () => {
  const data = Buffer.alloc(65536, 0x61);
  const deflate = deflateRawSync(data);
  assert.throws(() => readEpubZip(epub({ name: 'file', data, crc: 9 })), /incorrect entry CRC/);
  assert.throws(() => readEpubZip(epub({ name: 'file', data, method: 8, payload: deflate.subarray(0, -1) })), /truncated deflate/);
  assert.throws(() => readEpubZip(epub({ name: 'file', data, method: 8, payload: Buffer.concat([deflate, Buffer.of(0)]) })), /trailing bytes/);
  assert.throws(() => readEpubZip(epub({ name: 'file', data, method: 8, expanded: 1 })), /exceeds its declared expanded length/);
  assert.throws(() => readEpubZip(epub({ name: 'file', data, method: 8, expanded: data.length + 1 })), /incorrect expanded length/);
});

test('enforces count, per-entry and cumulative expanded budgets without allocating oversized payloads', () => {
  const archive = epub();
  archive.writeUInt16LE(8193, archive.length - 14);
  archive.writeUInt16LE(8193, archive.length - 12);
  assert.throws(() => readEpubZip(archive), /8192 entry limit/);
  assert.throws(() => readEpubZip(epub({ name: 'file', method: 8, expanded: 32 * MIB + 1 })), /32 MiB expanded size limit/);
  const claimedLargeEntries = Array.from({ length: 4 }, (_, i) => ({ name: `file-${i}`, method: 8, expanded: 32 * MIB }));
  assert.throws(() => readEpubZip(epub(...claimedLargeEntries)), /128 MiB total expanded size limit/);
});
