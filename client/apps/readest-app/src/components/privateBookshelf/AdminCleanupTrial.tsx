import { Button, Select, Textarea } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import type { CleanupProfile, TxtCleanupRule } from '@/services/privateBookshelf';
import { cleanupSample, sampleLimit } from './AdminCleanupSample';

const samples = { text: '本书由示例站整理\n船靠岸了，她还攥着那封信。', title: '【正文】第 1 章 晚班船' };

export function CleanupTrial({ profiles, initialProfileId }: { profiles: CleanupProfile[]; initialProfileId?: string }) {
  const [profileId, setProfileId] = useState(initialProfileId ?? profiles[0]?.id ?? '');
  const [target, setTarget] = useState<TxtCleanupRule['target']>('text');
  const [sample, setSample] = useState(samples.text);
  const [result, setResult] = useState<{ output?: string; error?: string }>();
  const [running, setRunning] = useState(false);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const profile = profiles.find((item) => item.id === profileId);
  const rules = profile?.rules ?? [];

  function stop() {
    worker.current?.terminate(); worker.current = null;
    clearTimeout(timer.current);
  }

  function invalidate() { stop(); setResult(undefined); setRunning(false); }

  function preview() {
    invalidate();
    const active = rules.filter((rule) => rule.enabled && rule.target === target);
    if (!active.some((rule) => rule.regex)) {
      try { setResult({ output: cleanupSample(sample, target, active) }); }
      catch (failure) { setResult({ error: failure instanceof Error ? failure.message : '试算失败。' }); }
      return;
    }
    // Arbitrary regular expressions run off the UI thread and may be terminated.
    try {
      const current = new Worker(new URL('./AdminCleanupSample.worker.ts', import.meta.url), { type: 'module' });
      worker.current = current;
      setRunning(true);
      const finish = (response: { output?: string; error?: string }) => {
        if (worker.current !== current) return;
        stop(); setResult(response); setRunning(false);
      };
      current.onmessage = (event: MessageEvent<{ output?: string; error?: string }>) => finish(event.data);
      current.onerror = () => finish({ error: '规则试算失败，请检查正则表达式。' });
      timer.current = setTimeout(() => finish({ error: '规则试算超时，请缩短样例或调整正则表达式。' }), 2000);
      current.postMessage({ sample, target, rules: active });
    } catch { stop(); setRunning(false); setResult({ error: '无法启动正则试算，请在书籍清理预览中试跑。' }); }
  }

  useEffect(() => {
    preview();
    return stop;
    // The initial sample is visible on entry. Subsequent edits require an explicit preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <section className='set-panel'>
    {profiles.length > 1 && <label className='set-field'>规则组<Select value={profileId} onChange={(e) => { setProfileId(e.target.value); invalidate(); }}>
      {profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </Select></label>}
    {profile && !profile.enabled && <small>正在试算停用的规则组「{profile.name}」。</small>}
    <label className='set-field'>作用位置<Select value={target} onChange={(e) => {
      const next = e.target.value === 'title' ? 'title' : 'text';
      setTarget(next); setSample(samples[next]); invalidate();
    }}><option value='text'>正文</option><option value='title'>章标题</option></Select></label>
    <label className='set-field'>样例文字<Textarea rows={4} maxLength={sampleLimit} value={sample} onChange={(e) => { setSample(e.target.value); invalidate(); }} /></label>
    <Button className='set-primary' disabled={running} onClick={preview}>预览清理结果</Button>
    {running && <p role='status'>正在试算规则…</p>}
    {result?.error && <p className='set-feedback error' role='alert'>{result.error}</p>}
    {result?.output !== undefined && <div className='set-feedback' role='status'>
      <strong>{result.output === sample ? '无变化' : '清理后'}</strong><pre>{result.output || '（空）'}</pre>
    </div>}
  </section>;
}
