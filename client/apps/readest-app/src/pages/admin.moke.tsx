import '@/utils/polyfill';
import Head from 'next/head';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiError, PrivateBookshelfApi, clearSession, loadHostConfig, loadSession, saveSession,
  type AdminBook, type AdminUser, type BookCategory, type BookGroup, type ImportedBook,
} from '@/services/privateBookshelf';
import { AdminBooks, BookDetail, BookStatus, ManualBook, bookHref } from '@/components/privateBookshelf/AdminBooks';
import { AdminBookVersions } from '@/components/privateBookshelf/AdminBookVersions';
import { AdminAudit } from '@/components/privateBookshelf/AdminAudit';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminBookTaskQuery, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import { AdminAiBook, AdminAiJobs, AdminImportedAiStatus } from '@/components/privateBookshelf/AdminAiJobs';
import { AdminBookAudio } from '@/components/privateBookshelf/AdminAudioBook';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { AdminAudioStorage } from '@/components/privateBookshelf/AdminAudioStorage';
import { AdminPlaybackQuality } from '@/components/privateBookshelf/AdminPlaybackQuality';
import type { QualityQuery, QualitySection } from '@/services/privateBookshelf/qualityTypes';
import { AdminCollections, GroupDetail, groupHref } from '@/components/privateBookshelf/AdminCollections';
import { AdminCleanupProfiles } from '@/components/privateBookshelf/AdminCleanupProfiles';
import { AdminMembers, BookAccess, MemberDetail, accessSettings, memberHref } from '@/components/privateBookshelf/AdminMembers';
import { AdminEmpty, AdminStyles, AdminTitle, type AdminMutation } from '@/components/privateBookshelf/AdminUi';
import { AdminTtsGroups, AdminTtsProviders } from '@/components/privateBookshelf/AdminTts';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import { SourceLink } from '@/components/privateBookshelf/SourceLink';
import { EpubImportForm } from '@/components/privateBookshelf/EpubImportForm';
import { TxtImportForm } from '@/components/privateBookshelf/TxtImportForm';

const navigation = [
  { route: 'home', label: '概览', icon: '◫' },
  { route: 'tasks', label: '任务中心', icon: '☷' },
  { route: 'books', label: '书库', icon: '▤' },
  { route: 'collections', label: '分类与分组', icon: '▦' },
  { route: 'upload', label: '导入', icon: '⇧' },
  { route: 'cleanup-profiles', label: '清理规则组', icon: '≡' },
  { route: 'users', label: '成员与权限', icon: '♙' },
  { route: 'ai-providers', label: 'AI 供应商', icon: '◈' },
  { route: 'jobs', label: '人物分析任务', icon: '◷' },
  { route: 'speech', label: 'TTS 供应商', icon: '◖' },
  { route: 'voice-groups', label: '音色与分组', icon: '≋' },
  { route: 'tts-usage', label: 'TTS 用量', icon: '▥' },
  { route: 'audio-jobs', label: '音频库存', icon: '▷' },
  { route: 'playback-quality', label: '播放体验', icon: '∿' },
  { route: 'storage', label: '音频存储与回收', icon: '▣' },
  { route: 'audit', label: '操作记录', icon: '▤' },
] as const;

type AdminData = { books: AdminBook[]; categories: BookCategory[]; groups: BookGroup[]; users: AdminUser[] };
type AdminError = { message: string; switchAccount?: boolean };

function errorMessage(failure: unknown, loading: boolean): AdminError {
  const status = failure instanceof ApiError ? failure.status : 0;
  if (status === 401) return { message: '登录已过期，请重新登录管理员账号。', switchAccount: true };
  if (status === 403) return { message: '当前账号没有管理权限，请切换到管理员账号。', switchAccount: true };
  if (loading) return { message: '暂时无法读取管理数据，请重试。' };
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

function AdminOverview({ data }: { data: AdminData }) {
  const published = data.books.filter((book) => book.enabled).length;
  const members = data.users.filter((user) => user.role === 'member');
  return <>
    <AdminTitle title='管理概览' description='查看书库的上架情况和读者账号。'
      actions={<a href='#upload' className='pbs-admin-button primary'>导入书籍</a>} />
    <div className='pbs-admin-grid metrics'>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>已上架</h2><strong>{published}</strong>
        <small>书库共 {data.books.length} 本</small></section>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>未上架</h2><strong>{data.books.length - published}</strong>
        <small>包括停用或待启用的书籍</small></section>
      <section className='pbs-admin-panel pbs-admin-metric'><h2>读者成员</h2><strong>{members.length}</strong>
        <small>{members.filter((member) => !member.disabled).length} 位已启用</small></section>
    </div>
    <div className='pbs-admin-grid'>
      <section className='pbs-admin-panel pbs-admin-stack'><h2>书库管理</h2>
        <p className='pbs-admin-caption'>更新书籍资料和上架状态，维护 {data.categories.length} 个分类与 {data.groups.length} 个分组。</p>
        <div className='pbs-admin-actions'><a href='#books' className='pbs-admin-button'>查看书库</a>
          <a href='#collections' className='pbs-admin-button'>管理分类与分组</a></div>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'><h2>成员与权限</h2>
        <p className='pbs-admin-caption'>配置指定书籍、分组与年龄限制，并查看服务端计算的可读结果。</p>
        <a href='#users' className='pbs-admin-button'>管理成员</a>
      </section>
    </div>
  </>;
}

function ImportSection({ api, data, active, busy, refresh, mutate }: {
  api: PrivateBookshelfApi; data: AdminData; active: boolean; busy: boolean; refresh: () => Promise<boolean>; mutate: AdminMutation;
}) {
  const [format, setFormat] = useState<'txt' | 'epub'>('txt');
  const [imported, setImported] = useState<ImportedBook | null>(null);
  const [grantUserId, setGrantUserId] = useState('');
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const book = data.books.find((item) => item.id === imported?.id) ?? imported;
  const eligible = (user: AdminUser) => user.role === 'member' && !user.disabled && accessSettings(user).access_scope === 'selected';
  const members = data.users.filter(eligible);
  const member = members.find((item) => item.id === grantUserId);

  useEffect(() => { if (imported) resultHeading.current?.focus(); }, [imported]);

  async function onConfirmed(value: ImportedBook) {
    setImported(value);
    setGrantUserId('');
    await refresh();
  }

  return <>
    <AdminTitle title='导入书籍' description='上传 TXT 或 EPUB，核对目录与正文，再确认入库。'
      actions={<div className='pbs-admin-actions' role='group' aria-label='导入格式'>
        <button type='button' className={`pbs-admin-button${format === 'txt' ? ' primary' : ''}`} aria-pressed={format === 'txt'}
          onClick={() => setFormat('txt')}>TXT</button>
        <button type='button' className={`pbs-admin-button${format === 'epub' ? ' primary' : ''}`} aria-pressed={format === 'epub'}
          onClick={() => setFormat('epub')}>EPUB</button>
      </div>} />
    <div className='pbs-admin-grid detail'>
      <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='import-txt-heading' hidden={format !== 'txt'}>
        <h2 id='import-txt-heading'>导入 TXT</h2>
        <TxtImportForm api={api} disabled={busy} onConfirmed={onConfirmed} />
      </section>
      <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='import-epub-heading' hidden={format !== 'epub'}>
        <h2 id='import-epub-heading'>导入 EPUB</h2>
        <EpubImportForm api={api} categories={data.categories} disabled={busy} onConfirmed={onConfirmed} />
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2 ref={resultHeading} tabIndex={-1}>授权与启用</h2>
        {!book ? <p className='pbs-admin-caption'>确认入库后，可在此授予成员阅读权限并上架书籍。</p>
          : <>
            <div role='status' className='pbs-admin-actions'><strong>《{book.title}》已入库</strong><BookStatus enabled={book.enabled} /></div>
            {(imported?.start_ordinal ?? 1) > 1 && <p>预览第 {imported?.start_ordinal} 章成为入库第 1 章。</p>}
            {active && <AdminImportedAiStatus key={book.id} api={api} bookId={book.id} />}
            <p className='pbs-admin-caption'>上架后，访问范围和年龄限制均满足的成员可以阅读。指定范围的成员可通过直接书单或分组获授此书。</p>
            {members.length ? <label className='pbs-admin-field'>指定书单用户
              <select aria-label='指定书单用户' value={grantUserId} disabled={busy} onChange={(event) => setGrantUserId(event.target.value)}>
                <option value=''>选择已有用户</option>
                {members.map((user) => <option key={user.id} value={user.id}>{user.username}</option>)}
              </select>
            </label> : <p className='pbs-admin-caption'>暂无启用且使用指定范围的成员。</p>}
            {member && (member.allowed_book_ids.includes(book.id) ? <p>该用户的直接书单已有此书。</p>
              : <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => void mutate(async () => {
                const latest = (await api.adminUsers()).find((user) => user.id === member.id);
                if (!latest || !eligible(latest)) throw new ApiError(409, 'member changed');
                if (!latest.allowed_book_ids.includes(book.id)) {
                  await api.adminUpdateUser(latest.id, { allowed_book_ids: [...latest.allowed_book_ids, book.id] });
                }
              }, '已加入该用户的指定书单。')}>加入指定书单</button>)}
            <div className='pbs-admin-actions'>
              <a href={`#new-user/${encodeURIComponent(book.id)}`}>为这本书新建指定书单用户</a>
              <a href='#collections'>管理书籍分组</a>
            </div>
            <div className='pbs-admin-actions'>
              <a className='pbs-admin-button' href={bookHref(book.id)}>查看书籍资料与可读范围</a>
              {!book.enabled && <button type='button' className='pbs-admin-button primary' disabled={busy}
                onClick={() => void mutate(() => api.adminUpdateBook(book.id, { enabled: true }), '书籍已启用。')}>启用这本书</button>}
            </div>
          </>}
      </section>
    </div>
  </>;
}

export default function AdminPage() {
  const [api, setApi] = useState<PrivateBookshelfApi | null>();
  const [data, setData] = useState<AdminData | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>();
  const [error, setError] = useState<AdminError | null>(null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [route, setRoute] = useState('home');
  const [openedImport, setOpenedImport] = useState(false);
  const main = useRef<HTMLElement>(null);
  const mutating = useRef(false);
  const refreshSequence = useRef(0);

  useEffect(() => {
    const host = loadHostConfig();
    setApi(host ? new PrivateBookshelfApi({ host, session: loadSession, onSessionRefreshed: saveSession }) : null);
    const syncRoute = () => {
      const hashRoute = window.location.hash.slice(1) || 'home';
      const next = hashRoute.replace(/^(books\/[^/]+)\/tts$/, '$1/cast');
      if (next !== hashRoute) window.history.replaceState(window.history.state, '', `#${next}`);
      if (next === 'upload') setOpenedImport(true);
      setRoute(next);
    };
    syncRoute();
    window.addEventListener('hashchange', syncRoute);
    return () => window.removeEventListener('hashchange', syncRoute);
  }, []);

  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    if (!api || !loadSession()) {
      setData(null);
      setError({ message: api ? '请返回书架，用管理员账号登录后进入后台。' : '尚未配置后台地址。' });
      setLoading(false);
      return false;
    }
    try {
      const [books, categories, groups, users] = await Promise.all([
        api.adminBooks(), api.adminCategories(), api.adminBookGroups(), api.adminUsers(),
      ]);
      if (sequence !== refreshSequence.current) return false;
      setData({ books, categories, groups, users });
      setError(null);
      return true;
    } catch (failure) {
      if (sequence !== refreshSequence.current) return false;
      const nextError = errorMessage(failure, true);
      if (nextError.switchAccount) setData(null);
      setError(nextError);
      return false;
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => { if (api !== undefined) void refresh(); }, [api, refresh]);
  useEffect(() => {
    let active = true;
    void api?.capabilities().then((caps) => { if (active) setSourceUrl(caps.source_url); }).catch(() => undefined);
    return () => { active = false; };
  }, [api]);
  const ready = !!data;
  const pageRoute = /^playback-quality(?:\/|\?|$)/.test(route) ? route.split('?', 1)[0]! : route;
  const qualitySearch = route.includes('?') ? route.slice(route.indexOf('?') + 1) : undefined;
  useEffect(() => {
    const heading = main.current?.querySelector<HTMLElement>(':scope h1');
    heading?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [pageRoute, ready]);

  const mutate: AdminMutation = async (work, success) => {
    if (mutating.current) return false;
    mutating.current = true;
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await work();
      setNotice(success);
      await refresh();
      return true;
    } catch (failure) {
      const nextError = errorMessage(failure, false);
      if (nextError.switchAccount) setData(null);
      setError(nextError);
      return false;
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  };

  const [section, pathId, subpage, detailId] = pageRoute.split('/');
  const bookTab = subpage === 'versions' || subpage === 'characters' || subpage === 'cast' || subpage === 'audio'
    ? subpage : undefined;
  const regenerateSubject = bookTab === 'audio' && detailId === 'regenerate' ? decodeId(route.split('/')[4]) : '';
  const regenerateCharacter = regenerateSubject === 'narration' ? null : regenerateSubject || undefined;
  const current = section === 'manual' ? 'books' : section === 'new-user' ? 'users' : section === 'new-group' ? 'collections'
    : section === 'analysis-settings' ? 'ai-providers' : section;
  const crumb = navigation.find(({ route: item }) => item === current)?.label ?? '管理后台';
  const coverLoad = useCallback((id: string, signal: AbortSignal) => api!.adminBookCover(id, signal), [api]);
  const loadTasks = useCallback((query: AdminTaskQuery) => api!.adminTasks(query), [api]);
  const loadTaskBooks = useCallback((query: AdminBookTaskQuery) => api!.adminTaskBooks(query), [api]);
  const loadPlaybackQuality = useCallback((section: QualitySection, query?: QualityQuery, id?: string) =>
    api!.adminPlaybackQuality(section, query, id), [api]);
  let content: ReactNode;
  if (api && data) {
    const { books, categories, groups, users } = data;
    const book = section === 'books' && pathId ? books.find(({ id }) => id === decodeId(pathId)) : undefined;
    const user = section === 'users' && pathId ? users.find(({ id }) => id === decodeId(pathId)) : undefined;
    const group = section === 'collections' && pathId === 'groups' ? groups.find(({ id }) => id === decodeId(subpage)) : undefined;
    if (section === 'home') content = <AdminOverview data={data} />;
    if (section === 'tasks' && !pathId) content = <AdminTasks load={loadTasks} loadBookTasks={loadTaskBooks} />;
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
          search={qualitySearch} load={loadPlaybackQuality} books={books} users={users} />;
      }
    }
    if (section === 'books' && !pathId) content = <AdminBooks books={books} categories={categories} />;
    if (book) content = <BookDetail key={book.id} book={book} categories={categories} groups={groups} busy={busy} mutate={mutate}
      update={(id, fields) => api.adminUpdateBook(id, fields)}
      onDelete={async (input) => {
        const removed = await mutate(async () => {
          try { await api.adminDeleteBookPermanently(book.id, input); }
          catch (failure) {
            if (failure instanceof ApiError && (failure.status === 404 || failure.code === 'book_changed')) await refresh();
            throw failure;
          }
        }, '书籍已永久删除。');
        if (removed) window.location.hash = 'books';
        return removed;
      }}
      covers={{ load: coverLoad, upload: (id, file) => api.adminSetBookCover(id, file), remove: (id) => api.adminDeleteBookCover(id) }}
      access={<BookAccess api={api} books={books} book={book} users={users} groups={groups} />}
      tab={bookTab}
      characters={<AdminAiBook key={book.id} api={api} book={book} jobId={decodeId(detailId)} />}
      cast={<AdminBookCast api={api} book={book} />}
      audio={<AdminBookAudio key={route} api={api} book={book} regenerateCharacter={regenerateCharacter} />}
      versions={<AdminBookVersions api={api} book={book} active={bookTab === 'versions'} busy={busy} refreshAdmin={refresh} />} />;
    if (section === 'manual') content = <ManualBook busy={busy} create={async (input) => {
      if (await mutate(() => api.adminCreateBook(input), '书籍已创建。')) window.location.hash = 'books';
    }} />;
    if (section === 'cleanup-profiles' && !pathId) content = <AdminCleanupProfiles api={api} />;
    if (section === 'collections' && !pathId) content = <AdminCollections books={books} categories={categories} groups={groups} busy={busy} mutate={mutate}
      categoryActions={{ create: (input) => api.adminCreateCategory(input), update: (id, input) => api.adminUpdateCategory(id, input),
        remove: (id) => api.adminDeleteCategory(id) }} />;
    if (section === 'new-group' || group) content = <GroupDetail key={group?.id ?? 'new-group'} group={group} books={books} busy={busy}
      granteeCount={group ? users.filter((member) => {
        const access = accessSettings(member);
        return member.role === 'member' && access.access_scope === 'selected' && access.allowed_group_ids.includes(group.id);
      }).length : 0}
      save={async (input) => {
        if (group) await mutate(() => api.adminUpdateBookGroup(group.id, input), '分组已保存。');
        else {
          let id = '';
          if (await mutate(async () => { id = (await api.adminCreateBookGroup(input)).id; }, '分组已创建。')) {
            window.location.hash = groupHref(id);
          }
        }
      }} remove={group ? async () => {
        const removed = await mutate(() => api.adminDeleteBookGroup(group.id), '分组已删除。');
        if (removed) window.location.hash = 'collections';
        return removed;
      } : undefined} />;
    if (section === 'users' && !pathId) content = <AdminMembers users={users} />;
    if (section === 'new-user' || user) content = <MemberDetail key={route} api={api} user={user} books={books} groups={groups}
      initialBookId={section === 'new-user' ? books.find(({ id }) => id === decodeId(pathId))?.id : undefined}
      busy={busy} mutate={mutate} onCreate={async (input) => {
        let id = '';
        if (await mutate(async () => { id = (await api.adminCreateUser(input)).id; }, '用户已创建。')) {
          window.location.hash = memberHref(id);
        }
      }} />;
    if (!content && section !== 'upload') content = <>
      <AdminTitle title='页面不可用' />
      <section className='pbs-admin-panel'><AdminEmpty>所选项目不存在或已被移除。</AdminEmpty></section>
    </>;
  }

  return <>
    <Head><title>后台管理 · 私有书架</title><meta name='viewport' content='width=device-width, initial-scale=1' /></Head>
    <div className='pbs-admin' lang='zh-CN'>
      <aside className='pbs-admin-sidebar'>
        <div className='pbs-admin-brand'><span className='pbs-admin-mark' aria-hidden='true'>书</span>
          <div><strong>私有书架</strong><small>管理后台</small></div>
        </div>
        {ready && <nav className='pbs-admin-nav' aria-label='后台导航'>
          {navigation.map((item) => <a key={item.route} href={`#${item.route}`} aria-current={item.route === current
            ? route === item.route ? 'page' : 'location' : undefined}>
            <span aria-hidden='true'>{item.icon}</span>{item.label}
          </a>)}
        </nav>}
        <div className='pbs-admin-sidefoot'><a href='/readest/index.html'>← 返回书架</a></div>
      </aside>
      <main className='pbs-admin-main' ref={main}>
        <div className='pbs-admin-top'><span>{ready ? crumb : '管理后台'}</span>
          <div className='pbs-admin-actions'>
            {sourceUrl !== undefined && <SourceLink url={sourceUrl} />}
            {ready && <span className='pbs-admin-status active'>管理员</span>}
          </div>
        </div>
        <div className='pbs-admin-content'>
          {!ready && <AdminTitle title='后台管理' />}
          <div className='pbs-admin-feedback'>
            {error && <p role='alert' className='pbs-admin-message error'>{error.message}</p>}
            {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
            {error?.switchAccount && <button className='pbs-admin-button primary' type='button' onClick={async () => {
              try { await api?.logout(); }
              finally { clearSession(); window.location.assign('/readest/'); }
            }}>切换账号</button>}
            {api && error && !error.switchAccount && loadSession() && <button className='pbs-admin-button' type='button' disabled={busy || loading}
              onClick={() => { setLoading(true); void refresh(); }}>刷新管理数据</button>}
            {loading && <p role='status'>正在读取管理数据…</p>}
          </div>
          {content}
          {api && data && openedImport && <div hidden={section !== 'upload'}>
            <ImportSection api={api} data={data} active={section === 'upload'} busy={busy} refresh={refresh} mutate={mutate} />
          </div>}
        </div>
      </main>
      <AdminStyles />
    </div>
  </>;
}
