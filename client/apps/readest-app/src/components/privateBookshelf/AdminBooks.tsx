import { Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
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

function BookMetadata({ book, categories, busy, save, close }: {
  book: AdminBook;
  categories: BookCategory[];
  busy: boolean;
  save: (fields: BookFields) => Promise<boolean>;
  close: () => void;
}) {
  const titleField = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { titleField.current?.focus(); }, []);

  return <form className='pbs-admin-inset pbs-admin-stack' aria-label='编辑书籍资料' aria-busy={saving} onSubmit={async (event) => {
    event.preventDefault();
    if (busy || requestInFlight.current) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    if (!text('title')) { setError('请输入书名。'); return; }
    requestInFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const saved = await save({
        title: text('title'), author: text('author'), age_min: text('age') === '' ? null : Number(text('age')),
        category_id: text('category') || null, language: text('language'), summary: text('summary'),
        tags: [...new Set(text('tags').split(/[,，\n]/u).map((tag) => tag.trim()).filter(Boolean))],
      });
      if (saved) close();
      else setError('资料未保存，修改已保留，可重试。');
    } catch {
      setError('资料未保存，修改已保留，可重试。');
    } finally {
      requestInFlight.current = false;
      setSaving(false);
    }
  }}>
    <fieldset disabled={busy || saving} className='pbs-admin-stack'>
      <div className='pbs-admin-form-grid'>
        <label className='pbs-admin-field'>书名<input ref={titleField} name='title' required maxLength={300} defaultValue={book.title} /></label>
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
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      <div className='pbs-admin-actions'>
        <button className='pbs-admin-button' type='button' onClick={close}>取消</button>
        <button className='pbs-admin-button primary' type='submit'>保存资料</button>
        {saving && <p role='status' className='pbs-admin-caption'>正在保存资料…</p>}
      </div>
    </fieldset>
  </form>;
}

type CoverActions = {
  load: (id: string, signal: AbortSignal) => Promise<Blob>;
  upload: (id: string, file: File) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

function BookCoverEditor({ hasCover, busy, upload, remove, close }: {
  hasCover: boolean; busy: boolean; upload: (file: File) => Promise<boolean>;
  remove: () => Promise<boolean>; close: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [selection, setSelection] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!file) { setSelection(''); return; }
    const url = URL.createObjectURL(file);
    setSelection(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return <div className='pbs-admin-inset pbs-admin-stack'>
    {selection && <figure className='pbs-admin-cover'><img src={selection} alt='待上传封面' /><figcaption>待上传</figcaption></figure>}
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
        if (await upload(file)) close();
      }}>{hasCover ? '更换封面' : '上传封面'}</button>
      <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => { setFile(null); setError(''); }}>清除选择</button>
    </div>}
    {hasCover && <ConfirmAction label='移除封面' confirm='确认移除' disabled={busy} onConfirm={async () => {
      const removed = await remove();
      if (removed) close();
      return removed;
    }}>移除已保存的封面？</ConfirmAction>}
  </div>;
}

function BookOverview({ book, actions, busy, mutate, children }: {
  book: AdminBook; actions: CoverActions; busy: boolean; mutate: AdminMutation; children: ReactNode;
}) {
  const [existing, setExisting] = useState('');
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const { load, upload, remove } = actions;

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

  return <Disclosure>
    <div className='book-overview'>
      <div className='book-cover-preview'>
        {book.has_cover && existing
          ? <figure className='pbs-admin-cover'><img src={existing} alt='当前封面' /></figure>
          : <span className='book-cover-placeholder' aria-hidden='true'>{Array.from(book.title).slice(0, 2).join('') || '书'}</span>}
        {!book.has_cover ? <small>尚未设置封面</small>
          : loadError ? <small>暂时无法加载当前封面</small>
          : !existing && <small role='status'>正在加载封面…</small>}
        <DisclosureButton className='pbs-admin-button' disabled={busy}>编辑封面</DisclosureButton>
      </div>
      {children}
    </div>
    <DisclosurePanel>
      {({ close }) => <BookCoverEditor hasCover={book.has_cover} busy={busy} close={close} upload={async (file) => {
        if (!await mutate(() => upload(book.id, file), '封面已保存。')) return false;
        setRevision((value) => value + 1);
        return true;
      }} remove={() => mutate(() => remove(book.id), '封面已移除。')} />}
    </DisclosurePanel>
    <style jsx>{`
      .book-overview { display: grid; grid-template-columns: 112px minmax(0, 1fr); align-items: start; gap: clamp(12px, 2vw, 24px); }
      .book-cover-preview { display: grid; justify-items: start; gap: 8px; min-width: 0; }
      .book-cover-placeholder {
        display: grid; place-items: center; width: 112px; max-width: 100%; aspect-ratio: 112 / 150;
        border-left: 5px solid var(--admin-green); border-radius: 8px; background: #3c5a48;
        color: #f6e3b8; font: 24px Georgia, serif;
      }
      @media (max-width: 340px) { .book-overview { grid-template-columns: minmax(0, 1fr); } }
    `}</style>
  </Disclosure>;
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

  return <section className='pbs-admin-panel pbs-admin-stack book-danger' aria-labelledby={headingId}>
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
      .book-danger { border-color: color-mix(in srgb, var(--admin-red) 25%, var(--admin-line)); }
      .book-danger h2 { color: var(--admin-red); }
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
  const metadataId = useId();
  const accessId = useId();
  const memberships = groups.filter((group) => group.book_ids.includes(book.id));
  const category = categories.find(({ id }) => id === book.category_id)?.name ?? book.category_name;
  const subtitle = [book.author || '作者未填写', book.format, book.content_version != null && `正文 v${book.content_version}`]
    .filter(Boolean).join(' · ');
  return <>
    <AdminTitle title={book.title} description={subtitle}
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
    <div key={book.id} className='book-details' hidden={!!tab}>
      <Disclosure as='section' className='pbs-admin-panel pbs-admin-stack' aria-labelledby={metadataId}>
        {({ open }) => <>
          <div className='book-details-heading'>
            <h2 id={metadataId}>书籍资料</h2>
            <div className='pbs-admin-actions'>
              <BookStatus enabled={book.enabled} />
              <DisclosureButton className='pbs-admin-button' disabled={busy}>编辑资料</DisclosureButton>
            </div>
          </div>
          <div className='pbs-admin-stack' hidden={open}>
            <BookOverview book={book} actions={covers} busy={busy} mutate={mutate}>
              <dl className='book-metadata'>
                <div><dt>书名</dt><dd>{book.title}</dd></div>
                <div><dt>作者</dt><dd>{book.author || '未填写'}</dd></div>
                <div><dt>分类</dt><dd>{category || '未分类'}</dd></div>
                <div><dt>最低适龄</dt><dd>{book.age_min == null ? '未标注' : `${book.age_min} 岁及以上`}</dd></div>
                <div><dt>语言</dt><dd>{book.language || '未标注'}</dd></div>
                <div><dt>标签</dt><dd>{book.tags?.length ? book.tags.join('、') : '未设置'}</dd></div>
                <div className='book-summary'><dt>简介</dt><dd>{book.summary || '暂无简介'}</dd></div>
              </dl>
            </BookOverview>
          </div>
          <DisclosurePanel>
            {({ close }) => <BookMetadata book={book} categories={categories} busy={busy} close={close}
              save={(fields) => mutate(() => update(book.id, fields), '书籍资料已保存。')} />}
          </DisclosurePanel>
        </>}
      </Disclosure>
      <Disclosure as='section' className='pbs-admin-panel pbs-admin-stack' aria-labelledby={accessId}>
        <h2 id={accessId}>上架与读者访问</h2>
        <div className='pbs-admin-actions book-access-actions'>
          <DisclosureButton className='pbs-admin-button'>查看可读成员</DisclosureButton>
          {book.enabled ? <ConfirmAction label='下架书籍' confirm='确认下架' disabled={busy}
            onConfirm={() => mutate(() => update(book.id, { enabled: false }), '书籍已下架。')}>
            下架《{book.title}》后，成员将暂时无法阅读或继续发起朗读。授权记录和阅读进度会保留。
          </ConfirmAction> : <button type='button' className='pbs-admin-button primary' disabled={busy}
            onClick={() => void mutate(() => update(book.id, { enabled: true }), '书籍已上架。')}>上架书籍</button>}
        </div>
        <DisclosurePanel>{access}</DisclosurePanel>
        <div className='book-groups'>
          <h3>所属分组</h3>
          {memberships.length ? <ul>{memberships.map((group) => <li key={group.id}>
            <a href={`#collections/groups/${encodeURIComponent(group.id)}`}>{group.name}</a>
          </li>)}</ul> : <p className='pbs-admin-caption'>本书尚未加入书籍分组。</p>}
        </div>
      </Disclosure>
      <BookDeletion book={book} busy={busy} onDelete={onDelete} />
    </div>
    <style jsx>{`
      .book-details { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; overflow-wrap: anywhere; }
      .book-details > :global(.pbs-admin-panel) { margin-top: 0; }
      .book-details-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
      .book-metadata { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; margin: 0; }
      .book-metadata dt { color: var(--admin-muted); font-size: 12px; font-weight: 600; }
      .book-metadata dd { margin: 3px 0 0; }
      .book-summary { grid-column: 1 / -1; }
      .book-summary dd { white-space: pre-wrap; }
      .book-access-actions { align-items: start; }
      .book-access-actions > :global(.pbs-admin-confirm) { min-width: 0; max-width: 100%; }
      .book-groups { display: grid; gap: 8px; }
      .book-groups ul { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0; padding: 0; list-style: none; }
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
