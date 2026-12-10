import { useCallback, useState, type FormEvent } from 'react';
import type { AdminBook, BookCastAvailability, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { bookHref } from './AdminBooks';
import { useAiRead } from './AdminAiState';
import { AudioVersionLabel } from './AdminAudioUi';

type AudioScope = Parameters<PrivateBookshelfApi['adminStartAudioJob']>[1];

const castReasons: Partial<Record<NonNullable<BookCastAvailability['reason']>, string>> = {
  content_changed: '正文已更新，请发布适用当前正文的角色配音。',
  analysis_changed: '人物分析已更新，请重新发布角色配音。',
  analysis_not_published: '正在等待首批章节分析结果。',
  chapter_analysis_pending: '正在等待所选章节完成分析。',
  cast_not_published: '请先发布本书的角色配音。',
  voice_unavailable: '当前配音的音色不可用，请检查角色配音和音色设置。',
};

function AudioScopeFields({ api, book, busy, start }: {
  api: PrivateBookshelfApi;
  book: AdminBook;
  busy: boolean;
  start: (bookId: string, scope: AudioScope) => void;
}) {
  const load = useCallback(async () => {
    const [cast, versions] = await Promise.all([api.adminBookCast(book.id), api.adminBookVersions(book.id)]);
    const version = versions.versions.find((item) => item.current && item.version === cast.content_version);
    return { cast, version };
  }, [api, book.id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的发布版本及章节数。');
  const [mode, setMode] = useState<AudioScope['mode']>('first');
  const [validation, setValidation] = useState('');
  const chapters = data?.version?.chapter_count;
  const reason = data?.cast.reason;
  const blocked = !book.enabled ? '请先上架本书。'
    : reason && reason !== 'voice_unavailable' && castReasons[reason] ? castReasons[reason]
    : data && !data.version ? '无法匹配当前正文版本，请刷新版本。'
    : chapters === 0 ? '当前正文没有章节。' : '';
  const disabled = busy || loading || !!error || !!blocked || chapters === undefined;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || chapters === undefined) return;
    const fields = new FormData(event.currentTarget);
    const first = Number(fields.get('first'));
    const startOrdinal = Number(fields.get('start'));
    const end = Number(fields.get('end'));
    const inRange = (value: number) => Number.isSafeInteger(value) && value >= 1 && value <= chapters;
    if (mode === 'first' && !inRange(first)) {
      setValidation(`请输入 1 至 ${chapters} 之间的章数。`);
      return;
    }
    if (mode === 'range' && (!inRange(startOrdinal) || !inRange(end) || end < startOrdinal)) {
      setValidation(`请输入第 1 至 ${chapters} 章之间的连续范围，结束章不能早于起始章。`);
      return;
    }
    setValidation('');
    start(book.id, mode === 'first' ? { mode, first } : mode === 'range' ? { mode, start: startOrdinal, end } : { mode });
  }

  return <form className='pbs-admin-stack' onSubmit={submit} onChange={() => setValidation('')}>
    {loading && <p role='status' className='pbs-admin-caption'>正在核对发布版本…</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {data && <p className='pbs-admin-caption'>
      {data.cast.published && !data.cast.published.stale_reason
        ? <AudioVersionLabel version={{ content_version: data.cast.content_version, cast_revision_id: data.cast.published.id }} />
        : `正文 v${data.cast.content_version}`}
      {chapters === undefined ? '' : ` · 共 ${chapters} 章`}
    </p>}
    {reason === 'voice_unavailable' && <p className='pbs-admin-caption'>{castReasons.voice_unavailable}</p>}
    {blocked && <p className='pbs-admin-caption'>{blocked}</p>}
    <div className='pbs-admin-actions'>
      <a href={bookHref(book.id, 'cast')}>查看本书配音</a>
      <button className='pbs-admin-button' type='button' disabled={busy || loading} onClick={() => void refresh()}>刷新版本</button>
    </div>
    <fieldset key={data?.version?.version} className='pbs-admin-stack' disabled={disabled}>
      <label className='pbs-admin-field'>预生成范围<select value={mode} onChange={(event) => setMode(event.target.value as AudioScope['mode'])}>
        <option value='first'>前几章</option><option value='range'>指定范围</option><option value='all'>全书</option>
      </select></label>
      {mode === 'first' && <label className='pbs-admin-field'>从第 1 章开始，生成章数
        <input name='first' type='number' min={1} max={chapters} defaultValue={Math.min(3, chapters || 1)} required />
      </label>}
      {mode === 'range' && <div className='pbs-admin-form-grid'>
        <label className='pbs-admin-field'>起始章<input name='start' type='number' min={1} max={chapters} required /></label>
        <label className='pbs-admin-field'>结束章<input name='end' type='number' min={1} max={chapters} required /></label>
      </div>}
      {mode === 'all' && chapters !== undefined && <p className='pbs-admin-caption'>将为当前发布版本的 {chapters} 章安排生成。</p>}
      {validation && <p role='alert' className='pbs-admin-message error'>{validation}</p>}
      <button className='pbs-admin-button primary' type='submit'>创建预生成任务</button>
    </fieldset>
  </form>;
}

export function AdminAudioForm({ api, books, initialBookId, busy, start }: {
  api: PrivateBookshelfApi;
  books: AdminBook[];
  initialBookId?: string;
  busy: boolean;
  start: (bookId: string, scope: AudioScope) => void;
}) {
  const [bookId, setBookId] = useState(initialBookId ?? '');
  const book = books.find((entry) => entry.id === bookId);
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>新建预生成任务</h2>
    <label className='pbs-admin-field'>书籍
      <select value={book ? bookId : ''} disabled={busy} onChange={(event) => setBookId(event.target.value)}>
        <option value=''>选择书籍</option>
        {books.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}{entry.enabled ? '' : ' · 未上架'}</option>)}
      </select>
    </label>
    {book && <AudioScopeFields key={book.id} api={api} book={book} busy={busy} start={start} />}
  </section>;
}
