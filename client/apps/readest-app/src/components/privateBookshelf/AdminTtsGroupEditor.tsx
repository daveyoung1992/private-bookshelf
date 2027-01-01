import { Button, Description, Disclosure, DisclosureButton, DisclosurePanel, Field, Input, Label, Select } from '@headlessui/react';
import { ArrowDown, ArrowUp, ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { AdminVoiceTags } from './AdminVoiceTags';
import type { PrivateBookshelfApi, TtsRouting, TtsVisibility, TtsVoiceGroup, TtsVoiceGroupDraft, Voice } from '@/services/privateBookshelf';
import { AdminTtsPreviewButton, TtsPreviewVoice, TtsProgress, TtsRows, TtsSearch, useTtsSearch, type PreviewStatus } from './AdminTtsUi';
import { AdminEmpty } from './AdminUi';
import { languageName } from './VoiceCatalog';

export const ttsRoutes = {
  order: ['按顺序自动替补', '按下方顺序尝试可用音色。置顶即可更换首选。'],
  manual: ['手动指定', '只使用指定成员，不自动替补。'],
  smart: ['额度优先', '优先考虑仍有额度且较早重置的订阅成员。'],
  rotate: ['轮流', '在可用成员间轮流选择。'],
  usage: ['用量少的优先', '优先选择用量较少的成员。'],
  pace: ['到期前用完', '按剩余额度和距离重置的时间选择成员。'],
  weight: ['按权重', '在可用成员间按设定的权重选择。'],
  fast: ['速度优先', '优先选择近期响应较快的成员。'],
  free: ['免费优先', '优先选择目录标记为免费的成员。'],
} as const satisfies Record<TtsRouting, readonly [string, string]>;

export const ttsGenders = { male: '男声', female: '女声', neutral: '中性', unknown: '未指定' } as const;
export type TtsCandidate = {
  voice_id: string;
  label: string;
  account: string;
  language: string;
  gender: Voice['gender'];
  visibility: TtsVisibility;
  status: string;
  available: boolean;
};

export const ttsVisibility = { public: '独立可见', group: '仅在组内使用', off: '关闭' } as const;

function validWeight(weight: string) {
  return Number(weight) > 0 && Number(weight) <= Number.MAX_SAFE_INTEGER;
}

// Read only selected members. A failed lookup must not be mistaken for an empty intersection.
function useCommonTags(api: PrivateBookshelfApi | undefined, ids: string[]) {
  const [profiles, setProfiles] = useState(new Map<string, Map<string, string>>());
  const [failed, setFailed] = useState(false);
  const missing = JSON.stringify(ids.filter((id) => !profiles.has(id)));
  useEffect(() => {
    setFailed(false);
    if (!api || missing === '[]') return;
    const controller = new AbortController();
    const { signal } = controller;
    const queue = JSON.parse(missing) as string[];
    const loaded = new Map<string, Map<string, string>>();
    async function worker(service: PrivateBookshelfApi) {
      while (queue.length && !signal.aborted) {
        const id = queue.shift()!;
        const { effective, tags } = await service.adminVoiceTags({ kind: 'voice', id }, signal);
        const active = new Set(effective);
        loaded.set(id, new Map(tags.filter((tag) => active.has(tag.id)).map((tag) => [tag.id, tag.name])));
      }
    }
    const timer = window.setTimeout(() => {
      void Promise.all([worker(api), worker(api), worker(api)]).then(() => {
        if (!signal.aborted) setProfiles((current) => new Map([...current, ...loaded]));
      }).catch(() => {
        if (!signal.aborted) setFailed(true);
        controller.abort();
      });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [api, missing]);
  if (!ids.length) return '暂无';
  if (failed || !api) return '暂时无法读取';
  if (missing !== '[]') return '读取中…';
  const first = profiles.get(ids[0]!)!;
  return [...first].filter(([id]) => ids.every((voice) => profiles.get(voice)?.has(id))).map(([, name]) => name).join('、') || '暂无';
}

const newGroup: TtsVoiceGroupDraft = {
  label: '', language: '', gender: 'unknown', enabled: true, listed: true, routing: 'order', manual_voice_id: null, members: [],
  same_voice: false,
};

export function AdminTtsGroupEditor({ api, group, otherNames, candidates, disabled, preview, onPreviewVoice, onPreviewGroup, onSave, onDelete, onStop }: {
  api?: PrivateBookshelfApi;
  group?: TtsVoiceGroup;
  otherNames?: string[];
  candidates: TtsCandidate[];
  disabled: boolean;
  preview?: PreviewStatus;
  onPreviewVoice: (voice: TtsCandidate) => void;
  onPreviewGroup?: { id: string; toggle: () => void };
  onSave: (draft: TtsVoiceGroupDraft, tags?: string) => void;
  onDelete?: () => void;
  onStop?: () => void;
}) {
  const initial = group ?? newGroup;
  const groupPreview = preview?.id === onPreviewGroup?.id ? preview : undefined;
  const [draft, setDraft] = useState<TtsVoiceGroupDraft>(() => ({ ...initial, same_voice: initial.same_voice ?? false }));
  const [members, setMembers] = useState(() => initial.members.map((member) => ({ ...member, weight: String(member.weight) })));
  const [manual, setManual] = useState(initial.manual_voice_id ?? '');
  const [query, setQuery] = useState('');
  const [tags, setTags] = useState('');
  const [tagBusy, setTagBusy] = useState(false);
  const duplicate = draft.label.trim() !== group?.label && otherNames?.includes(draft.label.trim());
  const choices = new Map(candidates.map((voice) => [voice.voice_id, voice]));
  const memberIds = new Set(members.map(({ voice_id }) => voice_id));
  const changedMembers = !group || group.members.length !== members.length || group.members.some((member) => !memberIds.has(member.voice_id));
  const common = useCommonTags(api, changedMembers ? [...memberIds].filter((id) => choices.get(id)?.available).sort() : []);
  const unselected = candidates.filter((voice) => voice.visibility !== 'off' && !memberIds.has(voice.voice_id))
    .map((voice) => ({ ...voice, id: voice.voice_id }));
  const search = useTtsSearch(api, 'voice', unselected, query, (v) => [v.label, v.account, v.language, ttsGenders[v.gender]].join(' '));
  const memberLabel = (id: string) => {
    const voice = choices.get(id);
    return voice ? `${voice.label} · ${voice.account}` : '已移除的音色';
  };
  // Keep existing smaller groups editable, including when disabling them.
  const tooFew = members.length < (group ? Math.min(2, group.members.length) : 2);
  const canSave = !tagBusy && !duplicate && !tooFew && draft.label.trim() && draft.language.trim()
    && (draft.routing !== 'weight' || members.every(({ weight }) => validWeight(weight)))
    && (draft.routing !== 'manual' || memberIds.has(manual));

  function move(index: number, target: number) {
    const reordered = members.slice();
    reordered.splice(target, 0, ...reordered.splice(index, 1));
    setMembers(reordered);
  }

  function audition(id: string) {
    const voice = choices.get(id);
    const status = preview?.id === id ? preview : undefined;
    return <>
      <AdminTtsPreviewButton label={memberLabel(id)} phase={status?.phase} disabled={disabled || !voice?.available}
        onClick={() => { if (voice?.available) onPreviewVoice(voice); }} />
      {status?.actualVoiceLabel && <TtsPreviewVoice label={status.actualVoiceLabel} />}
      <TtsProgress status={status} />
    </>;
  }

  return <form className='pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    if (!canSave || disabled) return;
    onSave({
      label: draft.label.trim(), language: draft.language.trim(), gender: draft.gender,
      enabled: draft.enabled, listed: draft.listed, routing: draft.routing, same_voice: draft.same_voice,
      members: members.map(({ voice_id, weight }) => ({
        voice_id,
        weight: validWeight(weight) ? Number(weight) : initial.members.find((member) => member.voice_id === voice_id)?.weight ?? 1,
      })),
      manual_voice_id: memberIds.has(manual) ? manual : null,
    }, tags.trim());
  }}>
    <section className='pbs-admin-panel pbs-admin-stack pbs-tts-group'>
      <h2 className='pbs-tts-sr'>{group?.label ?? '组设置'}</h2>
      <fieldset className='pbs-admin-stack' disabled={disabled}>
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field'>组名<Input required value={draft.label}
            onChange={(event) => setDraft({ ...draft, label: event.target.value })} /></label>
          {duplicate && <small role='alert'>组名重复</small>}
          <label className='pbs-admin-field'>使用方式<Select value={draft.routing} aria-label='分组路由' aria-describedby='tts-routing-help'
            onChange={(event) => setDraft({ ...draft, routing: event.target.value as TtsRouting })}>
            {(Object.keys(ttsRoutes) as TtsRouting[]).map((route) => <option key={route} value={route}>{ttsRoutes[route][0]}</option>)}
          </Select></label>
        </div>
        {group?.id && api ? <fieldset aria-label={`${group.label}的标签`} className='pbs-admin-stack'>
          <AdminVoiceTags api={api} target={{ kind: 'group', id: group.id }} onBusyChange={setTagBusy} />
        </fieldset> : <label className='pbs-admin-field'>组标签<Input value={tags} placeholder='输入标签，用空格分隔'
          onChange={(event) => setTags(event.target.value)} /></label>}
        {changedMembers && <small>成员共有特征 · {common}</small>}
        {tags.trim() && <small>新词可能交给 AI 归类，仅发送词名。</small>}
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field'>语言<Input required value={draft.language} placeholder='随首个成员填写'
            onChange={(event) => setDraft({ ...draft, language: event.target.value })} /></label>
          <label className='pbs-admin-field'>性别<Select value={draft.gender}
            onChange={(event) => setDraft({ ...draft, gender: event.target.value as Voice['gender'] })}>
            {Object.entries(ttsGenders).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </Select></label>
        </div>
        <small id='tts-routing-help'>{ttsRoutes[draft.routing][1]}</small>
        {draft.routing === 'manual' && <label className='pbs-admin-field'>指定候选音色
          <Select required value={manual} onChange={(event) => setManual(event.target.value)}>
            <option value=''>选择固定使用的成员</option>
            {members.map(({ voice_id }) => <option key={voice_id} value={voice_id}>{memberLabel(voice_id)}</option>)}
          </Select>
        </label>}
        <Field>
          <Label className='pbs-admin-check'><Input type='checkbox' checked={draft.same_voice}
            onChange={(event) => setDraft({ ...draft, same_voice: event.target.checked })} />组内音色一致</Label>
          <Description as='small'>仅当组内成员是同一声音的不同实例时开启，允许在这些实例间章内切换。手动路由仍只使用指定成员。</Description>
        </Field>
        <div className='pbs-admin-actions'>
          <label className='pbs-admin-check'><Input type='checkbox' checked={draft.enabled}
            onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />启用音色组</label>
          <label className='pbs-admin-check'><Input type='checkbox' checked={draft.listed}
            onChange={(event) => setDraft({ ...draft, listed: event.target.checked })} />在读者音色列表显示</label>
        </div>
      </fieldset>
      {(members.length > 0 || onPreviewGroup) && <div className='pbs-tts-member pbs-tts-spread pbs-tts-group-audition'>
        <span><strong>组成员 · {members.length}</strong>
          {onPreviewGroup && (groupPreview?.actualVoiceLabel ? <TtsPreviewVoice label={groupPreview.actualVoiceLabel} />
            : <small className='pbs-tts-preview-voice' aria-hidden />)}
        </span>
        {onPreviewGroup && <>
          <AdminTtsPreviewButton label={group?.label ?? '已保存的组'} idle='试听已保存的组'
            phase={groupPreview?.phase} disabled={disabled} onClick={onPreviewGroup.toggle} />
          <TtsProgress status={groupPreview} />
        </>}
      </div>}
      <fieldset className='pbs-admin-stack' disabled={disabled}>
        {members.map(({ voice_id: id, weight }, index) => {
          const voice = choices.get(id);
          const label = memberLabel(id);
          const rank = draft.routing === 'order' ? index ? `替补 ${index}` : '首选' : draft.routing === 'manual' && manual === id ? '固定' : `成员 ${index + 1}`;
          return <Disclosure as='div' key={id} className='pbs-tts-member pbs-tts-rank'>
            <DisclosureButton type='button' className='pbs-tts-rank-name' aria-label={`成员详情 ${label}`}
              onClick={() => { if (preview?.id === id) onStop?.(); }}>
              <strong>{rank} · {voice?.label ?? '已移除的音色'}</strong><ChevronDown size={15} aria-hidden />
            </DisclosureButton>
            <Button className='pbs-admin-button' disabled={!index} aria-label={`置顶 ${label}`} onClick={() => move(index, 0)}>置顶</Button>
            <Button className='pbs-admin-button danger' aria-label={`移除 ${label}`} onClick={() => {
              if (preview?.id === id) onStop?.();
              setMembers(members.filter((item) => item.voice_id !== id));
              if (manual === id) setManual('');
            }}>移除</Button>
            {draft.routing === 'weight' && <label className='pbs-admin-field'>权重<Input type='number' max={Number.MAX_SAFE_INTEGER}
              step='any' required aria-label={`${label}的权重`} value={weight} onChange={(event) => {
                const next = event.target.value;
                setMembers(members.map((item) => item.voice_id === id ? { ...item, weight: next } : item));
              }} /></label>}
            {!voice?.available && <small>{voice?.status ?? '音色已移除'}</small>}
            <DisclosurePanel className='pbs-admin-actions'>
              {voice && <small>{voice.account} · {languageName(voice.language)} · {ttsGenders[voice.gender]} · {ttsVisibility[voice.visibility]}</small>}
              {audition(id)}
              <Button className='pbs-admin-button' disabled={!index} aria-label={`上移 ${label}`} onClick={() => move(index, index - 1)}><ArrowUp size={16} />上移</Button>
              <Button className='pbs-admin-button' disabled={index === members.length - 1} aria-label={`下移 ${label}`} onClick={() => move(index, index + 1)}><ArrowDown size={16} />下移</Button>
            </DisclosurePanel>
          </Disclosure>;
        })}
        <Button type='submit' className='pbs-admin-button primary pbs-tts-wide' aria-label='保存音色组' disabled={!canSave || disabled}>
          {tooFew ? '至少选择两个音色' : '保存音色组'}
        </Button>
      </fieldset>
    </section>
    {onDelete && <Button className='pbs-admin-button danger pbs-tts-text' aria-label='删除音色组' disabled={disabled || tagBusy} onClick={onDelete}>解散此组</Button>}
    <section className='pbs-admin-stack'>
      <h2>添加成员</h2>
      <TtsSearch label='搜索音色或标签' query={query} loading={search.loading} count={search.visible.length}
        change={(value) => { onStop?.(); setQuery(value); }} />
      {search.feedback}
      {search.visible.length ? <TtsRows items={search.visible} key={query} onPageChange={onStop}>{(voice) => <>
        <div className='pbs-tts-entry'><strong title={voice.label}>{voice.label}</strong>
          <small>{!voice.available && `${voice.status} · `}{voice.account} · {languageName(voice.language)} · {search.tags(voice.id) || ttsGenders[voice.gender]}</small>
        </div>
        {audition(voice.id)}
        <Button className='pbs-admin-button' disabled={disabled || !voice.available} aria-label={`加入 ${memberLabel(voice.id)}`}
          onClick={() => {
            if (preview?.id === voice.id) onStop?.();
            if (!draft.language) setDraft({ ...draft, language: voice.language });
            setMembers([...members, { voice_id: voice.id, weight: '1' }]);
          }}>加入</Button>
      </>}</TtsRows> : !search.loading && <AdminEmpty>{query ? '没有匹配的音色。' : '暂无其他可添加的音色。'}</AdminEmpty>}
    </section>
  </form>;
}
