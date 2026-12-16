import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  ReadingPlanAnnotation,
  ReadingPlanDiff,
  ReadingPlanPart,
  ReadingPlanPronunciation,
} from '@/services/privateBookshelf/readingPlanAdmin';
import { AdminTable, ConfirmAction } from './AdminUi';

function ReviewDialog({ title, busy, close, children }: {
  title: string;
  busy: boolean;
  close: () => void;
  children: ReactNode;
}) {
  return <Dialog open className='fixed inset-0 z-[110]' onClose={() => { if (!busy) close(); }}>
    <DialogBackdrop className='fixed inset-0 z-[60] bg-black/50' />
    <div className='pbs-admin fixed inset-0 z-[61] overflow-y-auto'>
      <div className='flex min-h-full items-center justify-center p-4'>
        <DialogPanel className='pbs-admin-panel pbs-admin-stack w-full max-w-3xl'>
          <DialogTitle as='h3'>{title}</DialogTitle>
          {children}
          <div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button' disabled={busy} onClick={close}>关闭</button>
          </div>
        </DialogPanel>
      </div>
    </div>
  </Dialog>;
}

export function ReadingPlanAnnotationEditor({ part, pronunciation, chapter, busy, error, close, save }: {
  part: ReadingPlanPart;
  pronunciation?: ReadingPlanPronunciation;
  chapter: number;
  busy: boolean;
  error: string;
  close: () => void;
  save: (operation: ReadingPlanAnnotation) => Promise<boolean>;
}) {
  const excerpt = useRef<HTMLTextAreaElement>(null);
  const [range, setRange] = useState(pronunciation);
  const [pinyin, setPinyin] = useState(pronunciation?.pinyin.join(' ') ?? '');
  const [replacement, setReplacement] = useState(pronunciation?.replacement ?? '');
  const dictionaryMark = pronunciation?.origin === 'dictionary' || pronunciation?.origin === 'book';
  const [scope, setScope] = useState<ReadingPlanAnnotation['scope']>(dictionaryMark ? 'book' : 'occurrence');
  const [wholeWord, setWholeWord] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const syllables = pinyin.trim().split(/\s+/u).filter(Boolean);
  const validRange = !!range && /^\p{Script=Han}+$/u.test(range.original);
  const validScope = scope === 'occurrence' || (wholeWord && !!range && [...range.original].length >= 2);
  const canRemove = dictionaryMark ? scope === 'book' : scope === 'occurrence' &&
    (pronunciation?.origin === 'manual' || pronunciation?.origin === 'occurrence');
  const validPinyin = validRange && syllables.length === [...range.original].length &&
    syllables.every((item) => /^[a-z]+[1-5]$/u.test(item));
  const validReplacement = !replacement.trim() || (validRange && /^\p{Script=Han}+$/u.test(replacement.trim()) &&
    [...replacement.trim()].length === [...range.original].length);

  function selectExcerpt() {
    const input = excerpt.current;
    if (!input) return;
    // Textarea selections count CRLF as one character, while the protocol uses raw UTF-16 offsets.
    let { selectionStart, selectionEnd } = input;
    for (const newline of part.text.matchAll(/\r\n/gu)) {
      if (newline.index < selectionStart) selectionStart++;
      if (newline.index < selectionEnd) selectionEnd++;
    }
    const original = part.text.slice(selectionStart, selectionEnd);
    if (!/^\p{Script=Han}+$/u.test(original)) {
      setSelectionError('请选择连续的完整汉字。');
      return;
    }
    setRange({ start: part.start + selectionStart, end: part.start + selectionEnd, original,
      pinyin: [], replacement: null, origin: '' });
    setSelectionError('');
    setWholeWord(false);
    setPinyin('');
    setReplacement('');
  }

  async function submit(op: ReadingPlanAnnotation['op']) {
    if (!range || !validRange || !validScope) return false;
    return save({ op, scope, chapter_ordinal: chapter, source: part.source,
      start: range.start, end: range.end, original: range.original,
      pinyin: op === 'set' ? syllables : range.pinyin,
      replacement: op === 'set' ? replacement.trim() || null : range.replacement });
  }

  return <ReviewDialog title='标音草稿' busy={busy} close={close}>
    <fieldset className='pbs-admin-stack border-0 p-0' disabled={busy}>
      {!pronunciation && <>
        <label className='pbs-admin-field'>片段原文
          <textarea ref={excerpt} rows={4} readOnly value={part.text} />
        </label>
        <button type='button' className='pbs-admin-button' onClick={selectExcerpt}>使用所选原文</button>
        {selectionError && <p role='alert'>{selectionError}</p>}
      </>}
      {range && <p>「{range.original}」 · [{range.start}, {range.end})</p>}
      <label className='pbs-admin-field'>标音范围
        <select value={scope} onChange={(event) => {
          setScope(event.target.value === 'book' ? 'book' : 'occurrence');
          setWholeWord(false);
        }}>
          <option value='occurrence'>本处</option>
          <option value='book'>全书词条</option>
        </select>
      </label>
      {scope === 'book' && <label><input type='checkbox' checked={wholeWord}
        onChange={(event) => setWholeWord(event.target.checked)} /> 所选原文是至少两个字的完整词</label>}
      <label className='pbs-admin-field'>拼音（每字一项，以空格分隔，声调 1–5）
        <input value={pinyin} onChange={(event) => setPinyin(event.target.value)} placeholder='chong2 chong2' />
      </label>
      <label className='pbs-admin-field'>同音替换（可选）
        <input value={replacement} onChange={(event) => setReplacement(event.target.value)} />
      </label>
      <div className='pbs-admin-actions'>
        <button type='button' className='pbs-admin-button primary'
          disabled={!validPinyin || !validReplacement || !validScope}
          onClick={() => void submit('set')}>保存到草稿</button>
        {canRemove && <ConfirmAction label='移除标音' confirm='确认移除标音'
          disabled={!validRange || !validScope} onConfirm={() => submit('remove')}>
          从草稿移除此范围的标音。
        </ConfirmAction>}
      </div>
    </fieldset>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
  </ReviewDialog>;
}

export function ReadingPlanDiffReview({ diff, busy, disabled, error, close, apply }: {
  diff: ReadingPlanDiff;
  busy: boolean;
  disabled: boolean;
  error: string;
  close: () => void;
  apply: () => Promise<boolean>;
}) {
  const [expired, setExpired] = useState(() => Date.now() >= diff.expires_at);
  useEffect(() => {
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, diff.expires_at - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [diff.expires_at]);
  const expiry = new Date(diff.expires_at);
  return <ReviewDialog title='朗读计划差异' busy={busy} close={close}>
    <p>预计合成 {diff.estimated_chars.toLocaleString('zh-CN')} 字符 · 待复核或未落实 {diff.unresolved_count} 项</p>
    <p className='pbs-admin-caption'>实际扣费以供应商用量为准。预览有效至 {expiry.toLocaleString('zh-CN')}。</p>
    <AdminTable headings={['章节', '复用', '缺失', '替换', '退出清单', '预计合成字符', '候选用量估算']}>
      {diff.chapters.map((row) => <tr key={row.chapter_ordinal}>
        <td>第 {row.chapter_ordinal} 章</td><td>{row.reuse}</td><td>{row.missing}</td>
        <td>{row.replace}</td><td>{row.retire}</td><td>{row.chars}</td>
        <td>
          {row.estimates?.map(({ unit, min, max, incomplete }) => <div key={unit}>
            {min === max ? max : `${min}–${max}`} {unit}{incomplete ? '（部分候选）' : ''}
          </div>)}
          {!!row.unknown_estimates && <small>{row.unknown_estimates} 段缺少计费单价或计量规则</small>}
          {!row.estimates?.length && !row.unknown_estimates && '—'}
        </td>
      </tr>)}
    </AdminTable>
    <ConfirmAction label='应用差异' confirm='确认应用差异' disabled={busy || disabled || expired || Date.now() >= diff.expires_at}
      onConfirm={async () => {
        if (Date.now() >= diff.expires_at) { setExpired(true); return false; }
        return apply();
      }}>
      将应用上述计划差异，所需的新合成可能产生供应商费用。
    </ConfirmAction>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {expired && <p role='alert'>差异预览已过期，请重新预览。</p>}
  </ReviewDialog>;
}
