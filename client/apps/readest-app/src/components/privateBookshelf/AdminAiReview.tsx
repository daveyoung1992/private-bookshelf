import { useState } from 'react';
import type { AiCharacter as Character, AiEvidence as Evidence, AiJobDetail as JobDetail, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';
import { AiFeedback, AiTime, useAiMutation } from './AdminAiState';

type ChapterNumbers = ReadonlyMap<string, number>;

type Attributes = { name: string; gender: string; age: string; aliases: string; personality: string };
const genders = { male: '男', female: '女', other: '其他', unknown: '未确定' };

function evidenceKey(span: Evidence) {
  return JSON.stringify([span.chapterId, span.start, span.end]);
}

function EvidenceLocation({ evidence, chapters }: { evidence: Evidence; chapters: ChapterNumbers }) {
  const chapter = chapters.get(evidence.chapterId);
  return <>{chapter === undefined ? '章节位置' : `第 ${chapter} 章`} · 第 {evidence.paragraphIndex + 1}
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

type ReviewProps = { api: PrivateBookshelfApi; detail: JobDetail; disabled: boolean; refresh: () => Promise<void> };

function ReviewForm({ api, detail, disabled, refresh, mutation }: ReviewProps & { mutation: ReturnType<typeof useAiMutation> }) {
  const source = detail.revision ?? detail.candidate;
  const [selectedId, setSelectedId] = useState<string>();
  const [edits, setEdits] = useState<Record<string, Attributes>>({});
  const [speakers, setSpeakers] = useState<Record<string, string | null>>({});
  const [merge, setMerge] = useState<{ source: string; target: string }>();
  const [page, setPage] = useState(0);
  const [validation, setValidation] = useState('');
  const chapters = new Map(detail.chapters.map(({ chapterId, ordinal }) => [chapterId, ordinal]));
  const selected = source.characters.find(({ id }) => id === selectedId) ?? source.characters[0];
  const names = new Map(source.characters.map(({ id, name }) => [id, edits[id]?.name.trim() || name]));
  const editsAllowed = detail.job.status === 'ready' && detail.job.current;
  const busy = mutation.busy || disabled;
  const dirty = Object.keys(edits).length > 0 || Object.keys(speakers).length > 0 || !!merge;
  const confirmed = detail.revisions.find(({ id }) => id === detail.publishedRevisionId);
  const currentConfirmed = !!confirmed && confirmed.id === detail.revision?.id;
  const pageSize = 20;
  const lastPage = Math.max(0, Math.ceil(source.dialogue.length / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);

  function updateField(character: Character, name: keyof Attributes, value: string) {
    setEdits((current) => ({ ...current, [character.id]: { ...(current[character.id] ?? fieldsOf(character)), [name]: value } }));
    setValidation('');
  }

  async function save(publish: boolean) {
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
      await api.adminSaveAiResult(detail.job.id, {
        baseRevisionId: detail.revision?.id ?? null,
        patch: { characters, dialogue },
        publish,
      });
      await refresh();
    }, publish ? '人物复核已确认。' : '复核草稿已保存。');
  }

  return <form className='pbs-admin-stack' style={{ marginTop: 16 }} onSubmit={(event) => {
    event.preventDefault();
    if (editsAllowed && !busy && (dirty || !detail.revision)) void save(false);
  }}>
    <AiFeedback error={validation || mutation.error} notice={mutation.notice} />
    {detail.job.status !== 'ready' && detail.job.completedChapters > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>当前已识别的人物</h2>
      <p className='pbs-admin-caption'>已分析 {detail.job.completedChapters} / {detail.job.totalChapters} 章，识别到 {source.characters.length} 位人物。</p>
    </section>}
    {selected ? <div className='pbs-admin-grid detail'>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-actions'><h2>人物与原文证据</h2>
          <AdminStatus active={currentConfirmed}>{currentConfirmed ? '已确认' : detail.revision ? '复核草稿'
            : detail.job.status === 'ready' ? '待复核' : '部分结果'}</AdminStatus>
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
    </div> : <section className='pbs-admin-panel'><AdminEmpty>{detail.job.completedChapters > 0
      ? '已完成的章节暂未识别到有原文证据的人物。' : '完成首章分析后，这里会显示识别到的人物及原文证据。'}</AdminEmpty></section>}
    {source.dialogue.length > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>发言证据</h2>
      <AdminTable headings={['位置', '原文', '发言归属']}>
        {source.dialogue.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((line, index) => {
          const key = evidenceKey(line);
          const speaker = Object.hasOwn(speakers, key) ? speakers[key] : line.characterId;
          return <tr key={key}>
            <td><EvidenceLocation evidence={line} chapters={chapters} /></td>
            <td style={{ whiteSpace: 'pre-wrap' }}>{line.quote}</td>
            <td>{editsAllowed ? <select aria-label={`第 ${currentPage * pageSize + index + 1} 条发言的归属`} disabled={busy}
              value={speaker ?? ''} onChange={(event) => setSpeakers({ ...speakers, [key]: event.target.value || null })}>
              <option value=''>未知</option>
              {Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select> : (speaker && names.get(speaker)) || '未知'}</td>
          </tr>;
        })}
      </AdminTable>
      {lastPage > 0 && <div className='pbs-admin-actions'>
        <button type='button' className='pbs-admin-button' disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
        <span>第 {currentPage + 1} / {lastPage + 1} 页，共 {source.dialogue.length} 条</span>
        <button type='button' className='pbs-admin-button' disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>下一页</button>
      </div>}
    </section>}
    {(source.characters.length > 0 || source.dialogue.length > 0) && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>复核与确认</h2>
      {confirmed && <div className='pbs-admin-inset pbs-admin-stack'>
        <strong>已确认的分析修订</strong>
        <p><code>{confirmed.id}</code> · <AiTime value={confirmed.createdAt} /></p>
      </div>}
      {detail.revision && !currentConfirmed && <p className='pbs-admin-caption'>最近保存草稿 <AiTime value={detail.revision.createdAt} /></p>}
      <p className='pbs-admin-caption'>此处可校对人物和发言归属。旁白、角色音色与音频预生成在本书的「角色配音」页确认。</p>
      {editsAllowed ? <div className='pbs-admin-actions'>
        <button type='submit' className='pbs-admin-button' disabled={busy || (!dirty && !!detail.revision)}>保存复核草稿</button>
        <button type='button' className='pbs-admin-button primary' disabled={busy || (currentConfirmed && !dirty)}
          onClick={() => void save(true)}>确认人物复核</button>
      </div> : <p className='pbs-admin-caption'>任务完成且正文仍为当前版本时可复核。</p>}
    </section>}
  </form>;
}

export function AdminAiReview(props: ReviewProps) {
  const mutation = useAiMutation();
  return <ReviewForm key={`${props.detail.job.id}:${props.detail.revision?.id ?? ''}`} {...props} mutation={mutation} />;
}
