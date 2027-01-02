import { Button, Input } from '@headlessui/react';
import { Folder, FolderPlus, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import type { AdminBook, AdminUser, BookCategory, BookGroup, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AdminEmpty, ConfirmAction, matchesSearch, useAdminPage, type AdminMutation } from './AdminUi';
import { LibraryAction, LibraryOptions, LibraryPage } from './AdminLibraryUi';
import { accessSettings } from './AdminMembers';

export function groupHref(id: string) { return `#collections/groups/${encodeURIComponent(id)}`; }

type CategoryActions = {
  create: (input: { name: string }) => Promise<unknown>;
  update: (id: string, input: { name: string }) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

function eligible(user: AdminUser) {
  return user.role === 'member' && accessSettings(user).access_scope === 'selected';
}

function CategoryEditor({ category, categories, categoryActions, busy, mutate, back }: {
  category?: BookCategory; categories: BookCategory[]; categoryActions: CategoryActions;
  busy: boolean; mutate: AdminMutation; back: () => void;
}) {
  const [draft, setDraft] = useState(category?.name ?? '');
  const name = draft.trim();
  const duplicate = name === '未分类' || categories.some((item) => item.id !== category?.id && item.name === name);
  return <LibraryPage title={category ? '编辑分类' : '新增分类'} back={<Button className='library-subtle' onClick={back}>返回分类与分组</Button>}>
    <form className='pbs-admin-stack' onSubmit={async (event) => {
      event.preventDefault();
      if (busy || !name || duplicate) return;
      const saved = category ? await mutate(() => categoryActions.update(category.id, { name }), '分类已保存。')
        : await mutate(() => categoryActions.create({ name }), '分类已创建。');
      if (saved) back();
    }}>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <label className='pbs-admin-field'>分类名称<Input required maxLength={100} disabled={busy} value={draft} onChange={(e) => setDraft(e.target.value)} /></label>
        {duplicate && <p role='alert'>名称已使用，请更换。</p>}
      </section>
      <Button type='submit' className='pbs-admin-button primary' disabled={busy || !name || duplicate}>保存分类</Button>
      {draft !== (category?.name ?? '') && <Button type='button' className='library-subtle' disabled={busy} onClick={() => setDraft(category?.name ?? '')}>放弃草稿</Button>}
    </form>
    {category && <LibraryOptions title='管理分类'>
      <ConfirmAction label='删除分类' confirm='确认删除分类' disabled={busy} onConfirm={async () => {
        const removed = await mutate(() => categoryActions.remove(category.id), '分类已删除。');
        if (removed) back();
        return removed;
      }}>删除分类「{category.name}」后，现有书籍将变为未分类。</ConfirmAction>
    </LibraryOptions>}
  </LibraryPage>;
}

export function AdminCollections({ books, categories, groups, users, categoryActions, busy, mutate }: {
  books: AdminBook[]; categories: BookCategory[]; groups: BookGroup[]; users?: AdminUser[];
  categoryActions: CategoryActions; busy: boolean; mutate: AdminMutation;
}) {
  const [editing, edit] = useState<BookCategory | 'new'>();
  const categoryPage = useAdminPage(categories, 'categories');
  const groupPage = useAdminPage(groups, 'groups');
  if (editing) return <CategoryEditor category={editing === 'new' ? undefined : editing} categories={categories}
    categoryActions={categoryActions} busy={busy} mutate={mutate} back={() => edit(undefined)} />;
  const counts = new Map<string, number>();
  for (const book of books) if (book.category_id) counts.set(book.category_id, (counts.get(book.category_id) ?? 0) + 1);
  const grants = new Map<string, number>();
  for (const user of users ?? []) if (eligible(user)) {
    for (const id of accessSettings(user).allowed_group_ids) grants.set(id, (grants.get(id) ?? 0) + 1);
  }
  return <LibraryPage title='分类与分组'>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <header><h2>分类</h2><Button className='library-subtle' disabled={busy} onClick={() => edit('new')}>
        <FolderPlus size={19} aria-hidden />新增分类</Button></header>
      <small>用于浏览和筛选，不改变访问权限。</small>
      {categoryPage.renderRows(item => item.id, (item) => <LibraryAction key={item.id} icon={Folder} title={item.name}
        hint={`${counts.get(item.id) ?? 0} 本`} disabled={busy} onClick={() => edit(item)} />)}
      {categoryPage.pagination}
      {!categories.length && <AdminEmpty>暂无分类。新建后可在书籍资料中选用。</AdminEmpty>}
    </section>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <header><h2>书籍分组</h2><a className='library-subtle' href='#new-group'><FolderPlus size={19} aria-hidden />新增分组</a></header>
      <small>向成员授权组内上架书籍，可跨分类。</small>
      {groupPage.renderRows(group => group.id, (group) => <LibraryAction key={group.id} icon={Users} title={group.name} href={groupHref(group.id)}
        hint={`${group.book_ids.length} 本${users ? ` · ${grants.get(group.id) ?? 0} 位成员` : ''}`} />)}
      {groupPage.pagination}
      {!groups.length && <AdminEmpty>暂无书籍分组。新建后可分配给成员。</AdminEmpty>}
    </section>
  </LibraryPage>;
}

function GroupPicker({ title, options, selected, change, members }: {
  title: string; options: { id: string; label: string; detail?: string }[]; selected: Set<string>;
  change: (next: Set<string>) => void; members?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState(false);
  const visible = options.filter(({ id, label, detail }) => (!only || selected.has(id)) && matchesSearch(query, label, detail));
  const { pageRows, pagination, renderRows, mobile } = useAdminPage(visible, JSON.stringify([query, only]));
  return <section className='pbs-admin-panel pbs-admin-stack' aria-label={title}>
    <h2>{title} · {selected.size}</h2>
    {members && <small>仅列出指定范围的成员。全部上架书权限和适龄限制保持不变。</small>}
    {options.length > 5 && <div className='pbs-admin-toolbar'>
      <Input type='search' aria-label={members ? '查找可选成员' : '查找可选书籍'} placeholder={members ? '搜索账号或称呼' : '搜索书名或作者'}
        value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
      <label className='pbs-admin-check'><Input type='checkbox' checked={only} onChange={(e) => setOnly(e.target.checked)} />仅显示已选</label>
    </div>}
    <div className='pbs-admin-stack' key={`${query}-${only}-${pageRows[0]?.id}`} style={mobile ? { paddingInline: 3 } : { maxHeight: 300, overflowY: 'auto', paddingInline: 3 }}>
    {renderRows(item => item.id, ({ id, label, detail }) => <label key={id} className='pbs-admin-check'>
      <Input type='checkbox' checked={selected.has(id)} onChange={(event) => {
        const next = new Set(selected);
        if (event.target.checked) next.add(id); else next.delete(id);
        change(next);
      }} />
      <span>{label}{detail && <small> · {detail}</small>}</span>
    </label>, 52)}
    </div>
    {pagination}
    {!visible.length && <AdminEmpty>{members ? '没有可选成员。' : '没有符合条件的书籍。'}</AdminEmpty>}
  </section>;
}

type GroupAccess = {
  api: Pick<PrivateBookshelfApi, 'adminUsers' | 'adminUpdateUser' | 'adminCreateBookGroup' | 'adminUpdateBookGroup'>;
  users: AdminUser[]; groups: BookGroup[]; mutate: AdminMutation;
};
type GroupProps = {
  group?: BookGroup; books: AdminBook[]; busy: boolean; remove?: () => Promise<boolean>;
} & ({ access: GroupAccess; save?: never; granteeCount?: never } | {
  access?: undefined; granteeCount: number; save: (input: { name: string; book_ids: string[] }) => void;
});

export function GroupDetail({ group, granteeCount, books, busy, save, remove, access }: GroupProps) {
  const members = access?.users.filter(eligible) ?? [];
  const granted = members.filter((member) => group && accessSettings(member).allowed_group_ids.includes(group.id)).map((member) => member.id);
  const [baseline, setBaseline] = useState(() => new Set(granted));
  const [selected, setSelected] = useState(() => new Set(group?.book_ids));
  const [recipients, setRecipients] = useState(() => new Set(granted));
  const [draft, setDraft] = useState(group?.name ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<string[]>([]);
  const savedId = useRef(group?.id);
  const name = draft.trim();
  const duplicate = access?.groups.some((item) => item.id !== savedId.current && item.name === name);
  const disabled = busy || saving;
  const changes = [...new Set([...baseline, ...recipients, ...unconfirmed])].filter((id) =>
    baseline.has(id) !== recipients.has(id) || unconfirmed.includes(id));
  const dirty = draft !== (group?.name ?? '') || changes.length > 0 || selected.size !== (group?.book_ids.length ?? 0) || group?.book_ids.some((id) => !selected.has(id));

  async function submit() {
    if (disabled || !name || duplicate) return;
    const input = { name, book_ids: [...selected] };
    if (!access) return save(input);
    const { api, mutate } = access;
    const route = window.location.hash;
    setSaving(true);
    setError('');
    let partial = false;
    try {
      const ok = await mutate(async () => {
        const latest = changes.length ? new Map((await api.adminUsers()).map((user) => [user.id, user])) : new Map<string, AdminUser>();
        for (const id of changes) {
          const member = latest.get(id);
          if (!member || !eligible(member)) { setError('成员范围已变化，请重新打开分组核对。'); throw new Error('member changed'); }
        }
        if (savedId.current) await api.adminUpdateBookGroup(savedId.current, input);
        else savedId.current = (await api.adminCreateBookGroup(input)).id;
        const groupId = savedId.current;
        // Group and member updates are separate API writes. Keep the created ID and
        // re-read grants on retry so a partial save never creates a second group.
        try {
          for (const id of changes) {
            const current = accessSettings(latest.get(id)!).allowed_group_ids;
            const grant = recipients.has(id);
            if (current.includes(groupId) === grant) continue;
            await api.adminUpdateUser(id, { allowed_group_ids: grant ? [...current, groupId] : current.filter((key) => key !== groupId) });
          }
        } catch { partial = true; }
      }, '分组已保存。');
      if (!ok) return;
      if (partial) {
        setUnconfirmed(changes);
        setError('分组已保存，成员授权尚未全部确认。请核对后重新保存。');
        return;
      }
      setUnconfirmed([]);
      setBaseline(new Set(recipients));
      if (!group && savedId.current && window.location.hash === route) window.location.hash = groupHref(savedId.current);
    } finally { setSaving(false); }
  }

  return <LibraryPage title={group ? '编辑分组' : '新增分组'} back={<a href='#collections'>返回分类与分组</a>}>
    <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <fieldset className='pbs-admin-stack' disabled={disabled}>
        <section className='pbs-admin-panel pbs-admin-stack'>
          {group && <h2>{group.name}</h2>}
          <label className='pbs-admin-field'>分组名称<Input required maxLength={100} value={draft} onChange={(e) => setDraft(e.target.value)} /></label>
          {duplicate && <p role='alert'>名称已使用，请更换。</p>}
        </section>
        <GroupPicker title='组内书籍' selected={selected} change={setSelected} options={books.map((book) => ({
          id: book.id, label: book.title + (book.enabled ? '' : '（已下架）'), detail: book.author,
        }))} />
        {access ? <GroupPicker title='授权成员' members selected={recipients} change={setRecipients} options={members.map((user) => ({
          id: user.id, label: (user.display_name || user.username) + (user.disabled ? '（已停用）' : ''),
          detail: user.display_name && user.username !== user.display_name ? user.username : undefined,
        }))} /> : <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>授权成员 · {granteeCount}</h2><small>在成员的指定范围中选择分组，适龄限制保持不变。</small>
          <a href='#users'>成员与权限</a>
        </section>}
        {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
        <Button type='submit' className='pbs-admin-button primary' disabled={disabled || !name || duplicate}>{saving ? '正在保存…' : '保存分组'}</Button>
        {dirty && !error && <Button type='button' className='library-subtle' onClick={() => {
          setDraft(group?.name ?? ''); setSelected(new Set(group?.book_ids)); setRecipients(new Set(baseline));
        }}>放弃草稿</Button>}
      </fieldset>
    </form>
    {remove && <LibraryOptions title='管理分组'>
      <ConfirmAction label='删除分组' confirm='确认删除分组' disabled={disabled} onConfirm={remove}>
        仅撤销此分组的授权。其他分组授予的权限和直接授权仍然有效。
      </ConfirmAction>
    </LibraryOptions>}
  </LibraryPage>;
}
