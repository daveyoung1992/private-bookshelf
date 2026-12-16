import { Button, Field, Input, Label } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type BookCategory, type EpubImportPreview, type ImportedBook, type PrivateBookshelfApi, type TxtImportPreview,
} from '@/services/privateBookshelf';
import { bookExtensions, bookFormat, importError, validateUpload, type BookFormat } from '@/services/privateBookshelf/bookImports';
import { bookHref } from './AdminBooks';
import { AdminStatus } from './AdminUi';
import { EpubImportForm } from './EpubImportForm';
import type { ImportConfirmation, ImportReview } from './ImportMetadata';
import { TxtImportForm } from './TxtImportForm';

type Draft = {
  status: 'review'; selected?: ImportConfirmation; error?: string; pending?: '确认入库' | '移除预览';
} & (
  | { format: 'TXT'; preview: TxtImportPreview }
  | { format: Exclude<BookFormat, 'TXT'>; preview: EpubImportPreview }
);
type Entry = { key: number; name: string } & (
  | { status: 'invalid'; error: string }
  | { status: 'queued' | 'uploading'; format: BookFormat; file: File }
  | { status: 'failed'; format: BookFormat; file: File; error: string }
  | Draft
  | { status: 'done'; book: ImportedBook }
);
type PreviewEntry = Entry & Draft;

// Server slots remain occupied until the preview is confirmed or discarded.
function nextUpload(entries: Entry[]) {
  let txtSlots = 4;
  let documentSlots = 2;
  for (const entry of entries) {
    if (entry.status === 'uploading') return;
    if (entry.status !== 'review') continue;
    if (entry.format === 'TXT') txtSlots--;
    else documentSlots--;
  }
  return entries.find((entry) => entry.status === 'queued' && (entry.format === 'TXT' ? txtSlots : documentSlots) > 0);
}

export function AdminBookImports({ api, categories, disabled, onConfirmed }: {
  api: PrivateBookshelfApi; categories: BookCategory[]; disabled: boolean;
  onConfirmed: (books: ImportedBook[]) => Promise<void>;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const sequence = useRef(0);
  const uploading = useRef(false);
  const confirming = useRef(false);
  const [saving, setSaving] = useState(false);
  const busy = disabled || saving;
  const queued = entries.filter((entry) => entry.status === 'queued').length;
  const drafts = entries.filter((entry): entry is PreviewEntry => entry.status === 'review');
  const selected = drafts.filter((entry) => entry.selected);
  const completed = entries.filter((entry) => entry.status === 'done').length;
  const errors = entries.filter((entry) => 'error' in entry && entry.error).length;
  const multiple = drafts.length + queued > 1 || entries.some((item) => item.status === 'uploading');
  const next = nextUpload(entries);

  function replace(updated: Entry) {
    setEntries((current) => current.map((entry) => entry.key === updated.key ? updated : entry));
  }

  function remove(key: number) {
    setEntries((current) => current.filter((entry) => entry.key !== key));
  }

  function enqueue() {
    const added = files.map((file): Entry => {
      const key = ++sequence.current;
      const name = file.name;
      const format = bookFormat(name);
      const error = validateUpload(file);
      if (!format || error) return { key, name, status: 'invalid', error: error ?? '文件格式不受支持。' };
      return { key, name, status: 'queued', file, format };
    });
    setEntries((current) => [...current, ...added]);
    setFiles([]);
  }

  useEffect(() => {
    if (busy || next?.status !== 'queued' || uploading.current) return;
    uploading.current = true;
    const { key, name, file, format } = next;
    replace({ ...next, status: 'uploading' });
    void (async () => {
      try {
        if (format === 'TXT') {
          replace({ key, name, format, status: 'review', preview: await api.adminUploadTxt(file) });
        } else {
          replace({ key, name, format, status: 'review', preview: await api.adminUploadEpub(file) });
        }
      } catch (failure) {
        replace({ key, name, format, file, status: 'failed', error: importError(failure, '上传并预览', format) });
      } finally {
        uploading.current = false;
      }
    })();
  }, [api, busy, next]);

  async function discard(entry: PreviewEntry) {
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

  async function confirm(batch: PreviewEntry[]) {
    if (disabled || confirming.current) return;
    confirming.current = true;
    setSaving(true);
    const books: ImportedBook[] = [];
    try {
      for (const entry of batch) {
        const input = entry.selected;
        if (!input || entry.pending) continue;
        replace({ ...entry, pending: '确认入库', error: undefined });
        try {
          const { txt, ...metadata } = input;
          const { book } = entry.format === 'TXT'
            ? await api.adminConfirmTxt(entry.preview.id, {
              ...metadata, revision: txt?.revision ?? entry.preview.revision, start_ordinal: txt?.startOrdinal, enabled: false,
            })
            : await api.adminConfirmEpub(entry.preview.id, metadata);
          books.push(book);
          replace({ key: entry.key, name: entry.name, status: 'done', book });
        } catch (failure) {
          replace({ ...entry, selected: undefined, error: importError(failure, '确认入库', entry.format) });
        }
      }
      if (books.length) await onConfirmed(books);
    } finally {
      confirming.current = false;
      setSaving(false);
    }
  }

  function renderDraft(entry: PreviewEntry) {
    const { selected, pending } = entry;
    const review: ImportReview = {
      categories, multiple,
      discard: () => void discard(entry),
      submit(input, batch) {
        const updated = { ...entry, selected: input, error: undefined };
        if (batch) replace(updated);
        else void confirm([updated]);
      },
    };
    const props = { api, review, disabled: busy || Boolean(pending || selected) };
    return <>
      {pending && <p role='status'>{pending}中…</p>}
      {selected && !pending && <div className='pbs-admin-actions'>
        <AdminStatus active>待批量确认</AdminStatus>
        <strong>{selected.title}</strong>{selected.author && <span>{selected.author}</span>}
        <Button className='pbs-admin-button' disabled={busy} onClick={() => replace({ ...entry, selected: undefined })}>继续编辑</Button>
      </div>}
      <div hidden={Boolean(selected)}>
        {entry.format === 'TXT' ? <TxtImportForm {...props} initialPreview={entry.preview} />
          : <EpubImportForm {...props} initialPreview={entry.preview} />}
      </div>
    </>;
  }

  return <section className='pbs-admin-stack' aria-label='批量导入'>
    <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
      event.preventDefault();
      if (!files.length || busy) return;
      enqueue();
      event.currentTarget.reset();
    }}>
      <Field className='pbs-admin-field'>
        <Label>书籍文件</Label>
        <Input type='file' multiple accept={bookExtensions.map((ext) => `.${ext}`).join(',')} disabled={busy}
          onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
      </Field>
      <p className='pbs-admin-caption'>可混选多个文件。TXT 每本上限 20 MiB。{bookExtensions.slice(1).join('、').toUpperCase()} 每本上限 64 MiB。请使用未加密、无 DRM 的文件，EPUB 需为可重排版式。</p>
      <div className='pbs-admin-actions'>
        <Button type='submit' className='pbs-admin-button primary' disabled={busy || !files.length}>上传并预览</Button>
        {!!files.length && <span>已选 {files.length} 个文件</span>}
      </div>
    </form>
    {!!entries.length && <div className='pbs-admin-inset pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <span role='status'>共 {entries.length} 个文件 · 待审核 {drafts.length - selected.length} · 已入库 {completed}</span>
        {!!errors && <AdminStatus active={false} warning>{errors} 个文件出错，请查看下方提示</AdminStatus>}
        {!!completed && <Button className='pbs-admin-button' disabled={busy}
          onClick={() => setEntries((current) => current.filter((entry) => entry.status !== 'done'))}>清除已完成记录</Button>}
      </div>
      {!!queued && <p className='pbs-admin-caption'>{queued} 个文件排队中。预览名额已满时，确认或移除已有预览后会继续上传。</p>}
      {!!selected.length && <Button className='pbs-admin-button primary' disabled={busy}
        onClick={() => void confirm(selected)}>确认批量入库（{selected.length} 本）</Button>}
    </div>}
    {entries.map((entry) => <section key={entry.key} aria-label={entry.name} className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        {'format' in entry && <AdminStatus active={false}>{entry.format}</AdminStatus>}
        <h2>{entry.name}</h2>
        {entry.status === 'queued' && <span>等待上传</span>}
        {entry.status === 'uploading' && <span role='status'>上传并解析中…</span>}
        {entry.status === 'done' && <a href={bookHref(entry.book.id)}>已入库 · {entry.book.title}</a>}
        {entry.status === 'failed' && <Button className='pbs-admin-button' disabled={busy}
          onClick={() => replace({ key: entry.key, name: entry.name, format: entry.format, file: entry.file, status: 'queued' })}>重试上传</Button>}
        {(entry.status === 'invalid' || entry.status === 'failed' || entry.status === 'queued') &&
          <Button className='pbs-admin-button' disabled={busy} onClick={() => remove(entry.key)}>移除文件</Button>}
      </div>
      {'error' in entry && entry.error && <p role='alert' className='pbs-admin-message error'>{entry.error}</p>}
      {entry.status === 'review' && renderDraft(entry)}
    </section>)}
  </section>;
}
