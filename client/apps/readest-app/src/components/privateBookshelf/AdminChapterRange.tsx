import { useAdminMobile } from './AdminMobile';
import { Button, Dialog, DialogBackdrop, DialogPanel, DialogTitle, Input } from '@headlessui/react';
import { Check, ChevronLeft, ChevronRight, Search, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import type { BookAudioPage, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { aiError, useAiRead } from './AdminAiState';

export type ChapterRange = { start: number; end: number };
export type AdminChapterTitleLookup = {
  titles: ReadonlyMap<number, string>;
  directory?: Pick<BookAudioPage, 'analysis_base' | 'content_version' | 'total_chapters'>;
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
};
export type AdminChapterRangeProps = {
  api: PrivateBookshelfApi;
  bookId: string;
  total: number;
  value: ChapterRange;
  onChange: (value: ChapterRange) => void;
  initialOrdinal?: number;
  disabled?: boolean;
  titleLookup?: AdminChapterTitleLookup;
  initialScope?: Scope;
  onScopeChange?: (scope: Scope) => void;
};

const pageSize = 32;
const unavailable = '章名暂不可用';
const normalize = (title: string) => title.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

export function chapterTitle(titles: ReadonlyMap<number, string>, ordinal: number) {
  return titles.get(ordinal) || unavailable;
}

export function chapterRangeTitle(titles: ReadonlyMap<number, string>, { start, end }: ChapterRange) {
  return start === end ? chapterTitle(titles, start) : `${chapterTitle(titles, start)} 至 ${chapterTitle(titles, end)}`;
}

// Read only the administrator directory pages containing the requested titles.
export function useAdminChapterTitles(api: PrivateBookshelfApi, bookId: string, ordinals: readonly number[]): AdminChapterTitleLookup {
  const key = [...new Set(ordinals.filter((ordinal) => Number.isSafeInteger(ordinal) && ordinal > 0))]
    .sort((a, b) => a - b).join(',');
  const load = useCallback(async (signal: AbortSignal) => {
    const titles = new Map<number, string>();
    let directory: AdminChapterTitleLookup['directory'];
    if (key) {
      const ids = key.split(',').map(Number);
      const pages = [...new Set(ids.map((id) => Math.ceil(id / pageSize)))];
      const results = await Promise.all(pages.map((page) => api.adminChapterMedia.list(bookId, { page, per_page: pageSize, signal })));
      const first = results[0]!;
      directory = { analysis_base: first.analysis_base, content_version: first.content_version, total_chapters: first.total_chapters };
      for (const result of results) {
        if (result.analysis_base !== first.analysis_base || result.content_version !== first.content_version ||
            result.total_chapters !== first.total_chapters || result.per_page !== pageSize) {
          throw new Error('chapter directory changed');
        }
        for (const chapter of result.chapters) titles.set(chapter.chapter_ordinal, chapter.title);
      }
      if (ids.some((id) => !titles.get(id)?.trim())) throw new Error('chapter title missing');
    }
    return { api, bookId, key, titles, directory };
  }, [api, bookId, key]);
  const result = useAiRead(load, '暂时无法读取章名，请重新读取。');
  const current = result.data?.api === api && result.data.bookId === bookId && result.data.key === key;
  return { refresh: result.refresh, error: result.error, loading: result.loading || (!current && !result.error),
    directory: current ? result.data!.directory : undefined, titles: current ? result.data!.titles : new Map<number, string>() };
}

type ChapterDialogProps = { title: string; close: () => void; children: ReactNode; manageBack?: boolean };

type ChapterPanelProps = ChapterDialogProps & {
  variant?: 'operation' | 'picker';
  busy?: boolean;
  onBack?: () => boolean;
};

export function ChapterPanel({ title, close, children, manageBack = false, variant, busy, onBack }: ChapterPanelProps) {
  const id = useId();
  const handlers = useRef({ close, onBack, busy });
  handlers.current = { close, onBack, busy };
  const dragStart = useRef<number | null>(null);
  const picker = variant === 'picker';
  useEffect(() => {
    if (!manageBack) return;
    const url = window.location.href;
    const push = () => window.history.pushState({ ...window.history.state, pbsChapterDialog: id }, '', url);
    const back = () => {
      if (window.history.state?.pbsChapterDialog === id) return;
      if (window.location.href === url && (handlers.current.busy || handlers.current.onBack?.())) push();
      else handlers.current.close();
    };
    // Delay until mounted so the development-mode effect remount does not create extra entries.
    const timer = window.setTimeout(() => {
      if (window.location.href !== url) return;
      push();
      window.addEventListener('popstate', back);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('popstate', back);
      if (window.location.href === url && window.history.state?.pbsChapterDialog === id) window.history.back();
    };
  }, [id, manageBack]);
  const dismiss = () => { if (!busy) close(); };
  const heading = <DialogTitle as='h2'>{title}</DialogTitle>;

  return <Dialog open onClose={dismiss} className={picker ? 'relative z-[120]' : 'relative z-[110]'}>
    {!picker && <DialogBackdrop className={variant ? 'fixed inset-0 bg-[#152f29]/45 backdrop-blur-[3px]' : 'fixed inset-0 bg-black/50'} />}
    {picker ? <DialogPanel className='pbs-admin fixed inset-0 overflow-y-auto overscroll-contain bg-[var(--admin-bg)] min-[801px]:left-[222px]'
      style={{ paddingTop: 'max(16px, env(safe-area-inset-top))', paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      <div className='pbs-admin-stack mx-auto max-w-[1140px] px-4 sm:px-8'>
        <div className='flex items-center justify-between gap-2'>
          <Button type='button' className='pbs-admin-button !border-transparent !bg-transparent' data-autofocus onClick={dismiss}>
            <ChevronLeft size={18} aria-hidden />返回范围
          </Button>
          {heading}
        </div>
        {children}
      </div>
    </DialogPanel> : <div className='pbs-admin fixed inset-0 overflow-y-auto overscroll-contain'>
      <div className={`flex min-h-full items-end justify-center ${variant ? 'min-[880px]:items-center min-[880px]:p-4' : 'sm:items-center sm:p-4'}`}>
        <DialogPanel className={variant ? 'pbs-admin-panel pbs-admin-stack relative w-full max-w-[640px] overflow-y-auto !rounded-t-3xl !rounded-b-none !px-[18px] !pt-5 min-[880px]:max-w-[460px] min-[880px]:!rounded-b-3xl min-[880px]:!p-6' :
          'pbs-admin-panel pbs-admin-stack w-full max-w-xl overflow-y-auto rounded-b-none sm:rounded-b-[14px]'}
          style={{ maxHeight: '100dvh', paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
          {variant ? <>
            <div aria-hidden className='absolute inset-x-0 top-0 flex h-4 touch-none justify-center pt-2 min-[880px]:hidden'
              onPointerDown={(event) => {
                dragStart.current = event.clientY;
                event.currentTarget.setPointerCapture(event.pointerId);
              }} onPointerCancel={() => { dragStart.current = null; }} onPointerUp={(event) => {
                const start = dragStart.current;
                dragStart.current = null;
                if (start !== null && event.clientY - start > 44) dismiss();
              }}>
              <span className='h-1 w-9 rounded-full bg-[var(--admin-control)]' />
            </div>
            <div className='flex items-center justify-between gap-2'>
              {heading}
              <Button type='button' aria-label='关闭' disabled={busy} className='pbs-admin-button !bg-[var(--admin-subtle)] !p-0' onClick={dismiss}>
                <X size={20} aria-hidden />
              </Button>
            </div>
          </> : heading}
          {children}
        </DialogPanel>
      </div>
    </div>}
  </Dialog>;
}

/** Shared modal presentation for chapter operations. */
export function AdminChapterDialog(props: ChapterDialogProps) {
  return <ChapterPanel {...props} />;
}

type Field = 'start' | 'end';
type PickerData = {
  pages: Map<number, BookAudioPage>;
  offset: number;
  contexts: ReadonlyMap<number, string>;
  selected: number;
  minimum: number;
  choose: (ordinal: number) => void;
};

function ChapterRow({ index, style, data }: ListChildComponentProps<PickerData>) {
  const at = data.offset + index;
  const chapter = data.pages.get(Math.floor(at / pageSize) + 1)?.chapters[at % pageSize];
  if (!chapter) return <div style={style} aria-hidden />;
  const context = data.contexts.get(chapter.chapter_ordinal);
  return <div role='listitem' style={{ ...style, padding: '3px 4px' }}>
    <Button type='button' className='pbs-admin-button !h-full !w-full !justify-between !border-x-0 !border-t-0 !text-left !text-[var(--admin-ink)]'
      title={chapter.title} disabled={chapter.chapter_ordinal < data.minimum || !chapter.title.trim()}
      aria-pressed={chapter.chapter_ordinal === data.selected} onClick={() => data.choose(chapter.chapter_ordinal)}>
      <span className='grid min-w-0'>
        <span className='line-clamp-2 whitespace-pre-wrap'>{chapter.title || unavailable}</span>
        {context && <small className='truncate font-normal'>{context}</small>}
      </span>
      {chapter.chapter_ordinal === data.selected && <Check size={18} className='shrink-0 text-[var(--admin-green)]' aria-hidden />}
    </Button>
  </div>;
}

const rowHeight = 72;

function ChapterResults({ api, bookId, term, selected, minimum, choose, mobile, height }: {
  api: PrivateBookshelfApi; bookId: string; term: string; selected: number; minimum: number;
  choose: (ordinal: number) => void; mobile: boolean; height: number;
}) {
  const initialIndex = term ? 0 : Math.max(0, selected - 1);
  const [page, setPage] = useState(Math.floor(initialIndex / pageSize) + 1);
  const [visible, setVisible] = useState({ first: initialIndex, last: initialIndex });
  const [pages, setPages] = useState(new Map<number, BookAudioPage>());
  const cache = useRef(pages);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const list = useRef<FixedSizeList<PickerData>>(null);
  const firstIndex = term ? 0 : minimum - 1;
  const pageStart = (page - 1) * pageSize;
  const offset = mobile ? firstIndex : Math.max(firstIndex, pageStart);
  const result = pages.get(page) ?? pages.values().next().value;
  const total = result?.filtered_total ?? 0;
  const firstPage = mobile ? Math.floor(Math.max(firstIndex, visible.first - 6) / pageSize) + 1 : page;
  const lastPage = mobile ? Math.floor(Math.min(Math.max(0, total - 1), visible.last + 6) / pageSize) + 1 : page;
  const needed = Array.from({ length: Math.max(1, lastPage - firstPage + 1) }, (_, index) => firstPage + index);
  const loading = needed.some((number) => !pages.has(number));

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    const fetchPages = async () => {
      try {
        const targets = Array.from({ length: Math.max(1, lastPage - firstPage + 1) }, (_, index) => firstPage + index)
          .filter((number) => !cache.current.has(number));
        const results = await Promise.all(targets.map((number) => api.adminChapterMedia.list(bookId,
          { q: term || undefined, page: number, per_page: pageSize, signal })));
        if (signal.aborted || !results.length) return;
        const previous = cache.current.values().next().value ?? results[0]!;
        if (results.some((data) => data.analysis_base !== previous.analysis_base || data.content_version !== previous.content_version ||
            data.filtered_total !== previous.filtered_total || data.per_page !== pageSize)) {
          throw new Error('chapter directory changed');
        }
        const next = new Map(cache.current);
        for (const data of results) next.set(data.page, data);
        cache.current = next;
        setPages(next);
        setError('');
      } catch (failure) {
        if (!signal.aborted) setError(aiError(failure, '暂时无法读取章节，请重试。'));
      }
    };
    const timer = window.setTimeout(() => void fetchPages(), term && !cache.current.size ? 180 : 0);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [api, bookId, term, firstPage, lastPage, attempt]);

  const contextual = useMemo(() => {
    const chapters: BookAudioPage['chapters'] = [];
    if (!term || total < 2) return chapters;
    for (let index = visible.first; index <= visible.last; index++) {
      const chapter = pages.get(Math.floor(index / pageSize) + 1)?.chapters[index % pageSize];
      if (chapter) chapters.push(chapter);
    }
    return chapters;
  }, [pages, term, total, visible]);
  // Distinguish identical search results using their actual neighbours, including across directory pages.
  const neighbours = useAdminChapterTitles(api, bookId, contextual.flatMap(({ chapter_ordinal: ordinal }) => [ordinal - 1, ordinal + 1])
    .filter((ordinal) => ordinal > 0 && ordinal <= (result?.total_chapters ?? 0)));
  const contexts = new Map(contextual.map(({ chapter_ordinal: ordinal }) => {
    const previous = neighbours.titles.get(ordinal - 1);
    const next = neighbours.titles.get(ordinal + 1);
    return [ordinal, [previous && `前：${previous}`, next && `后：${next}`].filter(Boolean).join(' · ')];
  }));
  const data: PickerData = { pages, offset, contexts, selected, minimum, choose };
  const count = mobile ? Math.max(0, total - offset) : Math.max(0, (pages.get(page)?.chapters.length ?? 0) - (offset - pageStart));
  const pageCount = Math.ceil(total / pageSize);
  const firstAllowedPage = Math.floor(firstIndex / pageSize) + 1;
  const initialPage = Math.floor(initialIndex / pageSize) + 1;
  const initialOffset = mobile || page === initialPage ? Math.max(0, initialIndex - offset - 2) : 0;

  return <div className='pbs-admin-panel pbs-admin-stack'>
    {!!count && <div role='list' aria-label='候选章节'><FixedSizeList ref={list} height={Math.min(count * rowHeight, height)} width='100%'
      itemCount={count} itemSize={rowHeight} itemData={data} overscanCount={4}
      initialScrollOffset={initialOffset * rowHeight}
      onItemsRendered={({ visibleStartIndex, visibleStopIndex }) => {
        const first = offset + visibleStartIndex;
        const last = offset + visibleStopIndex;
        setVisible((current) => current.first === first && current.last === last ? current : { first, last });
      }}>{ChapterRow}</FixedSizeList></div>}
    {loading && !error && <p role='status'>正在读取章名…</p>}
    {error && <div className='pbs-admin-actions'><p role='alert'>{error}</p>
      <Button type='button' className='pbs-admin-button' onClick={() => {
        cache.current = new Map(); setPages(cache.current); setError(''); retry((number) => number + 1);
      }}>重试</Button>
    </div>}
    {neighbours.error && <div className='pbs-admin-actions'><p role='alert'>暂时无法读取相邻章名。</p>
      <Button type='button' className='pbs-admin-button' disabled={neighbours.loading} onClick={() => void neighbours.refresh()}>重试相邻章名</Button>
    </div>}
    {!loading && !error && !count && <p role='status'>没有找到符合条件的章节，试试其他章名。</p>}
    {!mobile && pageCount > firstAllowedPage && <div className='flex items-center justify-between gap-2'>
      <Button type='button' className='pbs-admin-button' disabled={loading || page <= firstAllowedPage} onClick={() => {
        list.current?.scrollTo(0); setPage((current) => current - 1);
      }}>上一页</Button>
      <span>第 {page - firstAllowedPage + 1} / {pageCount - firstAllowedPage + 1} 页</span>
      <Button type='button' className='pbs-admin-button' disabled={loading || page >= pageCount} onClick={() => {
        list.current?.scrollTo(0); setPage((current) => current + 1);
      }}>下一页</Button>
    </div>}
  </div>;
}

function ChapterPicker({ api, bookId, field, value, choose, close }: {
  api: PrivateBookshelfApi; bookId: string; field: Field; value: ChapterRange;
  choose: (ordinal: number) => void; close: () => void;
}) {
  const mobile = useAdminMobile();
  const readViewport = () => ({ height: window.visualViewport?.height ?? window.innerHeight });
  const [viewport, setViewport] = useState(readViewport);
  const [query, setQuery] = useState('');
  const term = normalize(query);
  useEffect(() => {
    const resize = () => setViewport(readViewport());
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
    };
  }, []);

  return <ChapterPanel title={field === 'start' ? '选择起始章节' : '选择结束章节'} close={close} manageBack variant='picker'>
    <label className='relative block'>
      <Search size={18} className='pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--admin-muted)]' aria-hidden />
      <Input type='search' aria-label='搜索章节标题' placeholder='输入章号或标题' autoComplete='off' maxLength={300}
        className='!min-h-12 !pl-10' value={query} onChange={(event) => setQuery(event.target.value)} />
    </label>
    {field === 'end' && term && <p className='pbs-admin-caption'>请选择起始章节及之后的章节。</p>}
    <ChapterResults key={JSON.stringify([term, mobile])} api={api} bookId={bookId} term={term} selected={value[field]}
      minimum={field === 'end' ? value.start : 1} choose={choose} mobile={mobile}
      height={Math.max(132, Math.min(648, viewport.height - (mobile ? 210 : 258)))} />
  </ChapterPanel>;
}

export type Scope = '本章' | '连续章节' | '全书';

export function ChapterRangeControls({ api, bookId, total, value, onChange, initialOrdinal, disabled, titleLookup,
  readOnly, options, initialScope, onScopeChange }: AdminChapterRangeProps & { readOnly?: boolean; options?: ReactNode }) {
  const current = Math.min(Math.max(1, initialOrdinal ?? 1), Math.max(1, total));
  const isCurrent = value.start === current && value.end === current;
  const isAll = value.start === 1 && value.end === total;
  const [chosen, setChosen] = useState<Scope>(initialScope ?? (isCurrent ? '本章' : isAll ? '全书' : '连续章节'));
  const [field, setField] = useState<Field>();
  const scope = chosen === '连续章节' || (chosen === '本章' && isCurrent) || (chosen === '全书' && isAll)
    ? chosen : isCurrent ? '本章' : isAll ? '全书' : '连续章节';
  const ownTitles = useAdminChapterTitles(api, bookId, !titleLookup && total > 0 ? [value.start, value.end] : []);
  const { titles, loading, error, refresh } = titleLookup ?? ownTitles;
  const blocked = disabled || readOnly || total < 1;
  if (total < 1) return <p role='status'>本书暂无章节。</p>;
  function selectScope(next: Scope) {
    setChosen(next);
    onScopeChange?.(next);
    if (next === '本章') onChange({ start: current, end: current });
    if (next === '全书') onChange({ start: 1, end: total });
  }
  return <div className='pbs-admin-stack' role='group' aria-label='章节范围'>
    {!readOnly && <>
      <div className='grid grid-cols-3 border-b border-[var(--admin-line)]' role='group' aria-label='选择范围'>
        {(['本章', '连续章节', '全书'] as const).map((label) => <Button key={label} type='button' disabled={blocked}
          className={`min-h-11 border-b-[3px] ${scope === label ? 'border-[var(--admin-green)] font-semibold text-[var(--admin-green)]' : 'border-transparent text-[var(--admin-muted)]'}`}
          aria-pressed={scope === label} onClick={() => selectScope(label)}>{label}</Button>)}
      </div>
      {scope === '连续章节' && <>
        {(['start', 'end'] as const).map((name) => {
          const label = name === 'start' ? '起始章节' : '结束章节';
          const title = chapterTitle(titles, value[name]);
          return <Button key={name} type='button' aria-label={`选择${label}：${title}`} disabled={blocked}
            className='pbs-admin-button !min-h-12 !w-full !justify-start !border-transparent !bg-[var(--admin-subtle)]'
            onClick={() => setField(name)}>
            <span className='shrink-0 text-[var(--admin-ink)]'>{label}</span>
            <span className='ml-auto min-w-0 whitespace-pre-wrap text-right'>{title}</span>
            <ChevronRight size={18} className='shrink-0' aria-hidden />
          </Button>;
        })}
        <div className='grid grid-cols-4 gap-2'>
          {[5, 10, 20, 50].map((count) => <Button key={count} type='button'
            className='pbs-admin-button !w-full !border-transparent !bg-[var(--admin-subtle)] !px-1'
            disabled={blocked || value.start + count - 1 > total} onClick={() => onChange({ start: value.start, end: value.start + count - 1 })}>{count} 章</Button>)}
        </div>
      </>}
      {options}
    </>}
    {loading ? <p role='status'>正在读取范围章名…</p> : <div className='pbs-admin-inset grid gap-1 !border-transparent !text-[var(--admin-green)]'>
      <strong>{scope} · 共 {Math.max(0, value.end - value.start + 1)} 章</strong>
      <p className='whitespace-pre-wrap'>{chapterTitle(titles, value.start)}</p>
      {value.start !== value.end && <p className='whitespace-pre-wrap'>至 {chapterTitle(titles, value.end)}</p>}
    </div>}
    {error && <div className='pbs-admin-actions'><p role='alert'>{error}</p>
      <Button type='button' className='pbs-admin-button' disabled={loading} onClick={() => void refresh()}>重试读取章名</Button>
    </div>}
    {field && !blocked && <ChapterPicker api={api} bookId={bookId} field={field} value={value} close={() => setField(undefined)}
      choose={(ordinal) => {
        if (field === 'start') onChange({ start: ordinal, end: Math.max(ordinal, value.end) });
        else onChange({ start: value.start, end: ordinal });
        setField(undefined);
      }} />}
  </div>;
}

export function AdminChapterRange(props: AdminChapterRangeProps) {
  return <ChapterRangeControls key={JSON.stringify([props.bookId, props.initialOrdinal])} {...props} />;
}
