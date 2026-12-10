import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AdminBook, BookCategory, BookDeletionInput, BookGroup } from '@/services/privateBookshelf';
import {
  AdminEmpty, AdminStatus, AdminTable, AdminTitle, ConfirmAction, matchesSearch, type AdminMutation,
} from './AdminUi';

type BooksProps = { books: (AdminBook & { format?: string | null })[]; categories: BookCategory[] };

export function BookStatus({ enabled }: { enabled: boolean }) {
  return <AdminStatus active={enabled}>{enabled ? '已上架' : '未上架'}</AdminStatus>;
}

type BookTab = 'versions' | 'characters' | 'cast' | 'audio';

export function bookHref(id: string, tab?: BookTab) {
  return `#books/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;
}

export function AdminBooks({ books, categories }: BooksProps) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [category, setCategory] = useState('');
  const [age, setAge] = useState('');
  const [format, setFormat] = useState('');
  const formats = Array.from(new Set(books.flatMap((book) => book.format ? [book.format] : []))).sort();
  const categoryNames = new Map(categories.map(({ id, name }) => [id, name]));
  const visible = books.filter((book) => matchesSearch(query, book.title, book.author) &&
    (!status || book.enabled === (status === 'listed')) &&
    (!category || (category === 'uncategorized' ? !book.category_id : book.category_id === category)) &&
    (!age || (age === 'unknown' ? book.age_min === null : book.age_min !== null && book.age_min <= Number(age))) &&
    (!format || book.format === format));

  return <>
    <AdminTitle title='书库' description='查找书籍，维护资料和上架状态。'
      actions={<a href='#upload' className='pbs-admin-button primary'>导入书籍</a>} />
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='书籍列表'>
      <div className='pbs-admin-toolbar'>
        <input type='search' aria-label='搜索书库' placeholder='搜索书名或作者' value={query}
          onChange={(event) => setQuery(event.target.value)} />
        <select aria-label='上架状态' value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value=''>全部状态</option><option value='listed'>已上架</option><option value='unlisted'>未上架</option>
        </select>
        <select aria-label='筛选分类' value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value=''>全部分类</option><option value='uncategorized'>未分类</option>
          {categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select aria-label='筛选适龄' value={age} onChange={(event) => setAge(event.target.value)}>
          <option value=''>全部适龄</option><option value='unknown'>未标注适龄</option>
          {[6, 8, 12, 16, 18].map((limit) => <option key={limit} value={limit}>适龄下限 ≤ {limit} 岁</option>)}
        </select>
        {formats.length > 0 && <select aria-label='筛选格式' value={format} onChange={(event) => setFormat(event.target.value)}>
          <option value=''>全部格式</option>{formats.map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
        </select>}
        <a href='#collections' className='pbs-admin-button'>分类与分组</a>
        <a href='#manual' className='pbs-admin-button'>手动录入</a>
      </div>
      {visible.length ? <>
        <AdminTable headings={['书名 / 作者', '分类', '最低适龄', ...(formats.length ? ['格式'] : []), '状态', '操作']}>
          {visible.map((book) => <tr key={book.id}>
            <td><div className='pbs-admin-book-cell'>
              <span aria-hidden='true' className='pbs-admin-book-mark'>{Array.from(book.title)[0] || '书'}</span>
              <div><a href={bookHref(book.id)}>{book.title}</a><small>{book.author || '作者未填写'}</small></div>
            </div></td>
            <td>{categoryNames.get(book.category_id ?? '') ?? '未分类'}</td>
            <td>{book.age_min === null ? '未标注' : `${book.age_min}+`}</td>
            {formats.length > 0 && <td>{book.format?.toUpperCase() ?? '—'}</td>}
            <td><BookStatus enabled={book.enabled} /></td>
            <td><a className='pbs-admin-button' href={bookHref(book.id)} aria-label={`管理《${book.title}》`}>管理</a></td>
          </tr>)}
        </AdminTable>
        <p className='pbs-admin-caption'>显示 {visible.length} 本，共 {books.length} 本书</p>
      </> : <AdminEmpty>{books.length ? '没有符合条件的书籍。' : '书库暂无书籍。可导入 TXT 或手动录入。'}</AdminEmpty>}
    </section>
  </>;
}

type BookFields = {
  title: string;
  author: string;
  age_min: number | null;
  category_id: string | null;
  summary: string;
  language: string;
  tags: string[];
};

function BookMetadata({ book, categories, busy, save }: {
  book: AdminBook;
  categories: BookCategory[];
  busy: boolean;
  save: (fields: BookFields) => void;
}) {
  return <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    if (!text('title')) return;
    save({
      title: text('title'), author: text('author'), age_min: text('age') === '' ? null : Number(text('age')),
      category_id: text('category') || null, language: text('language'), summary: text('summary'),
      tags: [...new Set(text('tags').split(/[,，\n]/u).map((tag) => tag.trim()).filter(Boolean))],
    });
  }}>
    <h2>书籍资料</h2>
    <fieldset disabled={busy} className='pbs-admin-stack'>
      <div className='pbs-admin-form-grid'>
        <label className='pbs-admin-field'>书名<input name='title' required maxLength={300} defaultValue={book.title} /></label>
        <label className='pbs-admin-field'>作者<input name='author' maxLength={300} defaultValue={book.author} /></label>
        <label className='pbs-admin-field'>分类<select name='category' aria-label='分类' defaultValue={book.category_id ?? ''}>
          <option value=''>未分类</option>
          {categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label className='pbs-admin-field'>语言<input name='language' maxLength={40} defaultValue={book.language} placeholder='例如 zh-CN' /></label>
        <label className='pbs-admin-field'>最低适龄<input name='age' type='number' min={0} max={120} defaultValue={book.age_min ?? ''} placeholder='留空表示未标注' /></label>
        <label className='pbs-admin-field'>标签<input name='tags' defaultValue={book.tags?.join('，') ?? ''} placeholder='用逗号分隔' /></label>
      </div>
      <label className='pbs-admin-field'>简介<textarea name='summary' maxLength={5000} defaultValue={book.summary} /></label>
      <button className='pbs-admin-button primary' type='submit'>保存资料</button>
    </fieldset>
  </form>;
}

type CoverActions = {
  load: (id: string, signal: AbortSignal) => Promise<Blob>;
  upload: (id: string, file: File) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

function BookCover({ book, actions, busy, mutate }: {
  book: AdminBook; actions: CoverActions; busy: boolean; mutate: AdminMutation;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [selection, setSelection] = useState('');
  const [existing, setExisting] = useState('');
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState(false);
  const { load, upload, remove } = actions;

  useEffect(() => {
    if (!file) { setSelection(''); return; }
    const url = URL.createObjectURL(file);
    setSelection(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!book.has_cover) { setExisting(''); return; }
    const controller = new AbortController();
    let url = '';
    setExisting('');
    setLoadError(false);
    void load(book.id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setExisting(url);
    }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [book.id, book.has_cover, revision, load]);

  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>封面</h2>
    <div className='pbs-admin-actions'>
      {book.has_cover && existing && <figure className='pbs-admin-cover'><img src={existing} alt='当前封面' /><figcaption>当前封面</figcaption></figure>}
      {selection && <figure className='pbs-admin-cover'><img src={selection} alt='待上传封面' /><figcaption>待上传</figcaption></figure>}
    </div>
    {book.has_cover ? loadError
      ? <p className='pbs-admin-caption'>暂时无法加载当前封面。</p>
      : !existing && <p role='status' className='pbs-admin-caption'>正在加载封面…</p>
      : !selection && <p className='pbs-admin-caption'>尚未设置封面。</p>}
    <label className='pbs-admin-field'>选择封面图片
      <input type='file' accept='image/png,image/jpeg,image/webp' disabled={busy} onChange={(event) => {
        const next = event.target.files?.[0];
        event.target.value = '';
        if (!next) return;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(next.type) || next.size === 0 || next.size > 2 * 1024 * 1024) {
          setError('请选择非空的 PNG、JPEG 或 WebP 图片，大小不超过 2 MiB。');
          return;
        }
        setError('');
        setFile(next);
      }} />
    </label>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {file && <div className='pbs-admin-actions'>
      <button type='button' className='pbs-admin-button primary' disabled={busy} onClick={async () => {
        if (await mutate(() => upload(book.id, file), '封面已保存。')) {
          setFile(null);
          setRevision((value) => value + 1);
        }
      }}>{book.has_cover ? '更换封面' : '上传封面'}</button>
      <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => { setFile(null); setError(''); }}>清除选择</button>
    </div>}
    {book.has_cover && <ConfirmAction label='移除封面' confirm='确认移除' disabled={busy}
      onConfirm={() => mutate(() => remove(book.id), '封面已移除。')}>移除已保存的封面？</ConfirmAction>}
  </section>;
}

function BookDeletion({ book, busy, onDelete }: {
  book: AdminBook;
  busy: boolean;
  onDelete: (input: BookDeletionInput) => Promise<boolean>;
}) {
  const headingId = useId();
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLTextAreaElement>(null);
  const requestInFlight = useRef(false);
  const [confirmation, setConfirmation] = useState<BookDeletionInput | null>(null);
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const { content_version: currentVersion, content_hash: contentHash } = book;
  const disabled = busy || submitting;
  const matchesTitle = !!confirmation && title === confirmation.title.replace(/\r\n?/gu, '\n');
  const stale = !!confirmation && (confirmation.title !== book.title ||
    confirmation.expected_current_version !== currentVersion || confirmation.expected_content_hash !== contentHash);

  useEffect(() => { if (confirmation) titleField.current?.focus(); }, [confirmation]);

  return <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby={headingId}>
    <h2 id={headingId}>永久删除书籍</h2>
    <p>此操作不可撤销。书籍的正文、原件和历史版本，以及阅读进度、访问授权和配音任务都会删除。</p>
    <p className='pbs-admin-caption'>已有备份和其他书籍仍引用的文件会保留。无人引用的原件和阅读文件在一小时后回收。</p>
    {currentVersion == null || !contentHash ? <p className='pbs-admin-caption'>请刷新管理数据，取得当前正文版本和校验值后再删除。</p> :
      <button ref={trigger} type='button' className='pbs-admin-button danger' disabled={disabled || !!confirmation}
        aria-expanded={!!confirmation} aria-controls={confirmation ? formId : undefined} onClick={() => {
          setConfirmation({ title: book.title, expected_current_version: currentVersion, expected_content_hash: contentHash });
        }}>永久删除书籍</button>}
    {confirmation && <form id={formId} className='pbs-admin-inset pbs-admin-stack' aria-busy={submitting} onSubmit={async (event) => {
      event.preventDefault();
      if (disabled || requestInFlight.current || stale || !matchesTitle) return;
      requestInFlight.current = true;
      setSubmitting(true);
      setFailed(false);
      try {
        if (await onDelete(confirmation)) {
          setConfirmation(null);
          setTitle('');
        } else {
          setFailed(true);
        }
      } catch {
        setFailed(true);
      } finally {
        requestInFlight.current = false;
        setSubmitting(false);
      }
    }}>
      <fieldset className='pbs-admin-stack' disabled={disabled}>
        <label className='pbs-admin-field'>输入完整书名以确认
          <strong className='delete-book-title' id={`${formId}-title`}>{confirmation.title}</strong>
          <textarea ref={titleField} rows={2} required spellCheck={false} autoComplete='off' value={title}
            aria-label='输入完整书名以确认' aria-describedby={`${formId}-title`}
            onChange={(event) => setTitle(event.target.value)} />
        </label>
        {stale ? <p role='alert' className='pbs-admin-message error'>书名或正文版本已更新。请取消后重新确认。</p>
          : failed && <p role='alert' className='pbs-admin-message error'>删除未完成。请确认书籍状态后重试。</p>}
        <div className='pbs-admin-actions'>
          <button type='button' className='pbs-admin-button' onClick={() => {
            setConfirmation(null);
            setTitle('');
            setFailed(false);
            window.requestAnimationFrame(() => trigger.current?.focus());
          }}>取消</button>
          <button type='submit' className='pbs-admin-button danger' disabled={stale || !matchesTitle}>
            {submitting ? '正在删除…' : '确认永久删除'}
          </button>
        </div>
      </fieldset>
    </form>}
    <style jsx>{`
      .delete-book-title { white-space: pre-wrap; }
    `}</style>
  </section>;
}

export function BookDetail({ book, categories, groups, busy, mutate, update, onDelete, covers, access, versions, characters, cast, audio, tab }: {
  book: AdminBook; categories: BookCategory[]; groups: BookGroup[]; busy: boolean; mutate: AdminMutation;
  update: (id: string, fields: BookFields | { enabled: boolean }) => Promise<unknown>;
  onDelete: (input: BookDeletionInput) => Promise<boolean>;
  covers: CoverActions;
  access: ReactNode;
  versions: ReactNode;
  characters: ReactNode;
  cast: ReactNode;
  audio: ReactNode;
  tab?: BookTab;
}) {
  const memberships = groups.filter((group) => group.book_ids.includes(book.id));
  return <>
    <AdminTitle title={book.title} description='书库 / 书籍详情'
      actions={<a className='pbs-admin-button' href='#books'>返回书库</a>} />
    <nav className='book-tabs' aria-label='书籍管理'>
      <a href={bookHref(book.id)} aria-current={tab ? undefined : 'page'}>资料</a>
      <a href={bookHref(book.id, 'versions')} aria-current={tab === 'versions' ? 'page' : undefined}>正文版本</a>
      <a href={bookHref(book.id, 'characters')} aria-current={tab === 'characters' ? 'page' : undefined}>人物分析结果</a>
      <a href={bookHref(book.id, 'cast')} aria-current={tab === 'cast' ? 'page' : undefined}>角色配音</a>
      <a href={bookHref(book.id, 'audio')} aria-current={tab === 'audio' ? 'page' : undefined}>章节音频</a>
    </nav>
    <div hidden={tab !== 'versions'}>{versions}</div>
    {tab === 'characters' && characters}
    {tab === 'cast' && cast}
    {tab === 'audio' && audio}
    <div className='pbs-admin-grid detail' hidden={!!tab}>
      <div>
        <BookMetadata book={book} categories={categories} busy={busy}
          save={(fields) => void mutate(() => update(book.id, fields), '书籍资料已保存。')} />
        {access}
      </div>
      <div>
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>上架状态</h2><div><BookStatus enabled={book.enabled} /></div>
          <p className='pbs-admin-caption'>上架后，成员按访问范围和年龄限制阅读。下架会暂停访问，已设定的权限关系仍会保留。</p>
          {book.enabled ? <ConfirmAction label='下架书籍' confirm='确认下架' disabled={busy}
            onConfirm={() => mutate(() => update(book.id, { enabled: false }), '书籍已下架。')}>
            下架《{book.title}》后，成员将暂时无法阅读或继续发起朗读。
          </ConfirmAction> : <button type='button' className='pbs-admin-button primary' disabled={busy}
            onClick={() => void mutate(() => update(book.id, { enabled: true }), '书籍已上架。')}>上架书籍</button>}
        </section>
        <BookCover book={book} actions={covers} busy={busy} mutate={mutate} />
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>所属分组</h2>
          {memberships.length ? <ul>{memberships.map((group) => <li key={group.id}>
            <a href={`#collections/groups/${encodeURIComponent(group.id)}`}>{group.name}</a>
          </li>)}</ul> : <p className='pbs-admin-caption'>本书尚未加入书籍分组。</p>}
        </section>
      </div>
      <div className='book-delete'><BookDeletion book={book} busy={busy} onDelete={onDelete} /></div>
    </div>
    <style jsx>{`
      .book-delete { grid-column: 1 / -1; }
      .book-tabs { display: flex; flex-wrap: wrap; gap: 4px; border-bottom: 1px solid var(--admin-line); margin-bottom: 16px; }
      .book-tabs a {
        display: inline-flex; align-items: center; min-height: 44px; padding: 8px 14px;
        border-bottom: 2px solid transparent; color: var(--admin-muted); text-decoration: none;
      }
      .book-tabs a:hover { background: var(--admin-soft); }
      .book-tabs a[aria-current='page'] { border-bottom-color: var(--admin-green); color: var(--admin-green); font-weight: 700; }
    `}</style>
  </>;
}

export function ManualBook({ busy, create }: {
  busy: boolean;
  create: (input: Pick<BookFields, 'title' | 'author' | 'age_min'> & { chapters: { title: string; text: string }[] }) => void;
}) {
  return <>
    <AdminTitle title='手动录入' description='录入自有或已获授权的书籍正文。'
      actions={<a className='pbs-admin-button' href='#books'>返回书库</a>} />
    <form className='pbs-admin-panel' onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const text = (name: string) => String(fields.get(name) ?? '').trim();
      if (!text('title') || !text('text')) return;
      create({ title: text('title'), author: text('author'), age_min: text('age') ? Number(text('age')) : null,
        chapters: [{ title: text('chapter') || '第一章', text: text('text') }] });
    }}>
      <fieldset className='pbs-admin-stack' disabled={busy}>
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field'>书名<input name='title' required maxLength={300} /></label>
          <label className='pbs-admin-field'>作者<input name='author' maxLength={300} /></label>
          <label className='pbs-admin-field'>适龄下限<input name='age' type='number' min={0} max={120} /></label>
          <label className='pbs-admin-field'>章节标题<input name='chapter' defaultValue='第一章' maxLength={300} /></label>
        </div>
        <label className='pbs-admin-field'>章节正文<textarea name='text' required rows={8} maxLength={100000} /></label>
        <button className='pbs-admin-button primary' type='submit'>创建书籍</button>
      </fieldset>
    </form>
  </>;
}
