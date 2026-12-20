import {
  Button,
  Combobox,
  ComboboxInput,
  ComboboxOption,
  ComboboxOptions,
  Select,
} from '@headlessui/react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  LuCheck,
  LuCircleX,
  LuLoaderCircle,
  LuPause,
  LuPlay,
  LuSearch,
  LuSearchX,
  LuSlidersHorizontal,
  LuX,
} from 'react-icons/lu';

type CatalogVoice = {
  id: string;
  label: string;
  language: string;
  provider?: string;
  gender?: string;
  kind?: string;
  disabled?: boolean;
};

export type VoiceCatalogProps = {
  voices: CatalogVoice[];
  current: string;
  value: string;
  onSelect: (id: string) => void;
  onPreview?: (id: string) => void;
  playingId?: string;
  loadingId?: string;
  recent?: string[];
  autoFocus?: boolean;
  searchLabel?: string;
  mode?: 'book' | 'audition' | 'group' | 'plan';
  previewBusy?: boolean;
  rolePicker?: boolean;
  progress?: number;
  actualVoiceLabel?: string;
  previewId?: string;
  onFilterChange?: () => void;
  children?: ReactNode;
};

const languages = new Intl.DisplayNames(['zh-CN'], { type: 'language' });
const filters = { language: '语言', provider: '供应商', gender: '性别', kind: '类型' };
const fields = Object.keys(filters) as (keyof typeof filters)[];
const emptyFilters = { language: '', provider: '', gender: '', kind: '' };
const emptyRecent: string[] = [];
const virtualThreshold = 24;
const filterDelay = 50;
const genderNames = new Map([
  ['male', '男声'],
  ['female', '女声'],
  ['neutral', '中性'],
  ['unknown', '未知'],
]);
const providerNames = new Map([
  ['qwen', 'Qwen TTS'],
  ['azure', 'Azure Speech'],
  ['fish', 'Fish Audio'],
  ['speechify', 'Speechify'],
  ['group', '音色组'],
  ['mock', 'Mock'],
]);

export function languageName(language: string) {
  if (!language) return '';
  const code = language.replaceAll('_', '-');
  if (/^(zh(-hans)?(-cn)?|cmn(-cn)?)$/i.test(code)) return '普通话';
  if (/^(zh-hk|yue(-.*)?)$/i.test(code)) return '粤语';
  try {
    return languages.of(code) ?? code;
  } catch {
    return code;
  }
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase();
}

function describe(voice: CatalogVoice) {
  const { language, provider = '', gender = '', kind = 'voice' } = voice;
  const labels = {
    language: languageName(language),
    provider: providerNames.get(provider) ?? provider,
    gender: genderNames.get(gender) ?? gender,
    kind: kind === 'voice' ? '独立音色' : kind === 'group' ? '音色组' : kind,
  };
  const detail = [...new Set([labels.language, labels.provider, labels.gender, labels.kind])]
    .filter(Boolean)
    .join(' · ');
  const search = normalize(
    [
      voice.label,
      language,
      provider,
      gender,
      kind,
      detail,
      /^(zh|cmn|yue)/i.test(language) ? '中文' : '',
    ].join(' '),
  );
  return { voice, labels, detail, search };
}

type CatalogRow = ReturnType<typeof describe>;

function CatalogInput({ 'aria-controls': controls, ...props }: ComponentPropsWithRef<'input'>) {
  return <input {...props} aria-controls={controls && `${controls}-listbox`} />;
}

function CatalogOptions({
  id,
  role,
  'aria-label': label,
  'aria-labelledby': labelledBy,
  'aria-multiselectable': multiselectable,
  children,
  onMouseDown,
  previewRef,
  ...props
}: ComponentPropsWithRef<'div'> & { previewRef?: (node: HTMLDivElement | null) => void }) {
  // Share the native scroller, while keeping the audition buttons outside the listbox.
  return (
    <div
      {...props}
      id={id}
      onMouseDown={(event) => {
        if (event.currentTarget.firstElementChild?.contains(event.target as Node))
          onMouseDown?.(event);
      }}
    >
      <div
        id={`${id}-listbox`}
        role={role}
        aria-label={label}
        aria-labelledby={labelledBy}
        aria-multiselectable={multiselectable}
      >
        {children}
      </div>
      {previewRef && <div ref={previewRef} className='vc-audio' role='group' aria-label='候选音色试听' />}
    </div>
  );
}

function CatalogOption({
  preview,
  previewLayer,
  rowIndex,
  style,
  ...props
}: ComponentPropsWithRef<'div'> & {
  preview?: ReactNode;
  previewLayer: HTMLDivElement | null;
  rowIndex?: number;
}) {
  // Headless UI supplies the measured position for each mounted virtual option.
  const transform = style?.transform ?? `translateY(calc(${rowIndex ?? 0} * var(--vc-row)))`;
  return (
    <>
      <div {...props} style={style} />
      {preview && previewLayer && createPortal(<div style={{ transform }}>{preview}</div>, previewLayer)}
    </>
  );
}

/** Controlled selection and playback. The host owns the dialog, extra choices and commit action. */
export function VoiceCatalog({
  voices,
  current,
  value,
  onSelect,
  onPreview,
  playingId,
  loadingId,
  recent = emptyRecent,
  autoFocus,
  mode = 'book',
  previewBusy, rolePicker, progress, actualVoiceLabel, previewId, onFilterChange,
  searchLabel = '搜索音色、语言或供应商',
  children,
}: VoiceCatalogProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'recent' | 'group'>('all');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (rolePicker) onFilterChange?.(); }, [rolePicker, onFilterChange, query, scope]);
  const [navigating, setNavigating] = useState(false);
  const [selected, setSelected] = useState(emptyFilters);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [previewLayer, setPreviewLayer] = useState<HTMLDivElement | null>(null);
  const mousePreview = useRef<string | undefined>(undefined);
  const rows = useMemo(
    () =>
      voices
        .map(describe)
        .sort((a, b) => Number(b.voice.id === current) - Number(a.voice.id === current)),
    [voices, current],
  );
  const filterOptions = useMemo(
    () => fields.map((key) => [...new Set(rows.map(({ labels }) => labels[key]).filter(Boolean))]),
    [rows],
  );
  const rowById = useMemo(() => new Map(rows.map((row) => [row.voice.id, row])), [rows]);
  const hasGroups = useMemo(() => rows.some(({ voice }) => voice.kind === 'group'), [rows]);
  const activeFilters = fields.filter((key) => selected[key]);
  const criteria = useMemo(() => ({ query, selected, scope }), [query, selected, scope]);
  const [applied, setApplied] = useState(criteria);
  const pending = applied !== criteria;

  useLayoutEffect(() => {
    if (!pending) return;
    const task = window.setTimeout(() => setApplied(criteria), filterDelay);
    return () => window.clearTimeout(task);
  }, [criteria, pending]);

  const { shown, available } = useMemo(() => {
    const terms = normalize(applied.query).trim().split(/\s+/u).filter(Boolean);
    const keys = fields.filter((key) => applied.selected[key]);
    const matches = ({ labels, search }: CatalogRow) =>
      keys.every((key) => labels[key] === applied.selected[key]) &&
      terms.every((term) => search.includes(term));
    const matching = keys.length || terms.length ? rows.filter(matches) : rows;
    let shown = matching;
    if (applied.scope === 'recent') {
      shown = [...new Set(recent)].flatMap((id) => {
        const row = rowById.get(id);
        return row && matches(row) ? [row] : [];
      });
    } else if (applied.scope === 'group') {
      shown = matching.filter(({ voice }) => voice.kind === 'group');
    }
    return { shown, available: matching.filter(({ voice }) => !voice.disabled).length };
  }, [applied, recent, rowById, rows]);

  const virtualized = rows.length > virtualThreshold;
  const virtual = useMemo(
    () => virtualized ? {
      options: shown,
      disabled: (row: CatalogRow | null) => !!row?.voice.disabled,
    } : undefined,
    [virtualized, shown],
  );
  const touch = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
  const focusSearch = autoFocus ?? !touch;

  useEffect(() => {
    if (focusSearch) input.current?.focus({ preventScroll: true });
  }, [focusSearch, virtualized]);

  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [applied]);

  function chooseScope(nextScope: typeof scope) {
    if (nextScope === scope && results.current) results.current.scrollTop = 0;
    setScope(nextScope);
  }

  function clearFilters() {
    if (!activeFilters.length && scope === 'all') setQuery('');
    setSelected(emptyFilters);
    setExpanded(false);
    setScope('all');
  }

  function renderOption(row: CatalogRow, rowIndex?: number) {
    const { voice, detail } = row;
    const busy = loadingId === voice.id;
    const playing = playingId === voice.id;
    const Icon = busy ? LuLoaderCircle : playing ? LuPause : LuPlay;
    const actual = rolePicker && actualVoiceLabel && voice.id === previewId;
    return (
      <ComboboxOption
        as={CatalogOption}
        key={voice.id}
        data-voice-id={voice.id}
        disabled={voice.disabled}
        value={row}
        aria-label={`${voice.label} ${detail}`}
        title={`${voice.label} · ${detail}`}
        className={onPreview ? 'vc-option vc-with-preview' : 'vc-option'}
        previewLayer={previewLayer}
        rowIndex={rowIndex}
        preview={onPreview && (
          <Button
            type='button'
            role='button'
            aria-label={mode === 'audition' ? `试听 ${voice.label}` : `试听候选 · ${voice.label}`}
            aria-pressed={playing}
            aria-busy={busy}
            disabled={voice.disabled || previewBusy || pending}
            onPointerDown={(event) => {
              mousePreview.current = undefined;
              // Keep mouse focus in the search field. A touch may still turn into a scroll.
              if (event.button !== 0 || event.pointerType === 'touch') return;
              event.preventDefault();
              mousePreview.current = voice.id;
              onPreview(voice.id);
            }}
            onClick={(event) => {
              if (!event.detail || mousePreview.current !== voice.id) onPreview(voice.id);
              mousePreview.current = undefined;
            }}
          >
            <Icon size={17} aria-hidden='true' />{rolePicker && (playing ? '停止' : busy ? '加载' : '试听')}
          </Button>
        )}
      >
        <span className='vc-summary'>
          <strong>{voice.label}</strong>
          {!rolePicker && voice.id === current && <em>当前</em>}
          {voice.disabled ? (
            <em>不可用</em>
          ) : busy ? (
            <em>生成中</em>
          ) : playing ? (
            <em>试听中</em>
          ) : null}
          <small>{actual ? `实际发声 · ${actualVoiceLabel}` : detail}</small>
          {rolePicker && playing && <progress aria-label='试听进度' max={1} value={progress ?? 0} />}
        </span>
        {mode !== 'audition' && (
          rolePicker ? <span className='vc-select'>{voice.id === current ? '当前' : voice.kind === 'group' ? '选用此组' : '选用'}</span> : <span className='vc-mark'>
            {voice.id === value && <LuCheck size={14} aria-hidden='true' />}
          </span>
        )}
      </ComboboxOption>
    );
  }

  return (
    <div className='pbs-voice-catalog'>
      <Combobox
        key={virtualized ? 'virtual' : 'static'}
        value={rowById.get(value) ?? null}
        virtual={virtual}
        immediate
        onChange={(row: CatalogRow | null) => {
          if (row && !pending) onSelect(row.voice.id);
        }}
      >
        <div className='vc-search'>
          <LuSearch size={18} aria-hidden='true' />
          <ComboboxInput
            as={CatalogInput}
            ref={input}
            aria-label={searchLabel}
            placeholder={rolePicker ? '搜索音色名称' : '搜索音色、语言或供应商'}
            data-autofocus={focusSearch || undefined}
            autoComplete='off'
            spellCheck={false}
            enterKeyHint='search'
            displayValue={() => query}
            onChange={(event) => {
              setQuery(event.target.value);
              setNavigating(false);
            }}
            onBlur={() => setNavigating(false)}
            onKeyDownCapture={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setNavigating(true);
              if (touch && event.key === 'Enter' && !event.nativeEvent.isComposing && !navigating) {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.blur();
              }
            }}
          />
          {query && (
            <Button
              type='button'
              aria-label='清空搜索'
              onClick={() => {
                setQuery('');
                if (focusSearch) input.current?.focus();
              }}
            >
              <LuCircleX size={18} />
            </Button>
          )}
          {rolePicker && mode === 'book' && <Button type='button' className='vc-filter-button' aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <LuSlidersHorizontal size={16} aria-hidden='true' />筛选
          </Button>}
          {touch && (
            <Button type='button' className='vc-collapse' onClick={() => input.current?.blur()}>
              收起
            </Button>
          )}
        </div>
        {!rolePicker && <div className='vc-tools'>
          <Button
            type='button'
            aria-pressed={scope === 'all'}
            onClick={() => chooseScope('all')}
          >
            {mode === 'book' ? '本书可用' : '全部'} {available}
          </Button>
          {mode === 'book' && (
            <Button
              type='button'
              aria-pressed={scope === 'recent'}
              onClick={() => chooseScope('recent')}
            >
              最近
            </Button>
          )}
          {hasGroups && (
            <Button
              type='button'
              aria-pressed={scope === 'group'}
              onClick={() => chooseScope('group')}
            >
              音色组
            </Button>
          )}
          <Button type='button' aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <LuSlidersHorizontal size={16} aria-hidden='true' />
            筛选
          </Button>
        </div>}
        {rolePicker && mode === 'book' && expanded && <div className='vc-fields vc-role-fields'>
            {fields.map((key, index) => (
              <Select
                key={key}
                aria-label={filters[key]}
                value={selected[key]}
                onChange={(event) => {
                  onFilterChange?.();
                  setSelected((previous) => ({ ...previous, [key]: event.target.value }));
                }}
              >
                <option value=''>全部{filters[key]}</option>
                {filterOptions[index]?.map((label) => <option key={label} value={label}>{label}</option>)}
              </Select>
            ))}
        </div>}
        {expanded && !rolePicker && (
          <div className='vc-fields'>
            {fields.map((key, index) => (
              <Select
                key={key}
                aria-label={filters[key]}
                value={selected[key]}
                onChange={(event) => {
                  const label = event.target.value;
                  setSelected((previous) => ({ ...previous, [key]: label }));
                }}
              >
                <option value=''>全部{filters[key]}</option>
                {filterOptions[index]?.map((label) => (
                  <option key={label} value={label}>
                    {label}
                  </option>
                ))}
              </Select>
            ))}
          </div>
        )}
        {(pending || activeFilters.length > 0 || query.trim() || scope !== 'all') && (
          <div className='vc-chips'>
            {activeFilters.map((key) => (
              <Button
                type='button'
                key={key}
                aria-label={`移除${filters[key]}筛选`}
                onClick={() => setSelected((previous) => ({ ...previous, [key]: '' }))}
              >
                {selected[key]}
                <LuX aria-hidden='true' />
              </Button>
            ))}
            <span role='status'>{pending ? '正在筛选音色…' : `找到 ${shown.length} 个音色`}</span>
          </div>
        )}
        {children}
        {shown.length ? (
          <ComboboxOptions
            as={CatalogOptions}
            ref={results}
            static
            modal={false}
            className='vc-scroll'
            aria-label='候选音色'
            aria-busy={pending}
            aria-hidden={pending || undefined}
            inert={pending}
            previewRef={onPreview ? setPreviewLayer : undefined}
          >
            {virtualized
              ? ({ option }: { option: CatalogRow }) => renderOption(option)
              : shown.map(renderOption)}
          </ComboboxOptions>
        ) : (
          <div className='vc-scroll' aria-busy={pending}>
            {!pending && (
              <div className='vc-empty'>
                <LuSearchX size={30} aria-hidden='true' />
                <strong>
                  {scope === 'recent' && !recent.length ? '暂无最近使用的音色' : '没有符合条件的音色'}
                </strong>
                <Button type='button' onClick={clearFilters}>
                  {activeFilters.length || scope !== 'all' ? '清除筛选' : '清空搜索'}
                </Button>
              </div>
            )}
          </div>
        )}
      </Combobox>
      <style jsx global>{`
        .pbs-voice-catalog {
          --vc-accent: #106757; --vc-soft: #ecf8f3; --vc-line: #dce5e1; --vc-muted: #52645e;
          --vc-ink: #192e29; --vc-bg: #fff; --vc-field: #f1f5f3; --vc-row: 72px;
          display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; max-height: 100dvh;
          color: var(--vc-ink); background: var(--vc-bg); font: 14px/1.45 system-ui, sans-serif; overflow-y: auto;
        }
        .pbs-voice-catalog * { box-sizing: border-box; }
        .pbs-voice-catalog button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 40px; padding: 0 5px; background: transparent; color: var(--vc-accent); border: 0; font: inherit; cursor: pointer; white-space: nowrap; }
        .pbs-voice-catalog button:disabled, .vc-option[data-disabled] { opacity: .5; cursor: default; }
        .pbs-voice-catalog button:focus-visible { outline: 2px solid var(--vc-accent); outline-offset: -2px; }
        .vc-search, .vc-tools, .vc-chips { flex: none; display: flex; align-items: center; gap: 6px; color: var(--vc-muted); }
        .vc-search { padding: 0 10px; min-height: 46px; border-radius: 11px; background: var(--vc-field); }
        .vc-filter-button { margin-inline-start: auto; display: inline-flex; align-items: center; gap: 5px; padding-inline: 10px; border: 1px solid var(--vc-line); border-radius: 10px; color: var(--vc-accent); background: transparent; white-space: nowrap; }
        .vc-filter-button[aria-expanded=true] { background: var(--vc-soft); }
        .vc-role-fields { margin-top: 6px; }
        .vc-search:focus-within { box-shadow: inset 0 0 0 2px var(--vc-accent); }
        .pbs-voice-catalog .vc-search input { flex: 1; width: 0; min-width: 0; padding: 0; border: 0; background: transparent; color: var(--vc-ink); font: inherit; font-size: 16px; outline: none; }
        .pbs-voice-catalog .vc-search input::placeholder { color: var(--vc-muted); }
        .pbs-voice-catalog .vc-search:not(:focus-within) .vc-collapse { display: none; }
        .vc-tools, .vc-chips { flex-wrap: wrap; border-bottom: 1px solid var(--vc-line); padding-block: 4px; }
        .vc-tools button { color: var(--vc-muted); padding-inline: 3px; }
        .vc-tools button[aria-pressed=true] { color: var(--vc-accent); font-weight: 700; box-shadow: 0 3px var(--vc-accent); }
        .vc-tools button:last-child, .vc-chips button, .vc-empty button { margin-inline-start: auto; padding-inline: 9px; border-radius: 9px; border: 1px solid var(--vc-line); color: var(--vc-accent); }
        .vc-chips button { margin-inline-start: 0; min-height: 32px; }
        .vc-chips span { font-size: 13px; }
        .vc-fields { flex: none; display: grid; grid-template-columns: repeat(auto-fit,minmax(min(125px,45%),1fr)); gap: 6px; margin-top: 6px; }
        .pbs-voice-catalog .vc-fields select { width: 100%; min-width: 0; min-height: 40px; padding: 4px; color: var(--vc-ink); background: var(--vc-field); border: 1px solid var(--vc-line); border-radius: 8px; font-size: 16px; }
        .vc-scroll { position: relative; flex: 1 1 auto; min-height: var(--vc-row); padding: 0; overflow-y: auto; overscroll-behavior: contain; overflow-anchor: none; }
        .vc-scroll[inert] { opacity: .55; }
        .vc-option, .vc-audio > div { display: flex; align-items: center; height: var(--vc-row); }
        .vc-option { width: 100%; padding: 0 12px; gap: 8px; border-bottom: 1px solid var(--vc-line); cursor: pointer; }
        .vc-option.vc-with-preview { padding-left: 60px; }
        .vc-option[data-focus] { background: var(--vc-field); }
        .vc-option[data-selected] { border-radius: 12px; background: var(--vc-soft); box-shadow: inset 0 0 0 1.5px var(--vc-accent); }
        .vc-summary { display: flex; align-items: center; gap: 3px 6px; min-width: 0; flex-wrap: wrap; }
        .vc-summary strong, .vc-summary small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
        .vc-summary strong { font-size: 16px; }
        .vc-summary em { font: 600 11px/1.7 system-ui; padding: 0 5px; color: var(--vc-accent); background: var(--vc-field); border-radius: 5px; }
        .pbs-voice-catalog .vc-summary small { flex-basis: 100%; font-size: 13px; color: var(--vc-muted); }
        .vc-mark { margin-left: auto; display: grid; place-items: center; width: 19px; height: 19px; flex: none; border: 1px solid var(--vc-line); border-radius: 50%; }
        .vc-mark:not(:empty), .vc-audio button[aria-pressed=true] { border-color: var(--vc-accent); background: var(--vc-accent); color: var(--vc-bg); }
        .vc-audio { position: absolute; top: 0; left: 8px; }
        .vc-audio > div { position: absolute; top: 0; }
        .vc-audio button { width: 44px; height: 44px; border-radius: 50%; border: 1px solid var(--vc-line); }
        .vc-audio button:hover { box-shadow: inset 0 0 0 1px var(--vc-accent); }
        @media (pointer: coarse) {
          .pbs-voice-catalog button, .pbs-voice-catalog .vc-fields select { min-height: 44px; }
        }
        .vc-empty { display: grid; justify-items: center; gap: 10px; padding: 24px 6px; }
        .vc-empty button { margin: 0; min-width: 50%; }
        @media (prefers-color-scheme: dark) {
          .pbs-voice-catalog { color-scheme: dark; --vc-bg: #17221f; --vc-ink: #f0f7f4; --vc-muted: #b2c8c0; --vc-field: #243631; --vc-line: #41574f; --vc-accent: #81dfc7; --vc-soft: #193e34; }
        }
      `}</style>
    </div>
  );
}
