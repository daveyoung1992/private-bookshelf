import { useEffect, useState } from 'react';
import {
  ApiError, type AccessPreview, type AccessSettings, type AdminBook, type AdminUser,
  type BookGroup, type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, BookPicker, ConfirmAction, matchesSearch, type AdminMutation } from './AdminUi';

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

export function AdminMembers({ users }: { users: AdminUser[] }) {
  const [search, setSearch] = useState('');
  const visible = users.filter((user) => matchesSearch(search, user.username, user.display_name));
  return <>
    <AdminTitle title='成员与权限' description='管理账号，查看每位成员可以阅读的书籍。'
      actions={<a href='#new-user' className='pbs-admin-button primary'>新增成员</a>} />
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='成员列表'>
      <div className='pbs-admin-toolbar'><input type='search' aria-label='搜索成员' placeholder='搜索账号或称呼'
        value={search} onChange={(event) => setSearch(event.target.value)} /></div>
      {visible.length ? <AdminTable headings={['成员', '访问范围', '年龄限制', '状态', '操作']}>
        {visible.map((user) => {
          const access = accessSettings(user);
          return <tr key={user.id}>
            <td><a href={memberHref(user.id)}>{user.display_name || user.username}</a>
              {user.display_name && user.display_name !== user.username && <div><small>{user.username}</small></div>}
            </td>
            <td>{user.role === 'admin' ? '管理员' : access.access_scope === 'all' ? '全部上架书籍' : '指定书籍和分组'}</td>
            <td>{access.age_limit === null ? '不限' : `${access.age_limit} 岁`}</td>
            <td><AdminStatus active={!user.disabled}>{user.disabled ? '停用' : '启用'}</AdminStatus></td>
            <td><a href={memberHref(user.id)} className='pbs-admin-button' aria-label={`管理成员 ${user.username}`}>管理</a></td>
          </tr>;
        })}
      </AdminTable> : <AdminEmpty>{users.length ? '没有符合条件的成员。' : '暂无成员。'}</AdminEmpty>}
    </section>
  </>;
}

const defaultAccess: AccessSettings = {
  access_scope: 'all', age_limit: null, include_unknown: false, allowed_book_ids: [], allowed_group_ids: [],
};

type PreviewInput = AccessSettings & { user_id?: string };
type PreviewResult = { inputs: string; books?: AccessPreview[]; error?: string };

function useAccessPreview(api: PrivateBookshelfApi, input: PreviewInput | null, data: AdminBook[]) {
  const inputs = input ? JSON.stringify(input) : '';
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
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

function MemberPreview({ api, input, books, groups }: {
  api: PrivateBookshelfApi; input: PreviewInput | null; books: AdminBook[]; groups: BookGroup[];
}) {
  const { result, refresh } = useAccessPreview(api, input, books);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const byId = new Map(books.map((book) => [book.id, book]));
  const visible = result?.books?.flatMap((row) => {
    const book = byId.get(row.book_id);
    return book && matchesSearch(query, book.title, book.author) ? [{ row, book }] : [];
  });
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>可读范围预览</h2>
    <p className='pbs-admin-message'>预览根据当前表单计算。保存权限后，成员的可读范围才会更新。</p>
    {!input ? <AdminEmpty>请填写有效的年龄上限。</AdminEmpty> : !result ? <p role='status'>正在计算可读范围…</p>
      : result.error ? <><p role='alert' className='pbs-admin-message error'>{result.error}</p>
        <button type='button' className='pbs-admin-button' onClick={refresh}>重试预览</button></>
      : <>
        <p role='status'>可读 {result.books?.filter((row) => row.readable).length ?? 0} 本</p>
        {!!books.length && <input type='search' aria-label='搜索预览书籍' placeholder='搜索预览中的书籍' value={query}
          onChange={(event) => { setQuery(event.target.value); setLimit(30); }} />}
        {visible?.length ? <AdminTable headings={['书籍', '预览结果']}>
          {visible.slice(0, limit).map(({ row, book }) => <tr key={book.id}>
            <td>{book.title}</td><td><AccessResult row={row} book={book} groups={groups} /></td>
          </tr>)}
        </AdminTable> : <AdminEmpty>{books.length ? '没有符合条件的书籍。' : '书库暂无书籍。'}</AdminEmpty>}
        {!!visible && visible.length > limit && <button type='button' className='pbs-admin-button'
          onClick={() => setLimit((value) => value + 30)}>显示更多</button>}
      </>}
  </section>;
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

export function MemberDetail({ api, user, books, groups, initialBookId, busy, mutate, onCreate }: {
  api: PrivateBookshelfApi; user?: AdminUser; books: AdminBook[]; groups: BookGroup[];
  initialBookId?: string; busy: boolean; mutate: AdminMutation;
  onCreate: (input: Record<string, unknown>) => void;
}) {
  const initial = user ? accessSettings(user) : defaultAccess;
  const [access, setAccess] = useState<AccessSettings>(() => initialBookId
    ? { ...initial, access_scope: 'selected', allowed_book_ids: [initialBookId] } : initial);
  const [ageEnabled, setAgeEnabled] = useState(initial.age_limit !== null);
  const [age, setAge] = useState(initial.age_limit?.toString() ?? '');
  const [reset, setReset] = useState(false);
  const [disableResult, setDisableResult] = useState<'disabled' | 'last_admin' | null>(null);
  const admin = user?.role === 'admin';
  const validAge = !ageEnabled || (age !== '' && Number.isInteger(Number(age)) && Number(age) >= 0 && Number(age) <= 120);
  const authorization: AccessSettings = {
    ...access, age_limit: ageEnabled ? Number(age) : null, include_unknown: ageEnabled && access.include_unknown,
  };
  const preview = validAge ? { ...authorization, user_id: user?.id } : null;
  return <>
    <AdminTitle title={user ? `管理 ${user.display_name || user.username} 的账号` : '新增成员'}
      description={user ? '成员与权限 / 账号详情' : '创建账号并设置可读范围。'}
      actions={<a href='#users' className='pbs-admin-button'>返回成员列表</a>} />
    <div className='pbs-admin-grid detail'>
      <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
        event.preventDefault();
        if (!validAge) return;
        const fields = new FormData(event.currentTarget);
        const username = String(fields.get('username') ?? '').trim();
        const display_name = String(fields.get('display_name') ?? '').trim();
        if (!username) return;
        const identity = { username, display_name: display_name || username };
        setDisableResult(null);
        if (user) void mutate(() => api.adminUpdateUser(user.id, admin ? identity : { ...identity, ...authorization }), '成员设置已保存。');
        else onCreate({ ...identity, ...authorization, password: fields.get('password') });
      }}>
        <h2>账号与访问权限</h2>
        <fieldset disabled={busy} className='pbs-admin-stack'>
          <div className='pbs-admin-form-grid'>
            <label className='pbs-admin-field'>用户名<input name='username' autoComplete='off' defaultValue={user?.username} required maxLength={100} /></label>
            <label className='pbs-admin-field'>显示名称<input name='display_name' defaultValue={user?.display_name} maxLength={100} /></label>
          </div>
          {!user && <label className='pbs-admin-field'>密码<input name='password' type='password' autoComplete='new-password' required minLength={8} maxLength={200} /></label>}
          {admin ? <p className='pbs-admin-message'>管理员可访问全部上架书籍。</p> : <>
            <label className='pbs-admin-field'>访问范围<select aria-label='访问范围' value={access.access_scope} onChange={(event) => {
              const access_scope = event.target.value === 'selected' ? 'selected' : 'all';
              setAccess((current) => ({ ...current, access_scope }));
            }}><option value='all'>全部上架书籍</option><option value='selected'>指定书籍和分组</option></select></label>
            {access.access_scope === 'selected' && <div className='pbs-admin-inset pbs-admin-stack'>
              <h3>书籍分组</h3>
              {groups.length ? <div className='pbs-admin-options'>{groups.map((group) => <label className='pbs-admin-check' key={group.id}>
                <input type='checkbox' checked={access.allowed_group_ids.includes(group.id)} onChange={(event) => {
                  const checked = event.target.checked;
                  setAccess((current) => ({ ...current, allowed_group_ids: checked
                    ? [...current.allowed_group_ids, group.id] : current.allowed_group_ids.filter((id) => id !== group.id) }));
                }} /><span>{group.name} <small>· {group.book_ids.length} 本</small></span>
              </label>)}</div> : <p className='pbs-admin-caption'>暂无书籍分组。</p>}
              <h3>直接授权</h3>
              <BookPicker books={books} selected={access.allowed_book_ids}
                onChange={(allowed_book_ids) => setAccess((current) => ({ ...current, allowed_book_ids }))} />
            </div>}
            <div className='pbs-admin-inset pbs-admin-stack'>
              <label className='pbs-admin-check'><input type='checkbox' checked={ageEnabled} onChange={(event) => {
                setAgeEnabled(event.target.checked);
                setAccess((current) => ({ ...current, include_unknown: false }));
              }} />开启年龄限制</label>
              {ageEnabled && <>
                <label className='pbs-admin-field'>年龄上限<input type='number' min={0} max={120} required value={age}
                  onChange={(event) => setAge(event.target.value)} /></label>
                <label className='pbs-admin-check'><input type='checkbox' checked={access.include_unknown} onChange={(event) => {
                  const include_unknown = event.target.checked;
                  setAccess((current) => ({ ...current, include_unknown }));
                }} />允许未标注适龄的书</label>
              </>}
            </div>
          </>}
          <button type='submit' className='pbs-admin-button primary'>{user ? '保存权限' : '创建用户'}</button>
        </fieldset>
      </form>
      <div>
        <MemberPreview api={api} input={preview} books={books} groups={groups} />
        {user && <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>账号状态</h2>
          <div className='pbs-admin-actions'>
            <AdminStatus active={!user.disabled}>{user.disabled ? '已停用' : '已启用'}</AdminStatus>
            <button type='button' className='pbs-admin-button' disabled={busy} aria-expanded={reset}
              onClick={() => setReset(!reset)}>重置密码</button>
            {user.disabled ? <button type='button' className='pbs-admin-button' disabled={busy}
              onClick={() => {
                setDisableResult(null);
                void mutate(() => api.adminUpdateUser(user.id, { disabled: false }), '账号已启用。');
              }}>启用账号</button>
              : <ConfirmAction label='停用账号' confirm='确认停用' disabled={busy}
                onConfirm={() => mutate(async () => {
                  setDisableResult(null);
                  try {
                    await api.adminUpdateUser(user.id, { disabled: true });
                    setDisableResult('disabled');
                  } catch (error) {
                    if (!(error instanceof ApiError) || error.code !== 'last_admin') throw error;
                    // Let the shared mutation flow refresh the member list after the refusal.
                    setDisableResult('last_admin');
                  }
                }, '')}>
                停用账号会结束该账号的现有会话。
              </ConfirmAction>}
          </div>
          {disableResult === 'last_admin' && <p role='alert' className='pbs-admin-message error'>至少需要保留一名启用的管理员，无法停用此账号。</p>}
          {disableResult === 'disabled' && <p role='status' className='pbs-admin-message'>账号已停用。</p>}
          {reset && <form className='pbs-admin-inset pbs-admin-stack' onSubmit={async (event) => {
            event.preventDefault();
            setDisableResult(null);
            const password = new FormData(event.currentTarget).get('password');
            if (await mutate(() => api.adminUpdateUser(user.id, { password }), '密码已重置。')) setReset(false);
          }}>
            <p>重置密码会结束该账号的现有会话。</p>
            <fieldset disabled={busy} className='pbs-admin-stack'>
              <label className='pbs-admin-field'>新密码<input name='password' type='password' autoComplete='new-password' required minLength={8} maxLength={200} /></label>
              <div className='pbs-admin-actions'>
                <button type='submit' className='pbs-admin-button danger'>确认重置密码</button>
                <button type='button' className='pbs-admin-button' onClick={() => setReset(false)}>取消</button>
              </div>
            </fieldset>
          </form>}
        </section>}
      </div>
    </div>
  </>;
}
