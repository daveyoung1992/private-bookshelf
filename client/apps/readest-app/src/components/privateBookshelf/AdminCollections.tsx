import { useState } from 'react';
import type { AdminBook, BookCategory, BookGroup } from '@/services/privateBookshelf';
import { AdminEmpty, AdminTable, AdminTitle, BookPicker, ConfirmAction, type AdminMutation } from './AdminUi';

export function groupHref(id: string) { return `#collections/groups/${encodeURIComponent(id)}`; }

type CategoryActions = {
  create: (input: { name: string }) => Promise<unknown>;
  update: (id: string, input: { name: string }) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

export function AdminCollections({ books, categories, groups, categoryActions, busy, mutate }: {
  books: AdminBook[];
  categories: BookCategory[];
  groups: BookGroup[];
  categoryActions: CategoryActions;
  busy: boolean;
  mutate: AdminMutation;
}) {
  const [editCategory, setEditCategory] = useState<BookCategory | 'new' | null>(null);
  const categoryCounts = new Map<string, number>();
  for (const book of books) {
    if (book.category_id) categoryCounts.set(book.category_id, (categoryCounts.get(book.category_id) ?? 0) + 1);
  }
  return <>
    <AdminTitle title='分类与分组' description='分类用于浏览和筛选，书籍分组用于分配成员权限。'
      actions={<a className='pbs-admin-button' href='#books'>返回书库</a>} />
    <div className='pbs-admin-grid'>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-toolbar'><h2>分类</h2>
          <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => setEditCategory('new')}>新增分类</button>
        </div>
        {editCategory && <form className='pbs-admin-inset pbs-admin-stack' key={editCategory === 'new' ? 'new' : editCategory.id}
          onSubmit={async (event) => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
            if (!name) return;
            const saved = editCategory === 'new'
              ? await mutate(() => categoryActions.create({ name }), '分类已创建。')
              : await mutate(() => categoryActions.update(editCategory.id, { name }), '分类已保存。');
            if (saved) setEditCategory(null);
          }}>
          <fieldset disabled={busy} className='pbs-admin-stack'>
            <label className='pbs-admin-field'>分类名称<input name='name' required maxLength={100}
              defaultValue={editCategory === 'new' ? '' : editCategory.name} /></label>
            <div className='pbs-admin-actions'>
              <button type='submit' className='pbs-admin-button primary'>保存分类</button>
              <button type='button' className='pbs-admin-button' onClick={() => setEditCategory(null)}>取消</button>
            </div>
          </fieldset>
        </form>}
        {categories.length ? <AdminTable headings={['名称', '书籍数', '操作']}>
          {categories.map((category) => <tr key={category.id}>
            <td>{category.name}</td><td>{categoryCounts.get(category.id) ?? 0}</td>
            <td><div className='pbs-admin-actions'>
              <button type='button' className='pbs-admin-button' disabled={busy} aria-label={`编辑分类 ${category.name}`}
                onClick={() => setEditCategory(category)}>编辑</button>
              <ConfirmAction label='删除分类' confirm='确认删除分类' disabled={busy} onConfirm={async () => {
                const removed = await mutate(() => categoryActions.remove(category.id), '分类已删除。');
                if (removed && editCategory !== 'new' && editCategory?.id === category.id) setEditCategory(null);
                return removed;
              }}>删除分类「{category.name}」后，现有书籍将变为未分类。</ConfirmAction>
            </div></td>
          </tr>)}
        </AdminTable> : <AdminEmpty>暂无分类。新建后可在书籍资料中选用。</AdminEmpty>}
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-toolbar'><h2>书籍分组</h2>
          <a className='pbs-admin-button primary' href='#new-group'>新增分组</a>
        </div>
        {groups.length ? <AdminTable headings={['名称', '书籍数', '操作']}>
          {groups.map((group) => <tr key={group.id}>
            <td><a href={groupHref(group.id)}>{group.name}</a></td><td>{group.book_ids.length}</td>
            <td><a href={groupHref(group.id)} className='pbs-admin-button' aria-label={`管理分组 ${group.name}`}>管理</a></td>
          </tr>)}
        </AdminTable> : <AdminEmpty>暂无书籍分组。新建后可分配给成员。</AdminEmpty>}
      </section>
    </div>
  </>;
}

export function GroupDetail({ group, granteeCount, books, busy, save, remove }: {
  group?: BookGroup;
  granteeCount: number;
  books: AdminBook[];
  busy: boolean;
  save: (input: { name: string; book_ids: string[] }) => void;
  remove?: () => Promise<boolean>;
}) {
  const [selected, setSelected] = useState(group?.book_ids ?? []);
  return <>
    <AdminTitle title={group?.name ?? '新增书籍分组'} description='分组中的书籍可通过成员权限统一分配。'
      actions={<a href='#collections' className='pbs-admin-button'>返回分类与分组</a>} />
    <div className='pbs-admin-grid detail'>
      <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
        event.preventDefault();
        const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
        if (name) save({ name, book_ids: selected });
      }}>
        <h2>组内书籍</h2>
        <fieldset className='pbs-admin-stack' disabled={busy}>
          <label className='pbs-admin-field'>分组名称<input name='name' required maxLength={100} defaultValue={group?.name} /></label>
          <BookPicker books={books} selected={selected} onChange={setSelected} />
          <button type='submit' className='pbs-admin-button primary'>保存分组</button>
        </fieldset>
      </form>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>授权影响</h2>
        <p className='pbs-admin-caption'>{group ? `当前有 ${granteeCount} 位成员的指定范围包含此分组。` : '保存后可在成员的访问范围中选用此分组。'}</p>
        {remove && <ConfirmAction label='删除分组' confirm='确认删除分组' disabled={busy} onConfirm={remove}>
          删除此分组会移除通过该分组取得的授权。其他分组授予的权限和直接授权仍然有效。
        </ConfirmAction>}
      </section>
    </div>
  </>;
}
