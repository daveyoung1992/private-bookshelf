/**
 * Repository hygiene scan used by CI and by maintainers locally.
 *
 * Deliberately reports only file paths and rule names, never matched values.
 * Excludes .git, node_modules, generated vendor output and the static export.
 *
 * Run: node scripts/scan-hygiene.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'out', 'dist', 'build', 'target', 'backups',
  'public/vendor', '.next', '__pycache__',
]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pfb|wasm|mp3|wav|ogg|m4a|pdf|epub|mobi|azw3?|bin|safetensors|onnx|pt|db|sqlite)$/i;

const RULES = [
  {
    name: 'personal home directory or private network host in deployment documentation',
    pattern: /\/(?:Users|home)\/[\w.-]+\/|\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b/,
    only: /^(?:deploy\/|docs\/.*\.md$|[\w.-]+\.md$)/,
  },
  {
    name: 'SECRET-shaped substitution token',
    pattern: /\{\{SECRET_[A-Za-z0-9_]+\}\}/,
  },
  {
    name: 'private key block',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    name: 'hard-coded API key / subscription key value',
    pattern: /\b(?:api[-_]?key|subscription[-_]?key|secret[-_]?key)\b\s*[:=]\s*["'][A-Za-z0-9]{24,}["']/i,
  },
  {
    name: 'hard-coded Edge demo token',
    pattern: /const EDGE_API_TOKEN\s*=\s*'[^']{16,}'/,
  },
  {
    name: 'reader-token query parameter in own-protocol layer',
    pattern: /[?&]token=/i,
    only: /client\/apps\/readest-app\/src\/services\/privateBookshelf\//,
  },
  {
    name: 'production TTS host or third-party reader config',
    pattern: /tts\.example\.org|爱阅记.*配置|源阅读.*配置/i,
    // Documented as explicitly forbidden in design/notes: allow those files.
    // These files mention the forbidden items only as explicit prohibitions
    // or historical facts; the scanner itself lists the pattern as a literal.
    except: /^(HANDOFF\.md|README\.md|NOTICE\.md|docs\/design\.md|docs\/deployment\.md|client\/PROVENANCE\.md|CONTRIBUTING\.md|SECURITY\.md|scripts\/scan-hygiene\.mjs|client\/tests\/boundary\.test\.mjs)$/,
  },
];

function walk(dir, rel = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...walk(join(dir, entry.name), child));
    } else if (entry.isFile()) {
      out.push(child);
    }
  }
  return out;
}

const files = walk(ROOT).filter((file) => !BINARY_EXT.test(file));
const findings = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    continue; // binary-ish or unreadable; skip silently
  }
  for (const rule of RULES) {
    if (rule.only && !rule.only.test(file)) continue;
    if (rule.except && rule.except.test(file)) continue;
    if (rule.pattern.test(text)) findings.push({ file, rule: rule.name });
  }
}

if (findings.length) {
  console.error(`Hygiene scan FAILED (${findings.length} findings):`);
  for (const { file, rule } of findings) console.error(`  ${file}: ${rule}`);
  console.error('Do not print the matched values; rotate any real credential per SECURITY.md.');
  process.exit(1);
}
console.log(`Hygiene scan OK: ${files.length} text files checked, ${RULES.length} rules.`);
