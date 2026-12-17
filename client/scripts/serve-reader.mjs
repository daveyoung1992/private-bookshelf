import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const host = process.env.READEST_READER_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.READEST_READER_PORT || '3001', 10);
const root = resolve(process.env.READEST_READER_DIST || 'out');

if (!existsSync(join(root, 'readest', 'index.html'))) {
  console.error('Private Bookshelf build not found. Run `pnpm build` first.');
  process.exit(1);
}

const mime = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

// The pinned Next.js webpack build emits 16 hex digits in JS chunk and CSS filenames.
const hashedChunk = /^readest\/_next\/static\/chunks\/(?:[\w-]+\/)*[\w.-]+[.-][a-f0-9]{16}\.js$/;
const hashedCss = /^readest\/_next\/static\/css\/[a-f0-9]{16}\.css$/;

function replyError(response, status, message, headers = {}) {
  response.writeHead(status, {
    ...headers,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(message);
}

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    replyError(response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url || '/', 'http://localhost').pathname);
  } catch {
    replyError(response, 400, 'Bad request');
    return;
  }
  // Private Bookshelf fork: the shelf page is the default entry. The upstream
  // embedded Reader remains available at /readest/reader for Step 3 wiring.
  if (pathname === '/readest' || pathname === '/readest/') {
    pathname = '/readest/index.html';
  } else if (pathname === '/readest/reader' || pathname === '/readest/reader/') {
    pathname = '/readest/reader.html';
  } else if (pathname === '/readest/read') {
    pathname = '/readest/read.html';
  } else if (pathname === '/readest/cast') {
    pathname = '/readest/cast.html';
  } else if (pathname === '/readest/admin') {
    pathname = '/readest/admin.html';
  }
  const candidate = join(root, pathname);
  const asset = relative(root, candidate).split(sep).join('/');
  if (!asset || asset === '..' || asset.startsWith('../')) {
    replyError(response, 404, 'Not found');
    return;
  }

  let file;
  try {
    // Read through the same handle used for metadata while a deploy may rename the file.
    file = await open(candidate);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) {
      replyError(response, 404, 'Not found');
      return;
    }
    const etag = `"${stat.ino}-${stat.size}-${stat.ctimeNs}-${stat.mtimeNs}"`;
    const immutable = hashedChunk.test(asset) || hashedCss.test(asset);
    const headers = {
      'Content-Type': mime[extname(candidate)] || 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
      ETag: `W/${etag}`,
    };
    const validators = request.headers['if-none-match']?.split(',');
    if (validators?.some((value) => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag)) {
      response.writeHead(304, headers).end();
      return;
    }
    response.writeHead(200, {
      ...headers,
      'Content-Length': stat.size.toString(),
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    await pipeline(file.createReadStream(), response);
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
    } else if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      replyError(response, 404, 'Not found');
    } else {
      replyError(response, 500, 'Could not read file');
    }
  } finally {
    await file?.close();
  }
});

server.listen(port, host, () => {
  console.log(`Readest Reader listening on http://${host}:${server.address().port}/readest/reader`);
});
