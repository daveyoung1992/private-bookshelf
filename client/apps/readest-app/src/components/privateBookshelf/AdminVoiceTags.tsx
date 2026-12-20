import { Button, Disclosure, DisclosureButton, DisclosurePanel, Field, Fieldset, Input, Label, Select } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type PrivateBookshelfApi, type TtsTag, type TtsTagBindings, type TtsTagBindingsInput, type TtsTagTarget } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus } from './AdminUi';

export type AdminVoiceTagsProps = {
  api: PrivateBookshelfApi;
  target: TtsTagTarget;
  onSaved?: () => void;
  defaultOpen?: boolean;
  onBusyChange?: (busy: boolean) => void;
};

type BindingAction = 'add' | 'remove' | 'restore';

function inheritedSource(kind: TtsTagTarget['kind'], tag: TtsTag) {
  switch (kind) {
    case 'account': return '继承';
    case 'voice': return tag.category === '性别' ? '音色目录性别' : '账号继承';
    case 'group': return tag.required ? '组成员共有' : '组成员继承（共有或多数）';
    case 'character': return '分析继承';
  }
}

function normalizeName(name: string) {
  return name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

function isSingleChoice(tag: TtsTag) {
  return tag.category === '性别' || tag.category === '年龄';
}

function canAssociate(target: TtsTagTarget, tag: TtsTag) {
  return target.kind !== 'account' || !isSingleChoice(tag);
}

function bindingChange(target: TtsTagTarget, data: TtsTagBindings, tag: TtsTag, action: BindingAction): TtsTagBindingsInput {
  const added = new Set(data.added);
  const removed = new Set(data.removed);
  const exclude = (id: string) => {
    added.delete(id);
    if (data.inherited.includes(id)) removed.add(id);
  };

  if (action === 'remove') {
    exclude(tag.id);
  } else {
    removed.delete(tag.id);
    const inherited = data.inherited.includes(tag.id);
    if (action === 'restore' || inherited) added.delete(tag.id);
    else added.add(tag.id);

    if (isSingleChoice(tag) && (action === 'add' || inherited)) {
      for (const other of data.tags) {
        if (other.id !== tag.id && other.category === tag.category &&
          (data.effective.includes(other.id) || added.has(other.id))) exclude(other.id);
      }
    }
  }
  return { target, added: [...added], removed: [...removed], revision: data.revision };
}

// Keep multi-word catalog labels intact when round-tripping the editable list.
function words(value: string, tags: TtsTag[]) {
  const phrases = tags.flatMap((tag) => [tag.name, ...tag.aliases]).filter((name) => /[\s,，、]/u.test(name))
    .sort((a, b) => b.length - a.length);
  const result: string[] = [];
  let rest = value.trim();
  while (rest) {
    const phrase = phrases.find((part) => rest.startsWith(part) && (rest.length === part.length || /[\s,，、]/u.test(rest[part.length]!)));
    const next = phrase ?? rest.match(/^[^\s,，、]+/u)?.[0];
    if (next) result.push(next);
    rest = rest.slice(next?.length ?? 1).replace(/^[\s,，、]+/u, '');
  }
  return result;
}

// Resolve names through the server vocabulary. Creating a synonym can change the revision.
export async function saveTtsTags(api: PrivateBookshelfApi, target: TtsTagTarget, text: string,
  snapshot?: TtsTagBindings, signal?: AbortSignal) {
  let data = snapshot ?? await api.adminVoiceTags(target, signal);
  const names = new Map<string, TtsTag>();
  for (const tag of data.tags) for (const name of [tag.name, ...tag.aliases]) names.set(normalizeName(name), tag);
  const selected = new Map<string, TtsTag>();
  let created = false;
  for (const name of words(text, data.tags)) {
    let tag = names.get(normalizeName(name));
    if (!tag) {
      tag = await api.adminCreateVoiceTag(name, signal);
      signal?.throwIfAborted();
      names.set(normalizeName(name), tag);
      created = true;
    }
    if (isSingleChoice(tag)) {
      for (const previous of selected.values()) if (previous.category === tag.category) selected.delete(previous.id);
    }
    selected.set(tag.id, tag);
  }
  if (created) {
    const fresh = await api.adminVoiceTags(target, signal);
    if (fresh.revision !== data.revision) throw new ApiError(409, 'changed');
    data = fresh;
  }
  const added = new Set(data.added);
  const removed = new Set(data.removed);
  function exclude(id: string) {
    added.delete(id);
    if (data.inherited.includes(id)) removed.add(id);
  }
  if (snapshot) for (const id of data.effective) if (!selected.has(id)) exclude(id);
  for (const tag of selected.values()) {
    if (isSingleChoice(tag)) for (const other of data.tags) {
      if (other.id !== tag.id && other.category === tag.category) exclude(other.id);
    }
    removed.delete(tag.id);
    if (!data.inherited.includes(tag.id)) added.add(tag.id);
  }
  return api.adminSaveVoiceTagBindings({ target, revision: data.revision, added: [...added], removed: [...removed] }, signal);
}

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 400) return '标签名称或关联设置不合法，请检查后重试。';
    if (error.status === 401) return '登录已失效，请重新登录。';
    if (error.status === 403) return '没有管理标签的权限。';
    if (error.status === 409) return '标签或关联已变更，请重新加载后操作。';
  }
  return '标签请求失败，请重试。';
}

function accessDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

// The disclosure is safe inside an existing account, group or character form.
// Each target has its own mounted editor and binding revision.
export function AdminVoiceTags(props: AdminVoiceTagsProps) {
  const { kind, id, book_id, analysis_revision_id } = props.target;
  const target = kind === 'character' ? { kind, id, book_id, analysis_revision_id } : { kind, id };
  return <TagContainer key={JSON.stringify([target, !!props.defaultOpen])} {...props} target={target} />;
}

function TagContainer(props: AdminVoiceTagsProps) {
  const [saving, setSaving] = useState(false);
  const { kind, id, book_id, analysis_revision_id } = props.target;
  const incomplete = !id.trim() || (kind === 'character' && (!book_id?.trim() || !analysis_revision_id?.trim()));
  const unavailable = kind === 'character' ? '等待可用的人物分析。' : '保存对象后可编辑标签。';
  useEffect(() => {
    props.onBusyChange?.(saving);
  }, [saving, props.onBusyChange]);
  if (props.defaultOpen) {
    return incomplete ? <small>{unavailable}</small> : <TagEditor {...props} saving={saving} setSaving={setSaving} />;
  }
  return <Disclosure as='div' className='pbs-admin-stack'>
    <DisclosureButton type='button' className='pbs-admin-button' aria-label='标签' disabled={incomplete || saving}>
      {kind === 'group' ? '组标签' : '标签'}
    </DisclosureButton>
    {incomplete && <small>{unavailable}</small>}
    <DisclosurePanel className='pbs-admin-inset'>
      <TagEditor {...props} saving={saving} setSaving={setSaving} />
    </DisclosurePanel>
  </Disclosure>;
}

function TagEditor({ api, target, onSaved, saving, setSaving, defaultOpen }: AdminVoiceTagsProps & {
  saving: boolean;
  setSaving: (saving: boolean) => void;
}) {
  const { kind, id, book_id, analysis_revision_id } = target;
  const [data, setData] = useState<TtsTagBindings | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [denied, setDenied] = useState(false);
  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const snapshot = await api.adminVoiceTags({ kind, id, book_id, analysis_revision_id }, signal);
    signal.throwIfAborted();
    setData(snapshot);
    return snapshot;
  }, [api, kind, id, book_id, analysis_revision_id]);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    writing.current = false;
    setSaving(false);
    setData(null);
    setError('');
    setDenied(false);
    setLoading(true);
    void load(controller.signal).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setError(errorMessage(cause));
      setDenied(accessDenied(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [load, setSaving]);

  async function run(work: (signal: AbortSignal, markSaved: () => void) => Promise<void>) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || writing.current || loading || denied) return;
    writing.current = true;
    setSaving(true);
    setError('');
    let saved = false;
    try {
      await work(signal, () => { saved = true; });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 409) {
        setData(null);
        setDraft(undefined);
        try {
          await load(signal);
          setError('标签或关联已变更，已重新加载。请核对后再次操作。');
        } catch (reloadError) {
          if (signal.aborted) return;
          setError(`标签或关联已变更。${errorMessage(reloadError)}`);
          setDenied(accessDenied(reloadError));
        }
      } else {
        setError(errorMessage(cause));
        if (accessDenied(cause)) {
          setData(null);
          setDenied(true);
        }
      }
    } finally {
      if (!signal.aborted) {
        writing.current = false;
        setSaving(false);
        if (saved) onSaved?.();
      }
    }
  }

  async function bind(snapshot: TtsTagBindings, tag: TtsTag, action: BindingAction, signal: AbortSignal, markSaved: () => void) {
    const updated = await api.adminSaveVoiceTagBindings(bindingChange(target, snapshot, tag, action), signal);
    signal.throwIfAborted();
    setData(updated);
    markSaved();
  }

  function changeBinding(tag: TtsTag, action: BindingAction) {
    if (!data || (action !== 'remove' && !canAssociate(target, tag))) return;
    void run((signal, markSaved) => bind(data, tag, action, signal, markSaved));
  }

  function changeRequired(tag: TtsTag, required: boolean) {
    if (tag.builtin && tag.category === '性别') return;
    void run(async (signal, markSaved) => {
      await api.adminUpdateVoiceTag(tag.id, required, signal);
      signal.throwIfAborted();
      markSaved();
      // A catalog mutation can change the binding revision too.
      setData(null);
      await load(signal);
    });
  }

  function create(name: string) {
    void run(async (signal, markSaved) => {
      const tag = await api.adminCreateVoiceTag(name, signal);
      signal.throwIfAborted();
      setData(null);
      const snapshot = await load(signal);
      setQuery(tag.name);
      setCategory('');
      if (!canAssociate(target, tag)) {
        setError('该词归为性别或年龄分类，账号不能关联该标签。');
        return;
      }
      if (!snapshot.effective.includes(tag.id)) await bind(snapshot, tag, 'add', signal, markSaved);
      else markSaved();
      setQuery('');
    });
  }

  const feedback = <>
    {(loading || saving) && <p role='status' className='pbs-admin-caption'>{loading ? '正在加载标签…' : '正在处理标签…'}</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
  </>;
  if (!data) return <div className='pbs-admin-stack'>
    {feedback}
    {!loading && !saving && !denied && <Button type='button' className='pbs-admin-button'
      onClick={() => void run(async (signal) => { await load(signal); })}>重新加载</Button>}
  </div>;

  const name = query.trim();
  const effective = new Set(data.effective);
  const inherited = new Set(data.inherited);
  const official = new Set(data.official);
  const added = new Set(data.added);
  const removed = new Set(data.removed);
  const current = data.tags.filter((tag) => effective.has(tag.id) || inherited.has(tag.id) || added.has(tag.id) || removed.has(tag.id));
  const available = data.tags.filter((tag) => canAssociate(target, tag) && !current.includes(tag));
  const options = defaultOpen && (kind === 'voice' || kind === 'account') ? data.tags.filter((tag) => canAssociate(target, tag)) : available;
  const categories = [...new Set(options.map((tag) => tag.category))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const selectedCategory = categories.includes(category) ? category : '';
  const term = normalizeName(name);
  const matching = options.filter((tag) => (!selectedCategory || selectedCategory === tag.category) &&
    [tag.name, tag.category, ...tag.aliases].some((value) => normalizeName(value).includes(term)));
  const exact = name && data.tags.find((tag) => [tag.name, ...tag.aliases].some((alias) => normalizeName(alias) === term));

  const tools = kind !== 'character' && <>
    <Field className='pbs-admin-check'>
      <Input type='checkbox' checked={advanced} onChange={(event) => setAdvanced(event.target.checked)} />
      <Label>高级设置</Label>
    </Field>
    {advanced && <p className='pbs-admin-caption'>修改必选属性会影响所有使用该标签的对象，内置性别的必选属性固定。</p>}
  </>;
  const filters = <div className='pbs-admin-toolbar pbs-tts-tag-filter'>
    <Input type='search' aria-label='搜索标签' placeholder='搜索名称、同义词或分类' value={query}
      onChange={(event) => { setQuery(event.target.value); setCategory(''); }} onKeyDown={(event) => {
        if (event.key === 'Enter') event.preventDefault();
      }} />
    <Select aria-label='标签分类' value={selectedCategory} onChange={(event) => setCategory(event.target.value)}>
      <option value=''>全部分类</option>
      {categories.map((item) => <option key={item} value={item}>{item}</option>)}
    </Select>
  </div>;
  const createAction = name && !exact && <div className='pbs-admin-stack'>
    <p className='pbs-admin-caption'>新词可能由服务端结合标签词库交给 AI 归类和同义词匹配，输入内容仅发送词名。已有同义标签时会直接复用。</p>
    <Button type='button' className='pbs-admin-button primary' onClick={() => create(name)}>创建并关联“{name}”</Button>
  </div>;
  function requiredField(tag: TtsTag) {
    const fixed = tag.builtin && tag.category === '性别';
    return advanced && <Field className='pbs-admin-check' disabled={fixed}>
      <Input type='checkbox' checked={tag.required} onChange={(event) => changeRequired(tag, event.target.checked)} />
      <Label>{tag.name} 必选{fixed && '（内置固定）'}</Label>
    </Field>;
  }
  if (kind === 'account' && defaultOpen) {
    return <Fieldset className='pbs-admin-stack' disabled={saving} aria-busy={saving}>
      <p>标签由此账号的音色继承，具体音色可以单独调整。</p>
      {feedback}
      {options.length > 12 && filters}
      {matching.map((tag) => <div key={tag.id} className='pbs-admin-actions'>
        <label className='pbs-admin-check'><Input type='checkbox' checked={effective.has(tag.id)}
          onChange={(event) => changeBinding(tag, event.target.checked ? 'add' : 'remove')} />{tag.name}</label>
        {requiredField(tag)}
      </div>)}
      {options.length <= 12 && filters}
      {exact && !canAssociate(target, exact) && <small>账号不能关联性别或年龄标签。</small>}
      {createAction}{tools}
    </Fieldset>;
  }
  if (kind === 'voice' && defaultOpen) {
    const text = draft ?? data.tags.filter((tag) => effective.has(tag.id)).map((tag) => tag.name).join(' ');
    const values = words(text, data.tags);
    const byName = new Map<string, TtsTag>();
    for (const tag of data.tags) for (const alias of [tag.name, ...tag.aliases]) byName.set(normalizeName(alias), tag);
    const lookup = (value: string) => byName.get(normalizeName(value));
    const selected = new Set(values.map((value) => lookup(value)?.id));
    const known = data.tags.filter((tag) => official.has(tag.id));
    const suggestions = matching;
    function toggle(tag: TtsTag) {
      const next = values.filter((value) => {
        const item = lookup(value);
        return item?.id !== tag.id && (!isSingleChoice(tag) || item?.category !== tag.category);
      });
      if (!selected.has(tag.id)) next.push(tag.name);
      setDraft(next.join(' '));
    }
    return <Fieldset className='pbs-admin-stack' disabled={saving} aria-busy={saving}>
      {feedback}
      <label className='pbs-admin-field'>音色标签<Input value={text} onChange={(event) => setDraft(event.target.value)} /></label>
      <small>点选已有标签，输入新名称时用空格分隔。性别和年龄各保留最后一项。</small>
      {filters}
      <div className='pbs-tts-chips'>{suggestions.map((tag) => <Button type='button' key={tag.id} aria-pressed={selected.has(tag.id)}
        title={[tag.category, ...tag.aliases].join(' · ')} onClick={() => toggle(tag)}>{tag.name}</Button>)}</div>
      {known.length > 0 && <>
        <small>官方提供 · {known.map((tag) => tag.name).join(' ')}</small>
        <Button type='button' className='pbs-admin-button pbs-tts-text' onClick={() => {
          const categories = new Set(known.filter(isSingleChoice).map((tag) => tag.category));
          setDraft([...values.filter((value) => {
            const item = lookup(value);
            return !item || (!official.has(item.id) && !categories.has(item.category));
          }), ...known.map((tag) => tag.name)].join(' '));
        }}>恢复官方标签</Button>
      </>}
      <div className='pbs-tts-sources'>{current.map((tag) => <small key={tag.id}>{tag.name} · {official.has(tag.id) ? '供应商官方目录' : inherited.has(tag.id) ? inheritedSource(kind, tag) : '手动添加'}
        {removed.has(tag.id) && <AdminStatus active={false} warning>已排除</AdminStatus>}</small>)}</div>
      <p>用于全局搜索与自动匹配。</p>
      {values.some((value) => !lookup(value)) && <small>新词可能交给 AI 归类和匹配同义词，仅发送词名。</small>}
      <Button className='pbs-admin-button primary pbs-tts-wide' type='button' disabled={draft === undefined} onClick={() => void run(async (signal, markSaved) => {
        const updated = await saveTtsTags(api, target, text, data, signal);
        signal.throwIfAborted();
        setData(updated);
        setDraft(undefined);
        markSaved();
      })}>保存标签</Button>
      {tools}
      {advanced && suggestions.map((tag) => <div key={tag.id}>{requiredField(tag)}</div>)}
    </Fieldset>;
  }

  function groupedTags(tags: TtsTag[], isCurrent: boolean) {
    const grouped = new Map<string, TtsTag[]>();
    for (const tag of tags) {
      const list = grouped.get(tag.category) ?? [];
      list.push(tag);
      grouped.set(tag.category, list);
    }
    return [...grouped].sort(([a], [b]) => a.localeCompare(b, 'zh-CN')).map(([heading, entries]) =>
      <section key={heading} className='pbs-admin-stack'>
        <h3>{heading}{isSingleChoice(entries[0]!) && kind !== 'account' && '（单选）'}</h3>
        {entries.map((tag) => {
          const isEffective = effective.has(tag.id);
          const isInherited = inherited.has(tag.id);
          const isAdded = added.has(tag.id);
          const isRemoved = removed.has(tag.id);
          return <div key={tag.id} className='pbs-admin-actions'>
            <strong>{tag.name}</strong>
            {tag.aliases.length > 0 && <small>同义词 {tag.aliases.join('、')}</small>}
            <AdminStatus active={tag.required}>{tag.required ? '必选' : '可选'}</AdminStatus>
            {isCurrent && <>
              {isInherited && <small>{official.has(tag.id) ? '供应商官方目录' : inheritedSource(kind, tag)}</small>}
              {isAdded && <small>手动添加</small>}
              {isRemoved && <AdminStatus active={false} warning>已排除</AdminStatus>}
              {isEffective && !isInherited && !isAdded && <small>默认生效</small>}
              {isEffective && <Button type='button' className='pbs-admin-button danger' aria-label={`移除 ${tag.name}`}
                onClick={() => changeBinding(tag, 'remove')}>移除</Button>}
              {(isRemoved || (isInherited && (!isEffective || isAdded))) && canAssociate(target, tag) &&
                <Button type='button' className='pbs-admin-button' aria-label={`恢复继承 ${tag.name}`}
                  onClick={() => changeBinding(tag, 'restore')}>恢复继承</Button>}
              {!isEffective && !isRemoved && !isInherited && canAssociate(target, tag) &&
                <Button type='button' className='pbs-admin-button' aria-label={`关联 ${tag.name}`}
                  onClick={() => changeBinding(tag, 'add')}>关联</Button>}
            </>}
            {!isCurrent && <Button type='button' className='pbs-admin-button' aria-label={`关联 ${tag.name}`}
              onClick={() => changeBinding(tag, 'add')}>关联</Button>}
            {requiredField(tag)}
          </div>;
        })}
      </section>);
  }

  return <Fieldset className='pbs-admin-stack' disabled={saving} aria-busy={saving || undefined}>
    {feedback}
    <div className='pbs-admin-stack'>
      <h3>当前标签</h3>
      {kind === 'account' && <p className='pbs-admin-caption'>账号只能关联性别、年龄以外的标签。</p>}
      {kind === 'group' && <p className='pbs-admin-caption'>组自动继承全体成员共有的标签及多数成员共有的可选标签。手工补标不会更改成员，硬条件仍由服务端校验实际成员。</p>}
      {current.length ? groupedTags(current, true) : <AdminEmpty>暂无标签。</AdminEmpty>}
    </div>
    {tools}
    <h3>检索和关联标签</h3>
    {filters}
    {matching.length ? <div className='pbs-admin-options pbs-admin-stack'>{groupedTags(matching, false)}</div> :
      <AdminEmpty>暂无可关联的匹配标签。</AdminEmpty>}
    {exact && !canAssociate(target, exact) && <p className='pbs-admin-caption'>“{exact.name}”属于{exact.category}分类，账号不能关联。</p>}
    {exact && canAssociate(target, exact) && current.includes(exact) && <p className='pbs-admin-caption'>“{exact.name}”已在当前标签中，可直接操作。</p>}
    {createAction}
  </Fieldset>;
}
