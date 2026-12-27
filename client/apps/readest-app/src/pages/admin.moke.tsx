import '@/utils/polyfill';
import Head from 'next/head';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiError, PrivateBookshelfApi, loadHostConfig, loadSession, loadCurrentUser,
  type AdminBook, type BookDeletionInput, type AdminUser, type BookCategory, type BookGroup, type ImportedBook,
} from '@/services/privateBookshelf';
import { AdminBooks, BookDetail, BookStatus, ManualBook, type BookFilters } from '@/components/privateBookshelf/AdminBooks';
import { AdminBookVersions } from '@/components/privateBookshelf/AdminBookVersions';
import { AdminAudit } from '@/components/privateBookshelf/AdminAudit';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import { AdminAiBook, AdminAiJobs, AdminImportedAiStatus } from '@/components/privateBookshelf/AdminAiJobs';
import { AdminReadingPlan } from '@/components/privateBookshelf/AdminReadingPlan';
import { AdminChapters } from '@/components/privateBookshelf/AdminChapters';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { bookHref, tasksHref } from '@/components/privateBookshelf/AdminAudioUi';
import { AdminAudioStorage } from '@/components/privateBookshelf/AdminAudioStorage';
import { AdminPlaybackQuality } from '@/components/privateBookshelf/AdminPlaybackQuality';
import type { QualityQuery, QualitySection } from '@/services/privateBookshelf/qualityTypes';
import { AdminCollections, GroupDetail } from '@/components/privateBookshelf/AdminCollections';
import { AdminCleanupProfiles } from '@/components/privateBookshelf/AdminCleanupProfiles';
import { AdminMembers, BookAccess, MemberDetail, accessSettings, memberHref } from '@/components/privateBookshelf/AdminMembers';
import { AdminEmpty, AdminTitle, type AdminMutation } from '@/components/privateBookshelf/AdminUi';
import { AdminTtsGroups, AdminTtsProviders } from '@/components/privateBookshelf/AdminTts';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import { AdminLayout, AdminService, AdminLogs } from '@/components/privateBookshelf/AdminLayout';
import { AdminOverview } from '@/components/privateBookshelf/AdminOverview';
import { AdminBookImports } from '@/components/privateBookshelf/AdminBookImports';
import { AdminAuthData, AdminSecurity, localMethods } from '@/components/privateBookshelf/AdminAuth';
import { AdminAuthSettings } from '@/components/privateBookshelf/AdminAuthSettings';
import { AdminInvitations } from '@/components/privateBookshelf/AdminInvitations';
import { getMethods, type Method } from '@/services/privateBookshelf/authFlows';

type AdminData = { books: AdminBook[]; categories: BookCategory[]; groups: BookGroup[]; users: AdminUser[] };
type AdminResource = keyof AdminData;
type AdminError = { message: string; switchAccount?: boolean; read?: boolean };
const emptyData: AdminData = { books: [], categories: [], groups: [], users: [] };
function splitRoute(route: string) {
  const index = route.indexOf('?');
  return index < 0 ? { pageRoute: route, routeSearch: undefined }
    : { pageRoute: route.slice(0, index), routeSearch: route.slice(index + 1) };
}
const resources = (pageRoute: string): AdminResource[] => {
  const [section, id, tab] = pageRoute.split('/');
  switch (section) {
    case 'overview': return ['books', 'users'];
    case 'books': return !id ? ['categories'] : ['versions', 'characters', 'cast', 'chapters'].includes(tab ?? '')
      ? ['books'] : ['books', 'categories', 'groups', 'users'];
    case 'upload': return ['books', 'categories', 'users'];
    case 'collections': return id ? ['books', 'groups', 'users'] : ['books', 'categories', 'groups', 'users'];
    case 'new-group': return ['books', 'groups', 'users'];
    case 'users': return id ? ['books', 'groups', 'users'] : ['users'];
    case 'invite': case 'new-user': return ['books', 'groups'];
    case 'playback-quality': return ['books', 'users'];
    case 'jobs': return id ? [] : ['books'];
    case 'tasks': case 'storage': case 'audio-jobs': return ['books'];
    default: return [];
  }
};

function errorMessage(failure: unknown, loading: boolean): AdminError {
  const status = failure instanceof ApiError ? failure.status : 0;
  if (status === 401) return { message: '登录已过期，请重新登录管理员账号。', switchAccount: true };
  if (status === 403) return { message: '当前账号没有管理权限，请切换到管理员账号。', switchAccount: true };
  if (loading) return { message: '暂时无法读取管理数据，请重试。', read: true };
  if (failure instanceof ApiError && failure.code === 'book_changed') return { message: '书名或正文版本已变化，请核对书籍后重新确认删除。' };
  if (status === 400 || status === 422) return { message: '操作失败，请检查表单内容。' };
  if (status === 404) return { message: '该项目已不存在，请刷新管理数据后重试。' };
  if (status === 409) return { message: '操作与现有记录冲突，请检查名称是否重复或项目是否仍在使用。' };
  if (status === 413) return { message: '文件超过大小限制。' };
  if (status === 415) return { message: '文件格式不受支持，请选择 PNG、JPEG 或 WebP。' };
  return { message: '操作失败，请检查网络连接后重试。' };
}

function decodeId(value: string | undefined) {
  try { return decodeURIComponent(value ?? ''); }
  catch { return ''; }
}


function ImportSection({ api, data, active, busy, onLibraryChanged, mutateBook, mutateMember }: {
  api: PrivateBookshelfApi; data: AdminData; active: boolean; busy: boolean; onLibraryChanged: () => Promise<boolean>;
  mutateBook: AdminMutation; mutateMember: AdminMutation;
}) {
  const [receipts, setReceipts] = useState<ImportedBook[]>([]);
  const [methods, setMethods] = useState<Method[]>([]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    setMethods([]);
    void getMethods(api).then((result) => { if (current) setMethods(result.methods); }, () => undefined);
    return () => { current = false; };
  }, [api, active]);
  const [selectedId, setSelectedId] = useState('');
  const imported = receipts.find((item) => item.id === selectedId);
  const [grantUserId, setGrantUserId] = useState('');
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const book = data.books.find((item) => item.id === imported?.id) ?? imported;
  const eligible = (user: AdminUser) => user.role === 'member' && !user.disabled && accessSettings(user).access_scope === 'selected';
  const members = data.users.filter(eligible);
  const member = members.find((item) => item.id === grantUserId);

  useEffect(() => { if (imported) resultHeading.current?.focus(); }, [imported]);

  async function onConfirmed(books: ImportedBook[]) {
    setReceipts((current) => [...books, ...current]);
    setSelectedId(books[0]!.id);
    setGrantUserId('');
    await onLibraryChanged();
  }

  return <>
    <AdminTitle title='添加书籍' />
    <div className={book ? 'pbs-admin-grid detail' : 'pbs-admin-stack'}>
      <AdminBookImports api={api} categories={data.categories} disabled={busy} onConfirmed={onConfirmed} />
      <section hidden={!book} className='pbs-admin-panel pbs-admin-stack'>
        <h2 ref={resultHeading} tabIndex={-1}>授权与启用</h2>
        {receipts.length > 1 && <label className='pbs-admin-field'>本次已入库书籍
          <select value={selectedId} disabled={busy} onChange={(event) => {
            setSelectedId(event.target.value);
            setGrantUserId('');
          }}>
            {receipts.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
        {!book ? <p className='pbs-admin-caption'>确认入库后，可在此授予成员阅读权限并上架书籍。</p>
          : <>
            <div role='status' className='pbs-admin-actions'><strong>《{book.title}》已入库</strong><BookStatus enabled={book.enabled} /></div>
            {(imported?.start_ordinal ?? 1) > 1 && <p>已从所选起始章节入库。</p>}
            {active && <AdminImportedAiStatus key={book.id} api={api} bookId={book.id} />}
            <p className='pbs-admin-caption'>上架后，访问范围和年龄限制均满足的成员可以阅读。指定范围的成员可通过直接书单或分组获授此书。</p>
            {members.length ? <label className='pbs-admin-field'>指定书单用户
              <select aria-label='指定书单用户' value={grantUserId} disabled={busy} onChange={(event) => setGrantUserId(event.target.value)}>
                <option value=''>选择已有用户</option>
                {members.map((user) => <option key={user.id} value={user.id}>{user.username}</option>)}
              </select>
            </label> : <p className='pbs-admin-caption'>暂无启用且使用指定范围的成员。</p>}
            {member && (member.allowed_book_ids.includes(book.id) ? <p>该用户的直接书单已有此书。</p>
              : <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => void mutateMember(async () => {
                const latest = (await api.adminUsers()).find((user) => user.id === member.id);
                if (!latest || !eligible(latest)) throw new ApiError(409, 'member changed');
                if (!latest.allowed_book_ids.includes(book.id)) {
                  await api.adminUpdateUser(latest.id, { allowed_book_ids: [...latest.allowed_book_ids, book.id] });
                }
              }, '已加入该用户的指定书单。')}>加入指定书单</button>)}
            <div className='pbs-admin-actions'>
              {methods.includes('password') && <a href={`#new-user/${encodeURIComponent(book.id)}`}>为这本书新建指定书单用户</a>}
              {methods.includes('passkey') && <a href={`#invite/${encodeURIComponent(book.id)}`}>邀请成员阅读这本书</a>}
              <a href='#collections'>管理书籍分组</a>
            </div>
            <div className='pbs-admin-actions'>
              <a className='pbs-admin-button' href={`#books/${encodeURIComponent(book.id)}/info`}>查看书籍资料与可读范围</a>
              {!book.enabled && <button type='button' className='pbs-admin-button primary' disabled={busy}
                onClick={() => void mutateBook(() => api.adminUpdateBook(book.id, { enabled: true }), '书籍已启用。')}>启用这本书</button>}
            </div>
          </>}
      </section>
    </div>
  </>;
}

export default function AdminPage() {
  const [api, setApi] = useState<PrivateBookshelfApi | null>();
  const [data, setData] = useState<Partial<AdminData>>({});
  const [sourceUrl, setSourceUrl] = useState<string | null>();
  const [error, setError] = useState<AdminError | null>(null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [writing, setWriting] = useState(false);
  const [route, setRoute] = useState('overview');
  const [openedImport, setOpenedImport] = useState(false);
  const [failureCount, setFailureCount] = useState<string>();
  const [taskVersion, setTaskVersion] = useState(0);
  const [sessionVersion, setSessionVersion] = useState(0);
  const bookFilters = useRef<BookFilters>({ query: '', status: '', category: '', age: '', format: '' });
  const activeApi = useRef<PrivateBookshelfApi | null>(null);
  const activeRoute = useRef({ name: 'overview', controller: new AbortController() });
  const denied = useRef(false);
  const stale = useRef(new Set<AdminResource>());
  const fresh = useRef(new Set<AdminResource>());
  const mutating = useRef(false);
  const refreshSequence = useRef(0);
  const booksScope = useRef<string | undefined>(undefined);

  const clearData = useCallback(() => {
    ++refreshSequence.current;
    activeRoute.current.controller.abort();
    activeRoute.current.controller = new AbortController();
    fresh.current.clear();
    stale.current.clear();
    setData({});
    setFailureCount(undefined);
    setNotice('');
    setLoading(false);
    setOpenedImport(false);
    bookFilters.current = { query: '', status: '', category: '', age: '', format: '' };
  }, []);

  const deny = useCallback((status: number) => {
    denied.current = true;
    clearData();
    setError(errorMessage(new ApiError(status, 'admin session rejected'), true));
  }, [clearData]);

  useEffect(() => {
    const host = loadHostConfig();
    let mounted = true;
    if (host) void new PrivateBookshelfApi({ host, session: () => null }).capabilities()
      .then((caps) => { if (mounted) setSourceUrl(caps.source_url); }).catch(() => undefined);
    let identity: string | null | undefined;
    const syncSession = () => {
      const session = loadHostConfig()?.baseUrl === host?.baseUrl ? loadSession() : null;
      const id = session?.loginId ?? null;
      if (id === identity) return;
      identity = id;
      activeApi.current = null;
      clearData();
      setSessionVersion((version) => version + 1);
      denied.current = false;
      mutating.current = false;
      setWriting(false);
      if (!host || !session) {
        setApi(null);
        setError({ message: host ? '请返回书架，用管理员账号登录后进入后台。' : '尚未配置后台地址。' });
        return;
      }
      if (loadCurrentUser()?.role === 'member') {
        setApi(new PrivateBookshelfApi({ host, session: loadSession }));
        deny(403);
        return;
      }
      let renewed = false;
      const readSignals = new WeakMap<Headers, AbortSignal>();
      const getSession = () => {
        const latest = loadSession();
        return activeApi.current === client && latest?.loginId === id ? latest : null;
      };
      const client = new PrivateBookshelfApi({ host, session: loadSession, onSessionRefreshed: () => {
        renewed = true;
      }, fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const isAdmin = path.startsWith('/api/admin/') || path === '/api/tts/usage';
        const isRenewal = path === '/api/auth/refresh';
        if ((isAdmin || isRenewal) && (!getSession() || denied.current)) throw new DOMException('Session changed', 'AbortError');
        if (isAdmin && (!init?.method || init.method === 'GET')) {
          const headers = init?.headers as Headers;
          const routeSignal = readSignals.get(headers) ?? activeRoute.current.controller.signal;
          readSignals.set(headers, routeSignal);
          const signal = init?.signal ? AbortSignal.any([routeSignal, init.signal]) : routeSignal;
          init = { ...init, signal, cache: 'no-store' };
        }
        const response = await fetch(input, init);
        init?.signal?.throwIfAborted();
        if ((isAdmin || isRenewal) && !getSession()) throw new DOMException('Session changed', 'AbortError');
        if (isRenewal && (response.status === 400 || response.status === 401 || response.status === 403)) deny(401);
        if (isAdmin && response.status === 403) {
          const sensitive = /^\/api\/admin\/(auth|invitations|users)(\/|$)/.test(path) && init?.method && init.method !== 'GET';
          const reason = sensitive ? await response.clone().json().catch(() => null) : null;
          if (getSession() && (!sensitive || reason?.error === 'admin only' || reason?.error === 'admin session no longer valid')) deny(403);
        }
        if (isAdmin && response.status === 401 && renewed &&
            new Headers(init?.headers).get('authorization') === `Bearer ${getSession()?.accessToken}`) deny(401);
        if (isAdmin && response.ok) renewed = false;
        return response;
      } });
      activeApi.current = client;
      setApi(client);
      setError(null);
      setLoading(true);
      if (splitRoute(activeRoute.current.name).pageRoute === 'upload') setOpenedImport(true);
    };
    const syncRoute = () => {
      syncSession();
      let next = window.location.hash.slice(1) || 'overview';
      let { pageRoute } = splitRoute(next);
      const [section, pathId, subpage] = pageRoute.split('/');
      if (section === 'audio-jobs') {
        const bookId = decodeId(pathId);
        if (!bookId || !decodeId(subpage)) {
          const target = bookId ? bookHref(bookId) : tasksHref();
          window.location.replace(target);
          next = target.slice(1);
          pageRoute = splitRoute(next).pageRoute;
        }
      }
      if (next === activeRoute.current.name) return;
      activeRoute.current.controller.abort();
      activeRoute.current = { name: next, controller: new AbortController() };
      ++refreshSequence.current;
      setError((current) => current?.read ? null : current);
      if (pageRoute === 'upload' && activeApi.current && !denied.current) setOpenedImport(true);
      if (pageRoute.startsWith('books/')) setNotice('');
      // Invites and OIDC can add members while another screen is open.
      if (pageRoute === 'users' || pageRoute.startsWith('users/')) {
        fresh.current.delete('users');
        setData(({ users: _users, ...current }) => current);
      }
      setRoute(next);
    };
    const events = ['storage', 'pbs:session', 'focus'] as const;
    syncRoute();
    window.addEventListener('hashchange', syncRoute);
    for (const event of events) window.addEventListener(event, syncSession);
    return () => {
      mounted = false;
      activeApi.current = null;
      activeRoute.current.controller.abort();
      window.removeEventListener('hashchange', syncRoute);
      for (const event of events) window.removeEventListener(event, syncSession);
    };
  }, [clearData, deny]);

  const scopeFor = (name: string) => {
    const match = /^books\/([^/]+)\/(?:chapters|cast|characters|versions)(?:\/|$)/.exec(name);
    return match ? decodeId(match[1]) : undefined;
  };
  const refresh = useCallback(async (force: AdminResource[] = []) => {
    if (!api || api !== activeApi.current || denied.current) return false;
    const sequence = ++refreshSequence.current;
    const { pageRoute } = splitRoute(activeRoute.current.name);
    const scope = scopeFor(pageRoute);
    if (scope !== booksScope.current) fresh.current.delete('books');
    const needed = resources(pageRoute).filter((key) => force.includes(key) || !fresh.current.has(key));
    setLoading(needed.length > 0);
    if (!needed.length) return true;
    for (const key of needed) fresh.current.delete(key);
    const read = { books: () => scope ? api.adminLibrary({ id: scope, per_page: '1' }).then(page => page.books) : api.adminBooks(), categories: () => api.adminCategories(),
      groups: () => api.adminBookGroups(), users: () => api.adminUsers() };
    try {
      const entries = await Promise.all(needed.map(async (key) => [key, await read[key]()] as const));
      if (sequence !== refreshSequence.current) return false;
      for (const key of needed) {
        fresh.current.add(key);
        stale.current.delete(key);
      }
      if (needed.includes('books')) booksScope.current = scope;
      setData((current) => ({ ...current, ...Object.fromEntries(entries) }));
      setError((current) => current?.read ? null : current);
      return true;
    } catch (failure) {
      if (sequence !== refreshSequence.current) return false;
      const nextError = errorMessage(failure, true);
      if (nextError.switchAccount) deny((failure as ApiError).status);
      else setError(nextError);
      return false;
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [api, deny]);

  useEffect(() => { void refresh(); }, [refresh, route]);
  const ready = !!api && !error?.switchAccount;
  const { pageRoute, routeSearch } = splitRoute(route);
  const required = resources(pageRoute);
  const busy = writing || required.some((key) => stale.current.has(key));

  const invalidate = async (affected: AdminResource[], tasks = false) => {
    if (api !== activeApi.current || denied.current) return false;
    for (const key of affected) {
      fresh.current.delete(key);
      if (data[key] !== undefined) stale.current.add(key);
    }
    if (tasks) setTaskVersion((version) => version + 1);
    return refresh();
  };

  const mutate = (affected: AdminResource[], tasks = false): AdminMutation => async (work, success) => {
    if (mutating.current || busy || api !== activeApi.current || denied.current) return false;
    mutating.current = true;
    setWriting(true);
    setError(null);
    setNotice('');
    try {
      await work();
      if (api !== activeApi.current || denied.current) return false;
      setNotice(success);
      await invalidate(affected, tasks);
      return api === activeApi.current && !denied.current;
    } catch (failure) {
      if (api !== activeApi.current || denied.current) return false;
      if (failure instanceof ApiError && failure.status === 403) {
        setError({ message: '操作未获授权，请重新确认管理员身份。' });
        return false;
      }
      const nextError = errorMessage(failure, false);
      if (failure instanceof ApiError && nextError.switchAccount) deny(failure.status);
      else setError(nextError);
      return false;
    } finally {
      if (api === activeApi.current) {
        mutating.current = false;
        setWriting(false);
      }
    }
  };
  const mutateBook = mutate(['books']);
  const mutateMember = mutate(['users']);
  const refreshBookContent = () => invalidate(['books'], true);

  const [section, pathId, subpage, detailId] = pageRoute.split('/');
  const ordinal = detailId && /^[1-9]\d*$/.test(detailId) ? Number(detailId) : undefined;
  const current = section === 'manual' ? 'books' : section === 'new-user' ? 'users' : section === 'new-group' ? 'collections'
    : section === 'analysis-settings' ? 'ai-providers' : section;
  const libraryPage = useCallback((query: Record<string, string | undefined>, signal: AbortSignal) => api!.adminLibrary(query, signal), [api]);
  const coverLoad = useCallback((id: string, signal: AbortSignal) => api!.adminBookCover(id, signal), [api]);
  const loadTasks = useCallback((query: AdminTaskQuery) => api!.adminTasks(query), [api]);
  const loadPlaybackQuality = useCallback((section: QualitySection, query?: QualityQuery, id?: string) =>
    api!.adminPlaybackQuality(section, query, id), [api]);
  let content: ReactNode;
  const view = { ...emptyData, ...data };
  if (api && ready && required.every((key) => data[key] !== undefined && (key !== 'books' || booksScope.current === scopeFor(pageRoute)))) {
    const { books, categories, groups, users } = view;
    const book = section === 'books' && pathId ? books.find(({ id }) => id === decodeId(pathId)) : undefined;
    const user = section === 'users' && pathId ? users.find(({ id }) => id === decodeId(pathId)) : undefined;
    const group = section === 'collections' && pathId === 'groups' ? groups.find(({ id }) => id === decodeId(subpage)) : undefined;
    const deleteBook = async (book: AdminBook, input: BookDeletionInput) => {
      const removed = await mutate(['books', 'groups', 'users'], true)(async () => {
        try { await api.adminDeleteBookPermanently(book.id, input); }
        catch (failure) {
          if (failure instanceof ApiError && (failure.status === 404 || failure.code === 'book_changed')) await refresh(['books']);
          throw failure;
        }
      }, '书籍已永久删除。');
      if (removed && activeRoute.current.name === route && pathId) window.location.hash = 'books';
      return removed;
    };
    if (section === 'overview' && !pathId) content = <AdminOverview onFailures={setFailureCount} api={api} books={books} users={users} />;
    if (section === 'service' && !pathId) content = <AdminService />;
    if (section === 'logs' && !pathId) content = <AdminLogs api={api} />;
    if (section === 'tasks') content = <AdminTasks key={taskVersion} api={api} route={pageRoute} search={routeSearch} load={loadTasks} books={books} />;
    if (section === 'ai-providers') content = <AdminAiProviders key={route} api={api} accountId={decodeId(pathId)} />;
    if (section === 'analysis-settings') content = <AdminAiSettings api={api} />;
    if (section === 'jobs') content = <AdminAiJobs key={route} api={api} books={books} jobId={decodeId(pathId)} />;
    if (section === 'speech' && (!pathId || pathId === 'account')) {
      content = <AdminTtsProviders key={route} api={api} accountId={decodeId(subpage)} />;
    }
    if (section === 'voice-groups' && (!pathId || pathId === 'new' || pathId === 'edit')) {
      content = <AdminTtsGroups key={route} api={api} groupId={decodeId(subpage)} creating={pathId === 'new'} />;
    }
    if (section === 'tts-usage') content = <AdminTtsUsage api={api} />;
    if (section === 'audit' && !pathId) content = <AdminAudit api={api} />;
    if (section === 'audio-jobs') content = <AdminAudioJobs key={route} api={api} books={books}
      initialBookId={decodeId(pathId)} jobId={decodeId(subpage) || undefined} />;
    if (section === 'storage') content = <AdminAudioStorage api={api} books={books} />;
    if (section === 'playback-quality' && !detailId) {
      const qualitySection = pathId === 'live' || pathId === 'sessions' || pathId === 'incidents' ? pathId
        : !pathId ? 'overview' : undefined;
      const qualityId = decodeId(subpage);
      if (qualitySection && (!subpage || (qualityId && (qualitySection === 'sessions' || qualitySection === 'incidents')))) {
        content = <AdminPlaybackQuality section={qualitySection} id={qualityId || undefined}
          search={routeSearch} load={loadPlaybackQuality} books={books} users={users} api={api} />;
      }
    }
    if (section === 'books' && !pathId) content = <AdminBooks books={books} onDelete={deleteBook} categories={categories} loadPage={libraryPage}
      loadCover={coverLoad} initialFilters={bookFilters.current} onFiltersChange={(next) => { bookFilters.current = next; }} />;
    if (book && subpage === 'chapters' && (!detailId || (ordinal && Number.isSafeInteger(ordinal))))
      content = ordinal && pageRoute.split('/')[4] === 'corrections'
        ? <AdminReadingPlan key={route} api={api} bookId={book.id} chapterOrdinal={ordinal} />
        : <AdminChapters key={book.id} api={api} book={book} ordinal={ordinal} tab={pageRoute.split('/')[4]} />;
    if (book && subpage === 'info' && !detailId) content = <AdminChapters key={book.id} api={api} book={book} ordinal={1} tab='audio' />;
    if (book && subpage === 'characters') content = <AdminAiBook key={book.id} api={api} book={book} jobId={decodeId(detailId)} />;
    // The optional cast route suffix identifies the page to return to.
    if (book && subpage === 'cast') content = <AdminBookCast key={route} api={api} book={book}
      returnTo={detailId === 'info' || detailId === 'tasks' || detailId === 'stock' ? detailId : Number.isSafeInteger(ordinal) ? ordinal : undefined} />;
    if (book && subpage === 'versions') content = <AdminBookVersions key={book.id} api={api} book={book} active busy={busy} refreshAdmin={refreshBookContent} />;
    if (book && subpage === 'info' && detailId) content = <BookDetail key={book.id} book={book} categories={categories} groups={groups} busy={busy} mutate={mutateBook}
      update={(id, fields) => api.adminUpdateBook(id, fields)}
      onDelete={(input) => deleteBook(book, input)}
      covers={{ load: coverLoad, upload: (id, file) => api.adminSetBookCover(id, file), remove: (id) => api.adminDeleteBookCover(id) }}
      access={<BookAccess api={api} books={books} book={book} users={users} groups={groups} />} />;
    if (section === 'manual') content = <ManualBook busy={busy} create={async (input) => {
      if (await mutate(['books'], true)(() => api.adminCreateBook(input), '书籍已创建。') && activeRoute.current.name === route) {
        window.location.hash = 'books';
      }
    }} />;
    if (section === 'cleanup-profiles' && !pathId) content = <AdminCleanupProfiles api={api} />;
    if (section === 'collections' && !pathId) content = <AdminCollections users={users} books={books} categories={categories} groups={groups} busy={busy}
      mutate={mutate(['books', 'categories'])}
      categoryActions={{ create: (input) => api.adminCreateCategory(input), update: (id, input) => api.adminUpdateCategory(id, input),
        remove: (id) => api.adminDeleteCategory(id) }} />;
    if (section === 'new-group' || group) content = <GroupDetail key={group?.id ?? 'new-group'} group={group} books={books} busy={busy}
      access={{ api, users, groups, mutate: mutate(['groups', 'users']) }} remove={group ? async () => {
        const removed = await mutate(['groups', 'users'])(() => api.adminDeleteBookGroup(group.id), '分组已删除。');
        if (removed && activeRoute.current.name === route) window.location.hash = 'collections';
        return removed;
      } : undefined} />;
    if (section === 'auth' || section === 'invitations' || section === 'new-user' || section === 'invite' || (section === 'users' && (!pathId || user))) {
      content = <AdminAuthData key={route} api={api}>{(settings, reload) => {
        if (section === 'auth') return <AdminAuthSettings api={api} settings={settings} reload={reload} />;
        if (section === 'invitations') return localMethods(settings.methods).length ? <AdminInvitations api={api} settings={settings} />
          : <AdminEmpty>当前登录方式不支持邀请。</AdminEmpty>;
        if (section === 'users' && !pathId) return <AdminMembers users={users} api={api} settings={settings}
          initialPending={new URLSearchParams(routeSearch ?? '').get('pending') === '1'} />;
        return <MemberDetail api={api} user={user} books={books} groups={groups} settings={settings} reload={reload} invite={section === 'invite'}
          initialBookId={!user ? books.find(({ id }) => id === decodeId(pathId))?.id : undefined}
          busy={busy} mutate={mutateMember} onCreate={async (input) => {
            let id = '';
            if (await mutateMember(async () => { id = (await api.adminCreateUser(input)).id; }, '用户已创建。') &&
                activeRoute.current.name === route) window.location.hash = memberHref(id);
          }} />;
      }}</AdminAuthData>;
    }
    if (!content && section !== 'upload') content = <>
      <AdminTitle title='页面不可用' />
      <section className='pbs-admin-panel'><AdminEmpty>所选项目不存在或已被移除。</AdminEmpty></section>
    </>;
  }

  return <>
    <Head><title>后台管理 · 私有书架</title></Head>
    <AdminLayout failureCount={failureCount} key={sessionVersion} current={current} route={pageRoute} scrollKey={route} ready={ready} sourceUrl={sourceUrl}>
      {!ready && <AdminTitle title='后台管理' />}
      <div className='pbs-admin-feedback'>
        {error && <p role='alert' className='pbs-admin-message error'>{error.message}</p>}
        {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
        {error?.switchAccount && <button className='pbs-admin-button primary' type='button' onClick={async () => {
          try { await api?.logout(); }
          finally { window.location.assign('/readest/'); }
        }}>切换账号</button>}
        {api && error && !error.switchAccount && <button className='pbs-admin-button' type='button' disabled={writing || loading}
          onClick={() => void refresh(error.read ? [] : required)}>刷新管理数据</button>}
        {loading && <p role='status'>正在读取管理数据…</p>}
      </div>
      {api && ready && <AdminSecurity api={api}>
        {content}
        {/* Keep the import queue and receipts mounted while member data reloads. */}
        {openedImport && data.books && data.categories && <div hidden={section !== 'upload' || !data.users}>
          <ImportSection api={api} data={view} active={section === 'upload'} busy={busy} onLibraryChanged={refreshBookContent}
            mutateBook={mutateBook} mutateMember={mutateMember} />
        </div>}
      </AdminSecurity>}
    </AdminLayout>
  </>;
}
