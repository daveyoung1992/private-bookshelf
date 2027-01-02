import {
  Button, Dialog, DialogBackdrop, DialogPanel, DialogTitle, Disclosure, DisclosureButton, DisclosurePanel,
  Input, Select, Textarea,
} from '@headlessui/react';
import {
  ChevronRight, Download, Ellipsis, FilePen, Folder, Library, Pencil, Plus, Search, SlidersHorizontal,
  Trash2, Users, X,
} from 'lucide-react';
import {
  useCallback, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import { ApiError, type AdminBook, type BookCategory, type BookDeletionInput, type BookGroup } from '@/services/privateBookshelf';
import { useAdminDraft } from './AdminDraft';
import { bookExtensions } from '@/services/privateBookshelf/bookImports';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import { AdminEmpty, AdminStatus, AdminTitle, ConfirmAction, matchesSearch, type AdminMutation } from './AdminUi';
import { LibraryAction, LibraryOptions, LibraryPage, LibraryStyles } from './AdminLibraryUi';
import { adminMobileQuery, useAdminMobile, useAdminWindow } from './AdminMobile';

export type BookFilters = { query: string; status: string; category: string; age: string; format: string };
type LibraryResult = { books: AdminBook[]; total: number; page: number; per_page: number };
type BooksProps = {
  books?: AdminBook[];
  loadPage?: (query: Record<string, string | undefined>, signal: AbortSignal) => Promise<LibraryResult>;
  onDelete?: (book: AdminBook, input: BookDeletionInput) => Promise<boolean>;
  categories: BookCategory[];
  loadCover?: ShelfCoverLoader;
  initialFilters?: BookFilters;
  onFiltersChange?: (filters: BookFilters) => void;
};

export function BookStatus({ enabled }: { enabled: boolean }) {
  return <AdminStatus active={enabled}>{enabled ? '已上架' : '未上架'}</AdminStatus>;
}

export function bookHref(id: string, section: 'chapters' | 'info' | 'versions' | 'characters' | 'cast' = 'chapters') {
  return `#books/${encodeURIComponent(id)}/${section}`;
}

const emptyFilters = { query: '', status: '', category: '', age: '', format: '' };
const batch = 32;
// The parent retains the current filters across routes and replaces them on logout.
const positions = new WeakMap<BookFilters, { page: number; top: number; count: number; mobile: boolean; perPage: number; id?: string }>();
const mobileRowHeight = 96;
const libraryFormats = bookExtensions.map((ext) => ext.toUpperCase()).sort();
const noBooks: AdminBook[] = [];
type RowOptions = {
  categories: Map<string, string>; loadCover?: ShelfCoverLoader; more: (book: AdminBook) => void;
};
type RowData = RowOptions & { bookAt: (index: number) => AdminBook | undefined; start: number; total: number };

function BookRow({ data, index, style }: ListChildComponentProps<RowData>) {
  const { bookAt, start, categories, loadCover, more, total } = data;
  const book = bookAt(index);
  if (!book) return <div style={style} aria-hidden />;
  return <div role='listitem' aria-setsize={total} aria-posinset={start + index + 1} style={style}>
    <div className='library-row'>
      <a href={bookHref(book.id)} aria-label={book.title}>
        <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
        <span className='library-copy'>
          <strong>{book.title}</strong>
          <small>{book.author || '作者未填写'} · {categories.get(book.category_id ?? '') ?? book.category_name ?? '未分类'}</small>
          <span className='library-row-state'>
            <BookStatus enabled={book.enabled} />
            <small>{[book.chapter_count != null ? `${book.chapter_count.toLocaleString('zh-CN')} 章` : book.format, book.age_min != null && `${book.age_min} 岁以上`].filter(Boolean).join(' · ')}</small>
          </span>
        </span>
        <ChevronRight className='library-row-chevron' aria-hidden size={16} />
      </a>
      <Button className='library-row-more' aria-label={`《${book.title}》更多操作`} aria-haspopup='dialog' onClick={() => more(book)}>
        <Ellipsis aria-hidden size={21} /><span>更多</span>
      </Button>
    </div>
  </div>;
}

type PageCache = { total: number; perPage: number; pages: Map<number, AdminBook[]> };

const indexKey = (index: number) => index;
// All three book views have fixed-height rows. Keep their positions relative to the
// first row, since the filters and book header can change height between visits.
export function MobileBookRows({ count, height, initialTop, onPosition, children }: {
  count: number; height: number; initialTop?: number | 'start' | (() => number | 'start');
  onPosition?: (top: number, first: number, last: number) => void;
  children: (index: number, style: CSSProperties) => ReactNode;
}) {
  const windowed = count > 16;
  const before = useRef(0);
  const { ref, virtualizer } = useAdminWindow({ count, estimate: height, keyOf: indexKey, enabled: windowed });
  const attach = useCallback((node: HTMLDivElement | null) => {
    ref.current = node;
    if (node) before.current = node.closest('.pbs-admin-main')?.scrollTop ?? 0;
  }, [ref]);
  const report = useEffectEvent((main: HTMLElement, node: HTMLElement) => {
    const top = main.getBoundingClientRect().top - node.getBoundingClientRect().top;
    const first = Math.max(0, Math.min(count - 1, Math.floor(top / height)));
    const last = Math.min(count - 1, Math.ceil((top + main.clientHeight) / height) - 1);
    onPosition?.(top, first, Math.max(first, last));
  });
  const [target] = useState(initialTop);
  const track = !!onPosition;
  useLayoutEffect(() => {
    const node = ref.current;
    const main = node?.closest<HTMLElement>('.pbs-admin-main');
    if (!node || !main) return;
    // A late grid can attach a second virtualizer to the already scrolled main.
    const margin = node.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTop = target === 'start' ? 0 : target == null ? before.current : Math.max(0, margin + target);
  }, [ref, target]);
  useLayoutEffect(() => {
    const node = ref.current;
    const main = node?.closest<HTMLElement>('.pbs-admin-main');
    if (!node || !main || !count || !track) return;
    const update = () => report(main, node);
    update();
    main.addEventListener('scroll', update);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(main);
    return () => { main.removeEventListener('scroll', update); observer?.disconnect(); };
  }, [ref, count, track]);
  const items = virtualizer.getVirtualItems();
  return <div ref={attach} style={windowed ? { position: 'relative', height: count * height } : undefined}>
    {items.length ? items.map(({ index }) => children(index, { position: 'absolute', top: index * height, width: '100%', height }))
      : Array.from({ length: Math.min(count, 16) }, (_, index) => children(index, { height }))}
  </div>;
}

function BookRows({ data, filters, books, loadPage }: {
  data: RowOptions; filters: BookFilters; books: AdminBook[]; loadPage: BooksProps['loadPage'];
}) {
  const host = useRef<HTMLDivElement>(null);
  const mobile = useAdminMobile();
  const [height, setHeight] = useState(460);
  const [saved] = useState(() => positions.get(filters));
  const [page, setPage] = useState(saved?.page ?? 1);
  const [count, setCount] = useState(saved?.count ?? (loadPage ? 0 : batch));
  const [range, setRange] = useState(() => {
    const first = saved?.mobile ? Math.max(0, Math.floor(saved.top / mobileRowHeight)) : 0;
    return { first, last: first };
  });
  const [cache, setCache] = useState<PageCache>();
  const [failed, setFailed] = useState<number>();
  const perPage = cache?.perPage ?? saved?.perPage ?? batch;
  const size = loadPage ? cache?.total ?? 0 : books.length;
  const pages = Math.ceil(size / perPage);
  const current = mobile ? 1 : pages ? Math.min(page, pages) : page;
  const start = (current - 1) * perPage;
  const loaded = Math.max(0, Math.min(size - start, mobile ? count : perPage));
  const rowHeight = 154;
  const viewport = Math.min(height, loaded * rowHeight);
  const offset = saved && saved.mobile === mobile && saved.page === current ? saved.top : 0;

  // Page numbers refer to the whole filtered result. A deep return needs only the
  // restored viewport, even when none of the preceding pages are in memory.
  const pageAt = (index: number) => Math.floor(index / perPage) + 1;
  const first = mobile ? Math.min(pageAt(range.first), pages || Infinity) : current;
  let needed: number | undefined;
  if (loadPage && (!cache || pages)) {
    const last = mobile && cache ? Math.min(pages, pageAt(range.last + 6)) : first;
    for (let n = first; n <= last; n++) {
      if (!cache?.pages.has(n)) { needed = n; break; }
    }
    if (!needed && mobile && range.first < (first - 1) * perPage + 6 && first > 1 && !cache?.pages.has(first - 1)) {
      needed = first - 1;
    }
  }
  const loading = needed !== undefined && failed !== needed;
  const unavailable = needed !== undefined && failed === needed;
  useEffect(() => {
    if (!loadPage || !loading || needed === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { query, status, category, age, format } = filters;
    const params: Record<string, string> = { page: String(needed), per_page: String(perPage) };
    for (const [key, value] of Object.entries({ q: query.trim(), status, category, age, format })) {
      if (value) params[key] = value;
    }
    void loadPage(params, signal).then((result) => {
      if (signal.aborted) return;
      const { books: items, page: received, per_page: limit, total } = result;
      if (received !== needed || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(total) || total < 0 || !Array.isArray(items) || items.length > limit ||
          (!items.length && (received - 1) * limit < total)) {
        setFailed(needed);
        return;
      }
      const visibleRows = Math.ceil((host.current?.closest('.pbs-admin-main')?.clientHeight ?? 0) / mobileRowHeight);
      const radius = 2 + Math.ceil((visibleRows + 12) / limit);
      setCache((before) => {
        const next = new Map(before?.perPage === limit && before.total === total ? before.pages : undefined);
        next.set(received, items);
        // Keep nearby rows for reverse scrolling, without retaining the entire shelf.
        for (const key of next.keys()) if (Math.abs(key - received) > radius) next.delete(key);
        return { total, perPage: limit, pages: next };
      });
      setCount((previous) => Math.max(previous, received * limit));
      setFailed(undefined);
    }).catch(() => { if (!signal.aborted) setFailed(needed); });
    return () => controller.abort();
  }, [filters, loadPage, loading, needed, perPage]);

  function bookAt(index: number) {
    const at = start + index;
    return loadPage ? cache?.pages.get(pageAt(at))?.[at % perPage] : books[at];
  }

  useEffect(() => {
    if (mobile) return;
    const resize = () => {
      const top = (host.current?.getBoundingClientRect().top ?? 0) + window.scrollY;
      setHeight(Math.max(230, Math.floor(window.innerHeight - top - 84)));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [mobile]);

  const rows = { ...data, bookAt, start, total: size };
  function mobileTop(): number | 'start' {
    if (!saved?.mobile) return 'start';
    if (saved.top < 0 || !saved.id) return saved.top;
    // Only look inside the restored batch. A missing anchor falls back to its old index.
    const index = Math.floor(saved.top / mobileRowHeight);
    const page = pageAt(index);
    const offset = loadPage ? (page - 1) * perPage : 0;
    const found = (loadPage ? cache?.pages.get(page) : books)?.findIndex(book => book.id === saved.id) ?? -1;
    return found < 0 ? saved.top : (offset + found) * mobileRowHeight + saved.top % mobileRowHeight;
  }

  return <>
    <div className='library-line'>
      <strong role='status'>{loadPage && !cache ? '书籍列表' : `${size} 本书`}</strong>
      <a href='#collections'><Folder size={19} aria-hidden />分类与分组</a>
    </div>
    <div ref={host} className='library-list' data-managed-scroll={mobile || undefined}>
      {size > 0 && <div role='list' aria-label='书籍列表' aria-busy={loading}>
        {mobile ? <MobileBookRows count={loaded} height={mobileRowHeight} initialTop={mobileTop}
          onPosition={(top, first, last) => {
            positions.set(filters, { page: current, top, count, mobile, perPage, id: bookAt(first)?.id });
            if (loadPage) setRange(old => old.first === first && old.last === last ? old : { first, last });
            else if (loaded < size && last >= loaded - 7) setCount(loaded + batch);
          }}>{(index, style) => <BookRow key={bookAt(index)?.id ?? index} index={index} style={style} data={rows} />}</MobileBookRows>
        : <FixedSizeList<RowData> key={current} width='100%' height={viewport} itemSize={rowHeight}
          itemCount={loaded} overscanCount={4} itemData={rows}
          itemKey={(index, rows) => rows.bookAt(index)?.id ?? `loading-${index}`}
          initialScrollOffset={Math.min(offset, loaded * rowHeight - viewport)}
          onScroll={({ scrollOffset }) => positions.set(filters, { page: current, top: scrollOffset, count, mobile, perPage })}>
          {BookRow}</FixedSizeList>}
      </div>}
      {loading && <p className='pbs-admin-caption' role='status'>正在加载书籍…</p>}
      {unavailable && <div className='pbs-admin-actions'>
        <p role='alert'>书籍加载失败，请重试。</p><Button className='pbs-admin-button' onClick={() => setFailed(undefined)}>重试</Button>
      </div>}
      {!size && !loading && !unavailable && <AdminEmpty>{Object.values(filters).some(Boolean)
        ? '没有符合条件的书籍。' : '书库暂无书籍。可批量导入文件或手动录入。'}</AdminEmpty>}
      {!mobile && pages > 1 && <div className='library-line' aria-label='书库翻页'>
        <Button disabled={current === 1} onClick={() => setPage(current - 1)}>上一页</Button>
        <small role='status'>{current} / {pages}</small>
        <Button disabled={current === pages} onClick={() => setPage(current + 1)}>下一页</Button>
      </div>}
    </div>
  </>;
}

export function useBookActionMenu() {
  const [selected, setMenu] = useState<AdminBook>();
  function open(book: AdminBook) {
    window.history.pushState({ ...window.history.state, bookMenu: true }, '');
    setMenu(book);
  }
  function close() {
    setMenu(undefined);
    if (window.history.state?.bookMenu) window.history.back();
  }
  useEffect(() => {
    const dismiss = () => setMenu(undefined);
    window.addEventListener('popstate', dismiss);
    return () => window.removeEventListener('popstate', dismiss);
  }, []);
  return { selected, open, close };
}

export function BookActions({ book, category, close, loadCover, onDelete }: {
  book: AdminBook; category: string; close: () => void; loadCover?: ShelfCoverLoader; onDelete?: BooksProps['onDelete'];
}) {
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const drag = useRef(0);
  const info = bookHref(book.id, 'info');
  const versions = bookHref(book.id, 'versions');
  const dismiss = () => { if (!busy) close(); };
  return <Dialog open onClose={dismiss} className='library-menu pbs-admin library-sheet'>
    <DialogBackdrop className='library-shade' />
    <div className='library-overlay'>
      <DialogPanel className='library-actions' onClick={(event) => {
        const link = (event.target as Element).closest('a');
        if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (onDelete && link.hash === `${info}/delete`) { setDeleting(true); return; }
        window.history.replaceState({ ...window.history.state, bookMenu: false }, '');
        window.location.replace(link.href);
        close();
      }}>
        <div className='library-grip' aria-hidden onPointerDown={(event) => {
          drag.current = event.clientY;
          event.currentTarget.setPointerCapture(event.pointerId);
        }} onPointerUp={(event) => { if (event.clientY - drag.current > 50) dismiss(); }} />
        <header><DialogTitle>{deleting ? '永久删除' : book.title}</DialogTitle>
          <Button aria-label='关闭' disabled={busy} onClick={dismiss}><X size={20} /></Button></header>
        {deleting && onDelete ? <BookDeletion book={book} busy={busy} cancel={() => setDeleting(false)} onDelete={async (input) => {
          setBusy(true);
          try { return await onDelete(book, input); } finally { setBusy(false); }
        }} /> : <>
          <div className='library-summary'><ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
            <span>{book.author || '作者未填写'}{book.format && ` · ${book.format}`}<small>{category}{book.chapter_count != null && ' · ' + book.chapter_count.toLocaleString('zh-CN') + ' 章'} · {book.enabled ? '已上架' : '已下架'}</small></span></div>
          <LibraryAction icon={Pencil} title='编辑资料' hint='书名、封面、分类和简介' href={`${info}/edit`} />
          <LibraryAction icon={Library} title={book.enabled ? '下架' : '上架'} hint={book.enabled ? '停止读者访问，保留进度和配音' : '恢复已授权读者访问'} href={`${info}/listing`} />
          <LibraryAction icon={FilePen} title='更新正文' hint='先预览章节和清理结果' href={versions} />
          {book.format && <LibraryAction icon={Download} title='下载当前 EPUB' hint='查看可下载的阅读文件' href={`${versions}/download`} />}
          <LibraryAction icon={Users} title='读者权限' hint='检查成员可读范围和分组授权' href={`${info}/access`} />
          <LibraryAction icon={Trash2} title='永久删除' hint='清除正文、录音与关联记录' href={`${info}/delete`} danger />
        </>}
      </DialogPanel>
    </div>
    <LibraryStyles />
    <style jsx global>{`
      .library-menu { position: fixed; inset: 0; z-index: 100; }
      .library-shade, .library-overlay { position: fixed; inset: 0; }
      .library-shade { background: #0b29255c; backdrop-filter: blur(2px); }
      .library-overlay { display: grid; place-items: center; }
      .library-actions { width: min(540px, 100%); max-height: 95dvh; overflow: auto; padding: 16px 20px max(20px, env(safe-area-inset-bottom));
        border-radius: 24px; background: var(--admin-paper); overscroll-behavior: contain; }
      .library-actions header, .library-summary, .library-actions header button { display: flex; gap: 10px; align-items: center; min-width: 0; }
      .library-actions header { margin-bottom: 16px; justify-content: space-between; }
      .library-actions h2 { font-size: 21px; }
      .library-actions header button { justify-content: center; border: 0; border-radius: 50%; background: var(--admin-subtle); color: var(--admin-green); flex: none; }
      .library-summary { margin-bottom: 10px; }
      .library-summary > span:first-child { width: 62px; height: 88px; flex: none; border-radius: 4px; }
      .library-summary small { display: block; margin-top: 4px; }
      .library-grip { display: none; }
      @media ${adminMobileQuery} {
        .library-overlay { align-items: end; }
        .library-actions { border-radius: 24px 24px 0 0; padding-top: 0; }
        .library-grip { display:grid; place-items:center; height:24px; touch-action:none; }
        .library-grip:after { content:''; width:38px; height:4px; background:var(--admin-control); border-radius:5px; }
      }
    `}</style>
  </Dialog>;
}

export function AdminBooks({ books = noBooks, loadPage, categories, loadCover, initialFilters, onFiltersChange, onDelete }: BooksProps) {
  const [revision, reload] = useState(0);
  const [filters, setFilters] = useState(() => initialFilters ?? { ...emptyFilters });
  const { selected, open: more, close } = useBookActionMenu();
  const { query, status, category, age, format } = filters;
  function filter(change: Partial<BookFilters>) {
    const next = { ...filters, ...change };
    setFilters(next);
    onFiltersChange?.(next);
  }
  const filterCount = [status, category, age, format].filter(Boolean).length;
  const formats = useMemo(() => loadPage ? libraryFormats : Array.from(new Set(books.flatMap((book) => book.format ? [book.format] : []))).sort(), [books, loadPage]);
  const categoryNames = useMemo(() => new Map(categories.map(({ id, name }) => [id, name])), [categories]);
  const deferred = useDeferredValue(filters);
  const applied = !loadPage && books.length > batch ? deferred : filters;
  const visible = useMemo(() => {
    if (loadPage) return noBooks;
    const { query, category, age, format, status } = applied;
    return books.filter((book) => matchesSearch(query, book.title, book.author) &&
      (!status || book.enabled === (status === 'listed')) &&
      (!category || (category === 'uncategorized' ? !book.category_id : book.category_id === category)) &&
      (!age || (age === 'unknown' ? book.age_min === null : book.age_min !== null && book.age_min <= Number(age))) &&
      (!format || book.format === format));
  }, [books, applied, loadPage]);

  return <div className='library-view'>
    <AdminTitle title='书库' actions={<a href='#upload' className='pbs-admin-button primary'><Plus size={18} aria-hidden />添加书籍</a>} />
    <Disclosure>
      <div className='library-line'>
        <label><Search aria-hidden size={19} />
          <Input type='search' aria-label='搜索书库' placeholder='书名或作者' maxLength={300} value={query}
            onChange={(event) => filter({ query: event.target.value })} />
        </label>
        <DisclosureButton><SlidersHorizontal aria-hidden size={18} />筛选{filterCount > 0 && ` ${filterCount}`}</DisclosureButton>
      </div>
      <DisclosurePanel className='pbs-admin-toolbar'>
        <Select aria-label='上架状态' value={status} onChange={(event) => filter({ status: event.target.value })}>
          <option value=''>全部状态</option><option value='listed'>已上架</option><option value='unlisted'>未上架</option>
        </Select>
        <Select aria-label='筛选分类' value={category} onChange={(event) => filter({ category: event.target.value })}>
          <option value=''>全部分类</option><option value='uncategorized'>未分类</option>
          {categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select>
        <Select aria-label='筛选适龄' value={age} onChange={(event) => filter({ age: event.target.value })}>
          <option value=''>全部适龄</option><option value='unknown'>未标注适龄</option>
          {[6, 8, 12, 16, 18].map((limit) => <option key={limit} value={limit}>适龄下限 ≤ {limit} 岁</option>)}
        </Select>
        {formats.length > 0 && <Select aria-label='筛选格式' value={format} onChange={(event) => filter({ format: event.target.value })}>
          <option value=''>全部格式</option>{formats.map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
        </Select>}
        {filterCount > 0 && <Button className='pbs-admin-button' onClick={() => filter({ ...emptyFilters, query })}>重置筛选</Button>}
      </DisclosurePanel>
    </Disclosure>
    {applied === filters ? <BookRows key={JSON.stringify([applied, !!loadPage, revision])} filters={applied} books={visible}
      loadPage={loadPage} data={{ categories: categoryNames, loadCover, more }} /> : <p role='status'>正在筛选…</p>}
    {selected && <BookActions book={selected} close={close} loadCover={loadCover}
      category={categoryNames.get(selected.category_id ?? '') ?? selected.category_name ?? '未分类'}
      onDelete={onDelete && (async (book, input) => {
        const removed = await onDelete(book, input);
        if (removed) { close(); reload((value) => value + 1); }
        return removed;
      })} />}
    <style jsx global>{`
      .library-view .pbs-admin-title .pbs-admin-button { border-radius: 24px; padding-inline:17px; }
      .library-view .pbs-admin-title h1 { font-size:clamp(28px,6vw,34px); }
      .library-view .pbs-admin-title { margin-bottom:16px; }
      .library-view .library-line input[type=search] { border-color:var(--admin-line); }
      .library-view .library-line a { gap:6px; padding-inline:8px; }
      .library-row a > span:first-child { flex:none; border-radius:4px; box-shadow:0 3px 6px #132d2920; }
      .library-row a > span:first-child > span {
        display:block; position:static; width:auto; max-height:84%; writing-mode:vertical-rl; font-size:14px; line-height:1.3;
        letter-spacing:.08em; white-space:nowrap; text-overflow:ellipsis; text-shadow:0 1px 2px #0006;
      }
      .library-row a > span:first-child {
        background-image:linear-gradient(90deg,#0002 4%,transparent 6%),linear-gradient(145deg,transparent 45%,#ffffff42);
      }
      .library-line, .library-row, .library-row a, .library-line label, .library-line a, .library-line button, .library-row button {
        display: flex; gap: 10px; align-items: center; min-width: 0;
      }
      .library-line { justify-content: space-between; margin: 12px 0; }
      .library-view .library-line a, .library-view .library-row a { text-decoration: none; font-weight: 600; }
      .library-view .library-line label { flex: 1; position: relative; }
      .library-line label svg { position: absolute; left: 14px; color: var(--admin-muted); }
      .library-view .library-line input[type=search] { padding-left: 44px; border-radius: 14px; min-height: 48px; }
      .library-view button:not(.pbs-admin-button) {
        background: transparent; color: var(--admin-green, #165947); font: inherit; border: 0;
        cursor: pointer; min-width: 44px; min-height: 44px; justify-content: center; border-radius: 12px;
      }
      .library-list { background: var(--admin-paper, #fffefa); border: 1px solid var(--admin-line); border-radius: 18px; overflow: hidden; }
      .library-list .library-line { margin: 0; padding-inline: 18px; border-top: 1px solid var(--admin-line); }
      .library-list > :is(.pbs-admin-caption, .pbs-admin-actions) { padding: 8px 16px; }
      .library-list > .pbs-admin-actions { justify-content: space-between; color: var(--admin-red); }
      .library-row { margin-inline: 22px; border-bottom: 1px solid var(--admin-line); height: 100%; }
      .library-view .library-row a { flex: 1; min-width: 0; height: 100%; gap: 20px; color: var(--admin-ink); }
      .library-row a > span:first-child { width: 82px; height: 114px; }
      .library-view :is(button, .library-row a):focus-visible { outline-offset: -2px; }
      .library-copy { display: grid; gap: 4px; min-width: 0; font-size: 17px; }
      .library-copy :is(strong,small) { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .library-copy small { font-size: 13px; font-weight: 400; }
      .library-row-state { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .library-copy .pbs-admin-status { flex: none; padding: 0 6px; font-size: 12px; font-weight: 500; }
      .library-row:hover { background: var(--admin-subtle); }
      .library-row-chevron, .library-row-more span { display: none; }
      @media ${adminMobileQuery} {
        .library-list { overflow: clip; }
        .library-list > .pbs-admin-actions { position: sticky; bottom: var(--admin-bottom); background: var(--admin-paper); }
        .library-row { margin-inline: 11px; gap: 6px; }
        .library-row a > span:first-child > span { font-size: 12px; letter-spacing: .04em; }
        .library-view .library-row a { gap: 10px; }
        .library-row a > span:first-child { width: 44px; height: 62px; }
        .library-row-chevron { display: block; margin-left: auto; flex: none; color: var(--admin-muted); }
        .library-view .library-row-more { flex: none; padding-inline: 8px; }
        .library-row-more svg { display: none; }
        .library-row-more span { display: block; font-size: 13px; font-weight: 600; }
      }
    `}</style>
  </div>;
}

type BookFields = Pick<AdminBook, 'title' | 'author' | 'age_min' | 'summary' | 'language' | 'tags'> & { category_id: string | null };
type DetailProps = {
  book: AdminBook; categories: BookCategory[]; groups: BookGroup[]; busy: boolean; mutate: AdminMutation;
  update: (id: string, fields: BookFields | { enabled: boolean }) => Promise<unknown>;
  onDelete: (input: BookDeletionInput) => Promise<boolean>;
  covers: {
    load: (id: string, signal: AbortSignal) => Promise<Blob>;
    upload: (id: string, file: File) => Promise<unknown>;
    remove: (id: string) => Promise<unknown>;
  };
  access: ReactNode;
};

function metadataValues(book: BookFields | AdminBook) {
  return { title: book.title, author: book.author, category: book.category_id ?? '', language: book.language,
    age: book.age_min?.toString() ?? '', tags: book.tags?.join('，') ?? '', summary: book.summary.replace(/\r\n?/g, '\n') };
}

async function sameCover(a: Blob, b: File) {
  if (a.size !== b.size) return false;
  const [current, selected] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const bytes = new Uint8Array(selected);
  return new Uint8Array(current).every((byte, i) => byte === bytes[i]);
}

function BookMetadata({ book, categories, busy, mutate, update, covers }: DetailProps) {
  const [cover, setCover] = useState<File | 'remove'>();
  const [image, setImage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const [reload, setReload] = useState(0);
  const load = covers.load;
  useEffect(() => {
    setImage('');
    if (cover === 'remove' || (!book.has_cover && !cover)) return;
    const controller = new AbortController();
    let url = '';
    void (async () => {
      try {
        const blob = cover ?? await load(book.id, controller.signal);
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setImage(url);
      } catch {
        if (!controller.signal.aborted) setError('暂时无法预览封面。');
      }
    })();
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [book.id, book.has_cover, cover, load, reload]);

  const [baseline, setBaseline] = useState(() => metadataValues(book));
  const [dirty, setDirty] = useState(false);
  const [reset, setReset] = useState(0);
  const [checkRequired, setCheckRequired] = useState(false);
  const [status, setStatus] = useState('');
  const draft = useAdminDraft(dirty || !!cover, '#books', dirty
    ? `将放弃《${baseline.title}》未保存的资料${cover ? '和封面修改' : ''}。已保存的内容不会撤销。`
    : `只放弃《${baseline.title}》的封面草稿。已保存的资料和已送达的封面操作不会撤销。`, saving);
  const feedback = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (error && !saving) {
      feedback.current?.focus({ preventScroll: true });
      feedback.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [error, saving]);
  function stageCover(next?: File | 'remove') {
    setCover(next); setCheckRequired(false); setStatus(''); setError('');
  }
  async function checkCover() {
    if (!cover || pending.current || busy) return;
    pending.current = true;
    setSaving(true);
    try {
      let matches = false;
      // The check is read-only. Refresh the admin book snapshot too, including has_cover.
      const read = await mutate(async () => {
        let current: Blob | undefined;
        try { current = await load(book.id, new AbortController().signal); }
        catch (failure) { if (!(failure instanceof ApiError && failure.status === 404)) throw failure; }
        matches = cover === 'remove' ? !current : !!current && await sameCover(current, cover);
      }, '');
      if (!read) { setError('无法核对封面，未重复提交。请重新核对。'); return; }
      setCheckRequired(false);
      if (matches) {
        stageCover(); setReload(n => n + 1);
        setStatus(cover === 'remove' ? '核对时未读取到封面，请以刷新后的书库为准。' : '已核对，当前封面与所选图片一致。');
      } else setError('当前封面与草稿不同。请确认后再保存，或放弃封面草稿。');
    } finally { pending.current = false; setSaving(false); }
  }
  return <form className='pbs-admin-stack' aria-label='编辑书籍资料' aria-busy={saving} onChange={(event) => {
    const values = new FormData(event.currentTarget);
    setDirty(Object.entries(baseline).some(([name, value]) => values.get(name) !== value));
    setStatus('');
  }} onSubmit={async (event) => {
    event.preventDefault();
    if (busy || pending.current || checkRequired || (!dirty && !cover)) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    if (!text('title')) { setError('请输入书名。'); return; }
    pending.current = true;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      if (dirty) {
        const input = {
          title: text('title'), author: text('author'), age_min: text('age') === '' ? null : Number(text('age')),
          category_id: text('category') || null, language: text('language'), summary: text('summary'),
          tags: [...new Set(text('tags').split(/[,，\n]/u).map((tag) => tag.trim()).filter(Boolean))],
        };
        if (!await mutate(() => update(book.id, input), '书籍资料已保存。')) {
          setError('资料未确认保存，修改已保留。请先核对书库再重试。'); return;
        }
        const saved = metadataValues(input);
        for (const [name, value] of Object.entries(saved)) {
          const field = event.target instanceof HTMLFormElement ? event.target.elements.namedItem(name) : null;
          if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) field.value = value;
        }
        setBaseline(saved); setDirty(false);
      }
      if (cover) {
        const saved = await mutate(() => cover === 'remove' ? covers.remove(book.id) : covers.upload(book.id, cover), '封面已保存。');
        if (!saved) {
          setCheckRequired(true);
          setError(`${dirty ? '资料已保存，' : ''}封面未确认保存，请先核对。`); return;
        }
        stageCover(); setReload(n => n + 1);
      }
      setStatus(cover && dirty ? '资料和封面已保存。' : cover ? '封面修改已完成。' : '资料保存成功。');
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }}>
    <fieldset disabled={busy || saving} className='pbs-admin-stack'>
      <div key={reset} className='pbs-admin-panel pbs-admin-stack'>
        <label className='pbs-admin-field'>书名<Input name='title' required maxLength={300} defaultValue={baseline.title} /></label>
        <label className='pbs-admin-field'>作者<Input name='author' maxLength={300} defaultValue={baseline.author} /></label>
        <label className='pbs-admin-field'>分类<Select name='category' aria-label='分类' defaultValue={baseline.category}>
          <option value=''>未分类</option>
          {categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select></label>
        <LibraryOptions title='封面与其他资料'>
          <div className='pbs-admin-actions'>
            {image && <figure className='pbs-admin-cover'><img src={image} alt={cover ? '待上传封面' : '当前封面'} /></figure>}
            <label className='pbs-admin-field'>选择封面图片
              <Input type='file' disabled={checkRequired} accept='image/png,image/jpeg,image/webp' onChange={(event) => {
                const next = event.target.files?.[0];
                event.target.value = '';
                if (!next) return;
                if (!['image/png', 'image/jpeg', 'image/webp'].includes(next.type) || !next.size || next.size > 2 * 1024 * 1024) {
                  setError('请选择非空的 PNG、JPEG 或 WebP 图片，大小不超过 2 MiB。');
                  return;
                }
                stageCover(next);
              }} />
            </label>
            {book.has_cover && !cover && <Button className='pbs-admin-button danger' onClick={() => stageCover('remove')}>移除封面</Button>}
            {cover && <Button className='pbs-admin-button' onClick={() => stageCover()}>{checkRequired ? '放弃封面草稿' : '撤销封面修改'}</Button>}
          </div>
          <div className='pbs-admin-form-grid'>
            <label className='pbs-admin-field'>语言<Input name='language' maxLength={40} defaultValue={baseline.language} placeholder='例如 zh-CN' /></label>
            <label className='pbs-admin-field'>最低适龄<Input name='age' type='number' min={0} max={120} defaultValue={baseline.age} placeholder='留空表示未标注' /></label>
          </div>
          <label className='pbs-admin-field'>标签<Input name='tags' defaultValue={baseline.tags} placeholder='用逗号分隔' /></label>
          <label className='pbs-admin-field'>简介<Textarea name='summary' maxLength={5000} defaultValue={baseline.summary} /></label>
        </LibraryOptions>
      </div>
      {cover && !checkRequired && <p role='status'>{cover === 'remove' ? '保存资料时将移除当前封面。' : '保存资料时将一并上传所选封面。'}</p>}
      {status && <p role='status'>{status}</p>}
      {error && <p ref={feedback} tabIndex={-1} role='alert' className='pbs-admin-message error'>{error}</p>}
      {checkRequired && <Button type='button' className='pbs-admin-button' onClick={checkCover}>{saving ? '正在核对…' : '核对当前封面'}</Button>}
      <Button className='pbs-admin-button primary' type='submit' disabled={checkRequired || (!dirty && !cover)}>{saving && !checkRequired ? '正在保存资料…' : '保存资料'}</Button>
      {(dirty || cover) && <Button type='button' className='library-subtle' onClick={() => {
        stageCover(); setDirty(false); setReset((value) => value + 1);
      }}>放弃草稿</Button>}
    </fieldset>
    {draft.dialog}
  </form>;
}

function BookDeletion({ book, busy, onDelete, cancel }: Pick<DetailProps, 'book' | 'busy' | 'onDelete'> & { cancel: () => void }) {
  const [confirmation, setConfirmation] = useState<BookDeletionInput | undefined>(() => book.content_version && book.content_hash
    ? { title: book.title, expected_current_version: book.content_version, expected_content_hash: book.content_hash } : undefined);
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const { content_version: currentVersion, content_hash: contentHash } = book;
  const stale = !!confirmation && (confirmation.title !== book.title ||
    confirmation.expected_current_version !== currentVersion || confirmation.expected_content_hash !== contentHash);
  const matches = !!confirmation && title === confirmation.title.replace(/\r\n?/gu, '\n');
  const disabled = busy || submitting;
  return <section className='pbs-admin-stack'>
    <h2 style={{ whiteSpace: 'pre-wrap' }}>《{book.title}》</h2>
    <p style={{ color: 'var(--admin-red)' }}>将删除全部正文、原件、进度、分析和录音，移除授权和任务。此操作无法撤销，已有备份和其他书籍仍引用的文件会保留。</p>
    {!confirmation ? <p>请刷新管理数据后再删除。</p> : <form className='pbs-admin-stack' aria-busy={submitting} onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || pending.current || stale || !matches) return;
        pending.current = true;
        setSubmitting(true);
        setFailed(false);
        try {
          if (await onDelete(confirmation)) { setConfirmation(undefined); setTitle(''); }
          else setFailed(true);
        } catch { setFailed(true); }
        finally { pending.current = false; setSubmitting(false); }
      }}>
        <fieldset className='pbs-admin-stack' disabled={disabled}>
          <label className='pbs-admin-field'>输入完整书名以确认
            <Textarea style={{ minHeight: 44 }} rows={1} required spellCheck={false} autoComplete='off' value={title}
              aria-label='输入完整书名以确认' onChange={(event) => setTitle(event.target.value)} />
          </label>
          {stale ? <p role='alert' className='pbs-admin-message error'>书名或正文已更新。请取消后重新确认。</p>
            : failed && <p role='alert' className='pbs-admin-message error'>删除未完成。请确认书籍状态后重试。</p>}
          <Button type='submit' className='library-remove' disabled={stale || !matches}>{submitting ? '正在删除…' : '确认永久删除'}</Button>
        </fieldset>
      </form>}
    <Button type='button' className='library-subtle' disabled={disabled} onClick={cancel}>取消</Button>
  </section>;
}

export function BookDetail(props: DetailProps) {
  const { book, groups, access, busy, update, mutate, onDelete } = props;
  const info = bookHref(book.id, 'info');
  const path = typeof window !== 'undefined' ? window.location.hash : '';
  const action = path.startsWith(`${info}/`) ? path.slice(info.length + 1) : '';
  const memberships = groups.filter((group) => group.book_ids.includes(book.id));
  if (action === 'delete') return <LibraryPage title='永久删除'>
    <div className='pbs-admin-panel'><BookDeletion key={book.id} book={book} busy={busy} onDelete={onDelete}
      cancel={() => { window.location.hash = 'books'; }} /></div>
  </LibraryPage>;
  if (action === 'access') return <LibraryPage title='读者权限'>
    <div className='library-selection'><strong>{book.title}</strong><span>{book.enabled ? '已上架' : '已下架'} · {book.age_min == null ? '适龄未标注' : `最低适龄 ${book.age_min} 岁`}</span></div>
    {access}
    <section className='pbs-admin-panel pbs-admin-stack'>
      <header><h2>分组授权</h2><a href='#collections' className='library-subtle'>分类与分组</a></header>
      {!memberships.length && <p className='pbs-admin-caption'>尚未加入分组</p>}
      {memberships.map((group) => <LibraryAction key={group.id} icon={Users} title={group.name}
        href={`#collections/groups/${encodeURIComponent(group.id)}`} hint={`组内 ${group.book_ids.length} 本书`} />)}
      <small>分组只授予组内已上架书籍的访问权限，适龄限制仍然生效。</small>
    </section>
  </LibraryPage>;
  if (action === 'listing') return <LibraryPage title='上架状态'>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'><h2>《{book.title}》</h2><BookStatus enabled={book.enabled} /></div>
      {book.enabled ? <ConfirmAction label='下架书籍' confirm='确认下架' disabled={busy}
        onConfirm={() => mutate(() => update(book.id, { enabled: false }), '书籍已下架。')}>
        下架《{book.title}》后，成员将暂时无法阅读或继续发起朗读。授权记录和阅读进度会保留。
      </ConfirmAction> : <ConfirmAction label='上架书籍' confirm='确认上架' disabled={busy}
        onConfirm={() => mutate(() => update(book.id, { enabled: true }), '书籍已上架。')}>
        上架《{book.title}》后，符合访问范围和年龄限制的成员可以阅读。
      </ConfirmAction>}
    </section>
    <a className='library-subtle' href={`${info}/access`}>读者权限</a>
  </LibraryPage>;
  return <LibraryPage title='编辑资料'>
    <BookMetadata key={book.id} {...props} />
    {!action && <div className='pbs-admin-actions'>
      <a href={`${info}/access`}>读者权限</a><a href={`${bookHref(book.id, 'cast')}/info`}>人物与配音</a>
    </div>}
  </LibraryPage>;
}

type Chapter = { title: string; text: string };
type ManualInput = Pick<BookFields, 'title' | 'author' | 'age_min'> & { chapters: Chapter[]; enabled?: boolean };

function splitChapters(text: string, title: string, split: boolean): Chapter[] {
  if (!split || title) return [{ title, text }];
  const heading = /^第\s*[零〇一二三四五六七八九十百千万\d]+\s*[章节回卷]/u;
  return text.split(/\r?\n(?=第\s*[零〇一二三四五六七八九十百千万\d]+\s*[章节回卷])/u).map((part) => {
    const line = part.indexOf('\n');
    return line >= 0 && heading.test(part) ? { title: part.slice(0, line).trim(), text: part.slice(line + 1).trim() }
      : { title: '', text: part.trim() };
  });
}

export function ManualBook({ busy, create }: { busy: boolean; create: (input: ManualInput) => void }) {
  return <LibraryPage title='手动录入' back={<a href='#upload'>返回添加书籍</a>}>
    <ManualChapters busy={busy} create={create} />
  </LibraryPage>;
}

export function ManualChapters({ busy, create, replace }: { busy: boolean } & (
  { create: (input: ManualInput) => void; replace?: never } | { create?: never; replace: (chapters: Chapter[]) => void }
)) {
  const [keys, setKeys] = useState([1]);
  const [preview, setPreview] = useState<Chapter[]>();
  const [split, setSplit] = useState(true);
  const [chapter, setChapter] = useState(0);
  const [start, setStart] = useState(0);
  const [titles, setTitles] = useState<Record<number, string>>({});
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const reader = useRef<FileReader | null>(null);
  useEffect(() => () => reader.current?.abort(), []);

  function readChapter(input: HTMLInputElement, key: number) {
    const file = input.files?.[0];
    const field = input.form?.elements.namedItem(`text-${key}`);
    input.value = '';
    if (!file || !(field instanceof HTMLTextAreaElement) || busy || reader.current) return;
    if (field.value.trim()) { setError('本章已有正文。请先清空或添加新章节。'); return; }
    if (!/\.txt$/iu.test(file.name) || !file.size || file.size > 64 * 1024) {
      setError('请选择非空的 UTF-8 TXT 文件，大小不超过 64 KiB。');
      return;
    }
    const task = new FileReader();
    reader.current = task;
    setError('');
    setReading(true);
    task.onload = () => {
      try { field.value = new TextDecoder('utf-8', { fatal: true }).decode(task.result as ArrayBuffer); }
      catch { setError('无法读取文本，请使用 UTF-8 编码的 TXT 文件。'); }
    };
    task.onerror = () => setError('无法读取文件，请重新选择。');
    task.onloadend = () => { reader.current = null; setReading(false); };
    task.readAsArrayBuffer(file);
  }

  const heading = (item: Chapter, index: number) => titles[index]?.trim() || item.title || `第 ${index >= start ? index - start + 1 : index + 1} 章`;
  function showPreview(enabled: boolean) {
    const fields = new FormData(form.current!);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const parts = keys.flatMap((key) => splitChapters(text(`text-${key}`), text(`chapter-${key}`), enabled));
    if (parts.some((item) => !item.text)) { setError('请填写每章正文。'); return; }
    if (parts.length > 500 || parts.some((item) => item.title.length > 300)) {
      setError('手动录入最多 500 章，章节标题最多 300 字。'); return;
    }
    setError(''); setStart(0); setChapter(0); setTitles({}); setSplit(enabled); setPreview(parts);
  }
  return <form ref={form} className='pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    if (busy || reading) return;
    if (!preview) { showPreview(split); return; }
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const chapters = preview.slice(start).map((item, index) => ({ title: heading(item, index + start), text: item.text }));
    const input = { title: text('title'), author: text('author'), age_min: text('age') ? Number(text('age')) : null, chapters,
      ...(!fields.has('enabled') && { enabled: false }) };
    if (create && !input.title) { setError('请输入书名。'); return; }
    if (new TextEncoder().encode(JSON.stringify(create ? input : { chapters })).length > 64 * 1024) {
      setError('手动录入的请求上限为 64 KiB。长篇正文可通过文件导入为新书。'); return;
    }
    setError('');
    if (create) create(input); else replace(chapters);
  }}>
    <fieldset className='pbs-admin-stack' hidden={!!preview} disabled={busy || reading}>
      {keys.map((key, index) => <div key={key} className='pbs-admin-panel pbs-admin-stack'>
        <header><h2>粘贴正文</h2><Button type='button' className='library-subtle' onClick={() => {
          const field = form.current?.elements.namedItem(`text-${key}`);
          if (field instanceof HTMLTextAreaElement) field.value = '';
          setError('');
        }}>清空</Button></header>
        {replace && <label className='pbs-admin-field'>读取 TXT 为一章
          <Input type='file' accept='.txt' onChange={(event) => readChapter(event.currentTarget, key)} />
          <small>UTF-8 文本。全部章节提交时合计不超过 64 KiB。</small>
        </label>}
        <label className='pbs-admin-field'>正文 · 章标题单独一行<Textarea aria-label='章节正文' name={`text-${key}`} required rows={9} maxLength={100000} placeholder='粘贴或输入正文' /></label>
        <LibraryOptions title='单章录入' open={keys.length > 1}>
          <label className='pbs-admin-field'>章节标题<Input name={`chapter-${key}`} placeholder={`第 ${index + 1} 章`} maxLength={300} /></label>
          <small>填写标题后，此处正文按一章录入。</small>
        </LibraryOptions>
        {keys.length > 1 && <Button className='pbs-admin-button' onClick={() => setKeys(keys.filter((id) => id !== key))}>移除此章</Button>}
      </div>)}
      <div className='pbs-admin-actions'>
        <Button type='button' className='library-subtle' disabled={keys.length >= 500} onClick={() => setKeys([...keys, keys[keys.length - 1]! + 1])}>添加章节</Button>
        <Button className='pbs-admin-button primary' type='submit'>预览章节</Button>
      </div>
    </fieldset>
    {reading && <p role='status'>正在读取文件…</p>}
    {error && <p role='alert'>{error}</p>}
    <fieldset className='pbs-admin-stack' hidden={!preview} disabled={!preview || busy}>
      {preview && <>
        <div className='library-selection'><strong>{create ? '预计入库' : '核对新正文'} · {preview.length - start} 章</strong></div>
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>章节预览</h2>
          <label className='pbs-admin-check'><Input type='checkbox' checked={split} onChange={(e) => showPreview(e.target.checked)} />按「第一章」等标题分章</label>
          <label className='pbs-admin-field'>选择章节查看<Select aria-label='选择章节查看' value={chapter} onChange={(e) => setChapter(Number(e.target.value))}>
            {preview.map((item, i) => <option key={i} value={i}>{heading(item, i)}</option>)}
          </Select></label>
          <label className='pbs-admin-field'>章节标题<Input maxLength={300} value={titles[chapter] ?? heading(preview[chapter]!, chapter)}
            onChange={(e) => setTitles({ ...titles, [chapter]: e.target.value })} /></label>
          <div key={chapter} className='library-sample'>{preview[chapter]!.text}</div>
          <LibraryOptions title='入库范围'><label className='pbs-admin-field'>从哪一章开始入库
            <Select aria-label='从哪一章开始入库' value={start} onChange={(e) => { setStart(Number(e.target.value)); setChapter(Number(e.target.value)); }}>
              {preview.map((item, i) => <option key={i} value={i}>{heading(item, i)}</option>)}
            </Select>
          </label></LibraryOptions>
        </section>
      </>}
      {create && <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>书籍资料</h2>
        <label className='pbs-admin-field'>书名<Input name='title' required maxLength={300} /></label>
        <label className='pbs-admin-field'>作者<Input name='author' maxLength={300} /></label>
        <LibraryOptions title='其他资料'><label className='pbs-admin-field'>最低适龄<Input name='age' type='number' min={0} max={120} /></label></LibraryOptions>
        <label className='pbs-admin-check'><Input name='enabled' type='checkbox' defaultChecked />入库后上架</label>
      </section>}
      <small>{create ? '上架后，符合权限的成员可以阅读。' : '将替换全书正文和目录，已有分析会清除，续读位置可能改变。'}</small>
      <Button type='submit' className='pbs-admin-button primary' disabled={busy}>{create ? '创建书籍' : '确认替换正文'}</Button>
      <Button type='button' className='library-subtle' onClick={() => { setPreview(undefined); setError(''); }}>返回修改</Button>
    </fieldset>
  </form>;
}
