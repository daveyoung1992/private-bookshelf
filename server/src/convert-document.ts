import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { packageDocument } from './converted-book.ts';
import { documentExtension, ImportError } from './import-staging.ts';

const run = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Run parsers and native image decoding outside the API, without its credentials. */
export async function normalizeDocument(filename: string, sourcePath: string, sourceHash: string) {
  const extension = documentExtension(filename);
  if (!extension) throw new ImportError(400, 'unsupported document');
  if (extension === 'epub') return { sourcePath, sourceHash };
  const output = `${sourcePath}.normalized`;
  const read = ['../src/', '../node_modules/', '../../client/vendor/foliate-js/mobi.js'].map(path =>
    `--allow-fs-read=${fileURLToPath(new URL(path, import.meta.url))}`);
  try {
    const { stdout } = await run(process.execPath, [
      '--max-old-space-size=512', '--permission', '--allow-addons', ...read,
      `--allow-fs-read=${sourcePath}`, `--allow-fs-write=${output}`, script, sourcePath, sourceHash, filename,
    ], { timeout: 90_000, killSignal: 'SIGKILL', env: { LANG: 'C.UTF-8', TZ: 'UTC' }, maxBuffer: 65536 });
    if (!/^[a-f0-9]{64}$/.test(stdout)) throw new Error('invalid conversion result');
    return { sourcePath: output, sourceHash: stdout };
  } catch (error) {
    const { code, killed } = error as { code?: number; killed?: boolean };
    if (code === 41) throw new ImportError(422, '不支持导入加密或带 DRM 的文件。', 'DOCUMENT_ENCRYPTED');
    if (code === 42 || killed) throw new ImportError(422, '文档转换超时或超出资源限制。', 'DOCUMENT_LIMIT');
    throw new ImportError(422, `无法转换 ${extension.toUpperCase()}，请检查文件格式、完整性、加密状态及大小。`, 'DOCUMENT_CONVERSION_FAILED');
  }
}

async function convert() {
  const [, , path, expected, filename] = process.argv;
  const bytes = await readFile(path);
  if (hash(bytes) !== expected) throw new Error('staged document changed');
  const extension = documentExtension(filename)!;
  const book = ['mobi', 'azw', 'azw3'].includes(extension)
    ? await (await import('./kindle.ts')).readKindle(bytes)
    : ['cbz', 'pdf'].includes(extension)
      ? await (await import('./fixed-documents.ts')).readFixedDocument(bytes, extension)
      : await (await import('./flow-documents.ts')).readFlowDocument(bytes, extension);
  const converted = packageDocument(book, filename);
  await writeFile(`${path}.normalized`, converted, { flag: 'wx', mode: 0o600 });
  process.stdout.write(hash(converted));
}

if (process.argv[1] === script) {
  // Propagate only known failure categories. Parser diagnostics may contain book text.
  try { await convert(); }
  catch (error) {
    const code = (error as { code?: string })?.code;
    process.exitCode = code === 'KINDLE_DRM' || code === 'DOCUMENT_ENCRYPTED' ? 41
      : code === 'KINDLE_LIMIT_EXCEEDED' || code === 'DOCUMENT_LIMIT' ? 42 : 1;
  }
}
