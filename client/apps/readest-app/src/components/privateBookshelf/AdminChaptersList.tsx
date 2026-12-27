import { Button, Input, Select } from '@headlessui/react';
import { ChevronRight, LocateFixed, MicVocal, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import type { BookAudioChapter, BookAudioPage, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { aiError } from './AdminAiState';
import { useAdminChapterTitles } from './AdminChapterRange';
import { MobileBookRows } from './AdminBooks';
import type { GridNavigation } from './AdminChapterGrid';

const height = 62;
const mobileSize = 32;
const labels = {
  complete: '可播放', partial: '部分可播', empty: '未录音', reclaimed: '已回收', failed: '生成失败',
} satisfies Record<BookAudioChapter['status'], string>;

type Location = { q: string; status: BookAudioChapter['status'] | ''; top: number; selected?: number };
// Retain only navigation state across the cast/task routes, scoped to this authenticated client.
const locations = new WeakMap<PrivateBookshelfApi, Map<string, Location>>();
function locate(size: number, selected = 1): Location {
  const index = selected - 1;
  const first = size === mobileSize ? 0 : Math.floor(index / size) * size;
  return { q: '', status: '', top: Math.max(first, index - 2) * height, selected };
}

type Rows = {
  pages: Map<number, BookAudioPage>; start: number; selected?: number; href: string; tab: string;
  context: Map<number, string>; size: number; ready?: Set<number>;
};
function ChapterRow({ index, style, data }: ListChildComponentProps<Rows>) {
  const { size, ready } = data;
  const at = data.start + index;
  const page = data.pages.get(Math.floor(at / size) + 1);
  const row = page?.chapters[at % size];
  if (!row) return <div style={style} aria-hidden />;
  const { title, chapter_ordinal: ordinal, status } = row;
  const hint = data.context.get(ordinal);
  const label = status === 'empty' && ready ? (ready.has(ordinal) ? '待生成' : '待分析') : labels[status];
  return <div style={style} role='listitem' aria-posinset={at + 1} aria-setsize={page?.filtered_total}>
    <a href={`${data.href}/${ordinal}/${data.tab}`} className='pbs-ch-row' aria-current={data.selected === ordinal || undefined}>
      <span title={title}>{title}{hint && <small>{hint}</small>}</span>
      <small className='pbs-ch-row-status' data-ready={status === 'complete'}>{label}</small>
      <ChevronRight className='pbs-ch-row-chevron' size={16} aria-hidden />
    </a>
  </div>;
}

type Props = {
  api: PrivateBookshelfApi; bookId: string; ordinal?: number; tab: string; mobile: boolean; grid: GridNavigation;
  children: (total: number, reset: (ordinal: number) => void, refresh: () => void) => ReactNode;
};

export function AdminChaptersList({ api, bookId, ordinal, tab, mobile, grid, children }: Props) {
  const size = mobile ? mobileSize : 50;
  const fromGrid = mobile && !!grid.target;
  const [location, setLocation] = useState(() => {
    const saved = locations.get(api)?.get(bookId);
    if (!saved || (ordinal && (fromGrid || saved.selected !== ordinal))) return locate(size, ordinal);
    if (ordinal && !mobile && !saved.q && !saved.status &&
        Math.floor(saved.top / height / size) !== Math.floor((ordinal - 1) / size)) return locate(size, ordinal);
    return { ...saved };
  });
  const initial = useRef(!ordinal && !fromGrid && !locations.get(api)?.has(bookId));
  const atStart = useRef(initial.current);
  const [ready, setReady] = useState<Set<number>>();
  const [locating, setLocating] = useState(false);
  const [locateFeedback, setLocateFeedback] = useState<{ text: string; error?: boolean }>();
  const locatingRecent = useRef(false);
  const { q, status } = location;
  const page = Math.floor(Math.max(0, location.top) / height / size) + 1;
  const [pages, setPages] = useState(new Map<number, BookAudioPage>());
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [capacity, resize] = useState(360);
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState({ first: page, last: page });
  const route = useRef(ordinal);
  const start = mobile ? 0 : (page - 1) * size;
  const result = pages.get(page);
  const total = result?.filtered_total ?? 0;
  const count = mobile ? total : result?.chapters.length ?? 0;
  const needed = mobile ? visible : { first: page, last: page };
  const includesSelection = ordinal !== undefined && Array.from(pages.values()).some((batch) =>
    batch.chapters.some((row) => row.chapter_ordinal === ordinal));
  const loaded = useRef(new Map<number, BookAudioPage>());
  const scroll = useRef(location.top);
  const saved = useRef(location);
  useEffect(() => {
    if (fromGrid && ordinal) return;
    let books = locations.get(api);
    if (!books) locations.set(api, books = new Map());
    saved.current = { ...location, top: scroll.current, selected: ordinal ?? saved.current.selected };
    books.set(bookId, saved.current);
  }, [api, bookId, location, ordinal, fromGrid]);

  const change = useCallback((value: Location) => {
    initial.current = false;
    atStart.current = false;
    const next = Math.floor(Math.max(0, value.top) / height / size) + 1;
    saved.current = value;
    scroll.current = value.top;
    setLocation(value);
    setVisible({ first: next, last: next });
    setError('');
    setLocateFeedback(undefined);
    loaded.current = new Map();
    setPages(loaded.current);
  }, [size]);
  function reset(target?: number) { change(locate(size, target ?? ordinal ?? saved.current.selected)); }
  function filter(value: Partial<Pick<Location, 'q' | 'status'>>) {
    const node = host.current;
    const main = mobile && node?.closest('.pbs-admin-main');
    const top = main && node ? Math.min(0, main.getBoundingClientRect().top - node.getBoundingClientRect().top) : 0;
    grid.target = undefined;
    change({ ...saved.current, ...value, top });
  }
  async function locateRecent() {
    if (!result || locatingRecent.current) return;
    locatingRecent.current = true;
    setLocating(true);
    setLocateFeedback(undefined);
    const locationAtClick = saved.current;
    // A tap can precede the scroll event that brought the button into view.
    const main = mobile && host.current?.closest('.pbs-admin-main');
    const position = () => main ? main.scrollTop : scroll.current;
    const topAtClick = position();
    const stillHere = () => saved.current === locationAtClick && position() === topAtClick && route.current === ordinal;
    try {
      const { books } = await api.adminTaskBooks({ book_id: bookId });
      if (!stillHere()) return;
      const snapshot = books.find((book) => book.book_id === bookId && book.content_version === result.content_version);
      const recent = snapshot?.replenishment.focus_ordinal;
      if (recent != null && recent > 0 && recent <= result.total_chapters) reset(recent);
      else setLocateFeedback({ text: snapshot ? '暂无最近收听记录。' : '暂时无法确认当前版本的收听位置。' });
    } catch (failure) {
      if (stillHere()) setLocateFeedback({ text: aiError(failure, '最近收听位置读取失败。'), error: true });
    } finally {
      locatingRecent.current = false;
      setLocating(false);
    }
  }
  const refresh = useCallback(() => {
    loaded.current = new Map();
    retry((n) => n + 1);
  }, []);
  useEffect(() => {
    // Inventory is optional. A slow response must not override the reader's search or scroll.
    let canceled = false;
    void api.getAnalysisInventory(bookId).then(({ current, ready }) => {
      if (canceled) return;
      setReady(new Set(ready));
      const anchor = current[0];
      if (initial.current && anchor && anchor > 1) change(locate(size, anchor));
      initial.current = false;
    }).catch(() => { if (!canceled) setReady(undefined); });
    return () => { canceled = true; };
  }, [api, bookId, change, size, attempt]);
  useEffect(() => {
    // Follow Back/Forward to another directory page. A filter change alone must never reopen the old selection.
    if (ordinal) initial.current = false;
    // A grid link can open a chapter on another page before the initial directory request finishes.
    if (ordinal && route.current !== ordinal && (result || route.current === undefined) && !includesSelection) {
      change(locate(size, ordinal));
    }
    route.current = ordinal;
  }, [change, size, ordinal, includesSelection, result]);

  // Absolute page numbers let a restored mobile viewport start deep in the book without fetching earlier pages.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const wanted = new Set([page]);
    for (let p = needed.first; p <= needed.last; p++) wanted.add(p);
    const fetchPages = async () => {
      const missing = [...wanted].filter((p) => !loaded.current.has(p));
      if (!missing.length) return;
      try {
        const results = await Promise.all(missing.map((p) =>
          api.adminChapterMedia.list(bookId, { q, status, page: p, per_page: size, signal })));
        if (signal.aborted) return;
        const base = loaded.current.get(page) ?? results[0]!;
        if (results.some((data) => data.content_version !== base.content_version || data.filtered_total !== base.filtered_total ||
          data.per_page !== size)) throw new Error('chapter directory changed');
        const next = new Map(loaded.current);
        for (const data of results) next.set(data.page, data);
        loaded.current = next;
        setPages(next);
        setError('');
      } catch (failure) {
        if (!signal.aborted) setError(aiError(failure, '章节列表读取失败。'));
      }
    };
    const timer = q && !loaded.current.size ? window.setTimeout(fetchPages, 200) : undefined;
    if (timer === undefined) void fetchPages();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, bookId, location, q, status, page, size, needed.first, needed.last, attempt, ordinal, tab]);

  useEffect(() => {
    if (mobile) return;
    const measure = () => {
      const el = host.current;
      if (!el?.clientWidth) return;
      const top = el.getBoundingClientRect().top + (el.closest('main')?.scrollTop ?? 0);
      resize(Math.max(height * 2, Math.floor(window.innerHeight - top - 92)));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [mobile, ordinal]);

  const duplicates = useMemo(() => {
    const counts = new Map<string, number>();
    const rows = Array.from(pages.values()).flatMap((batch) => batch.chapters);
    const key = (row: BookAudioChapter) => row.title.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
    return rows.filter((row) => counts.get(key(row))! > 1).map((row) => row.chapter_ordinal);
  }, [pages]);
  // Neighbours in a filtered result are not necessarily neighbours in the book.
  const nearby = duplicates.filter((id) => {
    for (let i = needed.first; i <= needed.last; i++) {
      if (pages.get(i)?.chapters.some((row) => row.chapter_ordinal === id)) return true;
    }
    return false;
  });
  const { titles } = useAdminChapterTitles(api, bookId, nearby.flatMap((id) =>
    id === result?.total_chapters ? [id - 1] : [id - 1, id + 1]));
  const context = new Map(nearby.map((id) => {
    const prev = titles.get(id - 1);
    const next = titles.get(id + 1);
    return [id, [prev && `上章 · ${prev}`, next && `下章 · ${next}`].filter(Boolean).join('  ')];
  }));
  const show = !error && ordinal !== undefined && result && (includesSelection ||
    (mobile && !q && !status && ordinal <= result.total_chapters));
  const navigate = (next: number) => change({ ...saved.current, top: (next - 1) * size * height });
  const retryList = error && <div role='alert' className='pbs-ch-retry'>{error} <Button className='pbs-admin-button' onClick={() => {
    setError(''); refresh();
  }}>重试</Button></div>;
  const rows = { pages, start, context, size, ready,
    href: `#books/${encodeURIComponent(bookId)}/chapters`, tab, selected: ordinal ?? saved.current.selected };
  return <>
    <section className='pbs-admin-panel pbs-ch-list' hidden={mobile && ordinal !== undefined}
      onClickCapture={() => { grid.target = undefined; }}>
      <div className='pbs-ch-spread'><h2>章节列表</h2>
        <a href={`#books/${encodeURIComponent(bookId)}/cast`}><MicVocal size={18} />人物与配音</a>
      </div>
      <div className='pbs-ch-search'><Search size={18} />
        <Input type='search' maxLength={300} aria-label='查找章节' placeholder='输入章号或标题' value={q}
          onChange={(event) => filter({ q: event.target.value })} />
        {q && <Button aria-label='清空' onClick={() => reset()}><X size={18} /></Button>}
      </div>
      <div className='pbs-ch-spread pbs-ch-filters'>
        <small aria-live='polite'>{result ? `共 ${total} 章` : !error && '正在查找…'}</small>
        {!!result?.total_chapters && <Button disabled={locating} onClick={() => void locateRecent()}>
          <LocateFixed size={16} aria-hidden />{locating ? '正在定位…' : '定位最近收听'}
        </Button>}
        <Select aria-label='筛选状态' value={status}
          onChange={(event) => filter({ status: event.target.value as Location['status'] })}>
          <option value=''>全部</option>
          {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </div>
      {retryList}
      {locateFeedback && <p className='pbs-admin-caption' role={locateFeedback.error ? 'alert' : 'status'}>{locateFeedback.text}</p>}
      <div ref={host} role='list' aria-label='章节'>
        {count > 0 && !(mobile && ordinal) && (mobile ? <MobileBookRows count={count} height={height}
          initialTop={fromGrid ? undefined : atStart.current ? 'start' : scroll.current}
          onPosition={(top, startIndex, endIndex) => {
            atStart.current = false;
            if (grid.target && top < 0) return;
            if (top > 0 || host.current?.closest('.pbs-admin-main')?.scrollTop) initial.current = false;
            saved.current.top = scroll.current = top;
            const first = Math.floor(Math.max(0, startIndex - 6) / size) + 1;
            const last = Math.floor(Math.min(count - 1, endIndex + 6) / size) + 1;
            if (first !== visible.first || last !== visible.last) setVisible({ first, last });
          }}>{(index, style) => <ChapterRow key={index} index={index} style={style} data={rows} />}</MobileBookRows>
        : <FixedSizeList<Rows> width='100%' height={Math.min(count * height, capacity)}
          itemSize={height} itemCount={count} overscanCount={4} initialScrollOffset={Math.max(0, Math.min(scroll.current - start * height, count * height - capacity))}
          itemData={rows} onScroll={({ scrollOffset }) => {
            if (scrollOffset > 0) initial.current = false;
            saved.current.top = scroll.current = start * height + Math.max(0, scrollOffset);
          }}>{ChapterRow}</FixedSizeList>)}
      </div>
      {result && !count && (result.total_chapters ? <Button className='pbs-admin-button' onClick={() => reset()}>没有结果，清除筛选</Button> : <p>书中暂无章节。</p>)}
      {!mobile && total > size && <div className='pbs-ch-spread'>
        <Button disabled={page === 1} onClick={() => navigate(page - 1)}>上一页</Button>
        <small>{page} / {Math.ceil(total / size)}</small>
        <Button disabled={page * size >= total} onClick={() => navigate(page + 1)}>下一页</Button>
      </div>}
    </section>
    {mobile && ordinal && retryList}
    {show ? children(result.total_chapters, reset, refresh) : !error && ordinal !== undefined &&
      <section className='pbs-admin-panel pbs-admin-stack pbs-ch-placeholder'>
        <h2>{!result ? '正在定位章节…' : '请选择章节'}</h2>
        <p>从列表中选择一章，查看已有录音和分析结果。</p>
        {ordinal && result && (ordinal > result.total_chapters ? <p role='alert'>该章节已不可用。</p> :
          <Button className='pbs-admin-button' onClick={() => reset(ordinal)}>清除筛选</Button>)}
      </section>}
  </>;
}
