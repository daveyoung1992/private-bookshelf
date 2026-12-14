import {
  Combobox,
  ComboboxInput,
  ComboboxOption,
  ComboboxOptions,
  Dialog,
  DialogBackdrop,
  DialogDescription,
  DialogPanel,
  DialogTitle,
  Popover,
  PopoverButton,
  PopoverPanel,
} from '@headlessui/react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  LuAudioLines,
  LuCheck,
  LuChevronDown,
  LuMic,
  LuPlay,
  LuSearch,
  LuSquare,
  LuX,
} from 'react-icons/lu';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { ttsProviderLabel } from './AdminTts';
import {
  castError,
  defaultCastVoices,
  normalizeSearch,
  searchCastVoices,
  voiceKindLabel,
  voiceLanguageName,
  type CastVoice,
} from './AdminCastSupport';

const previewTextLimit = 120;

function providerName(voice: CastVoice) {
  if (voice.kind === 'group') return '音色组';
  return voice.provider ? ttsProviderLabel(voice.provider) : '';
}

function voiceDetail(voice: CastVoice) {
  const parts =
    voice.kind === 'group'
      ? ['音色组', voiceLanguageName(voice.language)]
      : [providerName(voice), voiceLanguageName(voice.language), voiceKindLabel(voice)];
  return parts.filter(Boolean).join(' · ');
}

type NarrationChoice = {
  id: '';
  label: '使用旁白';
  kind: 'narration';
  language: '';
  provider: '';
};

const narrationChoice: NarrationChoice = {
  id: '',
  label: '使用旁白',
  kind: 'narration',
  language: '',
  provider: '',
};

type PickerChoice = CastVoice | NarrationChoice;

export function CastDialog({
  open,
  title,
  description,
  onClose,
  children,
  actions,
  wide,
  initialFocus,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  actions?: ReactNode;
  wide?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      initialFocus={initialFocus as MutableRefObject<HTMLElement | null> | undefined}
      className='pbs-cast-dialog-root'
    >
      <DialogBackdrop className='pbs-cast-dialog-backdrop' />
      <div className='pbs-cast-dialog-viewport'>
        <DialogPanel className={`pbs-cast-dialog-panel${wide ? ' wide' : ''}`}>
          <header className='pbs-cast-dialog-header'>
            <DialogTitle className='pbs-cast-dialog-title'>{title}</DialogTitle>
            <button
              type='button'
              className='pbs-cast-dialog-close'
              aria-label='关闭对话框'
              onClick={onClose}
            >
              <LuX size={18} aria-hidden='true' />
            </button>
          </header>
          {description && (
            <DialogDescription className='pbs-cast-dialog-description'>
              {description}
            </DialogDescription>
          )}
          {children && <div className='pbs-cast-dialog-body'>{children}</div>}
          {actions && <footer className='pbs-cast-dialog-actions'>{actions}</footer>}
        </DialogPanel>
      </div>
      <style jsx global>{`
      .pbs-cast-dialog-root { position: fixed; inset: 0; z-index: 90; }
      .pbs-cast-dialog-backdrop {
        position: fixed; inset: 0; background: #1c2c25a6; backdrop-filter: blur(2px);
      }
      .pbs-cast-dialog-viewport {
        position: fixed; inset: 0; display: flex; align-items: safe center; justify-content: center;
        padding: 16px; overflow-y: auto;
      }
      .pbs-cast-dialog-panel {
        box-sizing: border-box; width: min(100%, 520px); margin-block: auto; padding: 19px 21px;
        border: 1px solid var(--admin-line, #dce1d6); border-radius: 14px;
        background: var(--admin-paper, #fffefa); color: var(--admin-ink, #202c26);
        box-shadow: 0 12px 34px #20382b24, 0 2px 6px #20382b12;
        font: 14px/1.55 Inter, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
        overflow-wrap: anywhere;
      }
      .pbs-cast-dialog-panel.wide { width: min(100%, 660px); }
      .pbs-cast-dialog-panel *, .pbs-cast-dialog-panel *::before, .pbs-cast-dialog-panel *::after { box-sizing: border-box; }
      .pbs-cast-dialog-header {
        display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
      }
      .pbs-cast-dialog-title { margin: 0; font-size: 20px; line-height: 1.3; font-weight: 700; }
      .pbs-cast-dialog-close {
        display: grid; place-items: center; flex: 0 0 auto; width: 36px; height: 36px; margin: -6px -6px 0 0;
        border: 0; border-radius: 8px; background: transparent; color: var(--admin-muted, #59675e); cursor: pointer;
      }
      .pbs-cast-dialog-close:hover { background: var(--admin-soft, #e8efe6); color: var(--admin-ink, #202c26); }
      .pbs-cast-dialog-description { margin: 4px 0 0; color: var(--admin-muted, #59675e); }
      .pbs-cast-dialog-body { display: grid; gap: 14px; margin-top: 15px; }
      .pbs-cast-dialog-actions {
        display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; margin-top: 18px;
      }
      .pbs-cast-dialog-field { display: grid; gap: 6px; font-weight: 600; min-width: 0; }
      .pbs-cast-dialog-field textarea, .pbs-cast-dialog-field input {
        width: 100%; min-height: 42px; padding: 8px 11px; border: 1px solid #c8d2c3;
        border-radius: 8px; background: var(--admin-paper, #fffefa); color: var(--admin-ink, #202c26);
        font: inherit; font-size: 16px;
      }
      .pbs-cast-dialog-field textarea { min-height: 94px; resize: vertical; }
      .pbs-cast-dialog-field textarea::placeholder { color: var(--admin-muted, #59675e); opacity: 1; }
      .pbs-cast-dialog-hint { color: var(--admin-muted, #59675e); font-size: 13px; }
      .pbs-cast-dialog-note {
        padding: 11px 13px; border: 1px solid var(--admin-line, #dce1d6); border-radius: 8px;
        background: #f0f3eb; color: var(--admin-ink, #202c26);
      }
      .pbs-cast-dialog-copy { display: grid; gap: 10px; }
      .pbs-cast-dialog-error {
        padding: 11px 13px; border-radius: 8px; background: #faebe7; color: var(--admin-red, #923934);
      }
      .pbs-cast-dialog-status {
        padding: 11px 13px; border-radius: 8px; background: var(--admin-soft, #e8efe6);
        color: var(--admin-green, #254f3e);
      }
      .pbs-cast-dialog audio { width: 100%; max-width: 100%; }
      .pbs-cast-dialog-panel .pbs-cast-button {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px; width: fit-content;
        min-height: 42px; padding: 7px 13px; border: 1px solid var(--admin-line, #dce1d6); border-radius: 8px;
        background: var(--admin-paper, #fffefa); color: var(--admin-ink, #202c26);
        font: inherit; font-weight: 600; text-decoration: none; cursor: pointer;
      }
      .pbs-cast-dialog-panel .pbs-cast-button:hover:not(:disabled) { background: var(--admin-soft, #e8efe6); }
      .pbs-cast-dialog-panel .pbs-cast-button.primary {
        border-color: var(--admin-green, #254f3e); background: var(--admin-green, #254f3e); color: #fff;
      }
      .pbs-cast-dialog-panel .pbs-cast-button.primary:hover:not(:disabled) { background: #1c3b2e; }
      .pbs-cast-dialog-panel .pbs-cast-button.danger { color: var(--admin-red, #923934); }
      .pbs-cast-dialog-panel button:disabled { opacity: .55; cursor: default; }
      .pbs-cast-dialog-panel :focus-visible { outline: 2px solid #608d72; outline-offset: 3px; }
      @media (max-width: 480px) {
        .pbs-cast-dialog-viewport { padding: 10px; }
        .pbs-cast-dialog-panel { padding: 14px; }
        .pbs-cast-dialog-actions .pbs-cast-button { flex: 1 1 auto; }
      }
    `}</style>
    </Dialog>
  );
}

export function CastVoicePicker({
  label,
  roleName,
  value,
  narration,
  options,
  recent,
  bookLanguage,
  allowNarration,
  disabled,
  providerHint,
  onChange,
  onAudition,
}: {
  label: string;
  roleName: string;
  value: string;
  narration: string;
  options: CastVoice[];
  recent: string[];
  bookLanguage: string;
  allowNarration: boolean;
  disabled?: boolean;
  providerHint?: string;
  onChange: (value: string) => void;
  onAudition: (voice: CastVoice, returnFocus: HTMLElement | null) => void;
}) {
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const auditions = useRef<HTMLDivElement>(null);
  const auditionOpened = useRef(false);
  const byId = new Map(options.map((voice) => [voice.id, voice]));
  const current = byId.get(value);
  const terms = normalizeSearch(query).trim().split(/\s+/u).filter(Boolean);
  const searched = terms.length ? searchCastVoices(options, query, providerName) : [];
  const defaults = defaultCastVoices(options, recent, value, bookLanguage);
  const shown = terms.length ? searched : defaults.voices;
  const selected: PickerChoice | undefined =
    current ?? (!value && allowNarration ? narrationChoice : undefined);
  const currentLabel =
    current?.label ?? (value ? '当前音色不可用' : allowNarration ? '使用旁白' : '请选择音色');
  const canUseNarration = allowNarration && !!narration;
  const showNarration = canUseNarration && !terms.length;
  const icon =
    current?.kind === 'group' ? (
      <LuAudioLines size={15} aria-hidden='true' />
    ) : (
      <LuMic size={15} aria-hidden='true' />
    );

  function pick(option: PickerChoice, close: () => void) {
    if (option.id !== value) onChange(option.id);
    setQuery('');
    close();
  }

  return (
    <>
      <Popover className='pbs-cast-voice-picker'>
        {({ close }) => (
          <>
            <PopoverButton
              ref={trigger}
              type='button'
              className='pbs-cast-voice-trigger'
              disabled={disabled}
              aria-label={label}
              onClick={() => {
                setQuery('');
                auditionOpened.current = false;
              }}
            >
              {icon}
              <span className='pbs-cast-voice-current'>{currentLabel}</span>
              {current && providerName(current) && <small>{providerName(current)}</small>}
              <LuChevronDown size={15} aria-hidden='true' />
            </PopoverButton>
            <PopoverPanel
              anchor='bottom start'
              className='pbs-cast-voice-popover'
              focus
              aria-label={`${roleName}的音色选项`}
              onKeyDownCapture={(event) => {
                if (
                  event.key !== 'Tab' ||
                  event.shiftKey ||
                  !(event.target instanceof HTMLInputElement)
                )
                  return;
                const first = auditions.current?.querySelector('button');
                if (!first) return;
                event.preventDefault();
                event.stopPropagation();
                first.focus();
              }}
            >
              <Combobox<PickerChoice>
                value={selected}
                by='id'
                immediate
                onChange={(option: PickerChoice | null) => {
                  if (option) pick(option, close);
                }}
              >
                <div className='pbs-cast-voice-search' role='search'>
                  <LuSearch size={15} aria-hidden='true' />
                  <ComboboxInput
                    aria-label={`搜索${roleName}的音色`}
                    placeholder='按名称、供应商或语言搜索'
                    autoComplete='off'
                    spellCheck={false}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                {providerHint && (
                  <p role='status' className='pbs-cast-voice-hint'>
                    {providerHint}
                  </p>
                )}
                <p className='pbs-cast-voice-section'>
                  {terms.length ? `搜索结果 · ${shown.length}` : defaults.label}
                </p>
                {shown.length || showNarration ? (
                  <div className='pbs-cast-voice-results'>
                    <ComboboxOptions static modal={false} className='pbs-cast-voice-options'>
                      {showNarration && (
                        <ComboboxOption
                          value={narrationChoice}
                          className='pbs-cast-voice-option'
                          aria-label='使用旁白 不单独绑定音色，由旁白朗读'
                        >
                          <span>
                            <strong>使用旁白</strong>
                            <small>不单独绑定音色，由旁白朗读</small>
                          </span>
                          {value === '' && <LuCheck size={16} aria-hidden='true' />}
                        </ComboboxOption>
                      )}
                      {shown.map((voice) => (
                        <ComboboxOption
                          key={voice.id}
                          value={voice}
                          className='pbs-cast-voice-option'
                          aria-label={`${voice.label} ${voiceDetail(voice)}`}
                        >
                          <span>
                            <strong>{voice.label}</strong>
                            <small>{voiceDetail(voice)}</small>
                          </span>
                          {voice.id === value && <LuCheck size={16} aria-hidden='true' />}
                        </ComboboxOption>
                      ))}
                    </ComboboxOptions>
                    <div
                      ref={auditions}
                      className='pbs-cast-voice-auditions'
                      role='group'
                      aria-label='候选音色试听'
                    >
                      {showNarration && (
                        <span className='pbs-cast-voice-audition-slot' aria-hidden='true' />
                      )}
                      {shown.map((voice) => (
                        <span key={voice.id} className='pbs-cast-voice-audition-slot'>
                          <button
                            type='button'
                            className='pbs-cast-voice-audition'
                            aria-label={`试听候选 · ${voice.label}`}
                            title={`试听候选 · ${voice.label}`}
                            onPointerDown={(event) => {
                              if (event.button !== 0) return;
                              event.preventDefault();
                              event.stopPropagation();
                              if (auditionOpened.current) return;
                              auditionOpened.current = true;
                              close();
                              onAudition(voice, trigger.current);
                            }}
                            onClick={(event) => {
                              // Keyboard/assistive activation does not emit pointerdown.
                              if (event.detail !== 0) return;
                              event.preventDefault();
                              event.stopPropagation();
                              if (auditionOpened.current) return;
                              auditionOpened.current = true;
                              close();
                              onAudition(voice, trigger.current);
                            }}
                          >
                            <LuPlay size={16} aria-hidden='true' />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className='pbs-cast-voice-empty' role='status'>
                    没有匹配的音色。
                  </p>
                )}
              </Combobox>
            </PopoverPanel>
          </>
        )}
      </Popover>

    </>
  );
}

export function CastVoiceStyles() {
  return (
    <style jsx global>{`

    .pbs-cast-voice-picker { min-width: 0; }
    .pbs-cast-voice-trigger {
      display: flex; align-items: center; width: 100%; gap: 8px; min-height: 42px; padding: 8px 10px;
      border: 1px solid #c8d2c3; border-radius: 8px; background: var(--admin-paper, #fffefa);
      color: var(--admin-muted, #59675e); font: inherit; text-align: start; cursor: pointer;
    }
    .pbs-cast-voice-trigger:hover:not(:disabled) { background: var(--admin-soft, #e8efe6); }
    .pbs-cast-voice-current { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; color: var(--admin-ink, #202c26); }
    .pbs-cast-voice-trigger small { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pbs-cast-voice-trigger > svg:last-child { margin-left: auto; flex: 0 0 auto; }
    .pbs-cast-voice-popover {
      --anchor-gap: 6px; --anchor-padding: 12px;
      box-sizing: border-box; z-index: 70; width: min(440px, calc(100vw - 24px)); padding: 8px;
      border: 1px solid #c9d3c8; border-radius: 10px; background: var(--admin-paper, #fffefa);
      color: var(--admin-ink, #202c26); box-shadow: 0 12px 34px #20382b24, 0 2px 6px #20382b12;
      font: 14px/1.45 Inter, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
    }
    .pbs-cast-voice-popover *, .pbs-cast-voice-popover *::before, .pbs-cast-voice-popover *::after { box-sizing: border-box; }
    .pbs-cast-voice-search {
      display: flex; align-items: center; gap: 8px; padding: 0 9px; border: 1px solid var(--admin-line, #dce1d6);
      border-radius: 7px; background: #fff; color: var(--admin-muted, #59675e);
    }
    .pbs-cast-voice-search:focus-within { box-shadow: 0 0 0 2px #4b855941; }
    .pbs-cast-voice-search input {
      width: 100%; min-width: 0; min-height: 38px; padding-inline: 0; border: 0; outline: 0;
      background: transparent; color: var(--admin-ink, #202c26); font: inherit; font-size: 16px;
    }
    .pbs-cast-voice-search input::placeholder { color: var(--admin-muted, #59675e); opacity: 1; }
    .pbs-cast-voice-hint { margin: 6px 9px 0; color: var(--admin-muted, #59675e); font-size: 12px; }
    .pbs-cast-voice-section { margin: 9px 9px 2px; color: var(--admin-muted, #59675e); font-size: 12px; }
    .pbs-cast-voice-results {
      display: grid; grid-template-columns: minmax(0, 1fr) 44px; max-height: min(320px, 45dvh);
      overflow-y: auto; overscroll-behavior: contain;
    }
    .pbs-cast-voice-options { display: grid; align-content: start; overflow: visible; min-width: 0; }
    .pbs-cast-voice-option {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; height: 54px;
      padding: 7px 9px; border-radius: 6px; cursor: pointer; overflow: hidden;
    }
    .pbs-cast-voice-option > span { min-width: 0; }
    .pbs-cast-voice-option strong, .pbs-cast-voice-option small {
      display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .pbs-cast-voice-option small { color: var(--admin-muted, #59675e); font-size: 12px; }
    .pbs-cast-voice-option[data-focus] { background: var(--admin-soft, #e8efe6); }
    .pbs-cast-voice-option[data-selected] { background: #eef5ec; color: var(--admin-green, #254f3e); }
    .pbs-cast-voice-option svg { flex: 0 0 auto; color: var(--admin-green, #254f3e); }
    .pbs-cast-voice-auditions { display: grid; align-content: start; }
    .pbs-cast-voice-audition-slot { display: grid; place-items: center; height: 54px; }
    .pbs-cast-voice-audition {
      display: grid; place-items: center; width: 38px; height: 38px; padding: 0; border: 0; border-radius: 8px;
      background: transparent; color: var(--admin-green, #254f3e); cursor: pointer;
    }
    .pbs-cast-voice-audition:hover { background: var(--admin-soft, #e8efe6); }
    .pbs-cast-voice-empty { margin: 0; padding: 11px 9px; color: var(--admin-muted, #59675e); }
    .pbs-cast-voice-picker:focus-within, .pbs-cast-voice-popover :focus-visible { outline: 2px solid #608d72; outline-offset: 2px; }
    @media (max-width: 480px) {
      .pbs-cast-voice-popover { width: calc(100vw - 16px); padding: 6px; }
      .pbs-cast-voice-trigger small { display: none; }
      .pbs-cast-voice-option { height: 58px; }
      .pbs-cast-voice-audition-slot { height: 58px; }
      .pbs-cast-voice-audition { width: 42px; height: 42px; }
    }
  `}</style>
  );
}

export function CastAuditionDialog({
  api,
  bookId,
  target,
  onClose,
}: {
  api: PrivateBookshelfApi;
  bookId: string;
  target: { characterId: string | null; name: string; voice: CastVoice };
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [sampleText, setSampleText] = useState('');
  const [sample, setSample] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [source, setSource] = useState<'dialogue' | 'narration' | 'fallback'>();
  const [result, setResult] = useState<PreviewResult>({ status: 'idle' });
  const [playing, setPlaying] = useState(false);
  const request = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const count = [...text].length;
  const tooLong = count > previewTextLimit;
  const clip = result.status === 'ready' ? result.clip : null;
  const customText = sample === 'ready' && text !== sampleText;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setText('');
    setSampleText('');
    setSample('loading');
    setSource(undefined);
    setResult({ status: 'idle' });
    void api
      .adminBookCastPreviewSample(bookId, target.characterId, signal)
      .then(({ text: loaded, source: loadedSource }) => {
        if (signal.aborted) return;
        setText(loaded);
        setSampleText(loaded);
        setSource(loadedSource);
        setSample('ready');
      })
      .catch(() => {
        if (!signal.aborted) setSample('unavailable');
      });
    return () => {
      controller.abort();
      request.current?.abort();
      request.current = null;
    };
  }, [api, bookId, target.characterId]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!clip || !audio || typeof URL.createObjectURL !== 'function') return;
    const url = URL.createObjectURL(clip);
    audio.src = url;
    void audio.play().catch(() => undefined);
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    };
  }, [clip]);

  function stopAudio() {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    audio.currentTime = 0;
    setPlaying(false);
  }

  function stopPreview() {
    request.current?.abort();
    request.current = null;
    stopAudio();
    setResult({ status: 'stopped' });
  }

  function close() {
    stopPreview();
    onClose();
  }

  async function generatePreview() {
    if (request.current || sample === 'loading' || tooLong) return;
    stopAudio();
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setResult({ status: 'pending' });
    try {
      const next = await api.adminPreviewBookCast(
        bookId,
        {
          voice_id: target.voice.id,
          ...(target.characterId === null ? {} : { character_id: target.characterId }),
          ...(text.trim() ? { text } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      if (!next.size) throw new Error('empty preview');
      setResult({ status: 'ready', clip: next });
    } catch (failure) {
      if (!signal.aborted)
        setResult({
          status: 'error',
          message: castError(failure, '试听未完成，请核对音色和供应商状态后重试。'),
        });
    } finally {
      if (!signal.aborted) request.current = null;
    }
  }

  const sampleHint =
    sample === 'loading'
      ? '正在读取最新分析章节中的默认台词…'
      : sample === 'unavailable'
        ? '暂时无法读取默认台词，可自行输入或留空使用通用片段。'
        : customText
          ? '正在使用自填试听文本。'
          : source === 'narration'
            ? '默认使用最新已分析章节中的一段旁白。'
            : source === 'dialogue'
              ? '默认使用该角色最后一句有原文依据的台词。'
              : '暂无可用的角色台词，已使用通用试听片段。';
  const primaryLabel =
    result.status === 'pending' || playing
      ? '停止'
      : result.status === 'ready'
        ? '重新试听'
        : '试听';
  const primaryStops = result.status === 'pending' || playing;

  return (
    <CastDialog
      open
      title={`试听 · ${target.name}`}
      description={
        <>
          {target.voice.label}
          {providerName(target.voice) && ` · ${providerName(target.voice)}`}
        </>
      }
      onClose={close}
      initialFocus={textareaRef}
      actions={
        <>
          <button type='button' className='pbs-cast-button' onClick={close}>
            关闭
          </button>
          {result.status === 'ready' && !playing && (
            <button type='button' className='pbs-cast-button' onClick={stopPreview}>
              停止
            </button>
          )}
          <button
            type='button'
            className='pbs-cast-button primary'
            disabled={sample === 'loading' || tooLong}
            onClick={() => {
              if (primaryStops) stopPreview();
              else void generatePreview();
            }}
          >
            {primaryStops ? (
              <LuSquare size={15} aria-hidden='true' />
            ) : (
              <LuPlay size={15} aria-hidden='true' />
            )}
            {primaryLabel}
          </button>
        </>
      }
    >
      <label className='pbs-cast-dialog-field'>
        试听文本
        <textarea
          ref={textareaRef}
          rows={3}
          value={text}
          disabled={sample === 'loading'}
          aria-invalid={tooLong || undefined}
          aria-describedby={hintId}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <p id={hintId} className='pbs-cast-dialog-hint'>
        {sampleHint} {count} / {previewTextLimit} 个 Unicode 码点
        {tooLong && `，请缩短至 ${previewTextLimit} 个码点以内。`}
      </p>
      {result.status === 'pending' && (
        <p role='status' className='pbs-cast-dialog-status'>
          正在生成试听音频…
        </p>
      )}
      {result.status === 'stopped' && (
        <p role='status' className='pbs-cast-dialog-status'>
          已停止试听。
        </p>
      )}
      {result.status === 'error' && (
        <p role='alert' className='pbs-cast-dialog-error'>
          {result.message}
        </p>
      )}
      {result.status === 'ready' && (
        <>
          <p role='status' className='pbs-cast-dialog-status'>
            试听音频已就绪，可播放或重新试听。
          </p>
          {/* The transcript is the visible editable sample text above. */}
          {/* biome-ignore lint/a11y/useMediaCaption: generated TTS preview */}
          <audio
            ref={audioRef}
            controls
            aria-label={`${target.name}的试听音频`}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={() => setResult({ status: 'error', message: '浏览器无法播放此试听音频。' })}
          />
        </>
      )}
    </CastDialog>
  );
}

type PreviewResult =
  | { status: 'idle' | 'pending' | 'stopped' }
  | { status: 'ready'; clip: Blob }
  | { status: 'error'; message: string };
