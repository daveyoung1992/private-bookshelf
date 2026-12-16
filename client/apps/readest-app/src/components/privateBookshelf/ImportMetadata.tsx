import { Button, Field, Fieldset, Input, Label, Select, Textarea } from '@headlessui/react';
import { useState } from 'react';
import type { BookCategory, EpubImportPreview, PrivateBookshelfApi, TxtImportPreview } from '@/services/privateBookshelf';

export type ImportConfirmation = Parameters<PrivateBookshelfApi['adminConfirmEpub']>[1] & {
  txt?: { revision: number; startOrdinal: number };
};

export type ImportReview = {
  categories: BookCategory[];
  multiple: boolean;
  submit: (input: ImportConfirmation, batch: boolean) => void;
  discard: () => void;
};

export function ImportMetadata({ review, preview, disabled, startOrdinal }: {
  review: ImportReview;
  disabled: boolean;
} & ({ preview: TxtImportPreview; startOrdinal: number } | { preview: EpubImportPreview; startOrdinal?: never })) {
  const document = startOrdinal === undefined ? preview : undefined;
  const [title, setTitle] = useState(() => document?.suggested_title || preview.filename.replace(/\.[^.]+$/, ''));
  const [author, setAuthor] = useState<string>();
  return <form className='pbs-admin-inset pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    if (disabled || !title.trim()) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const metadata = {
      title: title.trim(), author: text('author'), language: text('language'), summary: text('summary'),
      age_min: text('age_min') ? Number(text('age_min')) : undefined, category_id: text('category_id') || undefined,
    };
    const batch = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'batch';
    review.submit(startOrdinal === undefined
      ? { ...metadata, use_cover: fields.has('use_cover') }
      : { ...metadata, txt: { revision: preview.revision, startOrdinal } }, batch);
  }}>
    <h3>核对书籍资料</h3>
    <Fieldset className='pbs-admin-stack' disabled={disabled}>
      {document?.has_cover && <label className='pbs-admin-check'>
        <Input type='checkbox' name='use_cover' defaultChecked />使用内嵌封面
      </label>}
      <div className='pbs-admin-form-grid'>
        <Field className='pbs-admin-field'><Label>导入书名</Label>
          <Input name='title' required maxLength={300} value={title} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        <Field className='pbs-admin-field'><Label>导入作者</Label>
          <Input name='author' maxLength={300} value={author ?? preview.suggested_author ?? ''}
            onChange={(event) => setAuthor(event.target.value)} />
        </Field>
      </div>
      {!document && preview.suggested_author && author === undefined && <p>已从文件头识别作者，可以编辑。</p>}
      <Field className='pbs-admin-field'><Label>语言</Label>
        <Input name='language' maxLength={40} defaultValue={document?.language ?? 'zh-CN'} />
      </Field>
      <Field className='pbs-admin-field'><Label>简介</Label>
        <Textarea name='summary' maxLength={5000} defaultValue={document?.summary ?? ''} />
      </Field>
      <div className='pbs-admin-form-grid'>
        <Field className='pbs-admin-field'><Label>最低适龄</Label>
          <Input name='age_min' type='number' min={0} max={120} placeholder='留空表示未标注' />
        </Field>
        <Field className='pbs-admin-field'><Label>分类</Label>
          <Select name='category_id' defaultValue=''>
            <option value=''>未分类</option>
            {review.categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
      </div>
      <p className='pbs-admin-caption'>入库后默认不上架，可先授权再启用。</p>
      <div className='pbs-admin-actions'>
        <Button type='submit' className='pbs-admin-button primary' disabled={disabled || !title.trim()}>确认入库</Button>
        {review.multiple && <Button type='submit' name='batch' className='pbs-admin-button' disabled={disabled || !title.trim()}>加入批量确认</Button>}
      </div>
    </Fieldset>
  </form>;
}
