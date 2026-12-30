import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { AiCharacter as Character, AiDialogue, AiEvidence as Evidence, AiRevision, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable, ConfirmAction } from './AdminUi';
import { AiFeedback, AiTime, canReviewAiJob, isPartialAnalysisReady, useAiMutation, useAiRead } from './AdminAiState';
import { useAdminMobile } from './AdminMobile';
import { AdminMobileRows } from './AdminMobileRows';
import { useEditorPages } from './useEditorPages';

type JobPage = Awaited<ReturnType<PrivateBookshelfApi['adminAiJobPage']>>;
type JobStatus = Awaited<ReturnType<PrivateBookshelfApi['adminAiJobStatus']>>;
type JobReview = Awaited<ReturnType<PrivateBookshelfApi['adminAiJobReview']>>;

type ChapterNumbers = ReadonlyMap<string, string>;
const chapterLabel = ({ title, ordinal }: JobReview['chapters'][number]) => title || `第 ${ordinal} 章`;

type Attributes = { name: string; gender: string; age: string; aliases: string; personality: string };
const genders = { male: '男', female: '女', other: '其他', unknown: '未确定' };

function evidenceKey(span: Evidence) {
  return JSON.stringify([span.chapterId, span.start, span.end]);
}

function EvidenceLocation({ evidence, chapters }: { evidence: Evidence; chapters: ChapterNumbers }) {
  const chapter = chapters.get(evidence.chapterId);
  return <>{chapter ?? '章节位置'} · 第 {evidence.paragraphIndex + 1}
    {evidence.endParagraphIndex > evidence.paragraphIndex && `–${evidence.endParagraphIndex + 1}`} 段</>;
}

function EvidenceList({ evidence, chapters }: { evidence: Evidence[]; chapters: ChapterNumbers }) {
  const [expanded, setExpanded] = useState(false);
  if (!evidence.length) return <AdminEmpty>暂无原文证据。</AdminEmpty>;
  return <div className='pbs-admin-stack'>
    {(expanded ? evidence : evidence.slice(0, 8)).map((span) => <div className='pbs-admin-inset' key={evidenceKey(span)}>
      <small><EvidenceLocation evidence={span} chapters={chapters} /></small>
      <p style={{ whiteSpace: 'pre-wrap' }}>{span.quote}</p>
    </div>)}
    {evidence.length > 8 && <button type='button' className='pbs-admin-button' aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起其余证据' : `查看全部 ${evidence.length} 条证据`}</button>}
  </div>;
}

function fieldsOf(character: Character): Attributes {
  return {
    name: character.name, gender: character.gender ?? 'unknown', age: character.age?.toString() ?? '',
    aliases: character.aliases.join('\n'), personality: character.personality.join('\n'),
  };
}

function onePerLine(text: string) {
  return [...new Set(text.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean))];
}

type ReviewProps = {
  api: PrivateBookshelfApi; status: JobStatus; disabled: boolean; refresh: () => Promise<void>; bookChapters?: number;
};

function ReviewLabel({ job, revision, publishedRevision, bookChapters }: Pick<JobReview, 'revision' | 'publishedRevision'> & { job: JobStatus['job']; bookChapters?: number }) {
  if (isPartialAnalysisReady(job)) return <AdminStatus active={false}>部分结果</AdminStatus>;
  const confirmed = !!revision && revision.id === publishedRevision?.id;
  return <AdminStatus active={confirmed}>{confirmed ? '已确认' : revision ? '复核草稿'
    : canReviewAiJob(job, bookChapters) ? '待复核' : job.targeted ? '任务结果' : '部分结果'}</AdminStatus>;
}

function Chapters({ chapters }: Pick<JobReview, 'chapters'>) {
  return chapters.length > 0 && <details>
    <summary>已完成章节（{chapters.length}）</summary>
    <p>{chapters.map(chapterLabel).join('、')}</p>
  </details>;
}

function DialogueTable({ dialogue, chapters, speaker, more }: {
  more?: () => void;
  dialogue: AiDialogue[]; chapters: ChapterNumbers; speaker: (line: AiDialogue, index: number) => ReactNode;
}) {
  const mobile = useAdminMobile();
  if (mobile) return <AdminMobileRows items={dialogue} keyOf={evidenceKey} estimate={148} more={more}
    render={(line, index) => <div className='pbs-admin-inset pbs-admin-stack' style={{ marginBottom: 10 }}>
      <small><EvidenceLocation evidence={line} chapters={chapters} /></small>
      <p className='whitespace-pre-wrap break-words'>{line.quote}</p>
      <div className='pbs-admin-field'>发言归属 · {speaker(line, index)}</div>
    </div>} />;
  return <AdminTable headings={['位置', '原文', '发言归属']}>
    {dialogue.map((line, index) => <tr key={evidenceKey(line)}>
      <td><EvidenceLocation evidence={line} chapters={chapters} /></td>
      <td style={{ whiteSpace: 'pre-wrap' }}>{line.quote}</td>
      <td>{speaker(line, index)}</td>
    </tr>)}
  </AdminTable>;
}

function DialoguePages({ page, pageSize, count, setPage, disabled }: {
  page: number; pageSize: number; count: number; setPage: (page: number) => void; disabled?: boolean;
}) {
  const pages = Math.ceil(count / pageSize);
  return pages > 1 && <div className='pbs-admin-actions'>
    <button type='button' className='pbs-admin-button' disabled={disabled || page === 0} onClick={() => setPage(page - 1)}>上一页</button>
    <span>第 {page + 1} / {pages} 页，共 {count} 条</span>
    <button type='button' className='pbs-admin-button' disabled={disabled || page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</button>
  </div>;
}

function ReviewForm({ api, status, detail, disabled, onSaved, close, mutation, bookChapters }: Pick<ReviewProps, 'api' | 'status' | 'disabled' | 'bookChapters'> & {
  detail: JobReview; onSaved: (value: AiRevision) => Promise<void>; close: () => void; mutation: ReturnType<typeof useAiMutation>;
}) {
  const { result: source, publishedRevision: confirmed } = detail;
  const [selectedId, setSelectedId] = useState<string>();
  const [edits, setEdits] = useState<Record<string, Attributes>>({});
  const [speakers, setSpeakers] = useState<Record<string, string | null>>({});
  const [merge, setMerge] = useState<{ source: string; target: string }>();
  const [page, setPage] = useState(0);
  const [validation, setValidation] = useState('');
  const chapters = new Map(detail.chapters.map((chapter) => [chapter.chapterId, chapterLabel(chapter)]));
  const selected = source.characters.find(({ id }) => id === selectedId) ?? source.characters[0];
  const names = new Map(source.characters.map(({ id, name }) => [id, edits[id]?.name.trim() || name]));
  const editsAllowed = canReviewAiJob(status.job, bookChapters);
  const busy = mutation.busy || disabled;
  const dirty = Object.keys(edits).length > 0 || Object.keys(speakers).length > 0 || !!merge;
  const currentConfirmed = !!confirmed && confirmed.id === detail.revision?.id;
  const pageSize = 20;
  const lastPage = Math.max(0, Math.ceil(source.dialogue.length / pageSize) - 1);
  const mobile = useAdminMobile();
  const currentPage = mobile ? 0 : Math.min(page, lastPage);

  function updateField(character: Character, name: keyof Attributes, value: string) {
    setEdits((current) => ({ ...current, [character.id]: { ...(current[character.id] ?? fieldsOf(character)), [name]: value } }));
    setValidation('');
  }

  async function save(publish: boolean) {
    if (!editsAllowed || busy) return;
    const characters = source.characters.flatMap((character) => {
      const mergeInto = merge?.source === character.id ? merge.target : undefined;
      if (!edits[character.id] && !mergeInto) return [];
      const original = fieldsOf(character);
      const edit = edits[character.id] ?? original;
      const name = edit.name.trim();
      return [{
        id: character.id, name, mergeInto,
        ...(edit.gender !== original.gender && { gender: edit.gender === 'unknown' ? null : edit.gender }),
        ...(edit.age.trim() !== original.age && { age: edit.age.trim() || null }),
        ...(edit.aliases !== original.aliases && { aliases: onePerLine(edit.aliases) }),
        ...(edit.personality !== original.personality && { personality: onePerLine(edit.personality) }),
      }];
    });
    const invalid = characters.find((character) => !character.name || character.name.length > 200 ||
      character.aliases?.some((alias) => alias.length > 200) || character.personality?.some((trait) => trait.length > 500));
    if (invalid) {
      setSelectedId(invalid.id);
      setValidation('姓名须填写且最多 200 字。每个别名最多 200 字，每条性格描述最多 500 字。');
      return;
    }
    const dialogue = source.dialogue.flatMap((line) => {
      const speaker = speakers[evidenceKey(line)];
      const characterId = merge && speaker === merge.source ? merge.target : speaker;
      return characterId !== undefined && characterId !== line.characterId
        ? [{ chapterId: line.chapterId, start: line.start, end: line.end, characterId }] : [];
    });
    await mutation.run(async () => {
      const revision = await api.adminSaveAiResult(status.job.id, {
        baseRevisionId: detail.revision?.id ?? null,
        patch: { characters, dialogue },
        publish,
      });
      await onSaved(revision);
    }, publish ? '人物复核已确认。' : '复核草稿已保存。');
  }

  return <form className='pbs-admin-stack' style={{ marginTop: 16 }} onSubmit={(event) => {
    event.preventDefault();
    if (editsAllowed && !busy && (dirty || !detail.revision)) void save(false);
  }}>
    <AiFeedback error={validation || mutation.error} notice={mutation.notice} />
    <div className='pbs-admin-actions'>
      {dirty ? <ConfirmAction label='退出复核' confirm='放弃未保存的修改' disabled={mutation.busy}
        onConfirm={async () => { close(); return true; }}>退出复核会放弃未保存的修改。</ConfirmAction>
        : <button type='button' className='pbs-admin-button' disabled={mutation.busy} onClick={close}>返回结果浏览</button>}
    </div>
    {selected ? <div className='pbs-admin-grid detail'>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-actions'><h2>人物与原文证据</h2>
          <ReviewLabel job={status.job} bookChapters={bookChapters} revision={detail.revision} publishedRevision={confirmed} />
        </div>
        <label className='pbs-admin-field'>选择人物（{source.characters.length}）
          <select aria-label='选择人物' value={selected.id} onChange={(event) => setSelectedId(event.target.value)}>
            {source.characters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {selected.confidence != null && <p className='pbs-admin-caption'>模型置信度 {Math.round(selected.confidence * 100)}%</p>}
        <EvidenceList key={selected.id} evidence={selected.evidence} chapters={chapters} />
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>人物属性复核</h2>
        <fieldset className='pbs-admin-stack' disabled={!editsAllowed || busy}>
          <div className='pbs-admin-form-grid'>
            <label className='pbs-admin-field'>姓名<input maxLength={200} value={edits[selected.id]?.name ?? selected.name}
              onChange={(event) => updateField(selected, 'name', event.target.value)} /></label>
            <label className='pbs-admin-field'>性别 <select aria-label='性别' value={edits[selected.id]?.gender ?? selected.gender ?? 'unknown'}
              onChange={(event) => updateField(selected, 'gender', event.target.value)}>
              {selected.gender && !Object.hasOwn(genders, selected.gender) && <option value={selected.gender}>{selected.gender}</option>}
              {Object.entries(genders).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
            <label className='pbs-admin-field'>年龄或年龄段<input maxLength={200} placeholder='未知可留空'
              value={edits[selected.id]?.age ?? selected.age?.toString() ?? ''}
              onChange={(event) => updateField(selected, 'age', event.target.value)} /></label>
          </div>
          <label className='pbs-admin-field'>别名（每行一个）<textarea value={edits[selected.id]?.aliases ?? selected.aliases.join('\n')}
            onChange={(event) => updateField(selected, 'aliases', event.target.value)} /></label>
          <label className='pbs-admin-field'>性格（每行一条）<textarea value={edits[selected.id]?.personality ?? selected.personality.join('\n')}
            onChange={(event) => updateField(selected, 'personality', event.target.value)} /></label>
          {source.characters.length > 1 && <label className='pbs-admin-field'>将当前人物合并到
            <select value={merge?.source === selected.id ? merge.target : ''} onChange={(event) => {
              const target = event.target.value;
              setMerge(target ? { source: selected.id, target } : undefined);
            }}>
              <option value=''>选择要保留的人物</option>
              {Array.from(names).filter(([id]) => id !== selected.id).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>}
          {merge && <div className='pbs-admin-inset pbs-admin-stack'>
            <p>保存后会把「{names.get(merge.source)}」的别名、证据和发言归到「{names.get(merge.target)}」。</p>
            <button type='button' className='pbs-admin-button' onClick={() => setMerge(undefined)}>取消合并</button>
          </div>}
        </fieldset>
      </section>
    </div> : <section className='pbs-admin-panel'><AdminEmpty>已完成的章节暂未识别到有原文证据的人物。</AdminEmpty></section>}
    {source.dialogue.length > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>发言证据</h2>
      <DialogueTable chapters={chapters} dialogue={mobile ? source.dialogue : source.dialogue.slice(currentPage * pageSize, (currentPage + 1) * pageSize)}
        speaker={(line, index) => {
          const key = evidenceKey(line);
          const speaker = Object.hasOwn(speakers, key) ? speakers[key] : line.characterId;
          return editsAllowed ? <select aria-label={`第 ${currentPage * pageSize + index + 1} 条发言的归属`} disabled={busy}
            value={speaker ?? ''} onChange={(event) => {
              const value = event.target.value || null;
              setSpeakers((current) => ({ ...current, [key]: value }));
            }}>
            <option value=''>未知</option>
            {Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select> : (speaker && names.get(speaker)) || '未知';
        }} />
      {!mobile && <DialoguePages page={currentPage} pageSize={pageSize} count={source.dialogue.length} setPage={setPage} />}
    </section>}
    {(source.characters.length > 0 || source.dialogue.length > 0) && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>复核与确认</h2>
      {confirmed && <div className='pbs-admin-inset pbs-admin-stack'>
        <strong>上次确认</strong>
        <AiTime value={confirmed.createdAt} />
      </div>}
      {detail.revision && !currentConfirmed && <p className='pbs-admin-caption'>最近保存草稿 <AiTime value={detail.revision.createdAt} /></p>}
      <p className='pbs-admin-caption'>此处可校对人物和发言归属。旁白和角色音色在本书的「角色配音」页确认。</p>
      {editsAllowed ? <div className='pbs-admin-actions'>
        <button type='submit' className='pbs-admin-button' disabled={busy || (!dirty && !!detail.revision)}>保存复核草稿</button>
        <button type='button' className='pbs-admin-button primary' disabled={busy || (currentConfirmed && !dirty)}
          onClick={() => void save(true)}>确认人物复核</button>
      </div> : <p className='pbs-admin-caption'>当前正文的所有章节分析完成后可复核。</p>}
    </section>}
  </form>;
}

function ReviewEditor({ api, status, disabled, refresh, close, bookChapters }: ReviewProps & { close: () => void }) {
  const jobId = status.job.id;
  const load = useCallback((signal: AbortSignal) => api.adminAiJobReview(jobId, signal), [api, jobId]);
  const { data, loading, error, refresh: read, replace } = useAiRead(load, '暂时无法读取完整复核内容。');
  const mutation = useAiMutation();
  return data ? <ReviewForm api={api} status={status} bookChapters={bookChapters} detail={data} disabled={disabled} close={close}
    key={data.revision?.id ?? ''} mutation={mutation} onSaved={async ({ characters, dialogue, ...revision }) => {
      replace({ ...data, result: { characters, dialogue }, revision,
        publishedRevision: revision.published ? revision : data.publishedRevision });
      await refresh();
    }} /> : <section className='pbs-admin-panel pbs-admin-stack'>
    <button type='button' className='pbs-admin-button' onClick={close}>返回结果浏览</button>
    <AiFeedback error={error} loading={loading} retry={() => void read()} />
  </section>;
}

function ReviewBrowse({ api, status, disabled, edit, bookChapters }: Omit<ReviewProps, 'refresh'> & { edit: () => void }) {
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const { job, resultVersion } = status;
  const mobile = useAdminMobile();
  const requestedPage = mobile ? 0 : page;
  const load = useCallback((signal: AbortSignal) => api.adminAiJobPage(job.id, requestedPage, selectedId, signal),
    [api, job.id, requestedPage, selectedId, resultVersion]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取人物与发言。');
  const readNext = useCallback(async (last: JobPage, signal: AbortSignal) => {
    const next = await api.adminAiJobPage(job.id, last.page + 1, selectedId, signal);
    if (next.resultVersion !== last.resultVersion || next.page !== last.page + 1 || next.pageSize !== last.pageSize ||
      next.dialogueCount !== last.dialogueCount || next.dialogue.length !== Math.min(next.pageSize, next.dialogueCount - next.page * next.pageSize)) {
      throw new Error('dialogue changed');
    }
    return next;
  }, [api, job.id, selectedId]);
  const batches = useEditorPages(data, mobile && !loading && !error && data?.page === 0,
    last => last.pageSize > 0 && last.dialogue.length === last.pageSize && (last.page + 1) * last.pageSize < last.dialogueCount, readNext, '发言读取失败或结果已变化，请重试或刷新结果。');
  const dialogue = useMemo(() => batches.pages.flatMap(batch => batch.dialogue), [batches.pages]);
  const chapters = new Map(data?.chapters.map((chapter) => [chapter.chapterId, chapterLabel(chapter)]));
  const names = new Map(data?.characters.map(({ id, name }) => [id, name]));
  const selected = data?.character;
  return <>
    <AiFeedback loading={loading} error={error} retry={() => void refresh()} />
    {data && <>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <Chapters chapters={data.chapters} />
        <div className='pbs-admin-actions'><h2>人物与原文证据</h2>
          <ReviewLabel job={job} bookChapters={bookChapters} revision={data.revision} publishedRevision={data.publishedRevision} />
          {canReviewAiJob(job, bookChapters) && (data.characters.length > 0 || data.dialogueCount > 0) &&
            <button type='button' className='pbs-admin-button primary' disabled={disabled || loading || !!error}
              onClick={edit}>开始复核</button>}
        </div>
        {selected ? <>
          <label className='pbs-admin-field'>选择人物（{data.characters.length}）
            <select aria-label='选择人物' value={selected.id} disabled={loading} onChange={(event) => setSelectedId(event.target.value)}>
              {data.characters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          {selected.confidence != null && <p className='pbs-admin-caption'>模型置信度 {Math.round(selected.confidence * 100)}%</p>}
          <EvidenceList key={selected.id} evidence={selected.evidence} chapters={chapters} />
        </> : <AdminEmpty>已完成的章节暂未识别到有原文证据的人物。</AdminEmpty>}
      </section>
      {data.dialogueCount > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>发言证据</h2>
        <DialogueTable dialogue={mobile ? dialogue : data.dialogue} more={batches.more} chapters={chapters}
          speaker={(line) => (line.characterId && names.get(line.characterId)) || '未知'} />
        {mobile ? <AiFeedback loading={batches.loading} error={batches.error} retry={() => void batches.retry()} /> :
          <DialoguePages page={data.page} pageSize={data.pageSize} count={data.dialogueCount} setPage={setPage} disabled={loading} />}
      </section>}
    </>}
  </>;
}

export function AdminAiReview(props: ReviewProps) {
  const [editing, setEditing] = useState(false);
  return editing ? <ReviewEditor {...props} close={() => setEditing(false)} />
    : <ReviewBrowse {...props} edit={() => setEditing(true)} />;
}
