import {
  Button,
  Combobox,
  ComboboxOption,
  ComboboxOptions,
  Dialog, DialogPanel, DialogTitle,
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
import { VoiceFilterPanel } from './VoiceFilterPanel';
import { focusVisibleControl, useReaderLayer } from './readerLayers';
import { VoiceFilterFields, type VoiceFilterOptions } from './VoiceFilterControls';
import {
  LuCheck,
  LuLoaderCircle,
  LuPause,
  LuPlay,
  LuSearchX,
  LuLanguages, LuServer, LuUser, LuAudioLines,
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
  mode?: 'book' | 'group' | 'plan';
  previewBusy?: boolean;
  rolePicker?: boolean;
  filterSheetStyle?: React.CSSProperties;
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
  previewBusy, rolePicker, filterSheetStyle, progress, actualVoiceLabel, previewId, onFilterChange,
  searchLabel = '搜索音色、语言或供应商',
  children,
}: VoiceCatalogProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'recent' | 'group'>('all');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (rolePicker) onFilterChange?.(); }, [rolePicker, onFilterChange, query, scope]);
  const [navigating, setNavigating] = useState(false);
  const [selected, setSelected] = useState(emptyFilters);
  const [draft, setDraft] = useState(emptyFilters);
  const input = useRef<HTMLInputElement>(null);
  const sheetOpen = !!filterSheetStyle && expanded;
  const previousSheet = useRef(false);
  useReaderLayer(sheetOpen ? 'filter' : '', next => {
    setDraft(selected);
    setExpanded(!!next);
  }, !!filterSheetStyle, 'voice');
  useEffect(() => {
    const restore = previousSheet.current && !sheetOpen;
    previousSheet.current = sheetOpen;
    if (!restore) return;
    const frame = requestAnimationFrame(() => {
      const trigger = input.current?.parentElement?.querySelector<HTMLButtonElement>('.vc-filter-button');
      focusVisibleControl(trigger ?? null);
    });
    return () => cancelAnimationFrame(frame);
  }, [sheetOpen]);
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
  const options = fields.reduce((result, key, index) => ({ ...result,
    [key]: filterOptions[index]?.map(label => ({ value: label, label })) ?? [],
  }), {} as VoiceFilterOptions);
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
            aria-label={`试听候选 · ${voice.label}`}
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
        {rolePicker ? <span className='vc-select'>{voice.id === current ? '当前' : voice.kind === 'group' ? '选用此组' : '选用'}</span> : <span className='vc-mark'>
            {voice.id === value && <LuCheck size={14} aria-hidden='true' />}
          </span>}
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
        <VoiceFilterPanel
          query={query}
          onQueryChange={(value) => { setQuery(value); setNavigating(false); }}
          placeholder={rolePicker ? '搜索音色名称' : '搜索音色、语言或供应商'}
          ariaLabel={searchLabel}
          count={available}
          expanded={expanded}
          sheet={!!filterSheetStyle}
          onToggle={() => { setDraft(selected); setExpanded(!expanded); }}
          values={selected}
          options={options}
          onChange={(key, value) => {
            onFilterChange?.();
            setSelected((previous) => ({ ...previous, [key]: value }));
          }}
          inputMode='combobox'
          inputRef={input}
          autoFocus={focusSearch}
          onInputBlur={() => setNavigating(false)}
          onInputKeyDownCapture={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setNavigating(true);
            if (touch && event.key === 'Enter' && !event.nativeEvent.isComposing && !navigating) {
              event.preventDefault(); event.stopPropagation(); event.currentTarget.blur();
            }
          }}
        />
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
        </div>}
        {(pending || activeFilters.length > 0 || query.trim() || scope !== 'all') && (
          <div className='vc-chips'>
            {activeFilters.map((key) => (
              <Button
                type='button'
                key={key}
                aria-label={`移除${filters[key]}筛选`}
                onClick={() => setSelected((previous) => ({ ...previous, [key]: '' }))}
              >
                {filterSheetStyle && (() => {
                  const Icon = { language: LuLanguages, provider: LuServer, gender: LuUser, kind: LuAudioLines }[key];
                  return <Icon aria-hidden='true' />;
                })()}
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
      {filterSheetStyle && <Dialog open={expanded} onClose={() => setExpanded(false)} style={filterSheetStyle}
        className='vc-sheet-overlay fixed inset-0 z-[1200] grid items-end justify-items-center'>
        <DialogPanel className='vc-sheet w-full max-w-xl rounded-t-3xl p-5'>
          <div className='mb-3 flex items-center justify-between'>
            <DialogTitle className='text-lg font-bold'>筛选音色</DialogTitle>
            <Button className='btn btn-ghost vc-sheet-reset min-h-11' aria-label='取消筛选' onClick={() => setExpanded(false)}>取消</Button>
          </div>
          <VoiceFilterFields values={draft} options={options} onChange={(key, value) => setDraft({ ...draft, [key]: value })} />
          <div className='mt-4 flex justify-between pb-[env(safe-area-inset-bottom)]'>
            <Button className='btn btn-ghost vc-sheet-reset' onClick={() => setDraft(emptyFilters)}>重置</Button>
            <Button className='btn border-0 vc-sheet-confirm' onClick={() => {
              setSelected(draft); setExpanded(false); onFilterChange?.();
            }}>确认筛选</Button>
          </div>
        </DialogPanel>
      </Dialog>}
      {/* Keep styles in the rendered document, including a player portaled out of the Reader iframe. */}
      <style>{`
        .pbs-voice-catalog, .vc-sheet-overlay {
          --vc-bg: var(--surface, var(--admin-paper, var(--fallback-b1, oklch(var(--b1)))));
          --vc-field: var(--surface2, var(--admin-subtle, var(--fallback-b2, oklch(var(--b2)))));
          --vc-ink: var(--ink, var(--admin-ink, var(--fallback-bc, oklch(var(--bc)))));
          --vc-muted: var(--sub, var(--admin-muted, color-mix(in srgb, var(--vc-ink) 72%, var(--vc-bg))));
          --vc-line: var(--line, var(--admin-line, var(--fallback-b3, oklch(var(--b3)))));
          --vc-accent: var(--accent, var(--admin-green, var(--fallback-p, oklch(var(--p)))));
          --vc-on-accent: var(--on-accent, var(--admin-paper, var(--fallback-pc, oklch(var(--pc)))));
          --vc-soft: var(--accent-soft, var(--admin-soft, color-mix(in srgb, var(--vc-accent) 15%, var(--vc-bg))));
          accent-color: var(--vc-accent);
        }
        .pbs-voice-catalog {
          --vc-row: 72px;
          display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; max-height: 100dvh;
          color: var(--vc-ink); background: var(--vc-bg); font: 14px/1.45 system-ui, sans-serif; overflow-y: auto;
        }
        .pbs-voice-catalog * { box-sizing: border-box; }
        .pbs-voice-catalog :where(.vc-tools, .vc-chips, .vc-audio, .vc-empty) button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 40px; padding: 0 5px; background: transparent; color: var(--vc-accent); border: 0; font: inherit; cursor: pointer; white-space: nowrap; }
        .pbs-voice-catalog button:disabled, .pbs-voice-catalog .vc-option[data-disabled] { opacity: .5; cursor: default; }
        .pbs-voice-catalog button:focus-visible { outline: 2px solid var(--vc-accent); outline-offset: -2px; }
        .pbs-voice-catalog :is(.vc-tools, .vc-chips) { flex: none; display: flex; align-items: center; gap: 6px; color: var(--vc-muted); }
        .pbs-voice-catalog .voice-filter-search { background: var(--vc-field); border-color: var(--vc-line); color: var(--vc-muted); }
        .pbs-voice-catalog .voice-filter-search:focus-within { box-shadow: inset 0 0 0 1px var(--vc-accent); }
        .pbs-voice-catalog .voice-filter-search input { color: var(--vc-ink); }
        .pbs-voice-catalog .voice-filter-search input::placeholder { color: var(--vc-muted); }
        .pbs-voice-catalog .vc-filter-button { color: var(--vc-accent); }
        .pbs-voice-catalog .vc-filter-button[aria-expanded=true] { background: var(--vc-soft); }
        .pbs-voice-catalog :is(.vc-tools, .vc-chips) { flex-wrap: wrap; border-bottom: 1px solid var(--vc-line); padding-block: 4px; }
        .pbs-voice-catalog .vc-tools button { color: var(--vc-muted); padding-inline: 3px; }
        .pbs-voice-catalog .vc-tools button[aria-pressed=true] { color: var(--vc-accent); font-weight: 700; box-shadow: 0 3px var(--vc-accent); }
        .pbs-voice-catalog .vc-tools button:last-child, .pbs-voice-catalog .vc-chips button, .pbs-voice-catalog .vc-empty button { margin-inline-start: auto; padding-inline: 9px; border-radius: 9px; border: 1px solid var(--vc-line); color: var(--vc-accent); }
        .pbs-voice-catalog .vc-chips button { margin-inline-start: 0; min-height: 32px; }
        .pbs-voice-catalog .vc-chips span { font-size: 13px; }
        :where(.pbs-voice-catalog, .vc-sheet) .vc-fields { flex: none; display: grid; grid-template-columns: repeat(auto-fit,minmax(min(125px,45%),1fr)); gap: 6px; margin-top: 6px; }
        .pbs-voice-catalog .vc-fields select { width: 100%; min-width: 0; min-height: 40px; padding: 4px; color: var(--vc-ink); background: var(--vc-field); border: 1px solid var(--vc-line); border-radius: 8px; font-size: 16px; }
        .pbs-voice-catalog .vc-scroll { position: relative; flex: 1 1 auto; min-height: var(--vc-row); padding: 0; overflow-y: auto; overscroll-behavior: contain; overflow-anchor: none; }
        .pbs-voice-catalog .vc-scroll[inert] { opacity: .55; }
        .pbs-voice-catalog :is(.vc-option, .vc-audio > div) { display: flex; align-items: center; height: var(--vc-row); }
        .pbs-voice-catalog .vc-option { width: 100%; padding: 0 12px; gap: 8px; border-bottom: 1px solid var(--vc-line); cursor: pointer; }
        .vc-sheet-overlay { background: color-mix(in srgb, var(--vc-ink) 30%, transparent); }
        .vc-sheet { background: var(--vc-bg); color: var(--vc-ink); max-height: 100dvh; overflow-y: auto; overscroll-behavior: contain; }
        .vc-sheet .vc-fields { gap: 10px; }
        .vc-sheet .vc-fields select { min-height: 44px; border-radius: 12px; padding: 0 10px; background: var(--vc-field); color: var(--vc-ink); border: 1px solid var(--vc-line); }
        .vc-sheet .vc-sheet-reset { color: var(--vc-accent); }
        .vc-sheet .vc-sheet-reset:hover { background: var(--vc-field); }
        .vc-sheet .vc-sheet-confirm { background: var(--vc-accent); color: var(--vc-on-accent); }
        .vc-sheet .vc-sheet-confirm:hover { background: color-mix(in srgb, var(--vc-accent) 88%, var(--vc-ink)); }
        .vc-sheet :is(button, select):focus-visible { outline: 2px solid var(--vc-accent); outline-offset: 2px; }
        .pbs-voice-catalog .vc-select { flex: none; white-space: nowrap; font-size: 13px; color: var(--vc-accent); }
        .pbs-voice-catalog .vc-option.vc-with-preview { padding-left: 60px; }
        .pbs-voice-catalog .vc-option[data-focus] { background: var(--vc-field); }
        .pbs-voice-catalog .vc-option[data-selected] { border-radius: 12px; background: var(--vc-soft); box-shadow: inset 0 0 0 1.5px var(--vc-accent); }
        .pbs-voice-catalog .vc-summary { display: flex; align-items: center; gap: 3px 6px; min-width: 0; flex-wrap: wrap; }
        .pbs-voice-catalog .vc-summary :is(strong, small) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
        .pbs-voice-catalog .vc-summary strong { font-size: 16px; }
        .pbs-voice-catalog .vc-summary em { font: 600 11px/1.7 system-ui; padding: 0 5px; color: var(--vc-accent); background: var(--vc-field); border-radius: 5px; }
        .pbs-voice-catalog .vc-summary small { flex-basis: 100%; font-size: 13px; color: var(--vc-muted); }
        .pbs-voice-catalog .vc-mark { margin-left: auto; display: grid; place-items: center; width: 19px; height: 19px; flex: none; border: 1px solid var(--vc-line); border-radius: 50%; }
        .pbs-voice-catalog :is(.vc-mark:not(:empty), .vc-audio button[aria-pressed=true]) { border-color: var(--vc-accent); background: var(--vc-accent); color: var(--vc-on-accent); }
        .pbs-voice-catalog .vc-audio { position: absolute; top: 0; left: 8px; }
        .pbs-voice-catalog .vc-audio > div { position: absolute; top: 0; }
        .pbs-voice-catalog .vc-audio button { width: 44px; height: 44px; border-radius: 50%; border: 1px solid var(--vc-line); }
        .pbs-voice-catalog .vc-audio button:hover { box-shadow: inset 0 0 0 1px var(--vc-accent); }
        @media (pointer: coarse) {
          .pbs-voice-catalog button, .pbs-voice-catalog .vc-chips button, .pbs-voice-catalog .vc-fields select { min-height: 44px; }
        }
        .pbs-voice-catalog .vc-empty { display: grid; justify-items: center; gap: 10px; padding: 24px 6px; }
        .pbs-voice-catalog .vc-empty button { margin: 0; min-width: 50%; }
      `}</style>
    </div>
  );
}
