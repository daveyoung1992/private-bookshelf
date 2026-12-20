import { cleanupSample } from './AdminCleanupSample';
import type { TxtCleanupRule } from '@/services/privateBookshelf';

self.onmessage = (event: MessageEvent<{ sample: string; target: TxtCleanupRule['target']; rules: TxtCleanupRule[] }>) => {
  const { sample, target, rules } = event.data;
  try { self.postMessage({ output: cleanupSample(sample, target, rules) }); }
  catch { self.postMessage({ error: '无法试算规则，请检查表达式或缩短样例。' }); }
};
