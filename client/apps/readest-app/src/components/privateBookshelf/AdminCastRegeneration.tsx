import { useCallback, useId, useState, type FormEvent } from 'react';
import type { BookCastAdmin, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiMutation, useAiRead } from './AdminAiState';

export function AdminCastRegeneration({ api, bookId, contentVersion, castRevisionId, characters, disabled, regenerate }: {
  api: PrivateBookshelfApi;
  bookId: string;
  contentVersion: number;
  castRevisionId: string;
  characters: BookCastAdmin['characters'];
  disabled: boolean;
  regenerate: (scope: Parameters<PrivateBookshelfApi['adminRegenerateBookCast']>[1]) => Promise<void>;
}) {
  const headingId = useId();
  const confirmationId = useId();
  const load = useCallback(async () => {
    const { versions } = await api.adminBookVersions(bookId);
    return versions.find(({ current, version }) => current && version === contentVersion)?.chapter_count;
  }, [api, bookId, contentVersion]);
  const { data: chapters, loading, error, refresh } = useAiRead(load, '暂时无法读取当前正文章节数。');
  const mutation = useAiMutation();
  const [selection, setSelection] = useState<{
    castRevisionId: string;
    scope: Parameters<typeof regenerate>[0];
    subject: string;
  }>();
  const confirmation = selection?.castRevisionId === castRevisionId ? selection : undefined;
  const [validation, setValidation] = useState('');
  const unavailable = disabled || loading || !!error || !chapters || mutation.busy;

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (unavailable || confirmation || chapters === undefined) return;
    const fields = new FormData(event.currentTarget);
    const start = Number(fields.get('start'));
    const end = Number(fields.get('end'));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > chapters) {
      setValidation(`请输入第 1 至 ${chapters} 章之间的范围，结束章不能早于起始章。`);
      return;
    }
    const target = String(fields.get('target'));
    const character = characters.find(({ id }) => target === `character:${id}`);
    if (target === 'all') setSelection({ castRevisionId, scope: { start, end }, subject: '全部音频' });
    else if (target === 'narration') setSelection({ castRevisionId, scope: { start, end, character_id: null }, subject: '旁白音频' });
    else if (character) setSelection({ castRevisionId, scope: { start, end, character_id: character.id }, subject: `角色「${character.name}」的音频` });
    else setValidation('角色名单已变化，请重新选择。');
  }

  async function confirm() {
    if (unavailable || !confirmation) return;
    if (await mutation.run(() => regenerate(confirmation.scope), '已提交重生成请求，可在「音频预生成」查看进度。')) {
      setSelection(undefined);
    }
  }

  return <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby={headingId}>
    <h2 id={headingId}>重新生成音频</h2>
    <p className='pbs-admin-caption'>使用当前已发布的配音。{chapters !== undefined && `当前正文共 ${chapters} 章。`}</p>
    {loading && <p role='status' className='pbs-admin-caption'>正在读取章节范围…</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {!loading && !error && chapters === undefined && <p className='pbs-admin-caption'>无法匹配当前正文版本，请刷新配音与分析进度。</p>}
    {chapters === 0 && <p className='pbs-admin-caption'>当前正文没有章节。</p>}
    {error && <button type='button' className='pbs-admin-button' disabled={disabled || loading}
      onClick={() => void refresh()}>重新读取章节范围</button>}
    <form className='pbs-admin-stack' onSubmit={review} onChange={() => setValidation('')}>
      <fieldset className='pbs-admin-stack' disabled={unavailable || !!confirmation}>
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field'>起始章<input name='start' type='number' min={1} max={chapters} required /></label>
          <label className='pbs-admin-field'>结束章<input name='end' type='number' min={1} max={chapters} required /></label>
        </div>
        <label className='pbs-admin-field'>发声对象
          <select name='target' defaultValue='all'>
            <option value='all'>全部</option>
            <option value='narration'>旁白</option>
            {characters.length > 0 && <optgroup label='角色'>
              {characters.map(({ id, name }) => <option key={id} value={`character:${id}`}>{name}</option>)}
            </optgroup>}
          </select>
        </label>
        {!confirmation && <>
          <p className='pbs-admin-caption'>旁白包括叙述、未匹配的对白，以及使用旁白音色的角色台词。</p>
          <button type='submit' className='pbs-admin-button danger'>重新生成音频</button>
        </>}
      </fieldset>
      {validation && <p role='alert' className='pbs-admin-message error'>{validation}</p>}
      {confirmation && <div className='pbs-admin-inset pbs-admin-stack' role='group' aria-labelledby={confirmationId}>
        <p id={confirmationId}>将重新生成第 {confirmation.scope.start} 至 {confirmation.scope.end} 章的{confirmation.subject}。其他已有片段会复用。</p>
        <div className='pbs-admin-actions'>
          <button type='button' className='pbs-admin-button' disabled={disabled || mutation.busy}
            onClick={() => setSelection(undefined)}>取消</button>
          <button type='button' className='pbs-admin-button danger' disabled={unavailable}
            onClick={() => void confirm()}>{mutation.busy ? '正在提交…' : '确认重生成'}</button>
        </div>
      </div>}
      {mutation.error && <p role='alert' className='pbs-admin-message error'>{mutation.error}</p>}
      {mutation.notice && <p role='status' className='pbs-admin-message'>{mutation.notice}{' '}
        <a href={`#audio-jobs/${encodeURIComponent(bookId)}`}>查看任务</a>
      </p>}
    </form>
  </section>;
}
