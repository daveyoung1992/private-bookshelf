import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const MAX_ENTRIES = 8192;
const MAX_ENTRY_BYTES = 32 * 1024 ** 2;
const MAX_EXPANDED_BYTES = 128 * 1024 ** 2;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;
const ZIP64_LOCATOR = 0x07064b50;
const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const END_BYTES = 22;
const UTF8_FLAG = 0x0800;
const DESCRIPTOR_FLAG = 0x0008;
const MIMETYPE = Buffer.from('application/epub+zip');
const CONTAINER_PATH = 'META-INF/container.xml';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type Entry = {
  path: string;
  name: Buffer;
  directory: boolean;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  expanded: number;
  offset: number;
};

export class EpubZipError extends Error {}

function fail(message: string): never {
  throw new EpubZipError(`EPUB ZIP ${message}`);
}

function bufferView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function pathKey(path: string): string {
  const key = path.endsWith('/') ? path.slice(0, -1) : path;
  if (/^([a-z]:|\/)/i.test(key) || /[\\\u0000-\u001f\u007f]/u.test(key)
      || key.split('/').some((part) => !part || part === '.' || part === '..')) {
    fail('contains an unsafe path');
  }
  return key;
}

function decodeName(name: Buffer): string {
  try {
    return utf8.decode(name);
  } catch {
    fail('contains a path that is not valid UTF-8');
  }
}

function countExpanded(total: number, size: number): number {
  if (size > MAX_ENTRY_BYTES) fail('entry exceeds the 32 MiB expanded size limit');
  if (total + size > MAX_EXPANDED_BYTES) fail('exceeds the 128 MiB total expanded size limit');
  return total + size;
}

function checkExtra(bytes: Buffer, offset: number, end: number): void {
  while (offset < end) {
    if (offset + 4 > end) fail('has an invalid extra field');
    if (bytes.readUInt16LE(offset) === 0x0001) fail('does not support ZIP64');
    offset += 4 + bytes.readUInt16LE(offset + 2);
    if (offset > end) fail('has a truncated extra field');
  }
}

function findEnd(bytes: Buffer): number {
  const first = Math.max(0, bytes.length - END_BYTES - 0xffff);
  for (let offset = bytes.length - END_BYTES; offset >= first; offset--) {
    if (bytes.readUInt32LE(offset) === END
        && offset + END_BYTES + bytes.readUInt16LE(offset + 20) === bytes.length) return offset;
  }
  fail('has no end-of-central-directory record at EOF');
}

function readDirectory(bytes: Buffer): { entries: Entry[]; start: number } {
  const end = findEnd(bytes);
  const disk = bytes.readUInt16LE(end + 4);
  const directoryDisk = bytes.readUInt16LE(end + 6);
  const diskCount = bytes.readUInt16LE(end + 8);
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const start = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || diskCount === 0xffff || size === 0xffffffff || start === 0xffffffff
      || (start + size !== end && end >= 20 && bytes.readUInt32LE(end - 20) === ZIP64_LOCATOR)) {
    fail('does not support ZIP64');
  }
  if (disk || directoryDisk || diskCount !== count) fail('does not support multi-disk archives');
  if (count > MAX_ENTRIES) fail(`exceeds the ${MAX_ENTRIES} entry limit`);
  if (start + size !== end) fail('has an invalid central directory range');

  const entries: Entry[] = [];
  const paths = new Set<string>();
  let cursor = start;
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + CENTRAL_BYTES > end || bytes.readUInt32LE(cursor) !== CENTRAL) {
      fail('has an invalid or truncated central directory entry');
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    if (flags & 0x2041) fail('does not support encrypted entries');
    if (method !== 0 && method !== 8) fail(`does not support compression method ${method}`);
    const supportedFlags = UTF8_FLAG | DESCRIPTOR_FLAG | (method === 8 ? 0x0006 : 0);
    if (flags & ~supportedFlags) fail('contains unsupported entry flags');

    const crc = bytes.readUInt32LE(cursor + 16);
    const compressed = bytes.readUInt32LE(cursor + 20);
    const expanded = bytes.readUInt32LE(cursor + 24);
    const entryDisk = bytes.readUInt16LE(cursor + 34);
    const offset = bytes.readUInt32LE(cursor + 42);
    if (compressed === 0xffffffff || expanded === 0xffffffff || offset === 0xffffffff || entryDisk === 0xffff) {
      fail('does not support ZIP64');
    }
    if (entryDisk !== 0) fail('does not support multi-disk archives');
    if (offset + LOCAL_BYTES > start) fail('has a local header offset outside the entry area');
    const nameStart = cursor + CENTRAL_BYTES;
    const nameEnd = nameStart + bytes.readUInt16LE(cursor + 28);
    const extraEnd = nameEnd + bytes.readUInt16LE(cursor + 30);
    cursor = extraEnd + bytes.readUInt16LE(cursor + 32);
    if (cursor > end) fail('has a truncated central directory entry');
    checkExtra(bytes, nameEnd, extraEnd);

    const name = bytes.subarray(nameStart, nameEnd);
    const path = decodeName(name);
    const key = pathKey(path);
    if (paths.has(key)) fail('contains a duplicate path');
    paths.add(key);
    const directory = path.endsWith('/');
    if (directory && expanded !== 0) fail('contains a directory entry with file data');
    if (method === 0 && compressed !== expanded) fail('has inconsistent stored entry lengths');
    total = countExpanded(total, expanded);
    entries.push({ path, name, directory, flags, method, crc, compressed, expanded, offset });
  }
  if (cursor !== end) fail('has an invalid central directory length');
  return { entries, start };
}

function localData(bytes: Buffer, entry: Entry, end: number): Buffer {
  const { offset, flags, method, crc, compressed, expanded } = entry;
  if (offset + LOCAL_BYTES > end || bytes.readUInt32LE(offset) !== LOCAL) {
    fail('has an invalid or truncated local header');
  }
  if (bytes.readUInt16LE(offset + 6) !== flags || bytes.readUInt16LE(offset + 8) !== method) {
    fail('has inconsistent local and central headers');
  }
  const localCrc = bytes.readUInt32LE(offset + 14);
  const localCompressed = bytes.readUInt32LE(offset + 18);
  const localExpanded = bytes.readUInt32LE(offset + 22);
  if (localCompressed === 0xffffffff || localExpanded === 0xffffffff) fail('does not support ZIP64');
  const nameStart = offset + LOCAL_BYTES;
  const nameEnd = nameStart + bytes.readUInt16LE(offset + 26);
  const dataStart = nameEnd + bytes.readUInt16LE(offset + 28);
  const dataEnd = dataStart + compressed;
  if (dataEnd > end) fail('has truncated or overlapping entry data');
  if (!bytes.subarray(nameStart, nameEnd).equals(entry.name)) fail('has inconsistent local and central paths');
  checkExtra(bytes, nameEnd, dataStart);

  if (flags & DESCRIPTOR_FLAG) {
    if ((localCrc !== 0 && localCrc !== crc) || (localCompressed !== 0 && localCompressed !== compressed)
        || (localExpanded !== 0 && localExpanded !== expanded)) {
      fail('has inconsistent local and central entry metadata');
    }
    // The next record boundary distinguishes an unsigned descriptor from a signature-valued CRC.
    const length = end - dataEnd;
    if (length === 20 || length === 24) fail('does not support ZIP64 data descriptors');
    const fieldStart = length === 16 && bytes.readUInt32LE(dataEnd) === DESCRIPTOR ? dataEnd + 4 : dataEnd;
    if (fieldStart + 12 !== end || bytes.readUInt32LE(fieldStart) !== crc
        || bytes.readUInt32LE(fieldStart + 4) !== compressed || bytes.readUInt32LE(fieldStart + 8) !== expanded) {
      fail('has an invalid or truncated data descriptor');
    }
  } else if (dataEnd !== end || localCrc !== crc || localCompressed !== compressed || localExpanded !== expanded) {
    fail('has inconsistent entry CRC or lengths');
  }
  return bytes.subarray(dataStart, dataEnd);
}

function expand(data: Buffer, entry: Entry): Buffer {
  let result: Buffer;
  if (entry.method === 0) {
    result = Buffer.from(data);
  } else {
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      // The Node type declaration omits the result shape selected by info: true.
      inflated = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.expanded), info: true }) as unknown as typeof inflated;
    } catch {
      fail('has invalid or truncated deflate data, or exceeds its declared expanded length');
    }
    if (inflated.engine.bytesWritten !== data.length) fail('has trailing bytes after the deflate stream');
    result = inflated.buffer;
  }
  if (result.length !== entry.expanded) fail('has an incorrect expanded length');
  if (crc32(result) !== entry.crc) fail('has an incorrect entry CRC');
  return result;
}

export function readEpubZip(bytes: Uint8Array): Map<string, Buffer> {
  return readArchive(bytes, true);
}

/** DOCX and CBZ share EPUB's bounds, path checks, CRC and local header validation. */
export function readDocumentZip(bytes: Uint8Array): Map<string, Buffer> {
  return readArchive(bytes, false);
}

function readArchive(bytes: Uint8Array, epub: boolean): Map<string, Buffer> {
  const archive = bufferView(bytes);
  const { entries, start } = readDirectory(archive);
  const mimetype = entries.find((entry) => entry.path === 'mimetype');
  const container = entries.find((entry) => entry.path === CONTAINER_PATH);
  if (epub && (mimetype?.expanded !== MIMETYPE.length || !container?.expanded)) {
    fail('is missing a valid EPUB mimetype or META-INF/container.xml');
  }

  entries.sort((a, b) => a.offset - b.offset);
  if (entries[0].offset !== 0) fail('has an invalid first local header offset');
  const files = new Map<string, Buffer>();
  for (const [index, entry] of entries.entries()) {
    const data = localData(archive, entry, entries[index + 1]?.offset ?? start);
    const content = expand(data, entry);
    if (epub && entry.path === 'mimetype' && !content.equals(MIMETYPE)) fail('has an incorrect EPUB mimetype');
    if (!entry.directory) files.set(entry.path, content);
  }
  return files;
}

/** Writes an EPUB from files with fixed timestamps and a stable path order. */
export function writeEpubZip(files: Map<string, Uint8Array>): Buffer {
  if (files.size > MAX_ENTRIES) fail(`exceeds the ${MAX_ENTRIES} entry limit`);
  const mimetype = files.get('mimetype');
  if (!mimetype || !bufferView(mimetype).equals(MIMETYPE) || !files.get(CONTAINER_PATH)?.byteLength) {
    fail('is missing a valid EPUB mimetype or META-INF/container.xml');
  }

  const paths = [...files.keys()].filter((path) => path !== 'mimetype').sort();
  paths.unshift('mimetype');
  let total = 0;
  const entries = paths.map((path) => {
    if (pathKey(path) !== path) fail('writer requires file paths');
    const name = Buffer.from(path, 'utf8');
    if (name.length > 0xffff || decodeName(name) !== path) fail('contains an invalid UTF-8 path');
    const data = bufferView(files.get(path)!);
    total = countExpanded(total, data.length);
    return { path, name, data };
  });

  const body: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const { path, name, data } of entries) {
    const deflated = path !== 'mimetype' && data.length ? deflateRawSync(data) : data;
    const method = deflated.length < data.length ? 8 : 0;
    const payload = method === 8 ? deflated : data;
    const local = Buffer.alloc(LOCAL_BYTES);
    local.writeUInt32LE(LOCAL);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(33, 12); // DOS date: 1980-01-01
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(CENTRAL_BYTES);
    central.writeUInt32LE(CENTRAL);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    body.push(local, name, payload);
    directory.push(central, name);
    offset += LOCAL_BYTES + name.length + payload.length;
    directorySize += CENTRAL_BYTES + name.length;
  }

  const end = Buffer.alloc(END_BYTES);
  end.writeUInt32LE(END);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, ...directory, end]);
}
