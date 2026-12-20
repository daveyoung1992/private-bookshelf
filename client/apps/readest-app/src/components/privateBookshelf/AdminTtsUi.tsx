import { Button, Input } from '@headlessui/react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import { ChevronLeft, ChevronRight, LoaderCircle, Play, Search, Square, X } from 'lucide-react';
import type { PrivateBookshelfApi, TtsBilling, TtsTag } from '@/services/privateBookshelf';
import type { AdminPreviewAudio } from '@/services/privateBookshelf/api';
import { playPreview } from '@/services/privateBookshelf/previewAudio';
import { aiError } from './AdminAiState';

export const ttsBillingLabel = { auto: '自动识别', plan: '套餐', payg: '按量' } satisfies Record<TtsBilling, string>;

const tabs = [
  ['speech', '合成供应商'],
  ['voice-groups', '音色库'],
  ['tts-usage', '用量与额度'],
] as const;

export function AdminTtsTabs({ current }: { current: typeof tabs[number][0] }) {
  return <nav className='pbs-admin-toolbar' aria-label='TTS 管理' style={{ marginBottom: 16 }}>
    {tabs.map(([route, label]) => <a key={route} href={`#${route}`} aria-current={current === route ? 'location' : undefined}
      className={`pbs-admin-button${current === route ? ' primary' : ''}`}>{label}</a>)}
  </nav>;
}

export function ttsAccountHref(id: string) {
  return `#speech/account/${encodeURIComponent(id)}`;
}

export function ttsGroupHref(id: string) {
  return `#voice-groups/edit/${encodeURIComponent(id)}`;
}

export function AdminTtsFeedback({ error, notice, loading, disabled, retry }: {
  error?: string;
  notice?: string;
  loading?: boolean;
  disabled?: boolean;
  retry?: () => void;
}) {
  return <div className='pbs-admin-feedback'>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
    {loading && <p role='status'>正在读取 TTS 管理数据…</p>}
    {error && retry && <button type='button' className='pbs-admin-button' disabled={disabled || loading}
      onClick={retry}>重新读取</button>}
  </div>;
}

type PreviewRequest = (signal: AbortSignal) => Promise<AdminPreviewAudio>;
export type PreviewPhase = 'loading' | 'playing' | 'ready';
export type PreviewStatus = {
  id: string; phase: PreviewPhase | 'failed'; progress?: number; message?: string; actualVoiceLabel?: string;
};
type PreviewClip = { id: string; controller: AbortController; retry?: () => void };

export function usePreviewClip() {
  const [active, setActive] = useState<PreviewStatus & { phase: PreviewPhase }>();
  const [error, setError] = useState('');
  const clip = useRef<PreviewClip | null>(null);

  const release = useCallback(() => {
    const previous = clip.current;
    clip.current = null;
    previous?.controller.abort();
  }, []);
  useEffect(() => release, [release]);

  const stop = useCallback(() => {
    release();
    setActive(undefined);
    setError('');
  }, [release]);

  function toggle(id: string, request: PreviewRequest, options?: {
    requestError?: (failure: unknown) => string;
    onPlayback?: (active: boolean) => void;
    trackProgress?: boolean;
  }) {
    if (clip.current?.id === id) {
      if (clip.current.retry) clip.current.retry();
      else stop();
      return;
    }
    stop();
    const controller = new AbortController();
    const { signal } = controller;
    const current: PreviewClip = { id, controller };
    clip.current = current;
    setActive({ id, phase: 'loading' });

    function finish(message = '') {
      if (signal.aborted) return;
      stop();
      setError(message);
    }

    async function load() {
      try {
        const blob = await request(signal);
        if (signal.aborted) return;
        if (!blob.size) throw new Error('empty preview');
        const { actualVoiceLabel } = blob;
        const player = new Audio();
        player.setAttribute('playsinline', '');
        player.setAttribute('webkit-playsinline', '');
        const url = URL.createObjectURL(blob);
        player.src = url;
        let borrowing = false;
        const releasePlayback = () => {
          if (borrowing) options?.onPlayback?.(false);
          borrowing = false;
        };
        signal.addEventListener('abort', () => {
          player.onended = player.onpause = player.onerror = player.ontimeupdate = null;
          player.pause();
          // A pending or rejected play may never emit pause. Release its narration lease too.
          player.dispatchEvent(new Event('abort'));
          player.removeAttribute('src');
          URL.revokeObjectURL(url);
          releasePlayback();
        }, { once: true });
        if (options?.trackProgress) player.ontimeupdate = () => {
          if (signal.aborted || !Number.isFinite(player.duration) || player.duration <= 0) return;
          const progress = Math.min(1, Math.max(0, player.currentTime / player.duration));
          setActive((status) => status?.id === id && status.phase === 'playing' && progress > (status.progress ?? 0)
            ? { ...status, progress } : status);
        };
        player.onended = () => finish();
        player.onerror = () => finish('浏览器无法播放此试听音频。');

        async function play() {
          current.retry = undefined;
          setError('');
          setActive({ id, phase: 'loading' });
          borrowing = true;
          options?.onPlayback?.(true);
          try {
            await playPreview(player);
            if (signal.aborted) return;
            player.onpause = () => finish();
            setActive({ id, phase: 'playing', actualVoiceLabel });
          } catch (failure) {
            if (signal.aborted) return;
            releasePlayback();
            if (failure instanceof DOMException && failure.name === 'NotAllowedError') {
              // Safari can require a fresh gesture after the synthesis request.
              current.retry = () => void play();
              setActive({ id, phase: 'ready', actualVoiceLabel });
              setError('请再次轻点试听按钮，播放已生成的音频。');
            } else {
              finish('试听失败，请稍后重试。');
            }
          }
        }
        await play();
      } catch (failure) {
        if (!signal.aborted) finish(options?.requestError?.(failure) ?? '试听失败，请稍后重试。');
      }
    }
    void load();
  }

  useEffect(() => {
    const hide = () => { if (document.hidden) stop(); };
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', stop);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [stop]);

  function retry() { clip.current?.retry?.(); }

  return { active, error, toggle, stop, retry,
    loadingId: active?.phase === 'loading' ? active.id : '',
    playingId: active?.phase === 'playing' ? active.id : '',
  };
}

export function AdminTtsPreviewButton({ phase, label, idle = '试听', disabled, onClick }: {
  phase?: PreviewStatus['phase'];
  label: string;
  idle?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const stopping = phase === 'loading' || phase === 'playing';
  const Icon = phase === 'loading' ? LoaderCircle : stopping ? Square : Play;
  return <Button type='button' className='pbs-admin-button pbs-tts-preview' disabled={disabled && !stopping}
    aria-busy={phase === 'loading'} aria-pressed={phase === 'playing'}
    aria-label={`${stopping ? '停止试听' : phase === 'ready' ? '播放试听' : '试听'} ${label}`}
    onClick={onClick}>
    <Icon size={16} aria-hidden />
    {phase === 'loading' ? '加载' : phase === 'playing' ? '停止' : phase === 'ready' ? '播放' : phase === 'failed' ? '重试' : idle}
  </Button>;
}

export function AdminTtsPreviewPlayer({ children }: {
  children: (toggle: (id: string, label: string, request: PreviewRequest) => void, active: PreviewStatus | undefined, stop: () => void) => ReactNode;
}) {
  const { active, error, stop, toggle } = usePreviewClip();
  const lastId = useRef('');
  const status: PreviewStatus | undefined = error
    ? { ...(active ?? { id: lastId.current, phase: 'failed' }), message: error } : active;
  return children((id, _label, request) => {
    lastId.current = id;
    toggle(id, request, {
      trackProgress: true,
      requestError: (failure) => aiError(failure, '试听失败，请核对音色和供应商状态。'),
    });
  }, status, stop);
}

export function TtsPreviewVoice({ label }: { label: string }) {
  return <small className='pbs-tts-preview-voice' role='status' title={label}>实际发声 · {label}</small>;
}

export function TtsProgress({ status }: { status?: PreviewStatus }) {
  if (!status) return null;
  return <>
    {status.message && <small className='pbs-tts-error' role='alert' title={status.message}>{status.message}</small>}
    {status.phase === 'playing' && <span className='pbs-tts-line' role='progressbar' aria-label='试听进度'
      aria-valuenow={Math.round((status.progress ?? 0) * 100)} style={{ width: `${(status.progress ?? 0) * 100}%` }} />}
  </>;
}

export function TtsLink({ title, sub, href, onClick, disabled, label }: {
  title: string; sub?: string; href?: string; onClick?: () => void; disabled?: boolean; label?: string;
}) {
  const content = <><span><strong>{title}</strong>{sub && <small>{sub}</small>}</span><ChevronRight size={16} aria-hidden /></>;
  return href ? <a className='pbs-tts-link' href={href} aria-label={label}>{content}</a>
    : <Button type='button' className='pbs-tts-link' onClick={onClick} disabled={disabled} aria-label={label}>{content}</Button>;
}

const pageSize = 32;
type RowData = { render: (index: number) => ReactNode; key: (index: number) => string };
function TtsRow({ index, style, data }: ListChildComponentProps<RowData>) {
  return <div style={style} className='pbs-tts-row'>{data.render(index)}</div>;
}

export function TtsRows<T extends { id: string }>({ items, height = 88, children, offset = 0, onScroll, onPageChange }: {
  onPageChange?: () => void;
  items: T[];
  height?: number;
  children: (item: T) => ReactNode;
  offset?: number;
  onScroll?: (offset: number) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const top = useRef(offset);
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < 880);
  const [capacity, resize] = useState(5 * height);
  const [page, setPage] = useState(() => Math.floor(offset / height / pageSize));
  const pages = Math.ceil(items.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const start = mobile ? 0 : current * pageSize;
  const count = mobile ? items.length : Math.min(pageSize, items.length - start);
  const paginated = !mobile && pages > 1;
  useEffect(() => {
    const update = () => {
      const narrow = window.innerWidth < 880;
      if (mobile !== narrow) {
        setPage(Math.floor(top.current / height / pageSize));
        setMobile(narrow);
      }
      const element = host.current;
      if (!element) return;
      const main = element.closest('.pbs-admin-main');
      const y = element.getBoundingClientRect().top + (main?.scrollTop ?? 0);
      resize(Math.max(2 * height, window.innerHeight - y - (narrow ? 108 : pages > 1 ? 84 : 32)));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [height, mobile, pages]);
  function change(next: number) {
    onPageChange?.();
    top.current = next * pageSize * height;
    setPage(next);
  }
  return <div ref={host} className='pbs-tts-list'>
    <FixedSizeList<RowData> key={`${mobile}:${start}`} height={Math.min(count * height, capacity)} width='100%' itemSize={height}
      itemCount={count} overscanCount={3} initialScrollOffset={Math.max(0, Math.min(top.current - start * height, count * height - capacity))}
      onScroll={({ scrollOffset }) => { top.current = start * height + scrollOffset; onScroll?.(top.current); }}
      itemKey={(index, data) => data.key(index)}
      itemData={{ render: (index) => children(items[start + index]!), key: (index) => items[start + index]!.id }}>
      {TtsRow}
    </FixedSizeList>
    {paginated && <div className='pbs-admin-toolbar pbs-tts-pages'>
      <Button type='button' disabled={!current} onClick={() => change(current - 1)}>上一页</Button>
      <small>{current + 1} / {pages}</small>
      <Button type='button' disabled={current + 1 >= pages} onClick={() => change(current + 1)}>下一页</Button>
    </div>}
  </div>;
}

// Keep searches and positions in memory only, scoped to this admin API instance.
type ListPosition = { query: string; language: string; provider: string; gender: string; kind: string; offset: number };
const listPositions = new WeakMap<PrivateBookshelfApi, Map<string, ListPosition>>();
export function useTtsListPosition(api: PrivateBookshelfApi, name: string) {
  const [position, setPosition] = useState(() => listPositions.get(api)?.get(name) ?? {
    query: '', language: '', provider: '', gender: '', kind: '', offset: 0,
  });
  function remember(next: ListPosition) {
    const positions = listPositions.get(api) ?? new Map();
    positions.set(name, next);
    listPositions.set(api, positions);
  }
  function filter(values: Partial<Omit<ListPosition, 'offset'>>) {
    const next = { ...position, ...values, offset: 0 };
    remember(next);
    setPosition(next);
  }
  return { ...position, filter, onScroll: (offset: number) => remember({ ...position, offset }) };
}

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();
const tagText = (tags: TtsTag[]) => normalize(tags.flatMap((tag) => [tag.name, ...tag.aliases]).join(' '));

// Accounts and groups don't include tags. Probe the shared vocabulary only on search,
// then read effective bindings with limited concurrency only for possible tag queries.
export function useTtsSearch<T extends { id: string }>(api: PrivateBookshelfApi | undefined, kind: 'voice' | 'group',
  items: T[], query: string, describe: (item: T) => string) {
  const [cache, setCache] = useState<{ vocabulary?: string; entries: Map<string, TtsTag[]> }>({ entries: new Map() });
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const term = normalize(query);
  const tokens = term.split(/[\s,，、]+/u).filter(Boolean);
  const ids = JSON.stringify(items.map(({ id }) => id));
  useEffect(() => {
    setFailed(false);
    setLoading(false);
    if (!api || !term || ids === '[]') return;
    const service = api;
    const mayMatch = (text: string) => term.split(/[\s,，、]+/u).some((word) => word && text.includes(word));
    if (cache.vocabulary !== undefined && !mayMatch(cache.vocabulary)) return;
    const missing = (JSON.parse(ids) as string[]).filter((id) => !cache.entries.has(id));
    if (!missing.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const entries = new Map(cache.entries);
    let vocabulary = cache.vocabulary;
    async function read(id: string) {
      const { tags, effective } = await service.adminVoiceTags({ kind, id }, signal);
      signal.throwIfAborted();
      const active = new Set(effective);
      entries.set(id, tags.filter((tag) => active.has(tag.id)));
      vocabulary ??= tagText(tags);
    }
    async function search() {
      try {
        if (vocabulary === undefined) await read(missing.shift()!);
        if (!mayMatch(vocabulary ?? '')) return;
        let index = 0;
        async function worker() {
          while (!signal.aborted && index < missing.length) await read(missing[index++]!);
        }
        await Promise.all([worker(), worker(), worker()]);
      } catch {
        if (!signal.aborted) {
          setFailed(true);
          setLoading(false);
          controller.abort();
        }
      } finally {
        if (!signal.aborted) {
          setCache({ vocabulary, entries });
          setLoading(false);
        }
      }
    }
    setLoading(true);
    const timer = window.setTimeout(search, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [api, kind, ids, term, cache, attempt]);
  const visible = items.filter((item) => {
    if (!tokens.length) return true;
    const text = `${normalize(describe(item))} ${tagText(cache.entries.get(item.id) ?? [])}`;
    return tokens.every((token) => text.includes(token));
  });
  return {
    visible, loading, tags: (id: string) => cache.entries.get(id)?.map(({ name }) => name).join(' '),
    invalidate: () => setCache({ entries: new Map() }),
    feedback: failed ? <p role='alert'>部分标签未能读取。
      <Button className='pbs-admin-button' type='button' onClick={() => setAttempt(attempt + 1)}>重新读取标签</Button>
    </p> : null,
  };
}

export function TtsSearch({ label, query, change, count, loading, children }: {
  label: string; query: string; change: (value: string) => void; count: number; loading?: boolean; children?: ReactNode;
}) {
  return <div className='pbs-tts-search'>
    <Search size={17} aria-hidden />
    <Input type='search' aria-label={label} placeholder={label} value={query} onChange={(event) => change(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
    <small role='status'>{loading ? '查找中' : `${count} 项`}</small>
    {children}
  </div>;
}

// A back traversal is asynchronous. A panel opened during cleanup must wait for
// the previous entry to be popped before registering its own back handler.
let pendingBack: Promise<void> | undefined;

// Settings pages stay inside the shell. Impact confirmations use the native top layer.
export function TtsDialog({ title, children, busy, onClose, page, actions, active = true }: {
  title: string; children: ReactNode; busy?: boolean; onClose: () => void; page?: boolean; actions?: ReactNode; active?: boolean;
}) {
  const label = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const current = useRef({ busy, onClose });
  current.current = { busy, onClose };
  useEffect(() => {
    if (!active) return;
    const dialog = ref.current!;
    const trigger = document.activeElement;
    const main = dialog.closest('.pbs-admin-main');
    const scroll = main?.scrollTop ?? 0;
    if (page) {
      dialog.open = true;
      if (main) main.scrollTop = 0;
      dialog.querySelector('h1')?.focus({ preventScroll: true });
    } else if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    const url = window.location.href;
    const push = () => window.history.pushState({ ...window.history.state, pbsTtsDialog: label }, '', url);
    const back = () => {
      if (window.location.href !== url || window.history.state?.pbsTtsDialog === label) return;
      if (current.current.busy) push();
      else current.current.onClose();
    };
    // Wait for a stable mount. Switching from settings to impact uses the same history entry.
    const timer = window.setTimeout(async () => {
      if (pendingBack) await pendingBack;
      if (!dialog.isConnected || dialog.hidden || window.location.href !== url) return;
      if (window.history.state?.pbsTtsDialog) {
        window.history.replaceState({ ...window.history.state, pbsTtsDialog: label }, '', url);
      } else push();
      window.addEventListener('popstate', back);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('popstate', back);
      dialog.close?.();
      if (page && main && window.location.href === url) main.scrollTop = scroll;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
      if (window.location.href === url && window.history.state?.pbsTtsDialog === label && !document.querySelector('.pbs-tts-dialog:not([hidden])')) {
        pendingBack = new Promise<void>((resolve) => {
          window.addEventListener('popstate', () => { pendingBack = undefined; resolve(); }, { once: true });
        });
        window.history.back();
      }
    };
  }, [label, page, active]);
  if (page) return <dialog ref={ref} hidden={!active} className='pbs-tts-dialog pbs-tts-page pbs-admin-stack' aria-labelledby={label}
    onKeyDown={(event) => { if (event.key === 'Escape' && !busy && !event.defaultPrevented) onClose(); }}>
    <header className='pbs-tts-spread'>
      <Button type='button' className='pbs-admin-button pbs-tts-text' aria-label='返回' disabled={busy} onClick={onClose}><ChevronLeft size={19} /></Button>
      <h1 tabIndex={-1} id={label}>{title}</h1>{actions}
    </header>
    {children}
  </dialog>;
  return <dialog ref={ref} hidden={!active} aria-labelledby={label} className='pbs-admin-panel pbs-tts-dialog'
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className='pbs-admin-stack'>
      <header className='pbs-admin-toolbar'><h2 id={label} style={{ flex: 1 }}>{title}</h2>{actions}
        <Button type='button' className='pbs-admin-button' aria-label='关闭' disabled={busy} onClick={onClose}><X size={18} /></Button>
      </header>
      {children}
    </div>
  </dialog>;
}

export function AdminTtsStyles() {
  return <style>{`
    .pbs-tts-root { max-width: 960px; margin-inline: auto; font-size: 16px; }
    .pbs-tts-root.pbs-tts-provider { max-width: 800px; }
    @media (prefers-color-scheme: light) {
      .pbs-tts-root { --admin-paper: #fffefa; --admin-line: #dfe6df; --admin-subtle: #e7ece7; --admin-muted: #597268; }
      .pbs-tts-provider { --admin-ink: #193b30; --admin-green: #174c3d; --admin-primary: #174c3d; --admin-subtle: #eef1e9;
        --admin-line: #e2e2d8; --admin-control: var(--admin-line); --admin-muted: #63716a; --admin-paper: #fffdf8; }
      .pbs-admin .pbs-tts-provider .pbs-admin-field :is(input,select) { background: #f3f2eb; }
    }
    .pbs-tts-root .pbs-admin-title { margin-bottom: 16px; }
    .pbs-admin .pbs-tts-provider h1 { font-size: clamp(28px,4vw,36px); font-weight: 680; letter-spacing: -.035em; }
    .pbs-tts-root .pbs-admin-panel { border-radius: 18px; }
    .pbs-tts-provider .pbs-admin-panel { border-radius: 14px; }
    .pbs-tts-root .pbs-admin-stack { gap: 12px; }
    .pbs-tts-provider > .pbs-admin-stack { gap: 16px; }
    .pbs-tts-root .pbs-admin-field { font-size: 14px; font-weight: 500; gap: 4px; }
    .pbs-tts-root .pbs-admin-check { font-size: 14px; }
    .pbs-tts-root .pbs-admin-field :is(input,select) { font-weight: 400; }
    .pbs-tts-root :is(.pbs-admin-field,.pbs-tts-search) input { font-size: 16px; }
    .pbs-admin .pbs-tts-root :is(.pbs-tts-wide,.pbs-tts-page form > fieldset > .pbs-admin-actions > .primary) {
      display: flex; width: 100%; min-height: 48px; border-radius: 13px; }
    .pbs-tts-page form > fieldset > .pbs-admin-actions { justify-content: center; }
    .pbs-admin .pbs-tts-root .pbs-tts-text, .pbs-admin .pbs-tts-root .pbs-tts-preview,
    .pbs-admin .pbs-tts-root .pbs-tts-rank .pbs-admin-button, .pbs-admin .pbs-tts-list .pbs-tts-row > .pbs-admin-button {
      padding-inline: 5px; border: 0; background: transparent; justify-self: center; }
    .pbs-admin .pbs-tts-root :is(.pbs-tts-text,.pbs-tts-link,.pbs-tts-preview,.pbs-tts-entry):hover { background: var(--admin-subtle); }
    .pbs-admin .pbs-tts-link { display: flex; align-items: center; justify-content: space-between; width: 100%;
      text-align: start; gap: 10px; padding: 10px 2px; min-height: 64px; color: inherit; text-decoration: none; }
    .pbs-tts-link + .pbs-tts-link { border-top: 1px solid var(--admin-line); }
    .pbs-tts-link small { display: block; margin-top: 2px; }
    .pbs-tts-link svg,.pbs-tts-row > svg,.pbs-tts-arrow { flex: none; color: var(--admin-green); }
    .pbs-tts-spread,.pbs-tts-pages { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .pbs-tts-pages { padding-inline: 12px; border-top: 1px solid var(--admin-line); color: var(--admin-green); }
    .pbs-admin .pbs-tts-pages button { min-width: 64px; }
    .pbs-tts-root:has(.pbs-tts-page) :is(.pbs-tts-base,.pbs-tts-tabs,.pbs-admin-title,.pv-heading) { display: none; }
    .pbs-tts-root .pbs-admin-feedback:empty { display: none; }
    .pbs-admin .pbs-tts-root dialog.pbs-tts-page { position: static; margin: 0; padding: 0; background: none; color: inherit; width: 100%;
      max-width: none; max-height: none; overflow: visible; border: 0; }
    .pbs-tts-page > header h1 { flex: 1; min-width: 0; }
    .pbs-admin .pbs-tts-page > header > .pbs-tts-text { margin-left: -12px; }
    .pbs-admin .pbs-tts-page .pbs-tts-tag-filter { display: grid; grid-template-columns: minmax(0,1fr) minmax(90px,32%); gap: 8px; }
    .pbs-admin .pbs-tts-page .pbs-tts-tag-filter :is(input,select) { width: 100%; font-size: 16px; padding-inline: 7px; }
    .pbs-tts-page .pbs-tts-sources { display: flex; gap: 6px 14px; flex-wrap: wrap; }
    .pbs-tts-root .pbs-tts-page header { background: none; position: relative; top: auto; padding: 0; }
    .pbs-tts-chips { display: flex; flex-wrap: wrap; gap: 6px; max-height: 350px; overflow: auto; padding: 3px; }
    .pbs-tts-chips button { border: 1px solid var(--admin-line); border-radius: 10px; padding: 6px 10px; font-size: 14px; font-weight: 600; }
    .pbs-tts-chips button[aria-pressed=true] { color: var(--admin-green); background: var(--admin-soft); }
    .pbs-tts-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .pbs-tts-tabs { display: grid; grid-template-columns: 1fr 1fr; padding: 4px; border-radius: 12px; background: var(--admin-subtle); }
    .pbs-tts-tabs button { color: var(--admin-muted); font-weight: 600; border-radius: 9px; }
    .pbs-tts-tabs [aria-selected=true] { background: var(--admin-paper); box-shadow: 0 1px 4px #0001; color: var(--admin-green); }
    .pbs-tts-row, .pbs-tts-member { display: flex; align-items: center; gap: 8px; position: relative; border-bottom: 1px solid var(--admin-line); }
    .pbs-admin .pbs-tts-entry { flex: 1; min-width: 0; display: grid; gap: 2px; text-align: start; text-decoration: none; color: var(--admin-ink); }
    .pbs-tts-search :is(svg,small) { flex: none; white-space: nowrap; }
    .pbs-tts-search { min-height: 48px; display: flex; align-items: center; gap: 8px; padding: 0 12px; background: var(--admin-paper); border: 1px solid var(--admin-line); border-radius: 12px; color: var(--admin-muted); }
    .pbs-tts-search:focus-within { outline: 2px solid var(--admin-focus); }
    .pbs-admin .pbs-tts-search input[type=search] { flex: 1; padding: 0; border: 0; outline: none; color: var(--admin-ink); font-size: 16px; background: transparent; }
    .pbs-tts-search button { display: grid; place-content: center; margin-inline: -6px -10px; }
    .pbs-tts-search button[aria-expanded=true], .pbs-tts-search button[data-filtered=true] { background: var(--admin-soft); color: var(--admin-green); border-radius: 10px; }
    .pbs-admin .vc-filter-button { display: inline-flex; align-items: center; gap: 5px; margin-inline-start: auto; min-height: 44px; padding-inline: 10px; border: 1px solid var(--admin-line); border-radius: 10px; color: var(--admin-green); background: transparent; white-space: nowrap; }
    .pbs-admin .vc-filter-button[aria-expanded=true] { background: var(--admin-soft); }
    .pbs-admin .vc-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
    .pbs-admin .vc-fields select { width: 100%; min-height: 44px; padding: 4px 8px; border: 1px solid var(--admin-line); border-radius: 10px; background: var(--admin-paper); color: var(--admin-ink); font-size: 16px; }

    .pbs-tts-list { border-radius: 16px; background: var(--admin-paper); box-shadow: 0 0 0 1px var(--admin-line); }
    .pbs-tts-list .pbs-tts-row { padding-inline: 14px; }
    .pbs-tts-list .pbs-tts-entry { align-content: center; align-self: stretch; grid-template-columns: minmax(0,1fr); }
    .pbs-tts-list .pbs-tts-entry small { font-size: 13px; }
    .pbs-tts-list .pbs-tts-row :focus-visible { outline-offset: -3px; }
    .pbs-admin-panel > .pbs-tts-list { box-shadow: none; border-radius: 0; }
    .pbs-admin-panel > .pbs-tts-list .pbs-tts-row { padding-inline: 2px; }
    .pbs-tts-list .pbs-tts-member > fieldset { margin-inline: -10px; }
    .pbs-tts-root .pbs-tts-rank { display: grid; grid-template-columns: minmax(0,1.6fr) minmax(44px,1fr) auto; gap: 4px; border: 0; }
    .pbs-tts-rank-name { display: flex; gap: 4px; align-items: center; text-align: start; font-size: 15px; }
    .pbs-tts-rank-name svg { flex: none; color: var(--admin-muted); }
    .pbs-tts-rank-name[aria-expanded=true] svg { transform: rotate(180deg); }
    .pbs-tts-rank :is(.pbs-admin-actions,.pbs-admin-field), .pbs-tts-rank > small { grid-column: 1 / -1; }
    .pbs-tts-rank .pbs-admin-field { grid-template-columns: auto 110px; align-items: center; justify-content: end; gap: 8px; }
    .pbs-tts-rank .pbs-admin-actions { padding-block: 4px 16px; gap: 8px; }
    .pbs-tts-rank .pbs-admin-actions small { margin-right: auto; }
    .pbs-admin .pbs-tts-root .pbs-tts-rank .pbs-admin-button { padding-inline: 3px; font-size: 14px; }
    .pbs-admin .pbs-tts-root .pbs-tts-rank > .pbs-admin-button.danger { justify-self: end; }
    .pbs-admin .pbs-tts-group > fieldset:last-child { gap: 8px; }
    .pbs-admin .pbs-tts-list .pbs-tts-tags { min-width: 44px; }
    @media(max-width: 540px) {
      .pbs-tts-arrow { display: none; }
      .pbs-tts-root .pbs-tts-group .pbs-admin-form-grid { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px; }
      .pbs-tts-root .pbs-tts-group .pbs-admin-form-grid:first-child { grid-template-columns: minmax(0,1fr); }
      .pbs-tts-rank .pbs-admin-actions > small { flex-basis: 100%; }
      .pbs-tts-rank .pbs-admin-actions { justify-content: space-between; }
      .pbs-tts-list .pbs-tts-row { padding-inline: 10px; gap: 4px; }
      .pbs-admin .pbs-tts-root .pbs-tts-preview { padding-inline: 3px; }
    }
    .pbs-tts-list .pbs-tts-row:last-child { border: 0; }
    .pbs-tts-list .pbs-tts-row .pbs-tts-tags { padding: 0; background: transparent; border: none; }
    .pbs-tts-list .pbs-tts-row .pbs-tts-tags:hover { background: var(--admin-soft); }
    .pbs-tts-entry :is(strong,small), .pbs-tts-error, .pbs-tts-preview-voice { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .pbs-tts-preview-voice { color: var(--admin-green); }
    .pbs-tts-group-audition > span { flex: 1; min-width: 0; }
    .pbs-tts-group-audition > span .pbs-tts-preview-voice { min-height: 1.25em; }
    .pbs-tts-entry:hover strong { color: var(--admin-green); }
    .pbs-tts-row .pbs-admin-button, .pbs-admin .pbs-tts-preview { padding-inline: 7px; gap: 4px; }
    .pbs-admin .pbs-tts-preview { min-width: 72px; white-space: nowrap; }
    .pbs-tts-line, .pbs-tts-error { position: absolute; left: 0; bottom: 0; }
    .pbs-tts-line { height: 2px; background: var(--admin-green); }
    .pbs-admin .pbs-tts-error { right: 0; color: var(--admin-red); background: var(--admin-paper); font-size: 12px; }
    .pbs-admin .pbs-tts-dialog { position: fixed; margin: auto; width: min(92vw,760px); max-height: 90dvh; overflow: auto; overscroll-behavior: contain; }
    .pbs-tts-dialog::backdrop { background: #08161180; }
    .pbs-tts-dialog header { position: sticky; top: -14px; padding-block: 6px; z-index: 1; background: var(--admin-paper); }
    @media(max-width: 640px) {
      .pbs-admin .pbs-tts-dialog { margin: auto 0 0; width: 100%; max-width: 100%; border-radius: 18px 18px 0 0; padding-bottom: calc(18px + env(safe-area-inset-bottom)); }
    }
  `}</style>;
}
