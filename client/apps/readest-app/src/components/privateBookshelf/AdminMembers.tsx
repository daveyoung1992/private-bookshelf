import { Button, Input, Select } from '@headlessui/react';
import { ChevronRight, Mail, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type PrivateBookshelfApi,
  type AccessPreview, type AccessSettings, type AdminBook, type AdminUser, type BookGroup,
} from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, matchesSearch, type AdminMutation } from './AdminUi';
import { AdminConfirm, localMethods, methodNames, type AuthSettings } from './AdminAuth';
import { AdminMemberSecurity } from './AdminMemberSecurity';
import { InviteForm } from './AdminInvitations';
import { SettingsPage, SettingsRow, SettingsCheck, SettingsOptions, SettingsWindow } from './AdminSettingsSection';

export function memberHref(id: string) { return `#users/${encodeURIComponent(id)}`; }

export function accessSettings(user: AdminUser): AccessSettings {
  return {
    access_scope: user.access_scope ?? (user.policy === 'allowlist' ? 'selected' : 'all'),
    age_limit: user.access_scope || user.policy === 'age' ? user.age_limit : null,
    include_unknown: user.include_unknown,
    allowed_book_ids: user.allowed_book_ids,
    allowed_group_ids: user.allowed_group_ids ?? [],
  };
}

const memberName = (user: AdminUser) => user.display_name && user.display_name !== user.username ? `${user.display_name}（${user.username}）` : user.username;
const backToMembers = <a className='set-text' href='#users'>返回成员</a>;
const defaultAccess: AccessSettings = {
  access_scope: 'selected', age_limit: null, include_unknown: false, allowed_book_ids: [], allowed_group_ids: [],
};

// The list route supplies users only. Fetch the supplemental counts via the same authenticated API.
export function AdminMembers({ users, settings, api, initialPending = false }: {
  users: AdminUser[]; settings: AuthSettings; api: PrivateBookshelfApi; initialPending?: boolean;
}) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [groupCount, setGroupCount] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCounts({});
    setGroupCount(undefined);
    setFailed(false);
    const load = async () => {
      try {
        const groups = await api.adminBookGroups();
        if (controller.signal.aborted) return;
        setGroupCount(groups.length);
      } catch { if (!controller.signal.aborted) setFailed(true); }
    };
    const loadCounts = async () => {
      for (const user of users) {
        if (controller.signal.aborted) return;
        try {
          const result = await api.adminAccessPreview({ ...accessSettings(user), user_id: user.id }, controller.signal);
          if (!controller.signal.aborted) setCounts((old) => ({ ...old, [user.id]: result.filter((row) => row.readable).length }));
        } catch { if (!controller.signal.aborted) setFailed(true); }
      }
    };
    void load();
    void loadCounts();
    return () => controller.abort();
  }, [api, users, retry]);
  const [search, setSearch] = useState('');
  const [quickInvite, setQuickInvite] = useState(false);
  const canInvite = localMethods(settings.methods).length > 0;
  const byId = new Map(settings.members.map((item) => [item.id, item]));
  const [pendingOnly, setPendingOnly] = useState(initialPending);
  useEffect(() => { setPendingOnly(initialPending); }, [initialPending]);
  const pending = settings.members.filter((item) => item.status === 'pending').length;
  const visible = users.filter((user) => (!pendingOnly || byId.get(user.id)?.status === 'pending') && matchesSearch(search, user.username, user.display_name));
  const trial = users.find((user) => user.role === 'member') ?? users[0];
  return <SettingsPage title='成员与权限'>
    <section className='set-panel' aria-label='成员列表'>
      <div className='set-spread'><h2>成员</h2><small>共 {users.length} 人</small></div>
      {canInvite && <div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
        <Button type='button' className='pbs-admin-button primary' aria-haspopup='dialog' onClick={() => setQuickInvite(true)}>
          <Mail size={18} aria-hidden />邀请成员
        </Button>
        {settings.methods.includes('password') && <a href='#new-user' className='set-text'><Plus size={18} aria-hidden />添加</a>}
        <a href='#invitations' className='set-text'>邀请管理</a>
      </div>}
      {settings.methods.includes('oidc') && <small>统一账号用户首次登录后填写用户名，{settings.auto_approve ? '自动加入' : '等待审批'}。书籍需单独授权。</small>}
      <label className='set-field'><Input type='search' aria-label='搜索成员' placeholder='搜索用户名或称呼'
        value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      {(pending > 0 || pendingOnly) && <SettingsCheck checked={pendingOnly} onChange={setPendingOnly}>仅显示待审批（{pending}）</SettingsCheck>}
      {!!visible.length && <ul className='m-0 list-none p-0'>
        {visible.map((user) => {
          const name = memberName(user);
          const member = byId.get(user.id);
          const awaitingApproval = member?.status === 'pending';
          const readable = counts[user.id];
          return <li className='set-item set-spread' key={user.id}>
            <a className='set-edit' href={memberHref(user.id)} aria-label={`${name} 权限`}>
              <span className='grid size-11 shrink-0 place-items-center rounded-full bg-[var(--set-soft)] font-semibold text-[var(--set-green)]' aria-hidden>
                {Array.from(user.display_name || user.username)[0]}
              </span>
              <span className='min-w-0 flex-1'>
                <span className='flex flex-wrap items-center gap-x-2 gap-y-1'>
                  <strong className='min-w-0'>{name}</strong>
                  <AdminStatus active={user.role === 'admin'}>{user.role === 'admin' ? '管理员' : '普通成员'}</AdminStatus>
                </span>
                <small>{methodNames(member?.methods.filter((method) => settings.methods.includes(method)) ?? []) || '暂无可用登录方式'}</small>
                <small>{user.disabled ? '停用' : awaitingApproval ? '待审批' : '启用'} · {readable !== undefined ? `${readable} 本可读` : failed ? '可读数量待查询' : '计算中…'}</small>
              </span>
              <ChevronRight size={18} aria-hidden />
            </a>
            <a className='set-text neutral shrink-0' href={`${memberHref(user.id)}/account`} aria-label={`${name} 账号`}>{awaitingApproval ? '审批' : '账号'}</a>
          </li>;
        })}
      </ul>}
      {!visible.length && <AdminEmpty>{users.length ? '没有符合条件的成员。' : '暂无成员。'}</AdminEmpty>}
      {failed && <Button className='set-text' onClick={() => setRetry((value) => value + 1)}>重试读取可读数量</Button>}
    </section>
    <section className='set-panel'>
      <SettingsRow title='认证与安全' sub={settings.target ? `正在切换到${methodNames(settings.target)} · 查看进度` : methodNames(settings.methods)} href='#auth' />
      <SettingsRow title='书籍分组' sub={groupCount === undefined ? '管理授权分组' : `${groupCount} 个授权分组`} href='#collections' />
      <SettingsRow title='权限试算' sub='按成员查看命中来源与排除原因' href={trial ? `${memberHref(trial.id)}/trial` : undefined} disabled={!trial} />
    </section>
    {canInvite && quickInvite && <InviteForm api={api} settings={settings} quick close={() => setQuickInvite(false)} />}
  </SettingsPage>;
}

type PreviewInput = AccessSettings & { user_id?: string };
type PreviewResult = { inputs: string; books?: AccessPreview[]; error?: string };

function useAccessPreview(api: PrivateBookshelfApi, input: PreviewInput | null, data: AdminBook[]) {
  const inputs = input ? JSON.stringify(input) : '';
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setResult(null);
    if (!inputs) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const books = await api.adminAccessPreview(JSON.parse(inputs), controller.signal);
        if (!controller.signal.aborted) setResult({ inputs, books });
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : 0;
        setResult({ inputs, error: status === 401 || status === 403
          ? '请重新使用管理员账号登录。' : '暂时无法计算可读范围，请检查设置后重试。' });
      }
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [api, inputs, retry, data]);
  return {
    result: result?.inputs === inputs ? result : null,
    refresh: () => { setResult(null); setRetry((value) => value + 1); },
  };
}

function AccessResult({ row, book, groups }: { row: AccessPreview; book: AdminBook; groups: BookGroup[] }) {
  const reason = (() => {
    switch (row.reason) {
      case 'account_disabled': return '账号已停用';
      case 'unpublished': return '书籍未上架';
      case 'not_granted': return '未获授权';
      case 'age_unknown': return '适龄未标注';
      case 'age_limit': return book.age_min === null ? '超过年龄上限' : `最低适龄 ${book.age_min}+`;
      default: return '不可读';
    }
  })();
  const sources = row.sources.map((source) => {
    if (source === 'admin') return '管理员';
    if (source === 'all') return '全部上架书籍';
    if (source === 'direct') return '直接授权';
    return groups.find((group) => `group:${group.id}` === source)?.name ?? '书籍分组';
  });
  return <><AdminStatus active={row.readable}>{row.readable ? '可读' : reason}</AdminStatus>
    {sources.length > 0 && <div><small>{sources.join('、')}</small></div>}
  </>;
}

function AccessRows({ result, books, groups, refresh, input, searchable }: {
  result: PreviewResult | null; books: AdminBook[]; groups: BookGroup[]; refresh: () => void; input: PreviewInput | null; searchable: boolean;
}) {
  const [query, setQuery] = useState('');
  const byId = new Map(books.map((book) => [book.id, book]));
  const visible = result?.books?.flatMap((row) => {
    const book = byId.get(row.book_id);
    return book && matchesSearch(query, book.title, book.author) ? [{ row, book }] : [];
  }) ?? [];
  if (!input) return <AdminEmpty>请填写有效的年龄上限。</AdminEmpty>;
  if (!result) return <p role='status'>正在计算可读范围…</p>;
  if (result.error) return <><p role='alert' className='set-feedback error'>{result.error}</p>
    <Button className='set-text' onClick={refresh}>重试预览</Button></>;
  return <>
    {searchable && books.length > 32 && <label className='set-field'><Input type='search' aria-label='搜索预览书籍' placeholder='搜索书名或作者' value={query}
      onChange={(event) => setQuery(event.target.value)} /></label>}
    {visible.length ? <SettingsWindow key={query} items={visible} label='实际可读书目' rowHeight={80} height={324} render={({ row, book }) => {
      const sources = row.sources.map((source) => source === 'admin' ? '管理员' : source === 'all' ? '全部上架书籍' : source === 'direct' ? '直接授权'
        : groups.find((group) => `group:${group.id}` === source)?.name ?? '书籍分组');
      const reasons: Record<string, string> = { account_disabled: '账号已停用', unpublished: '书籍未上架', not_granted: '未获授权',
        age_unknown: '未标注适龄', age_limit: book.age_min === null ? '超过年龄上限' : `适龄 ${book.age_min}+，超过上限` };
      const reason = row.readable ? sources.join('、') : reasons[row.reason ?? ''] ?? '不可读';
      return <div className='set-item set-spread'><span title={book.title}>{book.title}<small title={reason}>{reason}</small></span>
        <b className={`set-result${row.readable ? ' ready' : ''}`}>{row.readable ? '可读' : '排除'}</b></div>;
    }} /> : <AdminEmpty>{books.length ? '没有符合条件的书籍。' : '书库暂无书籍。'}</AdminEmpty>}
  </>;
}

function MemberPreview({ api, input, books, groups, trial = false }: {
  api: PrivateBookshelfApi; input: PreviewInput | null; books: AdminBook[]; groups: BookGroup[]; trial?: boolean;
}) {
  const { result, refresh } = useAccessPreview(api, input, books);
  const count = result?.books ? `${result.books.filter((row) => row.readable).length} / ${result.books.length} 本` : result?.error ? '试算失败' : input ? '计算中…' : '年龄上限无效';
  const rows = <AccessRows result={result} books={books} groups={groups} refresh={refresh} input={input} searchable={!trial} />;
  return trial ? <section className='set-panel'><div className='set-spread'><h2>实际可读书目</h2><small role='status'>{count}</small></div>{rows}</section>
    : <SettingsOptions title={`实际可读书目 · ${count}`} standalone>{rows}</SettingsOptions>;
}

export function BookAccess({ api, books, book, users, groups }: {
  api: PrivateBookshelfApi; books: AdminBook[]; book: AdminBook; users: AdminUser[]; groups: BookGroup[];
}) {
  const [selected, setSelected] = useState('');
  const member = users.find((user) => user.role === 'member' && user.id === selected);
  const { result, refresh } = useAccessPreview(api, member ? { ...accessSettings(member), user_id: member.id } : null, books);
  const row = result?.books?.find(({ book_id }) => book_id === book.id);
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>检查成员访问权限</h2>
    <label className='pbs-admin-field'>选择成员
      <select aria-label='选择成员' value={selected} onChange={(event) => setSelected(event.target.value)}>
        <option value=''>选择要检查的成员</option>
        {users.filter((user) => user.role === 'member').map((user) => <option key={user.id} value={user.id}>{user.display_name || user.username}（{user.username}）</option>)}
      </select>
    </label>
    {member && <>
      <div aria-live='polite'>{row ? <AccessResult row={row} book={book} groups={groups} />
        : result?.error ? <p role='alert'>{result.error}</p>
        : result ? <p>服务端未返回此书的预览结果。</p> : <p>正在查询访问权限…</p>}</div>
      <div className='pbs-admin-actions'>
        <a href={memberHref(member.id)} className='pbs-admin-button'>管理此成员的权限</a>
        {result?.error && <button type='button' className='pbs-admin-button' onClick={refresh}>重试预览</button>}
      </div>
    </>}
    {!users.some((user) => user.role === 'member') && <AdminEmpty>暂无成员可供查询。</AdminEmpty>}
  </section>;
}

function useMemberDirectory(api: PrivateBookshelfApi, user?: AdminUser) {
  const [users, setUsers] = useState<AdminUser[]>(user ? [user] : []);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void api.adminUsers().then((result) => {
      if (active) setUsers(result);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [api, retry]);
  return { users, failed, refresh: () => setRetry((value) => value + 1) };
}

function MemberTrial({ api, user, books, groups }: { api: PrivateBookshelfApi; user: AdminUser; books: AdminBook[]; groups: BookGroup[] }) {
  const { users, failed, refresh } = useMemberDirectory(api, user);
  const [selected, setSelected] = useState(user.id);
  const member = users.find((item) => item.id === selected);
  return <SettingsPage title='权限试算' back={backToMembers}>
    <section className='set-panel'><label className='set-field'>选择成员<Select value={member?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
      {!member && <option value=''>选择成员</option>}{users.map((item) => <option key={item.id} value={item.id}>{memberName(item)}</option>)}
    </Select></label>{failed && <Button className='set-text' onClick={refresh}>重试读取成员</Button>}</section>
    {member && <MemberPreview key={member.id} api={api} input={{ ...accessSettings(member), user_id: member.id }} books={books} groups={groups} trial />}
  </SettingsPage>;
}

function AccountSecurity({ api, user, busy, mutate, settings, reload }: DetailProps & { user: AdminUser }) {
  const [confirm, setConfirm] = useState<'status' | 'role' | null>(null);
  const member = settings.members.find((item) => item.id === user.id);
  const admin = user.role === 'admin';
  const roleLabel = admin ? '降为普通成员' : '设为管理员';
  const statusLabel = user.disabled ? '启用账号' : '停用并撤销会话';
  const [feedback, setFeedback] = useState<string | null>(null);
  const [sessionCount, setSessionCount] = useState<number | null>();
  const [sessionRevision, setSessionRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.adminUsers(controller.signal).then((users) => {
      if (controller.signal.aborted) return;
      const count = users.find(({ id }) => id === user.id)?.active_session_count;
      setSessionCount(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null);
    }).catch(() => { if (!controller.signal.aborted) setSessionCount(null); });
    return () => controller.abort();
  }, [api, user.id, sessionRevision]);

  function refreshSessionCount() {
    setSessionCount(undefined);
    setSessionRevision((previous) => previous + 1);
  }

  const [refused, setRefused] = useState(false);
  async function changeAccount(change: 'role' | 'status') {
    setFeedback(null); setRefused(false);
    const disabled = !user.disabled;
    const input = change === 'status' ? { disabled } : admin ? { role: 'member', access_scope: 'selected' }
      : { role: 'admin', access_scope: 'all', age_limit: null };
    let lastAdmin = false;
    const saved = await mutate(async () => {
      try { await api.adminUpdateUser(user.id, input); }
      catch (failure) {
        if (!(failure instanceof ApiError) || failure.code !== 'last_admin') throw failure;
        lastAdmin = true;
      }
    }, '');
    if (saved) {
      setConfirm(null);
      setRefused(lastAdmin);
      if (!lastAdmin) {
        refreshSessionCount();
        setFeedback(change === 'role' ? '角色已修改。' : disabled ? '账号已停用并撤销会话。' : '账号已启用。');
        reload();
      }
    }
  }
  return <SettingsPage title={`${memberName(user)} · 账号安全`} back={backToMembers}>
    <section className='set-panel'>
      <p>{admin ? '管理员' : '普通成员'} · {user.disabled ? '已停用' : member?.status === 'pending' ? '待审批' : '已启用'}</p>
      <p role='status'>{sessionCount === undefined ? '正在读取有效会话数…' : sessionCount === null
        ? '有效会话数暂不可用。' : `${sessionCount} 个有效会话`}</p>
      {sessionCount === null && <Button className='set-text' onClick={refreshSessionCount}>重新读取有效会话数</Button>}
      {user.disabled && !localMethods(settings.methods).length && !member?.methods.includes('oidc')
        ? <p>该成员未关联统一账号。请先开启本地登录方式，再启用原账号并补办。</p>
        : <Button className={user.disabled ? 'set-primary' : 'set-text danger'} disabled={busy}
          onClick={() => {
            if (user.disabled && !admin) void changeAccount('status');
            else { setConfirm('status'); setRefused(false); setFeedback(null); }
          }}>{statusLabel}</Button>}
      {!user.disabled && member?.status !== 'pending' && <Button className='set-text' disabled={busy}
        onClick={() => { setConfirm('role'); setRefused(false); setFeedback(null); }}>{roleLabel}</Button>}
      {confirm && <>
        <p>{confirm === 'role' ? (admin ? '降级后仅保留指定书籍和分组的阅读权限。' : '管理员可管理全站并阅读全部上架书籍，适龄限制将移除。') + '角色变更将撤销全部会话。'
          : `${statusLabel} · ${memberName(user)}`}</p>
        {admin || confirm === 'role'
          ? <AdminConfirm api={api} className='set-primary red' disabled={busy} onConfirm={() => changeAccount(confirm)}>确认{confirm === 'role' ? roleLabel : statusLabel}</AdminConfirm>
          : <Button className='set-primary red' disabled={busy} onClick={() => void changeAccount(confirm)}>确认{statusLabel}</Button>}
        <Button className='set-text neutral' disabled={busy} onClick={() => setConfirm(null)}>取消</Button></>}
      {refused && <p role='alert' className='set-feedback error'>至少需要保留一名启用的管理员，无法执行此操作。</p>}
      {feedback && <small role='status' className='set-feedback'>{feedback}</small>}
    </section>
    {!confirm && <AdminMemberSecurity api={api} user={user} settings={settings} reload={reload} mutate={mutate} busy={busy} />}
  </SettingsPage>;
}

const toggle = (ids: string[], id: string, checked: boolean) => checked ? [...new Set([...ids, id])] : ids.filter((item) => item !== id);
const ageOptions = [6, 12, 16, 18];

type DetailProps = {
  api: PrivateBookshelfApi; user?: AdminUser; books: AdminBook[]; groups: BookGroup[];
  initialBookId?: string; busy: boolean; mutate: AdminMutation;
  settings: AuthSettings; reload: () => void; invite?: boolean;
  onCreate: (input: Record<string, unknown>) => void | Promise<void>;
};

export function MemberDetail(props: DetailProps) {
  const { user, api, books, groups, settings, invite, initialBookId } = props;
  if (!user && !(invite ? localMethods(settings.methods).length : settings.methods.includes('password'))) {
    return <SettingsPage title='成员与权限' back={backToMembers}><p>当前登录方式不支持此开户操作。</p></SettingsPage>;
  }
  if (!user && invite) {
    const book = books.find(({ id }) => id === initialBookId);
    return <SettingsPage title='邀请成员' back={backToMembers}>
      {book && <p>成员加入后，可在成员权限中单独授权《{book.title}》。</p>}
      <InviteForm api={api} settings={settings} close={() => { window.location.hash = 'invitations'; }} />
    </SettingsPage>;
  }
  const hash = typeof window !== 'undefined' ? window.location.hash : '';
  const prefix = user ? `${memberHref(user.id)}/` : '';
  const page = prefix && hash.startsWith(prefix) ? hash.slice(prefix.length) : undefined;
  if (user && page === 'account') return <AccountSecurity {...props} user={user} />;
  if (user && page === 'trial') return <MemberTrial api={api} user={user} books={books} groups={groups} />;
  return <MemberEditor {...props} />;
}

function MemberEditor({ api, user, books, groups, initialBookId, busy, mutate, onCreate }: DetailProps) {
  const initial = user ? accessSettings(user) : defaultAccess;
  const bookContext = !user && books.find(({ id }) => id === initialBookId);
  const [access, setAccess] = useState<AccessSettings>(initial);
  const [ageEnabled, setAgeEnabled] = useState(initial.age_limit !== null);
  const [age, setAge] = useState(initial.age_limit?.toString() ?? '12');
  const [customAge, setCustomAge] = useState(initial.age_limit !== null && !ageOptions.includes(initial.age_limit));
  const [username, setUsername] = useState(user?.username ?? '');
  const [displayName, setDisplayName] = useState(user?.display_name ?? '');
  const [password, setPassword] = useState('');
  const [query, setQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [feedback, setFeedback] = useState('');
  const { users } = useMemberDirectory(api, user);
  const [createAdmin, setCreateAdmin] = useState(false);
  const admin = user?.role === 'admin' || createAdmin;
  const canEditAccess = !!user && !admin;
  const renamed = user && user.username !== username.trim();
  const needsConfirmation = createAdmin || renamed;
  const formRef = useRef<HTMLFormElement>(null);
  const validAge = admin || !ageEnabled || (age !== '' && Number.isInteger(Number(age)) && Number(age) >= 0 && Number(age) <= 120);
  const authorization: AccessSettings = {
    ...access, age_limit: ageEnabled ? Number(age) : null, include_unknown: ageEnabled && access.include_unknown,
  };
  const preview = validAge ? { ...(createAdmin ? { ...defaultAccess, access_scope: 'all' as const } : admin ? initial : authorization), user_id: user?.id } : null;
  const dirty = createAdmin || username !== (user?.username ?? '') || displayName !== (user?.display_name ?? '') || !!password ||
    JSON.stringify(authorization) !== JSON.stringify(initial);
  const duplicate = users.some((item) => item.id !== user?.id && item.username === username.trim());
  const valid = !!username.trim() && !duplicate && validAge && (!!user || password.length >= 8);
  const set = (patch: Partial<AccessSettings>) => { setAccess((old) => ({ ...old, ...patch })); setFeedback(''); };
  const reset = () => {
    setCreateAdmin(false); setAccess(initial); setAgeEnabled(initial.age_limit !== null); setAge(initial.age_limit?.toString() ?? '12');
    setCustomAge(initial.age_limit !== null && !ageOptions.includes(initial.age_limit));
    setUsername(user?.username ?? ''); setDisplayName(user?.display_name ?? ''); setPassword(''); setFeedback('');
  };
  async function saveMember() {
    if (!valid || busy || !formRef.current?.reportValidity()) return;
    const identity = { username: username.trim(), display_name: displayName.trim() || username.trim() };
    if (user) {
      const accessChanged = !admin && JSON.stringify(authorization) !== JSON.stringify(initial);
      if (await mutate(() => api.adminUpdateUser(user.id, accessChanged ? { ...identity, ...authorization } : identity), '')) {
        setUsername(identity.username); setDisplayName(identity.display_name);
        setFeedback('保存成员成功。');
      }
    } else await onCreate({ ...identity, ...(createAdmin ? { role: 'admin' } : { role: 'member', ...defaultAccess }), password });
  }
  return <SettingsPage title={user ? '编辑成员' : '添加成员'} back={backToMembers}>
    {!user && <section className='set-panel'>
      <SettingsCheck checked={createAdmin} disabled={busy} onChange={setCreateAdmin}>创建管理员账号</SettingsCheck>
      {createAdmin ? <p className='set-feedback error'>该账号将有权管理全站并访问全部上架书籍。</p>
        : <small>普通成员开户时无书籍权限。开户后可在成员权限中{bookContext ? <>单独授权《{bookContext.title}》</> : '单独授权'}。</small>}
    </section>}
    {renamed && <p>修改用户名会撤销该账号的所有会话。</p>}
    <form ref={formRef} className='set-stack' onSubmit={(event) => {
      event.preventDefault();
      if (!needsConfirmation) void saveMember();
    }}>
      <fieldset disabled={busy} className='set-stack'>
        <section className='set-panel'>
          <label className='set-field'>账号名称<Input autoComplete='off' name='username' required maxLength={100} value={username} onChange={(e) => { setUsername(e.target.value); setFeedback(''); }} /></label>
          {duplicate && <small role='alert' className='set-feedback error'>账号名称已存在。</small>}
          {user?.role === 'admin' && <p>管理员可访问全部上架书籍。</p>}
          {canEditAccess && <label className='set-field'>访问范围<Select value={access.access_scope} onChange={(e) => set({ access_scope: e.target.value === 'all' ? 'all' : 'selected' })}>
            <option value='all'>全部</option><option value='selected'>指定</option></Select></label>}
          <SettingsOptions title='显示名称' defaultOpen={!!user?.display_name && user.display_name !== user.username}>
            <label className='set-field'>显示名称<Input name='display_name' maxLength={100} value={displayName} onChange={(e) => { setDisplayName(e.target.value); setFeedback(''); }} /></label>
          </SettingsOptions>
        </section>
        {canEditAccess && access.access_scope === 'selected' && <section className='set-panel'>
          <h2>书籍分组</h2>
          {groups.map((group) => <SettingsCheck key={group.id} checked={access.allowed_group_ids.includes(group.id)} disabled={busy}
            onChange={(checked) => set({ allowed_group_ids: toggle(access.allowed_group_ids, group.id, checked) })}>{group.name}</SettingsCheck>)}
          {!groups.length && <small>暂无书籍分组。</small>}
          <SettingsOptions title={`直接授权 · ${books.filter((book) => access.allowed_book_ids.includes(book.id)).length} 本`} defaultOpen={access.allowed_book_ids.length > 0}>
            {books.length > 32 && <><label className='set-field'><Input type='search' aria-label='查找可选书籍' placeholder='搜索书名或作者' value={query} onChange={(e) => setQuery(e.target.value)} /></label>
              <SettingsCheck checked={onlySelected} disabled={busy} onChange={setOnlySelected}>仅显示已选（{access.allowed_book_ids.length}）</SettingsCheck></>}
            <SettingsWindow key={`${query}/${onlySelected}`} items={books.filter((book) => (!onlySelected || access.allowed_book_ids.includes(book.id)) && matchesSearch(query, book.title, book.author))} label='直接授权书籍' rowHeight={56} height={308}
              render={(book) => <SettingsCheck checked={access.allowed_book_ids.includes(book.id)} disabled={busy}
                onChange={(checked) => set({ allowed_book_ids: toggle(access.allowed_book_ids, book.id, checked) })}>{book.title}{!book.enabled && <small> · 未上架</small>}</SettingsCheck>} />
            {!books.length && <small>书库暂无书籍。</small>}
          </SettingsOptions>
        </section>}
        {canEditAccess && <section className='set-panel'>
          <SettingsCheck checked={ageEnabled} disabled={busy} onChange={(checked) => { setAgeEnabled(checked); set({ include_unknown: false }); }}>开启年龄限制</SettingsCheck>
          {ageEnabled && <><label className='set-field'>适龄上限<Select value={customAge ? 'custom' : age} onChange={(e) => {
            setCustomAge(e.target.value === 'custom'); if (e.target.value !== 'custom') setAge(e.target.value); setFeedback('');
          }}>{ageOptions.map((value) => <option key={value} value={value}>{value}</option>)}<option value='custom'>自定义</option></Select></label>
            {customAge && <label className='set-field'>自定义年龄上限<Input type='number' min={0} max={120} required value={age} onChange={(e) => { setAge(e.target.value); setFeedback(''); }} /></label>}
            <SettingsCheck checked={access.include_unknown} disabled={busy} onChange={(checked) => set({ include_unknown: checked })}>允许未标注适龄的书</SettingsCheck></>}
        </section>}
        {!user && <section className='set-panel'><label className='set-field'>初始口令（至少 8 字符）<Input name='password' type='password' autoComplete='new-password' maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} /></label></section>}
        <MemberPreview api={api} input={preview} books={books} groups={groups} />
        {needsConfirmation
          ? <AdminConfirm api={api} className='set-primary' disabled={!valid || busy} onConfirm={saveMember}>保存成员</AdminConfirm>
          : <Button type='submit' className='set-primary' disabled={!valid || busy}>保存成员</Button>}
        {feedback && <small role='status' className='set-feedback'>{feedback}</small>}
        {dirty && <Button type='button' className='set-text' onClick={reset}>放弃草稿</Button>}
      </fieldset>
    </form>
    {user && <a href={`${memberHref(user.id)}/account`} className='set-text'>账号安全</a>}
  </SettingsPage>;
}
