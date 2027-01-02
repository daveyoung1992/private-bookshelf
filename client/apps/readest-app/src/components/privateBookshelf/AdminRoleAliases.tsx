import { AdminMobileRows } from './AdminMobileRows';
import { Button, Input, Tab, TabGroup, TabList, TabPanel, TabPanels, Textarea } from '@headlessui/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import { ApiError, type BookCastAdmin, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { castError } from './AdminCastSupport';
import { CastDialog } from './AdminCastVoice';
import { matchesSearch } from './AdminUi';

type Character = BookCastAdmin['characters'][number];
type RoleEditCast = BookCastAdmin & { role_source?: { jobId: string; baseRevisionId: string | null } };
const nameKey = (name: string) => name.normalize('NFKC').toLowerCase().trim();
type AliasRows = { names: string[]; busy: boolean; edit: (name: string) => void; remove: (name: string) => void };
function AliasRow({ index, style, data }: ListChildComponentProps<AliasRows>) {
  const name = data.names[index]!;
  return <div style={style} className='pbs-role-alias-row'>
    <Button title={name} disabled={data.busy} aria-label={`编辑别名${name}`} onClick={() => data.edit(name)}>{name}</Button>
    <Button className='pbs-role-danger' disabled={data.busy} aria-label={`移除别名${name}`} onClick={() => data.remove(name)}>移除</Button>
  </div>;
}

type MergeRows = { choices: Character[]; target: string; busy: boolean; choose: (id: string) => void; voiceLabel: (id: string) => string };
function MergeRow({ index, style, data }: ListChildComponentProps<MergeRows>) {
  const role = data.choices[index]!;
  const selected = data.target === role.id;
  return <div style={style}>
    <Button className='pbs-role-option' aria-pressed={selected} disabled={data.busy} onClick={() => data.choose(role.id)}>
      <strong>{role.name}</strong><small>{data.voiceLabel(role.id)}</small>{selected && <Check aria-hidden size={18} />}
    </Button>
  </div>;
}

export function parseRoleAliases(text: string) {
  const unique = new Map<string, string>();
  for (const name of text.split(/[,，、\r\n]+/u).map((item) => item.trim()).filter(Boolean)) {
    if (!unique.has(nameKey(name))) unique.set(nameKey(name), name);
  }
  return [...unique.values()];
}

// Resolve the current analysis with status-only reads. Do not load all dialogue to edit one role.
async function roleAnalysisSource(api: PrivateBookshelfApi, data: RoleEditCast, signal?: AbortSignal) {
  const jobs = await api.adminAiJobs(data.book_id, signal);
  const current = jobs.filter((job) => job.current && job.contentVersion === data.content_version &&
    job.completedChapters > 0 && (!data.role_source || job.id === data.role_source.jobId));
  for (const job of current) {
    const status = await api.adminAiJobStatus(job.id, signal);
    // A progressive cast can be edited after its first completed chapter. The server
    // checks the revision and completion count again in the same write transaction.
    if (data.role_source?.baseRevisionId === null && !status.latestRevisionId) return { id: job.id, base: null };
    if (status.latestRevisionId && status.publishedRevisionId === status.latestRevisionId) {
      return { id: job.id, base: status.latestRevisionId };
    }
  }
  throw new ApiError(409, 'analysis is not editable', 'analysis_changed');
}

export function AdminRoleAliases({ api, data, character, mobile, voiceLabel, onBusyChange, onSaved }: {
  api: PrivateBookshelfApi; data: RoleEditCast; character: Character; mobile: boolean;
  voiceLabel: (id: string) => string; onBusyChange: (busy: boolean) => void;
  onSaved: (mergedInto?: string) => Promise<void>;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState(character.aliases);
  const baseAnalysis = useRef(data.analysis_revision_id);
  const [editing, setEditing] = useState<number>();
  const [query, setQuery] = useState('');
  const [aliasQuery, setAliasQuery] = useState('');
  const [target, setTarget] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [mergePage, setMergePage] = useState(0);
  const [source, setSource] = useState<Awaited<ReturnType<typeof roleAnalysisSource>>>();
  const [checking, setChecking] = useState(true);
  const [sourceError, setSourceError] = useState('');
  const writing = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setSource(undefined); setChecking(true); setSourceError('');
    void roleAnalysisSource(api, data, controller.signal).then((result) => {
      if (!controller.signal.aborted) setSource(result);
    }).catch(() => {
      if (!controller.signal.aborted) setSourceError('当前人物分析尚无可编辑结果，请先等待至少一个章节完成分析，再重新打开人物详情。');
    }).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [api, data]);
  const values = [...draft];
  values.splice(editing ?? values.length, 0, ...parseRoleAliases(text));
  const aliases = parseRoleAliases(values.join('\n'));
  const dirty = aliases.join('\n') !== character.aliases.join('\n');
  const changed = baseAnalysis.current !== data.analysis_revision_id;
  const matchingAliases = aliases.filter((alias) => matchesSearch(aliasQuery, alias));
  const others = useMemo(() => data.characters.filter(({ id }) => id !== character.id), [data, character.id]);
  const occupied = useMemo(() => {
    const owners = new Map<string, string>();
    for (const role of others) {
      for (const name of [role.name, ...role.aliases]) owners.set(nameKey(name), role.name);
    }
    for (const alias of character.aliases) owners.delete(nameKey(alias));
    owners.set('旁白', '旁白');
    owners.set(nameKey(character.name), character.name);
    return owners;
  }, [character, others]);
  const choices = others.filter((role) => matchesSearch(query, role.name, ...role.aliases));
  const targetRole = choices.find(({ id }) => id === target);
  const conflict = aliases.find((alias) => occupied.has(nameKey(alias)));
  const invalid = aliases.some((alias) => alias.length > 200);

  async function save(merge = false) {
    if (!source || changed || writing.current || (merge ? dirty || !targetRole : !dirty || !!conflict || invalid)) return;
    writing.current = true;
    setBusy(true); onBusyChange(true);
    setError('');
    try {
      const latest = await api.adminBookCast(data.book_id);
      if (latest.analysis_revision_id !== data.analysis_revision_id || latest.content_version !== data.content_version) {
        throw new ApiError(409, 'analysis changed', 'analysis_changed');
      }
      if (merge && latest.cast_revision_id !== data.cast_revision_id) throw new ApiError(409, 'cast changed', 'cast_changed');
      await api.adminSaveAiResult(source.id, { baseRevisionId: source.base, publish: true,
        expectedCastRevisionId: data.published?.id ?? data.cast_revision_id, expectedDraftRevisionId: data.draft?.id ?? null,
        expectedCompletedChapters: data.analyzed_chapters?.length ?? 0,
        patch: { characters: [{ id: character.id, ...(merge ? { mergeInto: target } : { aliases }) }], dialogue: [] } });
      await onSaved(merge ? target : undefined);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code === 'alias_conflict'
        ? '姓名或别名冲突，请重新打开人物详情核对别名。'
        : failure instanceof ApiError && failure.code === 'analysis_changed'
        ? '当前分析暂不可编辑，或已被更新。请核对分析进度并重新打开人物详情。'
        : castError(failure, '保存结果暂未确认，请重新读取人物信息后核对。'));
    } finally { writing.current = false; setBusy(false); onBusyChange(false); setConfirm(false); }
  }

  function paginate<T,>(rows: T[], index: number, change: (page: number) => void) {
    const pages = Math.ceil(rows.length / 32);
    const current = Math.max(0, Math.min(index, pages - 1));
    return {
      items: mobile ? rows : rows.slice(current * 32, current * 32 + 32),
      controls: !mobile && pages > 1 && <div className='pbs-role-spread'>
        <Button disabled={!current} onClick={() => change(current - 1)}>上一页</Button>
        <small>{current + 1} / {pages}</small>
        <Button disabled={current + 1 === pages} onClick={() => change(current + 1)}>下一页</Button>
      </div>,
    };
  }
  const names = paginate(matchingAliases, page, setPage);
  const targets = paginate(choices, mergePage, setMergePage);
  function selectAlias(name: string, edit: boolean) {
    setDraft(aliases.filter((alias) => alias !== name));
    setEditing(edit ? aliases.indexOf(name) : undefined);
    setText(edit ? name : ''); setError('');
    if (edit) { setAliasQuery(''); setPage(0); input.current?.focus(); }
  }
  return <>
    <div className='pbs-admin-stack'>
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      {checking && <p role='status'>正在核对分析状态…</p>}
      {changed && !busy && <p role='alert'>人物分析已更新，请返回人物详情重新核对。</p>}
      {sourceError && <p role='alert'>{sourceError} <a href={`#books/${encodeURIComponent(data.book_id)}/characters`}>查看分析</a></p>}
      <TabGroup className='pbs-admin-stack'>
        <TabList className='pbs-role-tabs'>
          <Tab disabled={busy}>别名</Tab><Tab disabled={busy}>角色合并</Tab>
        </TabList>
        <TabPanels>
          <TabPanel className='pbs-role-box pbs-admin-stack'>
            <label className='pbs-admin-field'>添加或修改别名
              <Textarea ref={input} rows={2} placeholder='小温, Wen Yuan, Mr. Wen' value={text} disabled={busy}
                onChange={(event) => { setText(event.target.value); setError(''); }} />
            </label>
            <small>点别名可修改。批量输入用半角逗号 (,) 或换行分隔。</small>
            <div className='pbs-role-spread'><strong>别名 · {aliases.length}</strong>{dirty && <small>未保存</small>}</div>
            {(aliases.length > 6 || aliasQuery) && <label className='pbs-role-search'><Search aria-hidden size={18} />
              <Input type='search' aria-label='搜索别名' placeholder='搜索别名' value={aliasQuery} onChange={(event) => { setAliasQuery(event.target.value); setPage(0); }} />
            </label>}
            {names.items.length && mobile ? <AdminMobileRows items={names.items} keyOf={name => name} estimate={52}
              render={(_, index) => <AliasRow index={index} style={{ minHeight: 52 }} data={{ names: names.items, busy,
                edit: name => selectAlias(name, true), remove: name => selectAlias(name, false) }} />} />
              : names.items.length ? <FixedSizeList<AliasRows> width='100%' height={Math.min(208, names.items.length * 52)} itemCount={names.items.length}
              itemSize={52} itemKey={(index) => names.items[index]!} itemData={{ names: names.items, busy,
                edit: (name) => selectAlias(name, true), remove: (name) => selectAlias(name, false) }} key={`${page}/${aliasQuery}`}>{AliasRow}</FixedSizeList>
              : <small>{aliasQuery ? '没有匹配的别名' : '尚未添加别名'}</small>}
            {names.controls}
            {conflict && <p role='alert'>“{conflict}”与「{occupied.get(nameKey(conflict))}」的姓名或别名冲突。</p>}
            {invalid && <p role='alert'>每个别名最多 200 字。</p>}
            <Button className='pbs-admin-button primary' disabled={!source || changed || !dirty || !!conflict || invalid || busy} onClick={() => void save()}>保存别名</Button>
          </TabPanel>
          <TabPanel className='pbs-role-box pbs-admin-stack'>
            <strong>将{character.name}合并到</strong>
            <label className='pbs-role-search'><Search aria-hidden size={18} />
              <Input type='search' aria-label='搜索要保留的人物或别名' placeholder='搜索要保留的人物或别名' value={query}
                onChange={(event) => { setQuery(event.target.value); setTarget(''); setMergePage(0); }} />
            </label>
            {targets.items.length && mobile ? <AdminMobileRows items={targets.items} keyOf={role => role.id} estimate={56}
              render={(_, index) => <MergeRow index={index} style={{ minHeight: 56 }} data={{ choices: targets.items, target, busy, choose: setTarget, voiceLabel }} />} />
              : targets.items.length ? <FixedSizeList<MergeRows> width='100%' height={Math.min(224, targets.items.length * 56)} itemCount={targets.items.length}
              itemSize={56} itemKey={(index) => targets.items[index]!.id} itemData={{ choices: targets.items, target, busy, choose: setTarget, voiceLabel }}
              key={`${mergePage}/${query}`}>{MergeRow}</FixedSizeList> : <small>没有符合条件的人物</small>}
            {targets.controls}
            {dirty && <small role='alert'>别名有未保存的改动，请先切回「别名」保存。</small>}
            {targetRole && <p>{character.name}和已保存的别名将归入{targetRole.name}，统一使用{voiceLabel(targetRole.id)}。</p>}
            <Button className='pbs-role-danger' disabled={!source || changed || busy || dirty || !targetRole} onClick={() => setConfirm(true)}>确认合并人物</Button>
          </TabPanel>
        </TabPanels>
      </TabGroup>
    </div>
    {confirm && targetRole && <CastDialog open title='确认角色合并' onClose={() => { if (!busy) setConfirm(false); }}
      actions={<><Button className='pbs-cast-button' disabled={busy} onClick={() => setConfirm(false)}>取消</Button>
        <Button className='pbs-cast-button danger' disabled={!source || changed || busy || dirty} onClick={() => void save(true)}>确认合并</Button></>}>
      <p>将 {character.name} 的别名、发言和证据归到 {targetRole.name}，保留 {targetRole.name} 的配音 {voiceLabel(targetRole.id)}。分析更新后需核对并启用配音。</p>
    </CastDialog>}
  </>;
}
