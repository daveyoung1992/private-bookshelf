import { Button, Checkbox } from '@headlessui/react';
import { ArrowLeft, Check, ChevronRight, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AdminTitle } from './AdminUi';

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

export function useProviderHash() {
  return useSyncExternalStore(subscribe, () => window.location.hash, () => '');
}

export function decodeProviderId(id = '') {
  try { return decodeURIComponent(id); } catch { return ''; }
}

export function usageHref(kind: 'ai' | 'tts', id: string) {
  return `#tts-usage/account/${kind}/${encodeURIComponent(id)}`;
}

export function ProviderPage({ title, back, actions, children }: {
  title: string; back?: string; actions?: ReactNode; children: ReactNode;
}) {
  return <div className='pbs-pv pbs-admin-stack'>
    <style>{styles}</style>
    <div className='pv-heading'>
      {back && <a href={back} aria-label='返回'><ArrowLeft size={18} /></a>}
      <AdminTitle title={title} actions={actions} />
    </div>
    {children}
  </div>;
}

export function ProviderPanel({ children }: { children: ReactNode }) {
  return <section className='pbs-admin-panel pbs-admin-stack'>{children}</section>;
}

export function ProviderRow({ title, sub, href }: { title: string; sub?: ReactNode; href: string }) {
  const description = useId();
  return <a className='pv-row' href={href} aria-label={title} aria-describedby={sub ? description : undefined}>
    <span><strong>{title}</strong>{sub && <small id={description}>{sub}</small>}</span>
    <ChevronRight size={16} aria-hidden />
  </a>;
}

export function ProviderFlag({ label, name, checked, disabled, onChange }: {
  label: string; name?: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void;
}) {
  return <Checkbox className='pv-flag' aria-label={name} checked={checked} disabled={disabled} onChange={onChange}>
    <span>{checked && <Check size={15} />}</span>{label}
  </Checkbox>;
}

export function ProviderRefresh({ children, disabled, loading, failed, probe, testId, run }: {
  children: ReactNode; disabled?: boolean; loading?: boolean; failed?: boolean; probe?: boolean; testId?: string;
  run: () => Promise<boolean | void>;
}) {
  const [result, setPhase] = useState<'idle' | 'pending' | 'success' | 'failure'>('idle');
  const phase = failed && result === 'success' ? 'failure' : result;
  useEffect(() => {
    if (phase === 'idle' || phase === 'pending') return;
    const timer = window.setTimeout(() => setPhase('idle'), 2600);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const busy = loading || phase === 'pending';
  const Icon = busy ? LoaderCircle : phase === 'success' ? Check : phase === 'failure' ? TriangleAlert : RefreshCw;
  const text = probe ? { idle: '测试连接', pending: '测试中…', success: '连接测试通过', failure: '连接失败' }
    : { idle: '刷新', pending: '刷新中…', success: '已刷新', failure: '刷新失败' };
  return <div className='pv-feedback'>
    <div>{children}</div>
    <Button className='pbs-admin-button' data-testid={testId} data-phase={phase} aria-busy={!!busy}
      disabled={disabled || busy} onClick={async () => {
        setPhase('pending');
        setPhase(await run() === false ? 'failure' : 'success');
      }}>
      <Icon size={16} aria-hidden /><span aria-live='polite'>{text[busy ? 'pending' : phase]}</span>
    </Button>
  </div>;
}

const styles = `
  .pbs-admin .pbs-pv {width:min(100%,800px);gap:16px;color:var(--admin-ink)}
  @media (prefers-color-scheme:light) {
    .pbs-admin .pbs-pv {--admin-ink:#193b30;--admin-green:#174c3d;--admin-primary:#174c3d;--admin-paper:#fffdf8;
      --admin-line:#e2e2d8;--admin-muted:#63716a;--admin-subtle:#f3f2eb;--admin-soft:#eef1e9}
  }
  .pbs-pv .pv-heading,.pbs-pv .pv-spread,.pbs-pv .pv-row,.pbs-pv .pv-actions,.pbs-pv .pv-flag {display:flex;align-items:center;gap:8px}
  .pbs-pv .pv-heading>a {justify-content:center;margin-left:-12px}
  .pbs-pv .pbs-admin-title {flex:1;margin:0;min-width:0}
  .pbs-pv .pbs-admin-title h1 {font-size:clamp(28px,4vw,36px);font-weight:680;letter-spacing:-.035em}
  .pbs-pv h2 {font-size:17px;font-weight:650}
  .pbs-pv .pbs-admin-stack,.pbs-pv .pbs-admin-field {gap:10px}
  .pbs-pv .pbs-admin-field {gap:4px;font-size:14px;font-weight:500}
  .pbs-pv .pbs-admin-panel {padding:14px;border-radius:14px}
  .pbs-pv .pbs-admin-feedback {margin:0}
  .pbs-pv .pv-row,.pbs-pv .pv-spread {justify-content:space-between}
  .pbs-pv .pv-row {color:inherit;text-decoration:none;padding:10px 2px;gap:10px}
  .pbs-pv .pv-row+.pv-row {margin-top:-10px;border-top:1px solid var(--admin-line)}
  .pbs-pv .pv-row:hover {background:var(--admin-soft)}
  .pbs-pv .pv-row svg {flex:none;color:var(--admin-muted)}
  .pbs-pv small {display:block;font-size:13px}
  .pbs-pv .pv-row small {margin-top:2px}
  .pbs-pv .pv-row span,.pbs-pv .pv-filters label {min-width:0}
  .pbs-pv input:not([type=checkbox],[type=radio]),.pbs-pv select {border:1px solid var(--admin-line);background:var(--admin-subtle);border-radius:8px;font-weight:400}
  .pbs-pv form .pbs-admin-button.primary {width:100%}
  .pbs-pv .pv-flag {min-height:44px;font-size:14px;cursor:pointer;width:fit-content}
  .pbs-pv .pv-flag[data-disabled] {opacity:.6;cursor:default}
  .pv-flag>span {display:grid;place-items:center;width:21px;height:21px;border:1px solid #7c9185;border-radius:6px}
  .pv-flag[data-checked]>span {color:white;background:var(--admin-primary);border-color:transparent}
  .pbs-pv .pv-feedback,.pbs-pv .pv-item {display:grid;grid-template-columns:minmax(0,1fr) 120px;align-items:center;gap:8px}
  .pv-feedback {min-height:76px;padding:8px;background:var(--admin-soft);border-radius:10px;font-size:14px}
  .pv-feedback small {font-size:12px}
  .pbs-pv .pv-feedback button,.pbs-pv .pv-item button {width:100%;padding:0 6px;font-size:14px;gap:4px;border-radius:8px}
  .pbs-pv .pv-feedback button[data-phase=success] {background:var(--admin-soft);border-color:var(--admin-control)}
  .pbs-pv .pv-feedback button[data-phase=failure] {background:var(--admin-error-bg);color:var(--admin-red)}
  @media (prefers-reduced-motion:no-preference) {.pv-feedback [aria-busy=true] svg {animation:pbs-pv-spin .9s linear infinite}}
  @keyframes pbs-pv-spin {to {transform:rotate(360deg)}}
  .pbs-pv .pv-item {grid-template-columns:minmax(0,1fr) 76px;padding-bottom:4px;border-bottom:1px solid var(--admin-line)}
  .pbs-pv .pv-model {display:grid;grid-template-columns:minmax(0,1fr);gap:6px;padding:8px 0 10px;border-bottom:1px solid var(--admin-line)}
  .pbs-pv .pv-actions {gap:4px}
  .pv-actions .pv-flag {margin-right:auto}
  .pbs-pv .pv-actions button {padding:0;width:44px;flex:none;background:var(--admin-subtle);border:0}
  .pv-window {display:grid;gap:5px;padding:10px 12px;background:var(--admin-subtle);border-radius:10px;font-size:14px}
  .pv-window progress {width:100%;height:7px;border:none;background:var(--admin-line);border-radius:8px;overflow:hidden}
  .pv-window progress::-webkit-progress-bar {background:var(--admin-line)}
  .pv-window progress::-webkit-progress-value {background:var(--admin-green);border-radius:8px}
  .pbs-pv .pv-total {font-size:28px;letter-spacing:-.025em;font-weight:650}
  .pv-total span {font-size:14px;color:var(--admin-muted);letter-spacing:0}
  .pbs-pv .pv-filters {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .pbs-pv .pv-kv {display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr);gap:8px;padding:8px 0;border-bottom:1px solid var(--admin-line)}
  .pv-kv dt {color:var(--admin-muted)}.pv-kv dd {text-align:right;margin:0}
  @media(min-width:520px){
    .pbs-pv .pbs-admin-panel {padding:20px}
    .pbs-pv .pv-feedback {grid-template-columns:minmax(0,1fr) 144px;padding:12px}
    .pbs-pv .pv-model {grid-template-columns:minmax(0,1fr) auto;align-items:center}
    .pbs-pv .pv-filters {grid-template-columns:repeat(3,minmax(0,1fr))}
  }
`;
