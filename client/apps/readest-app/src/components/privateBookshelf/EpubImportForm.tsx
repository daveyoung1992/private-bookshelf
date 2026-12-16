import { Button, Select } from '@headlessui/react';
import { useEffect, useId, useState } from 'react';
import type { EpubImportPreview, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { bookFormat, importError } from '@/services/privateBookshelf/bookImports';
import { ImportMetadata, type ImportReview } from './ImportMetadata';

function EpubCover({ api, id, format }: { api: PrivateBookshelfApi; id: string; format: string }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void api.adminEpubCover(id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, id]);

  if (failed) return <p role='status'>无法显示内嵌封面预览。</p>;
  if (!url) return <p role='status'>正在读取内嵌封面…</p>;
  return <figure className='pbs-admin-cover'>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={url} alt={`${format} 内嵌封面预览`} onError={() => setFailed(true)} />
  </figure>;
}

export function EpubImportForm({ api, initialPreview, disabled, review }: {
  api: PrivateBookshelfApi; initialPreview: EpubImportPreview; disabled: boolean; review: ImportReview;
}) {
  const [preview, setPreview] = useState(initialPreview);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const chapterId = useId();
  const busy = disabled || loading;
  const invalid = preview.status === 'invalid' || !preview.chapters.length || !preview.sample;
  const format = bookFormat(initialPreview.filename) ?? 'EPUB';

  async function readChapter(chapter: number) {
    if (busy) return;
    setLoading(true);
    setError(undefined);
    try {
      setPreview(await api.adminEpubPreview(preview.id, chapter));
    } catch (failure) {
      setError(importError(failure, '读取选中章节', format));
    } finally {
      setLoading(false);
    }
  }

  return <div className='pbs-admin-stack'>
    <div className='pbs-admin-actions'>
      <h3>核对目录与正文 · 共 {preview.chapter_count} 章</h3>
      <Button className='pbs-admin-button' disabled={busy} onClick={review.discard}>移除预览</Button>
    </div>
    {!!preview.duplicate_book_ids.length && <p role='status'>书库中已有 {preview.duplicate_book_ids.length} 本书使用相同的原始文件。</p>}
    {!!preview.warnings?.length && <ul className='pbs-admin-message' aria-label='转换说明'>
      {preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
    </ul>}
    {invalid && <p role='alert'>无法生成有效预览，请移除后检查原文件并重新上传。</p>}
    <label className='pbs-admin-field' htmlFor={chapterId}>目录与正文预览</label>
    <Select id={chapterId} value={preview.sample?.ordinal ?? ''} disabled={busy || invalid}
      onChange={(event) => void readChapter(Number(event.target.value))}>
      {preview.chapters.map(({ ordinal, title, word_count }) => (
        <option key={ordinal} value={ordinal}>{ordinal}. {title} · {word_count} 字</option>
      ))}
    </Select>
    {loading && <p role='status'>读取选中章节中…</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    <div className='epub-sample' tabIndex={0} role='region' aria-label='章节正文预览'>{preview.sample?.text}</div>
    {preview.sample?.truncated && <p className='pbs-admin-caption'>仅显示本章正文片段。</p>}
    {preview.has_cover ? <EpubCover api={api} id={preview.id} format={format} /> : <p>无内嵌封面</p>}
    <ImportMetadata review={review} preview={initialPreview} disabled={busy || invalid} />
    <style jsx>{`
      .epub-sample { max-height: 18rem; overflow: auto; white-space: pre-wrap; padding: 12px; line-height: 1.65;
        border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-bg); }
    `}</style>
  </div>;
}
