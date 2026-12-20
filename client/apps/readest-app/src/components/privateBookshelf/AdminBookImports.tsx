import { Button, Input, Select, Textarea } from '@headlessui/react';
import { FilePen, Folder, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type BookCategory, type EpubImportPreview, type ImportedBook, type PrivateBookshelfApi, type TxtImportPreview,
} from '@/services/privateBookshelf';
import { bookExtensions, bookFormat, importError, validateUpload, type BookFormat } from '@/services/privateBookshelf/bookImports';
import { bookHref } from './AdminBooks';
import { ContentPreview } from './AdminBookVersions';
import { initialChoice, type ImportChoice } from './AdminBookImportFields';
import { LibraryAction, LibraryOptions, LibraryStyles } from './AdminLibraryUi';

type Encoding = TxtImportPreview['encoding'];
type Item = { key: number; name: string };
type Draft = Item & {
  status: 'review'; format: BookFormat; preview: TxtImportPreview | EpubImportPreview;
  choice?: ImportChoice; checked?: boolean; pending?: string; error?: string; reviewed?: boolean;
};
type Entry = Draft | (Item & (
  | { status: 'invalid'; error: string }
  | { status: 'queued' | 'uploading' | 'failed'; file: File; format: BookFormat; encoding: Encoding; batch: boolean; error?: string }
  | { status: 'done'; book: ImportedBook; error?: string }
));

// A server slot stays occupied until its preview is confirmed or discarded.
function nextUpload(entries: Entry[]) {
  let txt = 4;
  let documents = 2;
  for (const entry of entries) {
    if (entry.status === 'uploading') return;
    if (entry.status !== 'review') continue;
    if (entry.format === 'TXT') txt--;
    else documents--;
  }
  return entries.find((entry) => entry.status === 'queued' && (entry.format === 'TXT' ? txt : documents) > 0);
}

export function AdminBookImports({ api, categories, disabled, onConfirmed }: {
  api: PrivateBookshelfApi; categories: BookCategory[]; disabled: boolean;
  onConfirmed: (books: ImportedBook[]) => Promise<void>;
}) {
  const [batch, setBatch] = useState(false);
  const [encoding, setEncoding] = useState<Encoding>('auto');
  const [files, setFiles] = useState<File[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [refreshError, setRefreshError] = useState(false);
  const [pasteError, setPasteError] = useState('');
  const sequence = useRef(0);
  const uploading = useRef(false);
  const confirming = useRef(false);
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const busy = disabled || saving || discarding;
  const queued = entries.filter((entry) => entry.status === 'queued').length;
  const drafts = entries.filter((entry): entry is Draft => entry.status === 'review');
  const selected = drafts.filter((entry) => entry.choice && entry.checked && !entry.pending);
  const completed = entries.filter((entry) => entry.status === 'done').length;
  const multiple = batch || entries.length - completed > 1;
  const next = nextUpload(entries);
  const reviewing = !batch && drafts.length > 0;

  function replace(updated: Entry) {
    setEntries((current) => current.map((entry) => entry.key === updated.key ? updated : entry));
  }
  function remove(key: number) {
    setEntries((current) => current.filter((entry) => entry.key !== key));
  }
  function enqueue(selectedFiles: File[], charset: Encoding) {
    const added = selectedFiles.map((file): Entry => {
      const key = ++sequence.current;
      const name = file.name;
      const format = bookFormat(name);
      const error = validateUpload(file);
      if (!format || error) return { key, name, status: 'invalid', error: error ?? '文件格式不受支持。' };
      return { key, name, status: 'queued', file, format, encoding: charset, batch };
    });
    setEntries((current) => [...current, ...added]);
  }

  useEffect(() => {
    if (busy || next?.status !== 'queued' || uploading.current) return;
    uploading.current = true;
    const { key, name, file, format } = next;
    replace({ ...next, status: 'uploading' });
    void (async () => {
      try {
        let preview = format === 'TXT' ? await api.adminUploadTxt(file) : await api.adminUploadEpub(file);
        if ('encoding' in preview && next.encoding !== 'auto' && preview.encoding !== next.encoding) {
          try {
            preview = await api.adminUpdateTxtPreview(preview.id, { encoding: next.encoding, chapter_rule: preview.chapter_rule });
          } catch {
            // Keep the existing slot reachable for a manual retry or discard.
            replace({ key, name, format, status: 'review', preview, error: '未能应用指定编码，请在预览中重新选择。' });
            return;
          }
        }
        const choice = initialChoice(preview);
        const auto = next.batch && !!choice.title.trim() && preview.status !== 'invalid' && !!preview.chapters.length &&
          !!preview.sample && !preview.cleanup_error && !preview.duplicate_book_ids.length && !('warnings' in preview && preview.warnings?.length);
        replace({ key, name, format, status: 'review', preview, ...(auto && { choice, checked: true }) });
      } catch (failure) {
        replace({ ...next, status: 'failed', error: importError(failure, '上传并预览', format) });
      } finally { uploading.current = false; }
    })();
  }, [api, busy, next]);

  async function discard(entry: Draft) {
    if (busy || entry.pending) return;
    replace({ ...entry, pending: '移除预览', error: undefined });
    try {
      if (entry.format === 'TXT') await api.adminDiscardTxt(entry.preview.id);
      else await api.adminDiscardEpub(entry.preview.id);
    } catch (failure) {
      if (!(failure instanceof ApiError && failure.status === 404)) {
        replace({ ...entry, error: importError(failure, '移除预览', entry.format) });
        return;
      }
    }
    remove(entry.key);
  }

  async function discardBatch() {
    if (busy || uploading.current || drafts.some((entry) => entry.pending)) return;
    setDiscarding(true);
    setEntries((current) => current.filter(({ status }) => status === 'done' || status === 'review'));
    try {
      for (const entry of drafts) await discard(entry);
    } finally { setDiscarding(false); }
  }

  async function confirm(items: Draft[]) {
    if (disabled || confirming.current) return;
    confirming.current = true;
    setSaving(true);
    const books: ImportedBook[] = [];
    try {
      for (const entry of items) {
        if (!entry.choice || entry.pending) continue;
        replace({ ...entry, pending: '确认入库', error: undefined });
        const { enabled, cover, ...metadata } = entry.choice;
        let book: ImportedBook;
        try {
          const result = entry.format === 'TXT'
            ? await api.adminConfirmTxt(entry.preview.id, { ...metadata, revision: metadata.revision!, enabled: false })
            : await api.adminConfirmEpub(entry.preview.id, metadata);
          book = result.book;
        } catch (failure) {
          replace({ ...entry, choice: undefined, checked: false, error: importError(failure, '确认入库', entry.format) });
          continue;
        }
        // The receipt is final. Never repeat creation if a follow-up write fails.
        let error: string | undefined;
        try {
          if (cover) await api.adminSetBookCover(book.id, cover);
          if (enabled && !book.enabled) {
            await api.adminUpdateBook(book.id, { enabled: true });
            book = { ...book, enabled: true };
          }
        } catch { error = '书籍已入库，请在书库核对封面和上架状态，无需重复导入。'; }
        books.push(book);
        replace({ key: entry.key, name: entry.name, status: 'done', book, error });
      }
      if (books.length) {
        setRefreshError(false);
        try { await onConfirmed(books); } catch { setRefreshError(true); }
      }
    } finally { confirming.current = false; setSaving(false); }
  }

  function renderDraft(entry: Draft) {
    const { choice, pending } = entry;
    return <>
      {pending && <p role='status'>{pending}中…</p>}
      {choice && !pending && <div className='pbs-admin-actions library-batch-row'>
        <label className='pbs-admin-check'><Input type='checkbox' disabled={busy} checked={!!entry.checked}
          onChange={(event) => replace({ ...entry, checked: event.target.checked })} />
          <span>{entry.name}<small>{choice.title} · {entry.preview.chapter_count - (choice.start_ordinal ?? 1) + 1} 章{choice.enabled && ' · 上架'}</small></span>
        </label>
        <Button className='library-subtle' disabled={busy} onClick={() => replace({ ...entry, choice: undefined })}>{batch ? '核对' : '继续编辑'}</Button>
        <Button className='library-subtle' data-danger disabled={busy} onClick={() => void discard(entry)}>移除</Button>
      </div>}
      {(!choice || entry.reviewed) && <div hidden={!!choice}>
        <ContentPreview api={api} initial={entry.preview} busy={busy || !!pending || !!choice} review={{
          categories, multiple, discard: () => void discard(entry),
          submit(input, join) {
            const updated = { ...entry, choice: input, checked: true, reviewed: true, error: undefined };
            if (join) replace(updated);
            else void confirm([updated]);
          },
        }} />
      </div>}
    </>;
  }

  return <section className='library-page library-import pbs-admin-stack' aria-label='批量导入'>
    <LibraryStyles />
    {batch && <header><h2>批量导入</h2><Button className='library-subtle' onClick={() => setBatch(false)}>返回添加书籍</Button></header>}
    <div hidden={reviewing} className='pbs-admin-stack'>
      <section className='pbs-admin-panel pbs-admin-stack'>
        {!batch && <h2 className='pbs-admin-actions'><Upload aria-hidden size={19} />导入文件</h2>}
        <small>TXT 最大 20 MiB，EPUB 等其他文件最大 64 MiB。{batch && '可混选多个文件。'}</small>
        <LibraryOptions title='读取选项'>
          <label className='pbs-admin-field'>TXT 编码<Select aria-label='TXT 编码' value={encoding} disabled={busy} onChange={(e) => setEncoding(e.target.value as Encoding)}>
            <option value='auto'>自动识别</option><option value='utf-8'>UTF-8</option><option value='gb18030'>GB18030</option>
          </Select></label>
          <small>支持 TXT、{bookExtensions.slice(1).join('、').toUpperCase()}。请选择未加密、无 DRM 的文件，EPUB 需为可重排版式。</small>
          {!batch && <form className='pbs-admin-stack' onSubmit={(event) => {
            event.preventDefault();
            const text = String(new FormData(event.currentTarget).get('text') ?? '');
            if (busy) return;
            const file = new File([text], '粘贴正文.txt', { type: 'text/plain;charset=utf-8' });
            const error = text.trim() ? validateUpload(file) : '请输入正文。';
            if (error) { setPasteError(error); return; }
            setPasteError('');
            enqueue([file], 'auto');
            event.currentTarget.reset();
          }}>
            <label className='pbs-admin-field'>粘贴多章正文<Textarea name='text' required rows={5} placeholder='按 TXT 方式上传，章标题单独一行' /></label>
            {pasteError && <p role='alert'>{pasteError}</p>}
            <Button type='submit' disabled={busy} className='library-subtle'>预览章节</Button>
          </form>}
        </LibraryOptions>
        <form className='pbs-admin-stack' onSubmit={(event) => {
          event.preventDefault();
          if (!files.length || busy) return;
          enqueue(files, encoding);
          setFiles([]);
          event.currentTarget.reset();
        }}>
          <Input aria-label='书籍文件' type='file' multiple accept={bookExtensions.map((ext) => `.${ext}`).join(',')} disabled={busy}
            onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
          {!!files.length && <small>已选 {files.length} 个文件</small>}
          <Button type='submit' className='pbs-admin-button primary' disabled={busy || !files.length}>上传并预览</Button>
        </form>
      </section>
      {!batch && <section className='pbs-admin-panel pbs-admin-stack'>
        <LibraryAction icon={FilePen} title='手动录入' hint='粘贴或输入多章正文' href='#manual' />
        <LibraryAction icon={Folder} title='批量导入' hint='多本书一起添加' onClick={() => setBatch(true)} />
      </section>}
    </div>
    {reviewing && <header><h2>预览章节</h2><Button className='library-subtle' onClick={() => setBatch(true)}>查看全部文件</Button></header>}
    {refreshError && <p role='alert' className='pbs-admin-message error'>书籍已入库，未能刷新书库。请返回书库核对，无需重复导入。</p>}
    {!!queued && <small>{queued} 个文件排队中。预览名额已满时，确认或移除已有预览后会继续上传。</small>}
    {!!entries.length && <div className={batch ? 'pbs-admin-panel pbs-admin-stack' : 'pbs-admin-stack'}>
      {entries.map((entry) => <section key={entry.key} aria-label={entry.name} className='pbs-admin-stack'>
        {entry.status === 'review' ? renderDraft(entry) : <div className='pbs-admin-actions'>
          {entry.status === 'done' ? <a href={bookHref(entry.book.id)}>已入库 · {entry.book.title}</a> : <strong>{entry.name}</strong>}
          {entry.status === 'queued' && <span>等待上传</span>}
          {entry.status === 'uploading' && <span role='status'>上传并解析中…</span>}
          {entry.status === 'failed' && <Button className='library-subtle' disabled={busy}
            onClick={() => replace({ ...entry, status: 'queued', error: undefined })}>重试上传</Button>}
          {(entry.status === 'invalid' || entry.status === 'failed' || entry.status === 'queued') &&
            <Button className='library-subtle' data-danger disabled={busy} onClick={() => remove(entry.key)}>移除文件</Button>}
        </div>}
        {entry.error && <p role='alert' className='pbs-admin-message error'>{entry.error}</p>}
      </section>)}
    </div>}
    {(batch || selected.length > 0) && <>
      <small>确认后加入书库，可能消耗分析和合成额度。未勾选的预览会保留。</small>
      <Button className='pbs-admin-button primary' disabled={busy || !selected.length} onClick={() => void confirm(selected)}>
        {batch ? `确认导入 ${selected.length} 本` : `确认批量入库（${selected.length} 本）`}
      </Button>
    </>}
    {batch && entries.length > completed && <Button className='library-subtle'
      disabled={busy || entries.some((entry) => entry.status === 'uploading') || drafts.some((entry) => !!entry.pending)}
      onClick={() => void discardBatch()}>{discarding ? '正在移除预览…' : '放弃草稿'}</Button>}
    {!!completed && <Button className='library-subtle' disabled={busy}
      onClick={() => setEntries((current) => current.filter((entry) => entry.status !== 'done'))}>清除已完成记录</Button>}
    <style>{`
      .library-batch-row { border-bottom:1px solid var(--admin-line); padding-bottom:6px; }
      .library-batch-row label { flex:1 1 140px; }
      .library-batch-row small { display:block; }
      .library-import .pbs-admin-check span { min-width:0; }
    `}</style>
  </section>;
}
