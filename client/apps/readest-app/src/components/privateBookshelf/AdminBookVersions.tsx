import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type AdminBook, type BookVersions, type EpubImportPreview, type ImportedBook,
  type PrivateBookshelfApi, type TxtImportPreview,
} from '@/services/privateBookshelf';
import { BookStatus } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable, ConfirmAction } from './AdminUi';
import { EpubRevisionForm } from './EpubRevisionForm';
import { TxtImportForm } from './TxtImportForm';

type RevisionDraft = { format: 'TXT'; preview: TxtImportPreview } | { format: 'EPUB'; preview: EpubImportPreview };

function versionError(failure: unknown, starting: boolean, format = 'TXT') {
  if (failure instanceof ApiError) {
    if (failure.status === 401 || failure.status === 403) return '请重新使用管理员账号登录。';
    if (starting && failure.status === 404) return `书籍或原始 ${format} 已不可用，请刷新正文版本。`;
    if (starting && failure.status === 409) return '暂时无法从原件创建预览。原件可能已不可用，或正文版本已变化。请刷新版本后重试。';
    if (starting && failure.status === 429) return '当前预览任务过多，请稍后重试。';
  }
  return starting ? '暂时无法从原件开始编辑，请重试。' : '暂时无法读取正文版本，请重试。';
}

type VersionOperation = 'revise' | 'download' | 'restore';

function versionActionError(failure: unknown, operation: 'download' | 'restore') {
  const label = operation === 'download' ? '下载 EPUB' : '回退正文';
  if (failure instanceof ApiError) {
    if (failure.code === 'EPUB_RESTORE_ARCHIVE_INVALID') return '历史 EPUB 文件缺失、受损或无法核对，当前正文仍可继续使用。';
    if (failure.code === 'EPUB_RESTORE_RULES_INVALID') return '历史版的清理规则缺失或与原件不一致，无法回退。';
    switch (failure.status) {
      case 401:
      case 403: return '请重新使用管理员账号登录。';
      case 404: return '书籍或所选正文版本已不可用，请核对刷新后的版本列表。';
      case 409: return `当前正文版本已变化或有其他任务正在处理。请核对刷新后的版本列表，再尝试${label}。`;
      case 422: return `所选正文版本当前无法${label}，请核对刷新后的版本列表。`;
      case 429: return `${label}请求过多，请稍后重试。`;
    }
  }
  return operation === 'restore'
    ? '暂未确认回退结果，请核对刷新后的当前版本。'
    : '下载 EPUB 失败，请重试。';
}

function epubFilename(title: string, version: number) {
  const suffix = `-v${version}.epub`;
  const safeTitle = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '')
    .replace(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?=\.)/iu, '_$&');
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
  const [history, setHistory] = useState<BookVersions | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [historyError, setHistoryError] = useState('');
  const [startError, setStartError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pending, setPending] = useState<VersionOperation | null>(null);
  const [draft, setDraft] = useState<RevisionDraft | null>(null);
  const [publication, setPublication] = useState<{ version?: number; restoredFrom?: number } | null>(null);
  const operationRequest = useRef<AbortController | null>(null);
  const versionsHeading = useRef<HTMLHeadingElement>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const currentVersion = history?.versions.find((version) => version.current)?.version;
  const revisionFormat = history?.can_revise_epub ? 'EPUB' : history?.can_revise ? 'TXT' : null;
  const actionsDisabled = busy || pending !== null || draft !== null;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setHistory(null);
    setHistoryError('');
    void api.adminBookVersions(book.id, controller.signal).then((result) => {
      if (!controller.signal.aborted) setHistory(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setHistoryError(versionError(failure, false));
    });
    return () => controller.abort();
  }, [active, api, book.id, refreshCount]);

  useEffect(() => () => operationRequest.current?.abort(), []);
  useEffect(() => {
    if (!active) return;
    if (draft) editorHeading.current?.focus();
    else if (publication) versionsHeading.current?.focus();
  }, [active, draft, publication]);

  function refreshHistory() {
    setHistory(null);
    setHistoryError('');
    setRefreshCount((count) => count + 1);
  }

  async function runOperation(operation: VersionOperation, work: (signal: AbortSignal) => Promise<void>) {
    if (!active || actionsDisabled || operationRequest.current) return false;
    const controller = new AbortController();
    operationRequest.current = controller;
    setPending(operation);
    setStartError('');
    setActionError('');
    try {
      await work(controller.signal);
      return !controller.signal.aborted;
    } catch (failure) {
      if (controller.signal.aborted) return false;
      if (operation === 'revise') {
        setStartError(versionError(failure, true, revisionFormat ?? 'TXT'));
      } else {
        setActionError(versionActionError(failure, operation));
        const status = failure instanceof ApiError ? failure.status : undefined;
        const staleHistory = status === 404 || status === 409 || status === 422;
        const uncertainRestore = operation === 'restore' && (status === undefined || status >= 500);
        if (staleHistory || uncertainRestore) refreshHistory();
      }
      return false;
    } finally {
      operationRequest.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  function startRevision() {
    if (!revisionFormat) return;
    return runOperation('revise', async (signal) => {
      const opened: RevisionDraft = revisionFormat === 'EPUB'
        ? { format: 'EPUB', preview: await api.adminReviseEpubBook(book.id, signal) }
        : { format: 'TXT', preview: await api.adminReviseBook(book.id, signal) };
      if (signal.aborted) return;
      setPublication(null);
      setDraft(opened);
      if (opened.format === 'EPUB' && opened.preview.base_version !== currentVersion) refreshHistory();
    });
  }

  function closeDraft() {
    refreshHistory();
    setDraft(null);
    versionsHeading.current?.focus();
  }

  async function revisionPublished(receipt: ImportedBook) {
    setPublication({ version: receipt.version });
    closeDraft();
    await refreshAdmin();
  }

  function downloadVersion(version: number) {
    return runOperation('download', async (signal) => {
      const blob = await api.adminBookVersionFile(book.id, version, signal);
      if (!signal.aborted) downloadEpub(blob, epubFilename(book.title, version));
    });
  }

  async function restoreVersion(version: number) {
    if (currentVersion === undefined) return false;
    return runOperation('restore', async (signal) => {
      const receipt = await api.adminRestoreBookVersion(book.id, version, currentVersion);
      if (signal.aborted) return;
      setPublication({ version: receipt.version, restoredFrom: version });
      refreshHistory();
      await refreshAdmin();
    });
  }

  return <>
    <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-versions-heading'>
      <div className='pbs-admin-actions'>
        <h2 id='book-versions-heading' ref={versionsHeading} tabIndex={-1}>正文版本</h2>
        <BookStatus enabled={book.enabled} />
      </div>
      {publication && <p role='status' className='pbs-admin-message' data-testid='book-version-publication'>
        {publication.version === undefined ? '新版正文已发布。' : `正文 v${publication.version} 已发布。`}
        {publication.restoredFrom !== undefined && `回退来源为 v${publication.restoredFrom}。`}
      </p>}
      {draft && <p className='pbs-admin-caption'>请先发布或退出本书的重新清理编辑，再下载或回退正文版本。</p>}
      {actionError && <p role='alert' className='pbs-admin-message error' data-testid='book-version-action-error'>{actionError}</p>}
      {historyError ? <div className='pbs-admin-stack'>
        <p role='alert' className='pbs-admin-message error'>{historyError}</p>
        <button type='button' className='pbs-admin-button' disabled={busy || pending !== null} onClick={refreshHistory}>重试读取版本</button>
      </div> : !history ? <p role='status'>正在读取正文版本…</p> : <>
        {history.versions.length ? <AdminTable headings={['版本', '章节数', '发布时间', '正文校验值', '状态', '操作']}>
          {[...history.versions].sort((left, right) => right.version - left.version).map((version) => <tr key={version.version} data-testid={`book-version-${version.version}`}>
            <td>
              <strong>v{version.version}</strong>
              {version.restored_from !== undefined && <div><small>回退自 v{version.restored_from}</small></div>}
            </td>
            <td>{version.chapter_count} 章</td>
            <td><time dateTime={version.created_at}>{new Date(version.created_at).toLocaleString('zh-CN')}</time></td>
            <td><code>{version.content_hash}</code></td>
            <td><AdminStatus active={version.current}>{version.current ? '当前发布' : '历史版本'}</AdminStatus></td>
            <td>
              <div className='pbs-admin-actions'>
                {version.can_download && <button type='button' className='pbs-admin-button' disabled={actionsDisabled}
                  onClick={() => void downloadVersion(version.version)}>下载 EPUB</button>}
                {version.can_restore && <ConfirmAction key={currentVersion} label='回退此版本' confirm='确认回退'
                  disabled={actionsDisabled || currentVersion === undefined} onConfirm={() => restoreVersion(version.version)}>
                  将 v{version.version} 的正文恢复为一个新版本，当前正文 v{currentVersion} 仍会留档。
                  续读定位可能调整，分角色朗读需要重新分析。书籍元数据、上架状态和阅读权限都会保留。
                </ConfirmAction>}
                {!version.can_download && !version.can_restore && '—'}
              </div>
            </td>
          </tr>)}
        </AdminTable> : <AdminEmpty>暂无正文版本记录。</AdminEmpty>}
        {!revisionFormat && <p className='pbs-admin-caption'>{book.format === 'EPUB'
          ? '这本书没有可用于重新清理的 EPUB 原件。'
          : '这本书没有可用的原始 TXT，无法重新清理。'}</p>}
        {revisionFormat && !draft && <div className='pbs-admin-stack'>
          <p className='pbs-admin-caption'>{revisionFormat === 'EPUB'
            ? '从保留的 EPUB 原件开始，沿用当前版本的清理规则。'
            : '从保留的 TXT 原件开始，沿用当前版本的拆章设置和清理规则。'}</p>
          <div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button primary' disabled={actionsDisabled}
              data-testid={revisionFormat === 'EPUB' ? 'epub-revision-start' : undefined}
              onClick={() => void startRevision()}>{startError ? '重试开始编辑' : '重新清理'}</button>
            {startError && <button type='button' className='pbs-admin-button' disabled={actionsDisabled} onClick={() => {
              setStartError('');
              refreshHistory();
            }}>刷新版本</button>}
          </div>
        </div>}
      </>}
      {pending === 'revise' && <p role='status'>正在从原件生成预览…</p>}
      {pending === 'download' && <p role='status'>正在下载 EPUB…</p>}
      {pending === 'restore' && <p role='status'>正在回退正文…</p>}
      {startError && <p role='alert' className='pbs-admin-message error'>{startError}</p>}
    </section>
    {draft && <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-revise-heading'>
      <h2 id='book-revise-heading' ref={editorHeading} tabIndex={-1}>重新清理{draft.preview.base_version !== undefined ? ` · 基于 v${draft.preview.base_version}` : ''}</h2>
      {draft.format === 'EPUB'
        ? <EpubRevisionForm key={draft.preview.id} api={api} disabled={busy} initialPreview={draft.preview}
          bookId={book.id} currentVersion={currentVersion} onDiscarded={closeDraft} onConfirmed={revisionPublished}
          onConflict={refreshHistory} />
        : <TxtImportForm key={draft.preview.id} api={api} disabled={busy} revision={{ initialPreview: draft.preview, onDiscard: async () => {
          await api.adminDiscardTxt(draft.preview.id).catch(() => undefined);
          closeDraft();
        } }} onConfirmed={async (receipt) => {
          setPublication({ version: receipt.version });
          refreshHistory();
          await refreshAdmin();
          setDraft(null);
        }} />}
    </section>}
  </>;
}
