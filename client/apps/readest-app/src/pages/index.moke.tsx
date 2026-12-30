import '@/utils/polyfill';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { Button, Input, Select } from '@headlessui/react';
import { BookOpen, ChevronLeft, CircleUserRound, Headphones, Library, List, ListFilter, Palette, Play, Search, Settings, Type, Users, X } from 'lucide-react';
import { DockBar } from '@/components/privateBookshelf/DockBar';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ShelfBookCover, scopeShelfCover, type ShelfCoverLoader } from '@/components/privateBookshelf/ShelfBookCover';
import { ReaderCharacters } from '@/components/privateBookshelf/ReaderCharacters';
import { focusVisibleControl, useReaderLayer } from '@/components/privateBookshelf/readerLayers';
import { ShelfBookDetail } from '@/components/privateBookshelf/ShelfBookDetail';
import { ShelfFeatured } from '@/components/privateBookshelf/ShelfFeatured';
import { SourceLink } from '@/components/privateBookshelf/SourceLink';
import { ShelfAccountLinks, ShelfSettings, useSettingsNavigation } from '@/components/privateBookshelf/ShelfSettings';
import { ColorSchemeSheet } from '@/components/privateBookshelf/ColorSchemeSheet';
import { shelfSchemeVars } from '@/components/privateBookshelf/colorSchemes';
import { useThemeStore } from '@/store/themeStore';
import AccountLogin from '@/components/privateBookshelf/AccountLogin';
import { AccountTransition } from '@/components/privateBookshelf/AccountSecurity';
import { takeAuthEntry, type AuthEntry } from '@/services/privateBookshelf/authFlows';
import type { loginFromResponse } from '@/services/privateBookshelf/apiAuth';
import s from '@/components/privateBookshelf/Shelf.module.css';
import {
  PrivateBookshelfApi, ApiError, loadHostConfig, saveHostConfig, loadSession, saveSession,
  clearSession, saveCurrentUser, loadCurrentUser, type Book, type Capabilities, type PublicUser,
} from '@/services/privateBookshelf';
import { nowPlaying as getNowPlaying, useNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { privateReaderUrl, privateShelfUrl } from '@/services/privateBookshelf/readerHost';

type Stage = 'loading' | 'setup' | 'login' | 'ready';

function normalizeSearch(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function listenUrl(book: Book) {
  return privateReaderUrl(book.id) + '&tool=tts';
}

function greeting() {
  const hour = new Date().getHours();
  return hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
}

function bookFromHash(hash: string): string | null {
  const match = /^#book\/([^/]+)$/u.exec(hash);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); }
  catch { return null; }
}

function openDirectory() {
  document.querySelector<HTMLButtonElement>('#shelf-book-toc button[aria-expanded="false"]')?.click();
  document.getElementById('shelf-book-toc')?.scrollIntoView({ behavior: 'smooth' });
}

export default function PrivateBookshelfHome() {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('loading');
  const [baseUrl, setBaseUrl] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [configError, setConfigError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [loginError, setLoginError] = useState('');
  const [entry, setEntry] = useState<AuthEntry | null>(null);
  const [entryVersion, setEntryVersion] = useState(0);
  const [security, setSecurity] = useState<'setup' | 'verified' | null>(null);
  const [securityVersion, setSecurityVersion] = useState(0);
  const initialized = useRef(false);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const shelfPosition = useRef<{ visit: string; id: string; top: number; index: number } | null>(null);
  const [loginId, setLoginId] = useState<string>();
  const [booksLoading, setBooksLoading] = useState(true);
  const [booksError, setBooksError] = useState('');
  const [booksAttempt, setBooksAttempt] = useState(0);
  const [recentId, setRecentId] = useState<string | null>(null);
  const settings = useSettingsNavigation(() => {
    setSecurity(null);
    setSecurityVersion(version => version + 1);
  });
  const settingsOpen = !!settings.page;
  const [homeTab, setHomeTab] = useState<'shelf' | 'continue'>('shelf');
  const [detailTool, setDetailTool] = useState<string | null>(null);
  const [schemeOpen, setSchemeOpen] = useState(false);
  const { themeColor, themeMode, isDarkMode } = useThemeStore();
  const shelfTheme = shelfSchemeVars(themeColor, themeMode, isDarkMode);
  const searchField = useRef<HTMLInputElement>(null);
  const closeSettings = settings.close;
  const nowPlaying = useNowPlaying();


  const [loadedDetail, setLoadedDetail] = useState<Book>();
  const detailBook = loadedDetail?.id === detailId ? loadedDetail : undefined;
  useEffect(() => {
    if (detailBook) return;
    setDetailTool(null);
    setSchemeOpen(false);
  }, [detailBook, detailId, loginId]);

  const getShelfSession = useCallback(() => {
    if (!loginId || loadHostConfig()?.baseUrl !== baseUrl) return null;
    const current = loadSession();
    return current?.loginId === loginId ? current : null;
  }, [baseUrl, loginId]);

  const api = useMemo(() => baseUrl
    ? new PrivateBookshelfApi({ host: { baseUrl }, session: getShelfSession })
    : null, [baseUrl, getShelfSession]);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    const incoming = takeAuthEntry();
    const host = loadHostConfig();
    setEntry(incoming && host?.baseUrl !== location.origin ? { kind: 'blocked' } : incoming);
    if (!host) {
      setStage('setup');
      return;
    }
    setBaseUrl(host.baseUrl);
    setBaseUrlInput(host.baseUrl);
    const session = loadSession();
    setLoginId(session?.loginId);
    if (session) setUser(loadCurrentUser());
    setStage(session && !incoming ? 'ready' : 'login');
  }, []);

  useEffect(() => {
    const syncDetail = () => {
      const incoming = takeAuthEntry();
      if (incoming) {
        settings.reset();
        setEntry(loadHostConfig()?.baseUrl === location.origin ? incoming : { kind: 'blocked' });
        setEntryVersion(n => n + 1);
        setLoginError('');
        setStage(loadHostConfig() ? 'login' : 'setup');
      }
      setDetailId(bookFromHash(window.location.hash));
    };
    syncDetail();
    const pop = () => setDetailId(bookFromHash(location.hash));
    window.addEventListener('popstate', pop);
    window.addEventListener('hashchange', syncDetail);
    return () => {
      window.removeEventListener('popstate', pop);
      window.removeEventListener('hashchange', syncDetail);
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    setConnectionError('');
    api.capabilities().then((result) => {
      if (active) setCapabilities(result);
    }).catch(() => {
      if (!active) return;
      setCapabilities(null);
      setConnectionError('无法连接后台，请检查地址与服务状态。');
    });
    return () => { active = false; };
  }, [api, connectionCheck]);

  useEffect(() => {
    if (!api || stage !== 'ready') return;
    let active = true;
    setBooksLoading(true);
    setBooksError('');
    const attemptedSession = getShelfSession();
    api.books().then((result) => {
      if (!active || !getShelfSession()) return;
      const playing = getNowPlaying();
      if (playing && !result.some(book => book.id === playing.bookId)) {
        window.dispatchEvent(new Event('pbs:replace'));
      }
      setBooks(result);
      setCategoryFilter((current) => current && result.some((book) => book.category_id === current && book.category_name) ? current : '');
    }).catch((error) => {
      if (!active) return;
      if (error instanceof ApiError && error.status === 401) {
        const currentSession = getShelfSession();
        if (!currentSession) return;
        if (currentSession.refreshToken !== attemptedSession?.refreshToken) {
          setBooksAttempt((attempt) => attempt + 1);
          return;
        }
        settings.reset();
        clearSession();
        setUser(null);
        setBooks([]);
        setLoginId(undefined);
        setLoginError('登录已过期，请重新登录。');
        setStage('login');
        return;
      }
      setBooksError('无法读取书目，请稍后重试。');
    }).finally(() => {
      if (active) setBooksLoading(false);
    });
    return () => { active = false; };
  }, [api, getShelfSession, stage, booksAttempt]);

  const canPrefetchReader = stage === 'ready' && books.length > 0;
  useEffect(() => {
    if (!canPrefetchReader) return;
    // Preload the reader's public route assets while the user browses the shelf.
    void router.prefetch('/reader').catch(() => {});
  }, [canPrefetchReader, router]);

  const coverScope = JSON.stringify(books.filter(book => book.has_cover).map(book => book.id).sort());
  const loadCover = useMemo<ShelfCoverLoader | undefined>(() => {
    if (!api || !loginId) return undefined;
    // The loader identity also changes when the authorized cover set changes.
    return scopeShelfCover(async (id, signal) => {
      if (!getShelfSession()) return null;
      const blob = await api.bookCover(id, signal);
      return getShelfSession() ? blob : null;
    }, baseUrl, loginId);
  }, [api, baseUrl, getShelfSession, loginId, coverScope]);

  useEffect(() => {
    if (!baseUrl) return;
    const syncSession = () => {
      if (getShelfSession()) return;
      const nextHost = loadHostConfig()?.baseUrl ?? '';
      const session = loadSession();
      if (!session && !loginId && nextHost === baseUrl) return;
      window.dispatchEvent(new Event('pbs:replace'));
      setEntry(null);
      setSecurity(null);
      setLoadedDetail(undefined);
      shelfPosition.current = null;
      setDetailId(session ? bookFromHash(location.hash) : null);
      settings.reset();
      setBooks([]);
      setBooksError('');
      setCategoryFilter('');
      setSearch('');
      setUser(session ? loadCurrentUser() : null);
      setLoginId(session?.loginId);
      if (!session) setLoginError('登录已失效，请重新登录。');
      setBooksLoading(true);
      if (nextHost !== baseUrl) {
        setCapabilities(null);
        setBaseUrl(nextHost);
        setBaseUrlInput(nextHost);
      }
      setStage(nextHost ? session ? 'ready' : 'login' : 'setup');
      setBooksAttempt((attempt) => attempt + 1);
    };
    window.addEventListener('storage', syncSession);
    window.addEventListener('pbs:session', syncSession);
    syncSession();
    return () => {
      window.removeEventListener('storage', syncSession);
      window.removeEventListener('pbs:session', syncSession);
    };
  }, [baseUrl, getShelfSession, loginId]);

  const recentKey = user ? `private-bookshelf:recent:${JSON.stringify([baseUrl, user.id])}` : '';
  useEffect(() => {
    try {
      setRecentId(recentKey ? localStorage.getItem(recentKey) : null);
    } catch {
      setRecentId(null);
    }
  }, [recentKey]);

  const resetLogin = () => {
    closeSettings();
    setUser(null);
    setBooks([]);
    setLoginId(undefined);
    setLoginError('');
    setEntry(null);
    setSecurity(null);
    setStage('login');
  };

  const onLogout = () => {
    void api?.logout();
    resetLogin();
  };

  const onSaveBaseUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setConfigError('');
    try {
      const host = saveHostConfig(baseUrlInput);
      setBaseUrlInput(host.baseUrl);
      if (host.baseUrl === baseUrl) {
        setConnectionCheck((attempt) => attempt + 1);
        return;
      }
      clearSession();
      resetLogin();
      setCapabilities(null);
      if (document.getElementById('private-reader-policy')) {
        window.location.replace(privateShelfUrl);
        return;
      }
      setBaseUrl(host.baseUrl);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : '后台地址无效。');
    }
  };

  const onLogin = (result: ReturnType<typeof loginFromResponse>, link: boolean) => {
    if (loadHostConfig()?.baseUrl !== baseUrl || loadSession()?.loginId !== loginId) return;
    let savedId: string | undefined;
    try {
      savedId = saveSession(result.session).loginId;
      saveCurrentUser(result.user);
    } catch {
      if (savedId && loadSession()?.loginId === savedId) clearSession();
      setEntry(null);
      setLoginError('无法保存登录信息，请检查浏览器存储权限和可用空间后重新登录。');
      return;
    }
    window.dispatchEvent(new Event('pbs:session'));
    setLoginError('');
    setEntry(null);
    setLoginId(savedId);
    // Session replacement clears the previous view. Resolve a book deep link again
    // under the new login so even a returning tab must pass the current book ACL.
    setDetailId(bookFromHash(window.location.hash));
    setUser(result.user);
    setSecurity(link ? 'setup' : null);
    setStage('ready');
  };

  const rememberBook = (id: string) => {
    if (!recentKey) return;
    setRecentId(id);
    try {
      localStorage.setItem(recentKey, id);
    } catch {
      // Reading is still available when local storage cannot be written.
    }
  };

  const openSettings = () => {
    setBaseUrlInput(baseUrl);
    setConfigError('');
    setHomeTab('shelf');
    window.scrollTo(0, 0);
    settings.open();
  };
  useEffect(() => {
    if (stage !== 'ready') return;
    const openSecurity = () => {
      if (location.hash !== '#security') return;
      history.replaceState(history.state, '', location.pathname + location.search);
      setSecurity('setup');
    };
    openSecurity();
    window.addEventListener('hashchange', openSecurity);
    return () => window.removeEventListener('hashchange', openSecurity);
  }, [stage]);
  useEffect(() => {
    if (!security || stage !== 'ready') return;
    if (!settingsOpen) settings.open('methods');
    else if (settings.page !== 'methods') setSecurity(null);
  }, [security, stage, settingsOpen, settings.page]);
  const reloadBooks = useCallback(() => setBooksAttempt((attempt) => attempt + 1), []);
  const previousPlayback = useRef(nowPlaying?.bookId);
  useEffect(() => {
    if (previousPlayback.current && !nowPlaying) reloadBooks();
    previousPlayback.current = nowPlaying?.bookId;
  }, [nowPlaying, reloadBooks]);
  const removeBook = useCallback((id: string) => {
    if (!getShelfSession()) return;
    setBooks(current => current.filter(book => book.id !== id));
    setRecentId(current => current === id ? null : current);
    try {
      if (recentKey && localStorage.getItem(recentKey) === id) localStorage.removeItem(recentKey);
    } catch {
      // Storage may be unavailable in a private window.
    }
    if (getNowPlaying()?.bookId === id) window.dispatchEvent(new Event('pbs:replace'));
  }, [getShelfSession, recentKey]);
  const categories = useMemo(() => {
    const names = new Map<string, string>();
    for (const book of books) {
      if (book.category_id && book.category_name) names.set(book.category_id, book.category_name);
    }
    return Array.from(names).sort(([, a], [, b]) => a.localeCompare(b, 'zh-CN'));
  }, [books]);
  const terms = normalizeSearch(search).split(/\s+/u).filter(Boolean);
  const filtered = terms.length > 0 || !!categoryFilter;
  const playingBook = books.find((book) => book.id === nowPlaying?.bookId);
  const recentBook = useMemo(() => {
    let latest: Book | undefined;
    let newest = 0;
    for (const book of books) {
      const position = book.progress?.reading;
      if (!position) continue;
      const time = Date.parse(position.updated_at);
      if (time > newest) { latest = book; newest = time; }
    }
    return latest ?? books.find(book => book.id === recentId);
  }, [books, recentId]);
  const featured = filtered ? undefined : playingBook ?? recentBook;
  const visibleBooks = books.filter((book) => {
    if (book === featured || (categoryFilter && book.category_id !== categoryFilter)) return false;
    if (!terms.length) return true;
    const title = normalizeSearch(book.title);
    const author = normalizeSearch(book.author);
    return terms.every((term) => title.includes(term) || author.includes(term));
  });
  const ready = stage === 'ready';
  const hostForm = (
    <form className={s['form']} onSubmit={onSaveBaseUrl}>
      <label>后台地址<Input value={baseUrlInput} placeholder='http://127.0.0.1:8787' inputMode='url'
        required onChange={(event) => setBaseUrlInput(event.target.value)} /></label>
      <Button className={s['primary']} type='submit'>保存</Button>
      {configError && <p className={s['error']} role='alert'>{configError}</p>}
    </form>
  );
  const accountLinks = <ShelfAccountLinks ready={ready} admin={user?.role === 'admin'} onLogout={onLogout} />;
  const continueBook = playingBook ?? recentBook;
  const [peopleChapter, setPeopleChapter] = useState<number>();
  const peopleOpen = !!detailBook && detailTool === 'people';
  const returnPosition = useRef<{
    book: Book; top: number; tocTop: number; focus: Element | null; openToc: boolean;
  } | null>(null);
  const peopleFromCard = useRef(false);
  const showPeople = (chapterIndex?: number, fromCard = chapterIndex !== undefined) => {
    if (!detailBook || peopleOpen) return;
    const savedChapter = books.find(book => book.id === detailId)?.progress?.reading?.chapter;
    setPeopleChapter(chapterIndex ?? (nowPlaying?.bookId === detailId ? nowPlaying.chapterOrdinal ?? 1 : savedChapter ?? 1) - 1);
    peopleFromCard.current = fromCard;
    returnPosition.current = {
      book: detailBook, top: window.scrollY, tocTop: document.querySelector('#shelf-book-toc ul')?.scrollTop ?? 0,
      focus: document.querySelector(fromCard ? '#shelf-book-people button' : '[data-pbs-dock="people"]'), openToc: false,
    };
    setDetailTool('people');
  };
  const hidePeople = (openToc = false) => {
    if (returnPosition.current) returnPosition.current.openToc = openToc;
    setDetailTool(openToc ? 'toc' : null);
  };
  useReaderLayer(peopleOpen ? 'people' : '', layer => {
    if (layer) showPeople(peopleChapter, peopleFromCard.current);
    else hidePeople();
  }, ready);
  useReaderLayer(schemeOpen ? 'color' : '', layer => setSchemeOpen(!!layer && !!detailBook), ready);
  const returnToShelf = () => {
    if (shelfPosition.current && history.state?.options?.pbsDetail === shelfPosition.current.visit) {
      history.back();
    } else {
      const state = history.state;
      const path = location.pathname + location.search;
      history.replaceState({ ...state, url: path, as: path }, '', path);
      setDetailId(null);
    }
  };
  const navigateBook = (event: React.MouseEvent<HTMLElement>) => {
    if (!ready || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest('a');
    if (!link) return;
    if (detailId && link.getAttribute('href') === '#books') {
      event.preventDefault();
      returnToShelf();
      return;
    }
    const id = bookFromHash(link.hash);
    if (!id || detailId || !link.getAttribute('href')?.startsWith('#book/')) return;
    event.preventDefault();
    const visit = crypto.randomUUID();
    shelfPosition.current = { visit, id, top: link.getBoundingClientRect().top,
      index: Array.from(document.querySelectorAll('a[href^="#book/"]')).indexOf(link) };
    const state = history.state;
    const options = { ...state?.options, pbsLayers: [] };
    history.replaceState({ ...state, options: { ...options, pbsShelf: visit } }, '');
    const path = location.pathname + location.search + link.hash;
    history.pushState({ ...state, url: path, as: path, options: { ...options, pbsDetail: visit } }, '', path);
    setDetailId(id);
  };
  useEffect(() => {
    if (!ready || !detailId || settingsOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || schemeOpen || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (peopleOpen) hidePeople();
      else returnToShelf();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [ready, detailId, settingsOpen, peopleOpen, schemeOpen]);
  useLayoutEffect(() => {
    if (!ready) {
      shelfPosition.current = null;
      return;
    }
    if (detailId) {
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    const position = shelfPosition.current;
    if (!position || position.visit !== history.state?.options?.pbsShelf) return;
    const covers = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="#book/"]'));
    const cover = covers.find(el => bookFromHash(el.hash) === position.id) ?? covers[Math.min(position.index, covers.length - 1)];
    if (cover) window.scrollBy({ top: cover.getBoundingClientRect().top - position.top, behavior: 'instant' });
    focusVisibleControl(cover ?? document.getElementById('books-heading'));
  }, [ready, detailId]);
  useLayoutEffect(() => {
    if (peopleOpen) {
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    // The detail and its disclosure stay mounted. Restore once React has removed `hidden`.
    const position = returnPosition.current;
    returnPosition.current = null;
    if (!position) return undefined;
    if (position.book !== detailBook) return;
    const list = document.querySelector('#shelf-book-toc ul');
    if (list) list.scrollTop = position.tocTop;
    if (position.openToc) {
      requestAnimationFrame(openDirectory);
    } else {
      window.scrollTo({ top: position.top, behavior: 'instant' });
      if (position.focus instanceof HTMLElement) focusVisibleControl(position.focus);
    }
    return undefined;
  }, [peopleOpen, detailBook]);
  // One bottom bar, contents follow scope: home outside a book, book tools inside.
  const insideBook = detailId && !settingsOpen;
  const dockItems = insideBook && detailBook ? [
    { id: 'toc', label: '目录', icon: List, active: detailTool === 'toc',
      onClick: () => {
        if (peopleOpen) return hidePeople(true);
        setDetailTool('toc');
        requestAnimationFrame(openDirectory);
      } },
    { id: 'people', label: '人物', icon: Users, active: detailTool === 'people',
      onClick: () => showPeople() },
    { id: 'color', label: '配色', icon: Palette, active: schemeOpen,
      onClick: () => setSchemeOpen(true) },
    { id: 'font', label: '排版', icon: Type, active: detailTool === 'font',
      href: `${privateReaderUrl(detailId)}&tool=font`, onClick: () => { rememberBook(detailId); setDetailTool('font'); } },
    { id: 'tts', label: '听书', icon: Headphones, active: detailTool === 'tts',
      href: `${privateReaderUrl(detailId)}&tool=tts`, onClick: () => { rememberBook(detailId); setDetailTool('tts'); } },
  ] : insideBook ? [
    { id: 'shelf', label: '书架', icon: Library, href: '#books' },
    { id: 'settings', label: '设置', icon: Settings, onClick: () => { window.location.hash = 'books'; openSettings(); } },
  ] : [
    { id: 'shelf', label: '书架', icon: Library, active: !settingsOpen && homeTab === 'shelf',
      onClick: () => { closeSettings(); setHomeTab('shelf'); window.scrollTo(0, 0); } },
    // With progress, 继续 jumps straight back into the book. Without any,
    // it still responds: highlight switches and an empty state explains.
    { id: 'continue', label: '继续', icon: Play, active: homeTab === 'continue',
      href: continueBook ? privateReaderUrl(continueBook.id) : undefined,
      onClick: continueBook ? () => rememberBook(continueBook.id)
        : () => { closeSettings(); setHomeTab('continue'); window.scrollTo(0, 0); } },
    { id: 'settings', label: '设置', icon: Settings, active: settingsOpen, onClick: openSettings },
  ];

  return (
    <>
      <Head>
        <title>私有书架 · Private Bookshelf</title>
        <meta name='description' content='在自己的服务器上阅读和听书。' />
        <meta name='referrer' content='no-referrer' />
        <link rel='icon' href={`${privateShelfUrl}favicon.ico`} />
        <link rel='apple-touch-icon' sizes='256x256' href={`${privateShelfUrl}apple-touch-icon.png`} />
      </Head>
      <main className={s['page']} style={stage === 'loading' ? undefined : shelfTheme} onClick={navigateBook}>
        {!settingsOpen && <div className={s['shell']} id='books'>
          <div className={s['pageHead']} hidden={peopleOpen}>
            <header className={s['header']}>
              {ready && detailId
                ? <a className={s['backLink']} href='#books' aria-label='返回书架'><ChevronLeft size={20} />书架</a>
                : <h1>{ready ? '书架' : '私有书架'}</h1>}
              {baseUrl && !ready && (!entry || entry.kind === 'blocked') && <Button className={s['icon']} aria-label='设置'
                title='设置' onClick={openSettings}><CircleUserRound size={25} /></Button>}
            </header>
            {ready && !detailId && <p className={s['lede']}>{greeting()} · 共 {books.length} 本书</p>}
            {ready && !detailId && books.length > 0 && (
              <div className={s['search']} role='search' aria-label='查找书籍'>
                <Search aria-hidden='true' />
                <Input ref={searchField} type='search' aria-label='搜索书籍' placeholder='搜索书名或作者'
                  value={search} onChange={(event) => setSearch(event.target.value)} />
                {search && <Button className={s['icon']} aria-label='清除搜索' onClick={() => {
                  setSearch('');
                  searchField.current?.focus();
                }}><X size={18} /></Button>}
              </div>
            )}
          </div>

          {stage === 'loading' && <p role='status'>正在打开书架…</p>}
          {(stage === 'login' || stage === 'setup') && (
            <section className={s['auth']}>
              <BookOpen size={36} aria-hidden='true' />
              {stage === 'setup' ? <>
                <h2>连接书架</h2>
                {entry && <p className={s['error']} role='alert'>请将后台地址设为本站地址，再重新打开邀请或登录。</p>}
                <p>请输入服务器的 HTTP 或 HTTPS 根地址。</p>
                {hostForm}
              </> : <>
                {connectionError && <p className={s['error']} role='status'>{connectionError}</p>}
                {capabilities && <p>已连接 {capabilities.name}</p>}
                {api && <AccountLogin key={`${baseUrl}:${connectionCheck}:${loginError}:${entryVersion}:${entry?.kind}`} api={api} entry={entry}
                  current={loginId ? user?.username || '已登录账号' : undefined} initialError={loginError}
                  onLogin={onLogin} onReturn={mode => {
                    setEntry(null);
                    setStage(loginId ? 'ready' : 'login');
                    if (loginId) setSecurity(mode);
                  }} />}
              </>}
            </section>
          )}
          {ready && api && <AccountTransition key={`${loginId}:${securityVersion}`} api={api} onOpen={() => setSecurity('setup')} />}
          {ready && detailId && api && loginId && (
            <div hidden={peopleOpen}><ShelfBookDetail key={`${loginId}:${detailId}`} onCharacters={showPeople} onReadyChange={setLoadedDetail}
              bookId={detailId} api={api} loadCover={loadCover} readerHref={privateReaderUrl(detailId)}
              nowPlaying={nowPlaying?.bookId === detailId ? nowPlaying : null} isCurrent={getShelfSession}
              onOpen={() => rememberBook(detailId)} onSessionExpired={reloadBooks} onUnavailable={removeBook} /></div>
          )}
          {ready && api && peopleOpen && <ReaderCharacters bookId={detailBook.id} bookTitle={detailBook.title}
            client={api} chapterIndex={peopleChapter} onBack={() => hidePeople()} />}
          {ready && !detailId && (
            <section aria-labelledby='books-heading'>
              {homeTab === 'continue' && !continueBook && !booksLoading && (
                <p role='status' data-testid='continue-empty'>还没有最近阅读，选一本书开始吧。</p>
              )}
              {featured && api && <ShelfFeatured key={JSON.stringify([recentKey, featured.id])} book={featured}
                api={api} loadCover={loadCover} nowPlaying={playingBook ? nowPlaying : null} isCurrent={getShelfSession}
                onSessionExpired={reloadBooks} onUnavailable={removeBook}
                readerHref={privateReaderUrl(featured.id)} listeningHref={listenUrl(featured)} onOpen={() => rememberBook(featured.id)} />}
              <div className={s['listHeading']}>
                <h2 id='books-heading' tabIndex={-1} aria-label='可读书籍'>
                  {categories.find(([id]) => id === categoryFilter)?.[1] ?? '全部书籍'}
                </h2>
                <span className={s['listHint']}>点封面看详情 · 点书名阅读</span>
                {categories.length > 0 && <div className={s['category']}>
                  <ListFilter size={21} aria-hidden='true' />
                  <Select aria-label='分类' title='分类' value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
                    <option value=''>全部书籍</option>
                    {categories.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </Select>
                </div>}
              </div>
              {!booksLoading && !booksError && filtered && <p role='status'>
                {visibleBooks.length ? `找到 ${visibleBooks.length} 本书` : '没有符合条件的书籍。'}
              </p>}
              {booksLoading && <p role='status'>正在读取书目…</p>}
              {booksError && <div className={s['row']}>
                <p className={s['error']} role='alert'>{booksError}</p>
                <Button className={s['secondary']} onClick={reloadBooks}>重试</Button>
              </div>}
              {visibleBooks.length > 0 && (
                <ul className={s['books']} role='list'>
                  {visibleBooks.map((book) => {
                    const reading = book.progress?.reading;
                    const metadata = [book.author, book.category_name, book.age_min !== null && `${book.age_min}+`]
                      .filter(Boolean).join(' · ');
                    const metadataId = metadata ? `book-meta-${encodeURIComponent(book.id)}` : undefined;
                    return <li key={book.id}>
                      <a className={s['coverLink']} aria-label={`查看《${book.title}》详情`} href={`#book/${encodeURIComponent(book.id)}`}>
                        <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
                      </a>
                      <a className='book-link' aria-label={book.title} aria-describedby={metadataId}
                        href={privateReaderUrl(book.id)} onClick={() => rememberBook(book.id)}>
                        <span className={s['label']}>
                          <strong>{book.title}</strong>
                          {metadata && <small id={metadataId}>{metadata}</small>}
                          {reading && <small>读到 {reading.title}{reading.fraction != null && ` · ${Math.round(reading.fraction * 100)}%`}</small>}
                        </span>
                      </a>
                      <span className={s['bookActions']}>
                        <a className={s['icon']} aria-label={`听《${book.title}》`} title='听书'
                          href={listenUrl(book)} onClick={() => rememberBook(book.id)}>
                          <Headphones size={20} />
                        </a>
                      </span>
                    </li>;
                  })}
                </ul>
              )}
              {!booksLoading && !booksError && books.length === 0 && <p>暂无可读书籍。</p>}
            </section>
          )}
          {baseUrl && !settingsOpen && <footer>
            {ready && user?.role === 'admin' && <a className={s['service']} aria-label='后台管理（书籍 / 用户）' href='/readest/admin.html'>后台管理</a>}
            <div className={s['service']}><SourceLink url={capabilities?.source_url ?? null} /></div>
          </footer>}
        </div>}
        {ready && <DockBar label={detailBook && !settingsOpen ? '书内工具' : '主导航'} items={dockItems} />}
        {stage !== 'loading' && <ColorSchemeSheet open={schemeOpen} onClose={() => setSchemeOpen(false)} />}
        {baseUrl && settingsOpen && <div className={s['shell']}
          onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open], [role="dialog"]')) settings.back(); }}>
          {!ready && settings.page === 'root' && <Button className={s['icon']} aria-label='关闭' onClick={closeSettings}><ChevronLeft /></Button>}
          {settings.page && <ShelfSettings page={settings.page} navigate={settings.navigate} back={settings.back} api={ready ? api : null} user={user} capabilities={capabilities} security={security}
            connectionError={connectionError} hostForm={hostForm}
            onClose={closeSettings}>{accountLinks}</ShelfSettings>}
        </div>}
      </main>
      <style jsx global>{`body { margin: 0; }`}</style>
    </>
  );
}
