import { Button, Input, Select, Textarea } from '@headlessui/react';
import { useEffect, useState } from 'react';
import type { BookCategory, EpubImportPreview, PrivateBookshelfApi, TxtImportPreview } from '@/services/privateBookshelf';
import { bookFormat } from '@/services/privateBookshelf/bookImports';
import { LibraryOptions } from './AdminLibraryUi';

type Preview = TxtImportPreview | EpubImportPreview;
export type ImportChoice = Parameters<PrivateBookshelfApi['adminConfirmEpub']>[1] & {
  revision?: number; start_ordinal?: number; enabled?: boolean; tags?: string[]; cover?: File;
};
export type ImportReview = {
  categories: BookCategory[]; multiple: boolean; locked?: boolean; discard: () => void;
  submit: (input: ImportChoice, batch: boolean) => void;
};

export function initialChoice(preview: Preview): ImportChoice {
  const doc = 'encoding' in preview ? undefined : preview;
  return {
    title: doc?.suggested_title || preview.filename.replace(/\.[^.]+$/, ''), author: preview.suggested_author ?? '',
    language: doc?.language ?? 'zh-CN', summary: doc?.summary ?? '',
    ...(doc ? { use_cover: doc.has_cover, revision: doc.revision ?? 1 }
      : { revision: preview.revision, start_ordinal: 1 }),
  };
}

function ImportCover({ api, preview, file }: { api: PrivateBookshelfApi; preview: Preview; file?: File }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let url = '';
    setFailed(false);
    setSrc('');
    void (async () => {
      const image = file ?? await api.adminEpubCover(preview.id, controller.signal);
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(image);
      setSrc(url);
    })().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [api, preview.id, file]);
  if (failed) return <small role='status'>无法显示封面预览。</small>;
  return src && <figure className='pbs-admin-cover'><img src={src} alt={file ? '待上传封面' : `${bookFormat(preview.filename)} 内嵌封面预览`}
    onError={() => setFailed(true)} /></figure>;
}

export function ImportFields({ api, preview, start, review, disabled, ready }: {
  api: PrivateBookshelfApi; preview: Preview; start: number; review: ImportReview; disabled: boolean; ready: boolean;
}) {
  const defaults = initialChoice(preview);
  const [title, setTitle] = useState(defaults.title);
  const [author, setAuthor] = useState<string>();
  const [cover, setCover] = useState<File>();
  const [error, setError] = useState('');
  const [category, setCategory] = useState('');
  const stale = !!category && !review.categories.some(({ id }) => id === category);
  const blocked = disabled || review.locked || !ready || !title.trim() || !!error || stale;
  return <form className='pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    if (blocked) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const tags = [...new Set(text('tags').split(/[,，\n]/u).map((tag) => tag.trim()).filter(Boolean))];
    review.submit({ ...defaults, title: title.trim(), author: text('author'), language: text('language'), summary: text('summary'),
      age_min: text('age_min') ? Number(text('age_min')) : undefined, category_id: category || undefined,
      ...('encoding' in preview ? { start_ordinal: start } : { use_cover: fields.has('use_cover') && !cover }),
      ...(tags.length && { tags }), cover, enabled: fields.has('enabled'),
    }, (event.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'batch');
  }}>
    <fieldset disabled={disabled} className='pbs-admin-stack'>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>书籍资料</h2>
        <label className='pbs-admin-field'>书名<Input aria-label='导入书名' required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className='pbs-admin-field'>作者<Input aria-label='导入作者' name='author' maxLength={300} value={author ?? defaults.author} onChange={(e) => setAuthor(e.target.value)} /></label>
        <label className='pbs-admin-field'>分类<Select aria-label='分类' value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value=''>未分类</option>{review.categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select></label>
        {stale && <p role='alert'>原分类已变更，请重新选择分类。</p>}
        <LibraryOptions title='封面与其他资料' open={defaults.use_cover}>
          {(defaults.use_cover || cover) && <ImportCover api={api} preview={preview} file={cover} />}
          {defaults.use_cover && <label className='pbs-admin-check'><Input type='checkbox' disabled={!!cover} name='use_cover' defaultChecked />使用内嵌封面</label>}
          <label className='pbs-admin-field'>选择封面图片<Input type='file' accept='image/png,image/jpeg,image/webp' onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 2 * 1024 * 1024) {
              setError('请选择非空的 PNG、JPEG 或 WebP 图片，大小不超过 2 MiB。'); return;
            }
            setError(''); setCover(file);
          }} /></label>
          {(cover || error) && <Button type='button' className='library-subtle' onClick={() => { setCover(undefined); setError(''); }}>撤销封面修改</Button>}
          <label className='pbs-admin-field'>最低适龄<Input name='age_min' type='number' min={0} max={120} placeholder='未标注' /></label>
          <label className='pbs-admin-field'>语言<Input name='language' maxLength={40} defaultValue={defaults.language} /></label>
          <label className='pbs-admin-field'>标签<Input name='tags' placeholder='用逗号分隔' /></label>
          <label className='pbs-admin-field'>简介<Textarea name='summary' maxLength={5000} defaultValue={defaults.summary} /></label>
        </LibraryOptions>
        {error && <p role='alert'>{error}</p>}
        <label className='pbs-admin-check'><Input type='checkbox' name='enabled' />入库后上架</label>
      </section>
      <small>默认不上架。上架后已授权的成员可阅读。确认后可能消耗分析与合成额度。</small>
      {!review.locked && <Button type='submit' className='pbs-admin-button primary' disabled={blocked} aria-label='确认入库'>确认入库 · {preview.chapter_count - start + 1} 章</Button>}
      {!review.locked && review.multiple && <Button type='submit' name='batch' className='library-subtle' disabled={blocked}>加入批量确认</Button>}
    </fieldset>
  </form>;
}
