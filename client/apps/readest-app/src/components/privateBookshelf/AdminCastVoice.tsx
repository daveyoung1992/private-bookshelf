import { adminMobileQuery } from './AdminMobile';
import { Button, Dialog, DialogBackdrop, DialogDescription, DialogPanel, DialogTitle, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LuLoaderCircle, LuPlay, LuSquare, LuX } from 'react-icons/lu';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { castError, type CastVoice } from './AdminCastSupport';
import { usePreviewClip } from './AdminTtsUi';
import { VoiceCatalog } from './VoiceCatalog';

// One history entry protects the current page while any role panel is open.
// Back dismisses only the top panel, including nested confirmation panels.
const roleDialogs: { close: () => void; url: string }[] = [];
const historyKey = 'pbsRoleDialog';
let historyClosing = false;
function onRoleBack() {
  const top = roleDialogs.at(-1);
  if (historyClosing) {
    historyClosing = false;
    if (top && window.location.href === top.url) window.history.pushState({ ...window.history.state, [historyKey]: top.url }, '', top.url);
    if (!top) window.removeEventListener('popstate', onRoleBack);
    return;
  }
  if (!top || window.location.href !== top.url || window.history.state?.[historyKey] === top.url) return;
  window.history.pushState({ ...window.history.state, [historyKey]: top.url }, '', top.url);
  top.close();
}

function useRoleDialogBack(open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const entry = { close: () => close.current(), url: window.location.href };
    if (!roleDialogs.length) {
      window.addEventListener('popstate', onRoleBack);
      if (!historyClosing && window.history.state?.[historyKey] !== entry.url) {
        window.history.pushState({ ...window.history.state, [historyKey]: entry.url }, '', entry.url);
      }
    }
    roleDialogs.push(entry);
    return () => {
      roleDialogs.splice(roleDialogs.indexOf(entry), 1);
      queueMicrotask(() => {
        if (roleDialogs.length || historyClosing) return;
        if (window.location.href === entry.url && window.history.state?.[historyKey] === entry.url) {
          historyClosing = true;
          window.history.back();
        } else window.removeEventListener('popstate', onRoleBack);
      });
    };
  }, [open]);
}

export function CastDialog({ open, title, description, onClose, children, actions, wide = false }: {
  open: boolean; title: string; description?: ReactNode; onClose: () => void;
  children?: ReactNode; actions?: ReactNode; wide?: boolean;
}) {
  useRoleDialogBack(open, onClose);
  const pointerY = useRef<number | null>(null);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!root || !viewport) return;
    const resize = () => {
      if (window.matchMedia(adminMobileQuery).matches) {
        root.style.height = `${viewport.height}px`;
        root.style.top = `${viewport.offsetTop}px`;
      } else { root.style.height = ''; root.style.top = ''; }
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => { viewport.removeEventListener('resize', resize); viewport.removeEventListener('scroll', resize); };
  }, [root]);
  return <Dialog ref={setRoot} open={open} onClose={onClose} className='pbs-cast-dialog-root'>
    <DialogBackdrop className='pbs-cast-dialog-backdrop' />
    <DialogPanel className={`pbs-cast-dialog-panel${wide ? ' wide' : ''}`}>
      <div className='pbs-cast-grip' aria-hidden onPointerDown={event => {
        pointerY.current = event.clientY;
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerCancel={() => { pointerY.current = null; }} onPointerUp={event => {
        if (pointerY.current !== null && event.clientY - pointerY.current > 44) onClose();
        pointerY.current = null;
      }} />
      <header className='pbs-cast-dialog-header'>
        <DialogTitle>{title}</DialogTitle>
        <Button type='button' className='pbs-cast-button' aria-label='关闭对话框' onClick={onClose}><LuX size={18} /></Button>
      </header>
      {description && <DialogDescription className='pbs-cast-dialog-hint'>{description}</DialogDescription>}
      <div className='pbs-cast-dialog-body'>{children}</div>
      {actions && <footer className='pbs-cast-dialog-actions'>{actions}</footer>}
    </DialogPanel>
  </Dialog>;
}

export function useRolePreview(api: PrivateBookshelfApi, bookId: string) {
  const clip = usePreviewClip();
  const [subject, setSubject] = useState<string>();
  function play(key: string, characterId: string | null, voiceId: string, text?: string) {
    setSubject(key);
    clip.toggle(key, async (signal) => {
      const sample = text === undefined ? await api.adminBookCastPreviewSample(bookId, characterId, signal) : { text };
      signal.throwIfAborted();
      return api.adminPreviewBookCast(bookId, {
        voice_id: voiceId, ...(characterId !== null && { character_id: characterId }),
        ...(sample.text.trim() && { text: sample.text }),
      }, signal);
    }, { trackProgress: true, requestError: (failure) => castError(failure, '试听未完成，请检查音色和供应商状态。') });
  }
  return { ...clip, play, subject };
}

export function CastPreviewButton({ name, phase, disabled, error, onClick }: {
  name: string; phase?: 'loading' | 'playing' | 'ready'; disabled?: boolean; error?: string; onClick: () => void;
}) {
  const active = phase === 'loading' || phase === 'playing';
  const Icon = phase === 'loading' ? LuLoaderCircle : active ? LuSquare : LuPlay;
  return <Button className='pbs-cast-button pbs-role-preview' type='button' aria-label={`${active ? '停止试听' : '试听'}${name}`}
    aria-busy={phase === 'loading' || undefined} aria-pressed={phase === 'playing'} disabled={disabled && !active}
    title={error || undefined} onClick={onClick}>
    <Icon size={17} aria-hidden='true' />{phase === 'loading' ? '生成中' : phase === 'playing' ? '停止' : error ? '重试' : '试听'}
  </Button>;
}

export function CastPreviewStatus({ phase, progress, error }: { phase?: 'loading' | 'playing' | 'ready'; progress?: number; error?: string }) {
  return <div className='pbs-role-preview-status' data-loading={phase === 'loading'}>
    {error ? <small role='alert' title={error}>{error}</small> : phase === 'ready' ? <small role='status'>再次轻点播放</small>
      : phase === 'loading' ? <small role='status'>正在生成试听</small> : phase === 'playing' ? <small role='status'>正在试听</small> : null}
    {phase === 'playing' && <progress aria-label='试听进度' max={1} value={progress ?? 0} />}
  </div>;
}

type PickerProps = {
  api: PrivateBookshelfApi; bookId: string; target: { characterId: string | null; name: string };
  options: CastVoice[]; recent: string[]; current: string | undefined; narration: string;
  suggested?: string; onSelect: (value: string) => void; onClose: () => void;
  paused?: boolean;
};

export function CastVoicePicker({ api, bookId, target, options, current, narration, recent, suggested, onSelect, onClose, paused }: PickerProps) {
  const preview = useRolePreview(api, bookId);
  const [sample, setSample] = useState<string>();
  const [resource, setResource] = useState<'voice' | 'group'>(() =>
    options.find(({ id }) => id === current)?.kind === 'group' ? 'group' : 'voice');
  const tooLong = sample !== undefined && [...sample].length > 120;
  const { characterId, name } = target;
  const stop = preview.stop;
  const shownOptions = options.filter(({ kind = 'voice' }) => kind === resource);
  const actualVoiceLabel = resource === 'group' ? preview.active?.actualVoiceLabel : undefined;
  const suggestion = options.find(({ id }) => id === suggested);
  const showNarration = resource === 'voice' && characterId !== null;
  useEffect(() => {
    const controller = new AbortController();
    void api.adminBookCastPreviewSample(bookId, characterId, controller.signal).then(({ text }) => {
      if (!controller.signal.aborted) setSample(text);
    }).catch(() => {
      if (!controller.signal.aborted) setSample('');
    });
    return () => controller.abort();
  }, [api, bookId, characterId]);
  useEffect(() => { if (paused) stop(); }, [paused, stop]);
  function choose(id: string) {
    stop();
    if (id !== current) onSelect(id);
  }
  function switchResource(next: 'voice' | 'group') {
    if (next === resource) return;
    stop();
    setResource(next);
  }
  return <CastDialog open={!paused} title={`为${name}选择音色`} onClose={onClose} wide
    description={resource === 'group'
      ? '绑定音色组用于今后全书录音。试听由当前组路由选择实际发声成员，替补时实际声音可能变化；试听消耗供应商用量。'
      : '选择单个音色后确认已有录音的处理方式。试听消耗供应商用量。'}
    actions={<Button className='pbs-cast-button' onClick={onClose}>取消</Button>}>
    <div className='pbs-cast-resource-tabs' role='group' aria-label='配音资源类型'>
      <Button type='button' aria-pressed={resource === 'voice'} onClick={() => switchResource('voice')}>单个音色</Button>
      <Button type='button' aria-pressed={resource === 'group'} onClick={() => switchResource('group')}>绑定音色组</Button>
    </div>
    {(showNarration || (suggestion && suggested !== current)) && <div className='pbs-admin-actions'>
      {showNarration && <Button className='pbs-cast-button' disabled={!narration} onClick={() => choose('')}>使用旁白</Button>}
      {suggestion && suggested !== current && <Button className='pbs-cast-button' onClick={() => choose(suggestion.id)}>
        建议 · {suggestion.label}
      </Button>}
    </div>}
    <div className={`pbs-cast-picker-catalog ${resource}`}>
      <VoiceCatalog key={resource} rolePicker progress={preview.active?.progress} actualVoiceLabel={actualVoiceLabel}
        previewId={preview.active?.id} onFilterChange={stop} voices={shownOptions} current={current ?? ''} value={current ?? ''} recent={recent}
        mode={resource === 'voice' ? 'book' : 'plan'} searchLabel={`搜索${name}的${resource === 'group' ? '音色组' : '音色'}`} onSelect={choose}
        onPreview={(id) => { if (sample !== undefined && !tooLong) preview.play(id, characterId, id, sample); }}
        previewBusy={tooLong || sample === undefined} playingId={preview.playingId} loadingId={preview.loadingId} />
    </div>
    <small role='status' className='pbs-cast-feedback'>
      {preview.error || (preview.active?.phase === 'ready' ? '再次轻点播放' : '')}
    </small>
    <Disclosure as='div'>
      <DisclosureButton className='pbs-cast-button'>编辑试听文本</DisclosureButton>
      <DisclosurePanel className='pbs-cast-sample'>
        <label>试听文本<textarea rows={2} disabled={sample === undefined} value={sample ?? ''}
          aria-invalid={tooLong || undefined} onChange={(event) => { stop(); setSample(event.target.value); }} /></label>
        {tooLong && <p role='alert'>请缩短至 120 个字以内。</p>}
      </DisclosurePanel>
    </Disclosure>
  </CastDialog>;
}

export function CastVoiceStyles() {
  return <style jsx global>{`
    .pbs-cast-dialog-root { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; }
    .pbs-cast-dialog-backdrop { position:absolute;inset:0;background:#152f296b;backdrop-filter:blur(3px) }
    .pbs-cast-feedback { line-height:18px;min-height:18px;font-size:13px;color:var(--admin-muted) }
    .pbs-cast-grip { display:none; }
    @keyframes pbs-cast-rise { from {opacity:0;transform:translateY(40px)} }
    @keyframes pbs-cast-in { from {opacity:0;transform:scale(.97)} }
    @media(prefers-reduced-motion:no-preference){
      .pbs-cast-dialog-panel {animation:pbs-cast-in .24s ease-out}
      @media ${adminMobileQuery}{ .pbs-cast-dialog-panel {animation:pbs-cast-rise .31s cubic-bezier(.22,.75,.28,1)} }
    }
    .pbs-cast-dialog-panel { position: relative; box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; min-width: 0;
      width: min(560px,94vw); max-height: 92dvh; border: 1px solid var(--admin-line,#dce5e1); border-radius: 16px; padding: 16px;
      overflow: hidden; color: var(--admin-ink,#192e29); background: var(--admin-paper,#fff); font: 14px/1.45 system-ui,sans-serif; overflow-wrap: anywhere; }
    .pbs-cast-dialog-panel.wide { width: min(760px,94vw); height: min(760px,92dvh); }
    .pbs-cast-dialog-panel > :not(.pbs-cast-dialog-body), .pbs-cast-dialog-body > :not(.pbs-voice-catalog):not(.pbs-cast-picker-catalog) { flex-shrink: 0; }
    .pbs-cast-dialog-body { display: flex; flex: 1 1 auto; flex-direction: column; gap: 12px; min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .pbs-cast-dialog-body > .pbs-voice-catalog, .pbs-cast-dialog-body > .pbs-cast-picker-catalog { display: flex; flex: 1 1 180px; min-height: 180px; overflow: hidden; }
    .pbs-cast-picker-catalog > .pbs-voice-catalog { width: 100%; max-height: none; }
    .pbs-cast-picker-catalog .pbs-voice-catalog .vc-gender {appearance:none; margin:8px 0; padding:0 10px; background:var(--vc-bg); color:var(--vc-ink); border:1px solid var(--vc-line); border-radius:12px; min-height:44px;font-size:16px}
    .pbs-cast-picker-catalog .pbs-voice-catalog .vc-audio {left:auto;right:123px}
    .pbs-cast-picker-catalog .pbs-voice-catalog .vc-audio button {width:72px;border:none;border-radius:12px;}
    .pbs-cast-picker-catalog .pbs-voice-catalog .vc-option {padding:0 2px 0 0; position:relative; gap:4px}
    .pbs-cast-picker-catalog .pbs-voice-catalog .vc-option[data-selected] {box-shadow:none;background:transparent}
    .pbs-cast-picker-catalog .vc-summary {margin-right:74px}
    .pbs-cast-picker-catalog .vc-select {width:46px;flex:none;text-align:center;font-weight:600;color:var(--vc-accent);font-size:14px}
    .pbs-cast-picker-catalog .vc-option progress {position:absolute;bottom:0;left:0;width:100%;height:3px;accent-color:var(--vc-accent)}
    .pbs-cast-picker-catalog.group .vc-select {font-size:12px}
    .pbs-cast-dialog-header, .pbs-cast-dialog-actions { display: flex; gap: 8px; align-items: center; }
    .pbs-cast-dialog-header > h2 { flex: 1; min-width: 0; margin: 0; font-size: 18px; font-weight: 700; }
    .pbs-cast-dialog-actions { justify-content: end; flex-wrap: wrap; }
    .pbs-cast-dialog-actions:has(.pbs-cast-dialog-error) { max-height: 60dvh; overflow-y: auto; overscroll-behavior: contain; }
    .pbs-cast-dialog-actions > .pbs-cast-dialog-error { order: -2; flex-basis: 100%; min-width: 0; padding: 4px; }
    .pbs-cast-dialog-actions > .pbs-cast-dialog-error small { display: block; color: var(--admin-ink,#192e29); }
    .pbs-cast-dialog-actions > .pbs-cast-dialog-error a { display: inline-flex; align-items: center; min-height: 44px; text-decoration: underline; }
    .pbs-cast-dialog-actions > .primary { flex: 1 1 180px; }
    .pbs-cast-resource-tabs { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 3px; padding: 3px; border-radius: 12px; background: var(--admin-soft,#edf5f2); }
    .pbs-cast-resource-tabs > button { min-width: 0; min-height: 44px; border: 0; border-radius: 9px; color: var(--admin-muted,#53645d); background: transparent; font: inherit; font-weight: 650; cursor: pointer; }
    .pbs-cast-resource-tabs > button[aria-pressed=true] { color: var(--admin-green,#106757); background: var(--admin-paper,#fff); box-shadow: 0 1px 4px #1529231f; }
    .pbs-cast-dialog-hint { font-size: 13px; margin: 0; color: var(--admin-muted,#53645d); }
    .pbs-cast-sample textarea { display: block; box-sizing: border-box; min-height: 64px; width: 100%; padding: 7px; font: inherit; font-size: 16px; border-radius: 8px; border: 1px solid var(--admin-line,#dce5e1); background: var(--admin-paper,#fff); color: inherit; }
    .pbs-cast-dialog-error { margin: 0; color: var(--admin-red,#923934); }
    .pbs-cast-button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 44px; min-height: 44px; padding: 7px 10px; border: 0; border-radius: 10px; background: var(--admin-soft,#edf5f2); color: var(--admin-green,#106757); font: inherit; font-weight: 600; cursor: pointer; }
    .pbs-cast-button.primary { background: var(--admin-primary,#106757); color: white; }
    .pbs-cast-button.danger { color: var(--admin-red,#923934); }
    .pbs-cast-button:disabled { opacity: .55; cursor: default; }
    .pbs-role-preview { width: 80px; white-space: nowrap; }
    .pbs-role-preview-status { position: relative; min-width: 0; height: 20px; border-bottom: 2px solid var(--admin-line,#dce5e1); overflow: hidden; }
    .pbs-role-preview-status small { display: block; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-size: 12px; }
    .pbs-role-preview-status[data-loading=true] { border-color: var(--admin-green,#106757); }
    .pbs-role-preview-status progress { position: absolute; bottom: -1px; left: 0; width: 100%; height: 3px; accent-color: var(--admin-green,#106757); }
    @media ${adminMobileQuery} {
      .pbs-cast-dialog-root { align-items: end; }
      .pbs-cast-grip {display:flex;touch-action:none;position:absolute;inset:0 62px auto;height:20px;justify-content:center;padding-top:8px}
      .pbs-cast-grip:before {content:'';width:38px;height:4px;background:#c7ceca;border-radius:4px}
      .pbs-cast-dialog-header {margin-top:6px}
      .pbs-cast-dialog-actions:has(>.primary){display:grid;grid-template-columns:minmax(0,1fr)}
      .pbs-cast-dialog-actions:has(>.primary)>.pbs-cast-button{width:100%}
      .pbs-cast-dialog-actions:has(>.primary)>.primary {order:-1}
      .pbs-cast-dialog-actions:has(>.primary)>:not(.primary) {background:transparent}
      .pbs-cast-dialog-panel, .pbs-cast-dialog-panel.wide { width: 100%; max-height: min(94dvh,100%); border-radius: 16px 16px 0 0; padding: 14px 14px max(14px,env(safe-area-inset-bottom)); }
      .pbs-cast-dialog-panel.wide { height: min(94dvh,100%); }
    }
    @media (max-width: 380px) {
      .pbs-cast-dialog-actions { display: grid; grid-template-columns: minmax(0,1fr); }
      .pbs-cast-dialog-actions > .pbs-cast-button { width: 100%; }
      .pbs-cast-dialog-actions > .primary { order: -1; }
    }
    @media (max-width: 860px) and (max-height: 600px) {
      .pbs-cast-dialog-panel { gap: 8px; padding-top: 10px; }
      .pbs-cast-dialog-body { gap: 8px; }
    }
  `}</style>;
}
