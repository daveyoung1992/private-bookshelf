import type { TxtCleanupRule } from '@/services/privateBookshelf';

export const sampleLimit = 2000;
const outputLimit = 64 * 1024;

// Sample processing mirrors the server's literal/regex and per-line matching semantics.
export function cleanupSample(sample: string, target: TxtCleanupRule['target'], rules: TxtCleanupRule[]) {
  if (sample.length > sampleLimit) throw new Error('样例文字最多 2000 个字符。');
  return rules.filter((rule) => rule.enabled && rule.target === target).reduce((text, rule) => {
    const find = rule.regex ? rule.find : rule.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(find, `gu${rule.regex && rule.multiline ? 'm' : ''}${rule.regex && rule.crossline ? 's' : ''}`);
    const replacement = rule.replacement.replace(/\r\n?/g, '\n');
    let output = '';
    function append(value: string) {
      if (output.length + value.length > outputLimit) throw new Error('样例清理结果过长，请缩短样例或调整规则。');
      output += value;
    }
    const lines = rule.crossline ? [text] : text.split('\n');
    for (const [lineIndex, line] of lines.entries()) {
      if (lineIndex) append('\n');
      let offset = 0;
      for (const match of line.matchAll(pattern)) {
        const start = match.index!;
        append(line.slice(offset, start));
        if (!rule.regex) append(replacement);
        else {
          // Expand capture substitutions incrementally so a sample cannot allocate unbounded output.
          let cursor = 0;
          while (cursor < replacement.length) {
            const dollar = replacement.indexOf('$', cursor);
            if (dollar === -1) { append(replacement.slice(cursor)); break; }
            append(replacement.slice(cursor, dollar));
            cursor = dollar + 1;
            const token = replacement[cursor];
            if (token === '$' || token === '&' || token === '`' || token === "'") {
              cursor++;
              if (token === '$') append('$');
              if (token === '&') append(match[0]);
              if (token === '`') append(line.slice(0, start));
              if (token === "'") append(line.slice(start + match[0].length));
              continue;
            }
            if (token === '<' && match.groups) {
              const end = replacement.indexOf('>', cursor + 1);
              if (end !== -1) {
                append(match.groups[replacement.slice(cursor + 1, end)] ?? '');
                cursor = end + 1;
                continue;
              }
            }
            if (token && /[0-9]/.test(token)) {
              const next = replacement[cursor + 1];
              const two = next && /[0-9]/.test(next) ? Number(token + next) : 0;
              const one = Number(token);
              if (two > 0 && two < match.length) { append(match[two] ?? ''); cursor += 2; continue; }
              if (one > 0 && one < match.length) { append(match[one] ?? ''); cursor++; continue; }
            }
            append('$');
          }
        }
        offset = start + match[0].length;
      }
      append(line.slice(offset));
    }
    return output;
  }, sample);
}
