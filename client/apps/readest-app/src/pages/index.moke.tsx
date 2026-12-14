import '@/utils/polyfill';
import Head from 'next/head';
import { LuChevronRight } from 'react-icons/lu';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ShelfBookCover, type ShelfCoverLoader } from '@/components/privateBookshelf/ShelfBookCover';
import { ShelfBookDetail } from '@/components/privateBookshelf/ShelfBookDetail';
import { SourceLink } from '@/components/privateBookshelf/SourceLink';
import {
  PrivateBookshelfApi,
  ApiError,
  loadHostConfig,
  saveHostConfig,
  loadSession,
  saveSession,
  clearSession,
  saveCurrentUser,
  loadCurrentUser,
  type Book,
  type Capabilities,
  type Voice,
  type PublicUser,
  type Session,
} from '@/services/privateBookshelf';
import { isPrivateReader, privateReaderUrl, privateShelfUrl } from '@/services/privateBookshelf/readerHost';

type Stage = 'loading' | 'setup' | 'login' | 'ready';

const TITLE = '私有书架 · Private Bookshelf';

function bookUrl(id: string) {
  return isPrivateReader ? privateReaderUrl(id) : `/readest/read.html?book=${encodeURIComponent(id)}`;
}

function normalizeSearch(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function bookFromHash(hash: string): string | null {
  const match = /^#book\/([^/]+)$/u.exec(hash);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); }
  catch { return null; }
}

function isCurrentShelfSession(baseUrl: string, shelfSession: Session) {
  if (loadHostConfig()?.baseUrl !== baseUrl) return false;
  const current = loadSession();
  if (!current) return false;
  return shelfSession.loginId
    ? shelfSession.loginId === current.loginId
    : shelfSession.refreshToken === current.refreshToken;
}

export default function PrivateBookshelfHome() {
  const [stage, setStage] = useState<Stage>('loading');
  const [baseUrl, setBaseUrl] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [configError, setConfigError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [username, setUsername] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [booksSession, setBooksSession] = useState<Session | null>(null);
  const [booksLoading, setBooksLoading] = useState(true);
  const [booksError, setBooksError] = useState('');
  const [booksAttempt, setBooksAttempt] = useState(0);
  const [recentId, setRecentId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [voiceStatus, setVoiceStatus] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [lang, setLang] = useState('');
  const [gender, setGender] = useState('');
  const searchField = useRef<HTMLInputElement>(null);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<AbortController | null>(null);

  const api = useMemo(() => {
    if (!baseUrl) return null;
    const getSession = () => loadHostConfig()?.baseUrl === baseUrl ? loadSession() : null;
    return new PrivateBookshelfApi({
      host: { baseUrl },
      session: getSession,
      onSessionRefreshed: (session) => {
        if (!getSession()) return;
        saveSession(session);
        setBooksSession(session);
      },
    });
  }, [baseUrl]);

  useEffect(() => {
    const host = loadHostConfig();
    if (!host) {
      setStage('setup');
      return;
    }
    setBaseUrl(host.baseUrl);
    setBaseUrlInput(host.baseUrl);
    const session = loadSession();
    setBooksSession(session);
    if (session) setUser(loadCurrentUser());
    setStage(session ? 'ready' : 'login');
  }, []);

  useEffect(() => {
    const syncDetail = () => setDetailId(bookFromHash(window.location.hash));
    syncDetail();
    window.addEventListener('hashchange', syncDetail);
    return () => window.removeEventListener('hashchange', syncDetail);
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
    const attemptedSession = loadSession();
    api.books().then((result) => {
      const session = loadSession();
      if (!active || !session || loadHostConfig()?.baseUrl !== baseUrl ||
          (attemptedSession?.loginId && session.loginId !== attemptedSession.loginId)) return;
      setBooks(result);
      setCategoryFilter((current) => current && result.some((book) => book.category_id === current && book.category_name) ? current : '');

    }).catch((error) => {
      if (!active) return;
      if (error instanceof ApiError && error.status === 401) {
        const currentSession = loadSession();
        if (currentSession && currentSession.refreshToken !== attemptedSession?.refreshToken) {
          setBooksAttempt((attempt) => attempt + 1);
          return;
        }
        clearSession();
        setUser(null);
        setBooks([]);
        setBooksSession(null);
        setLoginError('登录已过期，请重新登录。');
        setStage('login');
        return;
      }
      setBooksError('无法读取书目，请稍后重试。');
    }).finally(() => {
      if (active) setBooksLoading(false);
    });
    return () => { active = false; };
  }, [api, baseUrl, stage, booksAttempt]);

  const loadCover = useMemo<ShelfCoverLoader | undefined>(() => {
    if (!api || !booksSession) return undefined;
    return async (id, signal) => {
      if (!isCurrentShelfSession(baseUrl, booksSession)) return null;
      const blob = await api.bookCover(id, signal);
      return isCurrentShelfSession(baseUrl, booksSession) ? blob : null;
    };
  }, [api, baseUrl, booksSession]);

  useEffect(() => {
    if (!booksSession) return;
    const syncSession = () => {
      if (isCurrentShelfSession(baseUrl, booksSession)) return;
      const nextHost = loadHostConfig()?.baseUrl ?? '';
      const session = loadSession();
      setBooks([]);
      setBooksError('');
      setCategoryFilter('');
      setSearch('');
      setUser(session ? loadCurrentUser() : null);
      setBooksSession(session);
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
    syncSession();
    return () => window.removeEventListener('storage', syncSession);
  }, [baseUrl, booksSession]);

  useEffect(() => {
    if (!api || stage !== 'ready' || !settingsOpen) return;
    let active = true;
    setVoices([]);
    setVoiceStatus('正在读取音色…');
    api.voices({ lang: lang || undefined, gender: gender || undefined }).then((result) => {
      if (!active) return;
      setVoices(result);
      setVoiceStatus(result.length ? '' : '没有符合条件的音色。');
    }).catch(() => {
      if (active) setVoiceStatus('无法读取音色目录。重新打开设置或更改筛选条件可重试。');
    });
    return () => { active = false; };
  }, [api, stage, settingsOpen, lang, gender]);

  useEffect(() => () => preview.current?.abort(), [api, stage, settingsOpen]);

  const recentKey = isPrivateReader && user ? `private-bookshelf:recent:${JSON.stringify([baseUrl, user.id])}` : '';
  useEffect(() => {
    try {
      setRecentId(recentKey ? localStorage.getItem(recentKey) : null);
    } catch {
      setRecentId(null);
    }
  }, [recentKey]);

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
      setUser(null);
      setBooks([]);
      setBooksSession(null);
      setPassphrase('');
      setLoginError('');
      setCapabilities(null);
      setBaseUrl(host.baseUrl);
      setStage('login');
      settingsDialog.current?.close();
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : '后台地址无效。');
    }
  };

  const onLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!api || loggingIn) return;
    setLoginError('');
    setLoggingIn(true);
    try {
      const result = await api.login(username, passphrase);
      saveSession(result.session);
      saveCurrentUser(result.user);
      setBooksSession(result.session);
      setUser(result.user);
      setPassphrase('');
      setCategoryFilter('');
      setSearch('');
      setBooksLoading(true);
      setBooksError('');
      setStage('ready');
    } catch {
      setLoginError('登录失败，请检查账号与后台地址。');
    } finally {
      setLoggingIn(false);
    }
  };

  const onLogout = () => {
    clearSession();
    setUser(null);
    setBooks([]);
    setBooksSession(null);
    setVoices([]);
    setStage('login');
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

  const onPreview = async (voice: Voice) => {
    if (!api) return;
    preview.current?.abort();
    const controller = new AbortController();
    preview.current = controller;
    const { signal } = controller;
    setPreviewError('');
    try {
      const { audio, contentType } = await api.speak({
        text: '这是私有书架的语音试听。', voiceId: voice.id, signal,
      });
      if (signal.aborted) return;
      const url = URL.createObjectURL(new Blob([audio], { type: contentType }));
      const player = new Audio(url);
      const cleanup = () => {
        signal.removeEventListener('abort', stop);
        URL.revokeObjectURL(url);
      };
      const stop = () => { player.pause(); cleanup(); };
      signal.addEventListener('abort', stop, { once: true });
      player.onended = cleanup;
      player.onerror = () => {
        cleanup();
        if (!signal.aborted) setPreviewError('试听失败，请稍后重试。');
      };
      try {
        await player.play();
      } catch (error) {
        cleanup();
        throw error;
      }
    } catch {
      if (!signal.aborted) setPreviewError('试听失败，请稍后重试。');
    }
  };

  const openSettings = () => {
    setBaseUrlInput(baseUrl);
    setConfigError('');
    setPreviewError('');
    settingsDialog.current?.showModal();
    setSettingsOpen(true);
  };

  const categories = useMemo(() => {
    const names = new Map<string, string>();
    for (const book of books) {
      if (book.category_id && book.category_name) names.set(book.category_id, book.category_name);
    }
    return Array.from(names).sort(([, a], [, b]) => a.localeCompare(b, 'zh-CN'));
  }, [books]);
  const terms = normalizeSearch(search).split(/\s+/u).filter(Boolean);
  const visibleBooks = books.filter((book) => {
    if (categoryFilter && book.category_id !== categoryFilter) return false;
    if (!terms.length) return true;
    const title = normalizeSearch(book.title);
    const author = normalizeSearch(book.author);
    return terms.every((term) => title.includes(term) || author.includes(term));
  });
  const filtered = terms.length > 0 || !!categoryFilter;
  const recent = visibleBooks.find((book) => book.id === recentId);
  const reloadBooks = useCallback(() => setBooksAttempt((attempt) => attempt + 1), []);
  const hostForm = (
    <form className='fields' onSubmit={onSaveBaseUrl}>
      <label>
        后台地址
        <input value={baseUrlInput} placeholder='http://127.0.0.1:8787'
          required onChange={(event) => setBaseUrlInput(event.target.value)} />
      </label>
      <button className='primary' type='submit'>保存</button>
      {configError && <p className='error' role='alert'>{configError}</p>}
    </form>
  );
  const bookLink = (book: Book) => {
    const metadata = [book.author, book.category_name, book.age_min !== null && `${book.age_min}+`]
      .filter(Boolean).join(' · ');
    const metadataId = metadata ? `book-meta-${encodeURIComponent(book.id)}` : undefined;
    return <div className='book-card'>
      <a className='book-link' aria-label={book.title} aria-describedby={metadataId}
        href={bookUrl(book.id)} onClick={() => rememberBook(book.id)}>
        <ShelfBookCover bookId={book.id} loadCover={book.has_cover ? loadCover : undefined} />
        <span className='book-label'>
          <strong>{book.title}</strong>
          {metadata && <span className='muted' id={metadataId}>{metadata}</span>}
        </span>
      </a>
      <a className='book-details' aria-label={`查看《${book.title}》详情`} href={`#book/${encodeURIComponent(book.id)}`}>
        详情 <LuChevronRight size={14} aria-hidden='true' />
      </a>
    </div>;
  };

  return (
    <>
      <Head>
        <title>{TITLE}</title>
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <meta name='description' content='在自己的服务器上阅读和听书。' />
        <meta name='theme-color' content='#f2f1ea' />
        <meta name='apple-mobile-web-app-title' content='私有书架' />
        <link rel='manifest' href={`${privateShelfUrl}private-bookshelf.webmanifest`} />
        <link rel='icon' href={`${privateShelfUrl}favicon.ico`} />
        <link rel='apple-touch-icon' sizes='256x256' href={`${privateShelfUrl}apple-touch-icon.png`} />
      </Head>
      <main className='page'>
        <div className='shell'>
          <header>
            <h1>私有书架</h1>
            {baseUrl && (
              <nav aria-label='书架入口'>
                {stage === 'ready' && user?.role === 'admin' && (
                  <a className='secondary' href='/readest/admin.html'>后台管理（书籍 / 用户）</a>
                )}
                <button className='secondary' type='button' disabled={loggingIn} aria-haspopup='dialog' onClick={openSettings}>设置</button>
                {stage === 'ready' && (
                  <button className='secondary' type='button' onClick={onLogout}>退出登录</button>
                )}
              </nav>
            )}
          </header>

          {stage === 'loading' && <p role='status'>正在打开书架…</p>}
          {stage === 'setup' && (
            <section className='surface auth'>
              <h2>连接书架</h2>
              <p className='muted'>请输入服务器的 HTTP 或 HTTPS 根地址。</p>
              {hostForm}
            </section>
          )}
          {stage === 'login' && (
            <section className='surface auth'>
              <h2>登录</h2>
              <form className='login' onSubmit={onLogin}>
                <label>用户名<input autoComplete='username' required value={username}
                  onChange={(event) => setUsername(event.target.value)} /></label>
                <label>密码<input autoComplete='current-password' type='password' required value={passphrase}
                  onChange={(event) => setPassphrase(event.target.value)} /></label>
                <button className='primary' type='submit' disabled={loggingIn}>{loggingIn ? '登录中…' : '登录'}</button>
                {loginError && <p className='error' role='alert'>{loginError}</p>}
              </form>
            </section>
          )}
          {stage === 'ready' && detailId && api && booksSession && (
            <ShelfBookDetail key={JSON.stringify([baseUrl, booksSession.loginId ?? user?.id, detailId])}
              bookId={detailId} api={api} loadCover={loadCover} readerHref={bookUrl(detailId)} resumeAvailable={isPrivateReader}
              onOpen={() => rememberBook(detailId)} onSessionExpired={reloadBooks} />
          )}
          {stage === 'ready' && !detailId && (
            <section id='books' aria-labelledby='books-heading'>
              <h2 id='books-heading'>可读书籍</h2>
              {books.length > 0 && <div className='filters' role='search' aria-label='查找书籍'>
                <label className='book-search'>搜索书籍
                  <input ref={searchField} type='search' placeholder='输入书名或作者' value={search}
                    onChange={(event) => setSearch(event.target.value)} />
                </label>
                {search && <button className='secondary' type='button' onClick={() => {
                  setSearch('');
                  searchField.current?.focus();
                }}>清除搜索</button>}
                {categories.length > 0 && <label>分类
                  <select aria-label='分类' value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
                    <option value=''>全部书籍</option>
                    {categories.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </label>}
              </div>}
              {!booksLoading && !booksError && filtered && <p className='muted filter-status' role='status'>
                {visibleBooks.length ? `找到 ${visibleBooks.length} 本书` : '没有符合条件的书籍。'}
              </p>}
              {recent && (
                <section className='recent' aria-labelledby='continue-heading'>
                  <h3 id='continue-heading'>继续阅读</h3>
                  {bookLink(recent)}
                </section>
              )}
              {booksLoading && <p className='muted' role='status'>正在读取书目…</p>}
              {booksError && (
                <div className='row'>
                  <p className='error' role='alert'>{booksError}</p>
                  <button className='secondary' type='button'
                    onClick={reloadBooks}>重试</button>
                </div>
              )}
              {visibleBooks.length > (recent ? 1 : 0) && (
                <ul className='books'>
                  {visibleBooks.filter((book) => book.id !== recent?.id).map((book) => (
                    <li className='surface' key={book.id}>{bookLink(book)}</li>
                  ))}
                </ul>
              )}
              {!booksLoading && !booksError && books.length === 0 && <p className='muted'>暂无可读书籍。</p>}
            </section>
          )}
          {stage !== 'loading' && stage !== 'setup' && (
            <footer><SourceLink url={capabilities?.source_url ?? null} /></footer>
          )}
        </div>

        {baseUrl && <dialog ref={settingsDialog} aria-labelledby='settings-heading' onClose={() => setSettingsOpen(false)}>
          <div className='dialog-head'>
            <h2 id='settings-heading'>设置</h2>
            <button className='secondary' type='button' onClick={() => settingsDialog.current?.close()}>关闭</button>
          </div>
          <section className='settings-section' aria-labelledby='connection-heading'>
            <h3 id='connection-heading'>连接与诊断</h3>
            {hostForm}
            {stage === 'ready' && <p className='muted'>保存不同的后台地址后需要重新登录。</p>}
            {connectionError && <p className='error' role='status'>{connectionError}</p>}
            {capabilities && (
              <p className='muted' role='status'>已连接 {capabilities.name} · API {capabilities.api_version} · TTS {capabilities.capabilities.tts_provider}</p>
            )}
          </section>
          {stage === 'ready' && (
            <>
              <section className='settings-section' aria-labelledby='voices-heading'>
                <h3 id='voices-heading'>音色试听</h3>
                <div className='fields'>
                  <label>语言<select value={lang} onChange={(event) => setLang(event.target.value)}>
                    <option value=''>全部语言</option>
                    <option value='zh'>中文</option>
                    <option value='en'>English</option>
                  </select></label>
                  <label>性别<select value={gender} onChange={(event) => setGender(event.target.value)}>
                    <option value=''>全部性别</option>
                    <option value='female'>女声</option>
                    <option value='male'>男声</option>
                    <option value='neutral'>中性</option>
                  </select></label>
                </div>
                {voiceStatus && <p className='muted' role='status'>{voiceStatus}</p>}
                {previewError && <p className='error' role='alert'>{previewError}</p>}
                {voices.length > 0 && (
                  <ul className='voices'>
                    {voices.map((voice) => (
                      <li className='row' key={voice.id}>
                        <span>{voice.label} · {voice.kind === 'group' ? '音色组' : voice.provider} · {voice.gender}</span>
                        <button className='secondary' type='button' aria-label={`试听 ${voice.label}`}
                          onClick={() => void onPreview(voice)}>试听</button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {user && <p className='muted settings-section'>登录账号 {user.display_name}（{user.policy}）</p>}
            </>
          )}
        </dialog>}
      </main>
      <style jsx global>{`
        body { margin: 0; background: #f2f1ea; }
      `}</style>
      <style jsx>{`
        .page {
          --ink: #202c26;
          --muted: #59675e;
          --accent: #254f3e;
          --line: #dce1d6;
          --wash: #e8efe6;
          --paper: #fffefa;
          box-sizing: border-box;
          min-height: 100vh;
          padding: clamp(16px, 4vw, 48px);
          color: var(--ink);
          font: 1rem/1.5 system-ui, sans-serif;
          color-scheme: light;
          overflow-wrap: anywhere;
        }
        .shell { max-width: 68rem; margin: 0 auto; }
        header, .dialog-head, .row, nav { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
        header, .dialog-head, .voices .row { justify-content: space-between; }
        header { padding-bottom: 16px; margin-bottom: clamp(20px, 4vw, 36px); border-bottom: 1px solid var(--line); }
        h1, h2, h3, p { margin: 0; }
        h1 { font-size: clamp(1.65rem, 4.5vw, 2.25rem); letter-spacing: -.02em; }
        h2 { font-size: 1.25rem; margin-bottom: 12px; }
        h3 { font-size: 1rem; margin-bottom: 12px; }
        .dialog-head h2 { margin: 0; }
        .surface, .recent, dialog { border: 1px solid var(--line); border-radius: 14px; background: var(--paper); }
        .auth { max-width: 32rem; padding: clamp(16px, 4vw, 28px); }
        .filters { display: flex; align-items: end; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
        .filters label { flex: 0 1 12rem; }
        .filters .book-search { flex: 1 1 14rem; }
        .filter-status { margin-bottom: 12px; }
        /* bookLink() returns its own markup outside this styled-jsx scope. */
        .page :global(.book-card) {
          display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
          height: 100%; border-radius: inherit; background: var(--paper);
        }
        .page :global(.book-details) {
          display: inline-flex; align-items: center; gap: 3px; min-height: 44px;
          box-sizing: border-box; margin-inline-end: 10px; padding: 8px; border-radius: 8px;
          white-space: nowrap; color: var(--accent); text-decoration: none; font-size: .875rem;
        }
        .page :global(.book-details:hover) { background: var(--wash); }
        .recent { padding: 12px; margin-bottom: 20px; background: var(--wash); }
        .recent h3 { color: var(--accent); margin: 0 4px 8px; }
        .books, .voices { list-style: none; margin: 0; padding: 0; }
        .books { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 16.25rem), 1fr)); gap: 12px; }
        .page :global(.book-link) {
          box-sizing: border-box; display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center;
          min-width: 0; height: 100%; gap: 12px; padding: 12px 8px 12px 12px;
          border-radius: 12px; color: var(--ink); text-decoration: none;
        }
        .page :global(.book-label) { min-width: 0; display: grid; gap: 4px; line-height: 1.35; }
        .page :global(.book-label strong) { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
        .recent :global(.book-card) { border-radius: 10px; }
        .page :global(.book-link:hover strong) { color: var(--accent); text-decoration: underline; text-underline-offset: .2em; }
        .page .secondary:hover { background: var(--wash); }
        .page :global(.fields) { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
        .auth :global(.fields), .login { margin-top: 16px; }
        .login { display: grid; gap: 12px; }
        .login button { justify-self: start; }
        .page :global(label) { display: grid; min-width: 0; gap: 4px; font-size: .875rem; }
        .page :global(.fields label) { flex: 1 1 10rem; }
        .page :global(input), .page :global(button), select, .secondary { box-sizing: border-box; min-height: 44px; border: 1px solid #c7d1c6; border-radius: 9px; padding: 8px 12px; font: inherit; }
        .page :global(input), select { width: 100%; background: var(--paper); color: var(--ink); font-size: 1rem; }
        .page :global(button) { cursor: pointer; }
        .page :global(button:disabled) { cursor: default; opacity: .6; }
        .page :global(a:focus-visible), .page :global(button:focus-visible), .page :global(input:focus-visible), select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
        .page :global(.primary) { background: var(--accent); color: #fff; border-color: var(--accent); }
        .page :global(.primary:hover:not(:disabled)) { background: #1d4032; }
        .page .secondary { display: inline-flex; align-items: center; background: var(--paper); color: var(--accent); text-decoration: none; font-size: .875rem; }
        .page :global(.muted) { color: var(--muted); font-size: .875rem; }
        .page :global(.error) { margin: 0; color: #a5222a; font-size: .875rem; }
        .page :global(.fields .error) { flex-basis: 100%; }
        dialog { box-sizing: border-box; width: min(36rem, calc(100% - 24px)); max-height: calc(100% - 24px); padding: clamp(16px, 4vw, 24px); color: var(--ink); }
        dialog::backdrop { background: #202c2666; }
        .settings-section { border-top: 1px solid var(--line); margin-top: 16px; padding-top: 16px; }
        .settings-section p { margin-top: 10px; }
        .voices li { padding: 8px 0; border-bottom: 1px solid var(--line); }
        footer { --pbs-source-link: var(--muted); margin-top: 28px; font-size: .8125rem; }
        footer :global(a) { text-underline-offset: .2em; }
      `}</style>
    </>
  );
}
