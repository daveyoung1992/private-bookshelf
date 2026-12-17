import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type AdminBook, type AdminBookContent, type EpubImportPreview, type PrivateBookshelfApi, type TxtImportPreview,
} from '@/services/privateBookshelf';
import { BookStatus } from './AdminBooks';
import { EpubRevisionForm } from './EpubRevisionForm';
import { TxtImportForm } from './TxtImportForm';

type RevisionDraft = { format: 'TXT'; preview: TxtImportPreview } | { format: 'EPUB'; preview: EpubImportPreview };

function contentError(failure: unknown, operation: 'read' | 'revise' | 'download') {
  if (failure instanceof ApiError) {
    if (failure.status === 401 || failure.status === 403) return '请重新使用管理员账号登录。';
    if (operation === 'revise' && (failure.status === 404 || failure.status === 409)) {
      return '书籍原件暂不可用或正文已有更新，请刷新正文后重试。';
    }
    if (operation === 'revise' && failure.status === 429) return '当前预览任务过多，请稍后重试。';
  }
  if (operation === 'download') return '无法下载当前 EPUB，请重试。';
  return operation === 'revise' ? '暂时无法从原件开始编辑，请重试。' : '暂时无法读取当前正文，请重试。';
}

function epubFilename(title: string) {
  const suffix = '.epub';
  const safeTitle = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '')
    .replace(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?=\.|$)/iu, '_$&');
  const encoder = new TextEncoder();
  let bytesLeft = 255 - suffix.length;
  let name = '';
  for (const character of safeTitle) {
    bytesLeft -= encoder.encode(character).length;
    if (bytesLeft < 0) break;
    name += character;
  }
  return `${name || 'book'}${suffix}`;
}

function downloadEpub(blob: Blob, filename: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function AdminBookVersions({ api, book, active, busy, refreshAdmin }: {
  api: PrivateBookshelfApi;
  book: AdminBook;
  active: boolean;
  busy: boolean;
  refreshAdmin: () => Promise<boolean>;
}) {
  const [content, setContent] = useState<AdminBookContent | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [readError, setReadError] = useState('');
  const [startError, setStartError] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [starting, setStarting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [draft, setDraft] = useState<RevisionDraft | null>(null);
  const [published, setPublished] = useState(false);
  const startRequest = useRef<AbortController | null>(null);
  const downloadRequest = useRef<AbortController | null>(null);
  const contentHeading = useRef<HTMLHeadingElement>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const revisionFormat = content?.can_revise_epub ? 'EPUB' : content?.can_revise_txt ? 'TXT' : null;
  const canStart = active && !busy && !starting && !draft && !readError;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void api.adminBookContent(book.id, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setContent(result);
        setReadError('');
      }
    }).catch((failure) => {
      if (!controller.signal.aborted) setReadError(contentError(failure, 'read'));
    });
    return () => controller.abort();
  }, [active, api, book.id, book.content_version, refreshCount]);

  useEffect(() => () => {
    startRequest.current?.abort();
    downloadRequest.current?.abort();
  }, []);

  useEffect(() => {
    if (active && draft) editorHeading.current?.focus();
  }, [active, draft]);

  function refreshContent() {
    setStartError('');
    setReadError('');
    setRefreshCount((count) => count + 1);
  }

  async function startRevision() {
    if (!revisionFormat || !canStart || startRequest.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    startRequest.current = controller;
    setStartError('');
    setStarting(true);
    try {
      const opened: RevisionDraft = revisionFormat === 'EPUB'
        ? { format: 'EPUB', preview: await api.adminReviseEpubBook(book.id, signal) }
        : { format: 'TXT', preview: await api.adminReviseBook(book.id, signal) };
      if (signal.aborted) return;
      setPublished(false);
      setDraft(opened);
      if (opened.preview.base_version !== content?.content_version) refreshContent();
    } catch (failure) {
      if (!signal.aborted) setStartError(contentError(failure, 'revise'));
    } finally {
      startRequest.current = null;
      if (!signal.aborted) setStarting(false);
    }
  }

  function closeDraft() {
    refreshContent();
    setDraft(null);
    contentHeading.current?.focus();
  }

  async function revisionPublished() {
    setPublished(true);
    closeDraft();
    await refreshAdmin();
  }

  async function downloadCurrent() {
    if (!active || downloadRequest.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    downloadRequest.current = controller;
    setDownloadError('');
    setDownloading(true);
    try {
      const blob = await api.adminCurrentBookFile(book.id, signal);
      if (!signal.aborted) downloadEpub(blob, epubFilename(book.title));
    } catch (failure) {
      if (!signal.aborted) setDownloadError(contentError(failure, 'download'));
    } finally {
      downloadRequest.current = null;
      if (!signal.aborted) setDownloading(false);
    }
  }

  return <>
    <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-content-heading'>
      <div className='pbs-admin-actions'>
        <h2 id='book-content-heading' ref={contentHeading} tabIndex={-1}>正文</h2>
        <BookStatus enabled={book.enabled} />
      </div>
      {published && <p role='status' className='pbs-admin-message'>新版正文已发布。</p>}
      {content && <p>当前正文 · {content.chapter_count} 章</p>}
      {content?.can_download && <div className='pbs-admin-actions'>
        <button type='button' className='pbs-admin-button' disabled={downloading}
          onClick={() => void downloadCurrent()}>{downloading ? '正在下载 EPUB…' : '下载当前 EPUB'}</button>
      </div>}
      {downloadError && <p role='alert' className='pbs-admin-message error'>{downloadError}</p>}
      {readError ? <div className='pbs-admin-stack'>
        <p role='alert' className='pbs-admin-message error'>{readError}</p>
        <button type='button' className='pbs-admin-button' onClick={refreshContent}>重试读取正文</button>
      </div> : !content ? <p role='status'>正在读取正文…</p> : <>
        {!revisionFormat && <p className='pbs-admin-caption'>当前无法从原件重新清理。</p>}
        {revisionFormat && !draft && <div className='pbs-admin-actions'>
          <button type='button' className='pbs-admin-button primary' disabled={!canStart}
            onClick={() => void startRevision()}>{startError ? '重试重新清理' : '重新清理'}</button>
          {startError && <button type='button' className='pbs-admin-button' disabled={!canStart} onClick={refreshContent}>刷新正文</button>}
        </div>}
      </>}
      {starting && <p role='status'>正在从原件生成预览…</p>}
      {startError && <p role='alert' className='pbs-admin-message error'>{startError}</p>}
    </section>
    {draft && <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-revise-heading'>
      <h2 id='book-revise-heading' ref={editorHeading} tabIndex={-1}>重新清理</h2>
      {draft.format === 'EPUB'
        ? <EpubRevisionForm key={draft.preview.id} api={api} disabled={busy} initialPreview={draft.preview}
          bookId={book.id} currentVersion={content?.content_version} onDiscarded={closeDraft} onConfirmed={revisionPublished}
          onConflict={refreshContent} />
        : <TxtImportForm key={draft.preview.id} api={api} disabled={busy} initialPreview={draft.preview} revision={{ onDiscard: async () => {
          await api.adminDiscardTxt(draft.preview.id).catch((failure: unknown) => {
            if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
          });
          closeDraft();
        } }} onConfirmed={revisionPublished} />}
    </section>}
  </>;
}
