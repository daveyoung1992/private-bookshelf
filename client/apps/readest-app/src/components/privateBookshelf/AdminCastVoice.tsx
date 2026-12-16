import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogDescription,
  DialogPanel,
  DialogTitle,
  Disclosure,
  DisclosureButton,
  DisclosurePanel,
} from '@headlessui/react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { LuArrowRight, LuPlay, LuSquare, LuX } from 'react-icons/lu';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { playPreview, trackPreview } from '@/services/privateBookshelf/previewAudio';
import { castError, type CastVoice } from './AdminCastSupport';
import { VoiceCatalog } from './VoiceCatalog';

const previewTextLimit = 120;

type Target = { characterId: string | null; name: string };
type PreviewProps = {
  api: PrivateBookshelfApi;
  bookId: string;
  target: Target;
  onClose: () => void;
};

export function CastDialog({
  open,
  title,
  description,
  onClose,
  children,
  actions,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onClose} className='pbs-cast-dialog-root'>
      <DialogBackdrop className='pbs-cast-dialog-backdrop' />
      <DialogPanel className='pbs-cast-dialog-panel'>
        <header className='pbs-cast-dialog-header'>
          <DialogTitle>{title}</DialogTitle>
          <Button
            type='button'
            className='pbs-cast-button'
            aria-label='关闭对话框'
            onClick={onClose}
          >
            <LuX size={18} />
          </Button>
        </header>
        {description && (
          <DialogDescription className='pbs-cast-dialog-hint'>{description}</DialogDescription>
        )}
        {children}
        {actions && <footer className='pbs-cast-dialog-actions'>{actions}</footer>}
      </DialogPanel>
    </Dialog>
  );
}

// The sample belongs to the role. Switching a voice replaces only the synthesis request and audio.
function useCastPreview({ api, bookId, target }: PreviewProps) {
  const [sample, setSample] = useState<{ text: string; source: string }>();
  const [text, setText] = useState('');
  const [pending, setPending] = useState('');
  const [playing, setPlaying] = useState('');
  const [clip, setClip] = useState<{ id: string; blob: Blob }>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const hintId = useId();
  const count = [...text].length;
  const tooLong = count > previewTextLimit;
  const { characterId, name } = target;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .adminBookCastPreviewSample(bookId, characterId, signal)
      .then((line) => {
        if (signal.aborted) return;
        setSample(line);
        setText(line.text);
      })
      .catch(() => {
        if (!signal.aborted) setSample({ text: '', source: 'unavailable' });
      });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [api, bookId, characterId]);

  useEffect(() => {
    const player = audio.current;
    if (!clip || !player || typeof URL.createObjectURL !== 'function') return;
    const url = URL.createObjectURL(clip.blob);
    player.src = url;
    let active = true;
    void playPreview(player).catch(() => {
      if (active) setError('浏览器未能自动播放，请使用音频控件播放。');
    });
    return () => {
      active = false;
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(url);
    };
  }, [clip]);

  function stop() {
    request.current?.abort();
    request.current = null;
    audio.current?.pause();
    setPending('');
    setPlaying('');
    setClip(undefined);
    setError('');
  }

  async function generate(id: string) {
    stop();
    if (!id || pending === id || playing === id || !sample || tooLong) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(id);
    try {
      const blob = await api.adminPreviewBookCast(
        bookId,
        {
          voice_id: id,
          ...(characterId === null ? {} : { character_id: characterId }),
          ...(text.trim() ? { text } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      if (!blob.size) throw new Error('empty preview');
      setClip({ id, blob });
    } catch (failure) {
      if (!signal.aborted)
        setError(castError(failure, '试听未完成，请核对音色和供应商状态后重试。'));
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setPending('');
      }
    }
  }

  const source = !sample
    ? '正在读取默认台词…'
    : text !== sample.text
      ? '自填试听文本'
      : sample.source === 'narration'
        ? '本书旁白'
        : sample.source === 'dialogue'
          ? '角色台词'
          : sample.source === 'fallback'
            ? '通用试听片段'
            : '暂时无法读取默认台词，可自行输入或留空。';
  const editor = (
    <div className='pbs-cast-sample'>
      <label>
        试听文本
        <textarea
          rows={2}
          value={text}
          disabled={!sample}
          aria-invalid={tooLong || undefined}
          aria-describedby={hintId}
          onChange={(event) => {
            stop();
            setText(event.target.value);
          }}
        />
      </label>
      <p id={hintId} className='pbs-cast-dialog-hint'>
        {source} · {count} / {previewTextLimit} 个 Unicode 码点
        {tooLong && '，请缩短至 120 个码点以内。'}
      </p>
    </div>
  );
  const status = (
    <>
      {pending && <p role='status'>正在生成试听音频…</p>}
      {error && (
        <p role='alert' className='pbs-cast-dialog-error'>
          {error}
        </p>
      )}
      {clip && (
        // biome-ignore lint/a11y/useMediaCaption: the editable sample provides the transcript.
        <audio
          key={clip.id}
          ref={audio}
          controls
          aria-label={`${name}的试听音频`}
          onPlay={(event) => {
            trackPreview(event.currentTarget);
            setPlaying(clip.id);
            setError('');
          }}
          onPause={() => setPlaying('')}
          onEnded={() => setPlaying('')}
          onError={() => {
            setPlaying('');
            setError('浏览器无法播放此试听音频。');
          }}
        />
      )}
    </>
  );
  const controls = (id: string, onStart?: () => void) =>
    pending || playing ? (
      <Button type='button' className='pbs-cast-button' onClick={stop}>
        <LuSquare size={15} />
        停止
      </Button>
    ) : (
      <Button
        type='button'
        className='pbs-cast-button primary'
        disabled={!sample || tooLong || !id}
        onClick={() => {
          onStart?.();
          void generate(id);
        }}
      >
        <LuPlay size={15} />
        {clip ? '重新试听' : '试听'}
      </Button>
    );
  return { editor, controls, status, pending, playing, generate, stop, source, tooLong, clip };
}

export function CastAuditionDialog(
  props: PreviewProps & { target: Target & { voice: CastVoice } },
) {
  const { target, onClose } = props;
  const preview = useCastPreview(props);
  return (
    <CastDialog
      open
      title={`试听 · ${target.name}`}
      description={`${target.voice.label} · 试听会消耗供应商用量`}
      onClose={onClose}
      actions={
        <>
          <Button type='button' className='pbs-cast-button' onClick={onClose}>
            关闭
          </Button>
          {preview.clip && !preview.playing && (
            <Button type='button' className='pbs-cast-button' onClick={preview.stop}>
              停止
            </Button>
          )}
          {preview.controls(target.voice.id)}
        </>
      }
    >
      {preview.editor}
      {preview.status}
    </CastDialog>
  );
}

type PickerProps = PreviewProps & {
  options: CastVoice[];
  recent: string[];
  current: string;
  value: string;
  narration: string;
  details: string;
  aliases?: readonly string[];
  hint: string;
  error?: string;
  busy: boolean;
  dirty: boolean;
  canSave: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onKeep: () => void;
};

export function CastVoicePicker(props: PickerProps) {
  const {
    target,
    options,
    current,
    recent,
    value,
    narration,
    aliases = [],
    details,
    hint,
    error,
    busy,
    dirty,
    canSave,
    onChange,
    onSave,
    onClose,
    onKeep,
  } = props;
  const preview = useCastPreview(props);
  const [candidate, setCandidate] = useState('');
  const [comparing, setComparing] = useState(false);
  const [editing, setEditing] = useState(false);
  const touch = window.matchMedia('(pointer: coarse)').matches;
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 860px)').matches);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const isRole = target.characterId !== null;
  const label = (id: string) =>
    id
      ? (options.find((item) => item.id === id)?.label ?? '不可用')
      : isRole
        ? '使用旁白'
        : '未选择';
  const heading = `为${target.name}选择音色`;

  useEffect(() => {
    const media = window.matchMedia('(max-width: 860px)');
    const update = () => setMobile(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (!panel) return;
    // Headless UI mounts its portal after the picker and focuses the panel on touch.
    if (touch) title.current?.focus({ preventScroll: true });
    const viewport = window.visualViewport;
    if (!viewport) return;
    const resize = () => {
      panel.style.height = `${viewport.height}px`;
      panel.style.top = `${viewport.offsetTop}px`;
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, [panel, touch]);

  function audition(id: string) {
    if (busy) return;
    setCandidate(id);
    if (comparing && !preview.tooLong) void preview.generate(id);
    else setEditing(true);
  }

  const confirming = candidate && !comparing;
  const content = (
    <>
      <header className='pbs-cast-dialog-header'>
        <Button
          type='button'
          className='pbs-cast-button'
          aria-label='关闭对话框'
          disabled={busy}
          onClick={onClose}
        >
          <LuX size={18} />
        </Button>
        {mobile ? (
          <DialogTitle
            ref={title}
            tabIndex={-1}
            aria-label={confirming ? `试听 · ${target.name}` : heading}
          >
            {heading}
          </DialogTitle>
        ) : (
          <h3>{heading}</h3>
        )}
        {isRole && (
          <Button
            type='button'
            className='pbs-cast-button'
            aria-label='使用旁白 不单独绑定音色，由旁白朗读'
            aria-pressed={!value}
            disabled={busy || !narration}
            onClick={() => onChange('')}
          >
            使用旁白
          </Button>
        )}
      </header>
      {details && <p className='pbs-cast-dialog-hint'>{details}</p>}
      {aliases.length > 0 && (
        <Disclosure as='div' className='pbs-role-aliases'>
          {({ open }) => <>
            <DisclosureButton className='pbs-cast-button'>
              {open ? '收起别名' : `查看全部 ${aliases.length} 个别名`}
            </DisclosureButton>
            <DisclosurePanel as='ul' tabIndex={0} aria-label='全部别名'>
              {aliases.map((alias) => <li key={alias}>{alias}</li>)}
            </DisclosurePanel>
          </>}
        </Disclosure>
      )}
      <VoiceCatalog
        voices={options}
        current={current}
        value={value}
        recent={recent}
        searchLabel={`搜索${target.name}的音色`}
        onSelect={(id) => {
          if (!busy) onChange(id);
        }}
        onPreview={audition}
        playingId={preview.playing}
        loadingId={preview.pending}
      />
      <div className='pbs-cast-preview-tools'>
        <span>
          {candidate ? (
            <strong role='heading' aria-level={4} aria-label={`试听 · ${target.name}`}>
              {label(candidate)}
            </strong>
          ) : (
            preview.source
          )}
          {' · 试听消耗用量'}
        </span>
        {candidate && (
          <Button
            type='button'
            className='pbs-cast-button'
            onClick={() => {
              preview.stop();
              setCandidate('');
              setEditing(false);
              if (mobile && confirming) onKeep();
            }}
          >
            关闭
          </Button>
        )}
        {!confirming && (
          <Button
            type='button'
            className='pbs-cast-button'
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? '收起文本' : '编辑文本'}
          </Button>
        )}
        {candidate &&
          preview.controls(candidate, () => {
            setComparing(true);
            setEditing(false);
          })}
      </div>
      {editing && preview.editor}
      {preview.status}
      {error && (
        <p role='alert' className='pbs-cast-dialog-error'>
          {error}
        </p>
      )}
      <p className='pbs-cast-dialog-hint'>{hint}</p>
      <footer className='pbs-cast-dialog-actions'>
        <strong>
          {label(current)}{' '}
          {current !== value && (
            <>
              <LuArrowRight size={15} /> {label(value)}
            </>
          )}
        </strong>
        <Button type='button' className='pbs-cast-button' disabled={busy} onClick={onClose}>
          取消
        </Button>
        {dirty && !canSave && !busy ? (
          <Button type='button' className='pbs-cast-button primary' onClick={onKeep}>
            保留修改
          </Button>
        ) : (
          <Button
            type='button'
            className='pbs-cast-button primary'
            aria-label={mobile ? `保存${target.name}的配音` : undefined}
            disabled={!dirty || !canSave}
            onClick={onSave}
          >
            保存给{target.name}
          </Button>
        )}
      </footer>
    </>
  );
  if (mobile)
    return (
      <Dialog
        open
        onClose={onClose}
        initialFocus={touch ? title : undefined}
        className='pbs-cast-dialog-root'
      >
        <DialogPanel ref={setPanel} className='pbs-cast-editor mobile'>
          {content}
        </DialogPanel>
      </Dialog>
    );
  return (
    <section
      className='pbs-cast-editor'
      aria-label={heading}
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {content}
    </section>
  );
}

export function CastVoiceStyles() {
  return (
    <style jsx global>{`
    .pbs-cast-dialog-root { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; }
    .pbs-cast-dialog-backdrop { position: absolute; inset: 0; background: #15292399; }
    .pbs-cast-dialog-panel, .pbs-cast-editor {
      position: relative; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; min-width: 0;
      border: 1px solid var(--admin-line,#dce5e1); border-radius: 16px; padding: 18px; overflow: auto;
      color: var(--admin-ink,#192e29); background: var(--admin-paper,#fff); font: 14px/1.45 system-ui,sans-serif; overflow-wrap: anywhere;
    }
    .pbs-cast-dialog-panel { width: min(520px,94vw); max-height: 92dvh; }
    .pbs-cast-editor { height: clamp(510px,calc(100dvh - 76px),840px); position: sticky; top: 12px; }
    .pbs-cast-editor.mobile { position: fixed; inset: 0; width: 100%; height: 100dvh; border: 0; border-radius: 0; padding: max(12px,env(safe-area-inset-top)) 14px max(12px,env(safe-area-inset-bottom)); }
    .pbs-cast-editor > :not(.pbs-voice-catalog) { flex-shrink: 0; }
    .pbs-role-aliases ul { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 6px 0 0; padding: 0; overflow-y: auto; max-height: min(20dvh, 148px); }
    .pbs-role-aliases li { max-width: 100%; border-radius: 6px; padding: 4px 8px; background: var(--admin-subtle,#edf5f2); overflow-wrap: anywhere; }
    .pbs-cast-editor .pbs-voice-catalog { min-height: 180px; max-height: none; }
    .pbs-cast-dialog-header, .pbs-cast-dialog-actions, .pbs-cast-preview-tools { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; }
    .pbs-cast-dialog-header > :is(h2,h3), .pbs-cast-dialog-actions strong, .pbs-cast-preview-tools span { flex: 1; min-width: 0; margin: 0; }
    .pbs-cast-dialog-header > :is(h2,h3) { font-size: 17px; font-weight: 700; }
    .pbs-cast-dialog-actions { justify-content: end; }
    .pbs-cast-dialog-actions strong { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
    .pbs-cast-preview-tools { font-size: 13px; border-top: 1px solid var(--admin-line,#dce5e1); padding-top: 6px; }
    .pbs-cast-dialog-hint, .pbs-cast-preview-tools span { font-size: 13px; margin: 0; color: var(--admin-muted,#53645d); }
    .pbs-cast-sample textarea { display: block; box-sizing: border-box; min-height: 64px; width: 100%; padding: 7px; font: inherit; font-size: 16px; border-radius: 8px; border: 1px solid var(--admin-line,#dce5e1); background: var(--admin-paper,#fff); color: inherit; }
    .pbs-cast-dialog-error { margin: 0; color: var(--admin-red,#923934); }
    .pbs-cast-dialog-panel audio, .pbs-cast-editor audio { width: 100%; height: 36px; flex: none; }
    .pbs-cast-button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 44px; padding: 7px 10px; border: 0; border-radius: 10px; background: var(--admin-soft,#edf5f2); color: var(--admin-green,#106757); font: inherit; font-weight: 600; cursor: pointer; }
    .pbs-cast-button.primary { background: var(--admin-primary,#106757); color: white; }
    .pbs-cast-button.danger { color: var(--admin-red,#923934); }
    .pbs-cast-button:disabled { opacity: .55; cursor: default; }
    @media (max-height: 560px) {
      .pbs-cast-editor.mobile { gap: 4px; }
      .pbs-cast-editor.mobile .pbs-cast-dialog-hint { font-size: 12px; }
    }
  `}</style>
  );
}
