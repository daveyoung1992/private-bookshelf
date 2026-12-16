import { useEffect, useState } from 'react';
import type { TtsRouting, TtsVisibility, TtsVoiceGroupDraft, Voice } from '@/services/privateBookshelf';
import { VoiceCatalog } from './VoiceCatalog';
import { AdminTtsPreviewButton, type PreviewStatus } from './AdminTtsUi';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';

export const ttsRoutes = {
  smart: ['额度优先', '优先考虑仍有额度且较早重置的订阅候选。'],
  order: ['按顺序', '按照候选顺序选择首个可用音色。'],
  rotate: ['轮流', '在可用候选间轮流选择。'],
  usage: ['用量少的优先', '优先选择用量较少的候选。'],
  pace: ['到期前用完', '按剩余额度和距离重置的时间选择候选。'],
  weight: ['按权重', '在可用候选间按设定的权重选择。'],
  fast: ['速度优先', '优先选择近期响应较快的候选。'],
  manual: ['手动', '只使用指定的候选音色。'],
  free: ['免费优先', '优先选择目录标记为免费的候选。'],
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

const newGroup: TtsVoiceGroupDraft = {
  label: '', language: '', gender: 'unknown', enabled: true, listed: true, routing: 'smart', manual_voice_id: null, members: [],
};

export function AdminTtsGroupEditor({ group, candidates, disabled, preview, onPreviewVoice, onPreviewGroup, onSave, onDelete }: {
  group?: TtsVoiceGroupDraft;
  candidates: TtsCandidate[];
  disabled: boolean;
  preview?: PreviewStatus;
  onPreviewVoice: (voice: TtsCandidate) => void;
  onPreviewGroup?: { id: string; toggle: () => void };
  onSave: (draft: TtsVoiceGroupDraft) => void;
  onDelete?: () => void;
}) {
  const initial = group ?? newGroup;
  const [draft, setDraft] = useState(initial);
  const [members, setMembers] = useState(() => initial.members.map((member) => ({ ...member, weight: String(member.weight) })));
  const [manual, setManual] = useState(initial.manual_voice_id ?? '');
  const [addKey, setAddKey] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const saving = submitted && disabled;
  useEffect(() => {
    if (submitted && !disabled) setSubmitted(false);
  }, [submitted, disabled]);
  const choices = new Map(candidates.map((voice) => [voice.voice_id, voice]));
  const memberIds = new Set(members.map(({ voice_id }) => voice_id));
  const unselected = candidates.filter((voice) => voice.visibility !== 'off' && !memberIds.has(voice.voice_id));
  const memberLabel = (id: string) => {
    const voice = choices.get(id);
    return voice ? `${voice.label} · ${voice.account}` : `${id}（已移除）`;
  };
  const selected = unselected.find((voice) => voice.voice_id === addKey);
  const canSave = draft.label.trim() && draft.language.trim()
    && (draft.routing !== 'weight' || members.every(({ weight }) => validWeight(weight)))
    && (draft.routing !== 'manual' || memberIds.has(manual));

  function move(index: number, step: number) {
    setMembers((current) => {
      const next = [...current];
      const target = index + step;
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  }

  return <>
    <form className='pbs-admin-stack' onSubmit={(event) => {
      event.preventDefault();
      if (!canSave || disabled || submitted) return;
      setSubmitted(true);
      onSave({
        label: draft.label.trim(),
        language: draft.language.trim(),
        gender: draft.gender,
        enabled: draft.enabled,
        listed: draft.listed,
        routing: draft.routing,
        members: members.map(({ voice_id, weight }) => ({
          voice_id,
          weight: validWeight(weight) ? Number(weight) : initial.members.find((member) => member.voice_id === voice_id)?.weight ?? 1,
        })),
        manual_voice_id: memberIds.has(manual) ? manual : null,
      });
    }}>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>组设置</h2>
        <fieldset className='pbs-admin-stack' disabled={disabled}>
          <div className='pbs-admin-form-grid'>
            <label className='pbs-admin-field'>组名<input required value={draft.label}
              onChange={(event) => setDraft({ ...draft, label: event.target.value })} /></label>
            <label className='pbs-admin-field'>语言<input required value={draft.language} placeholder='zh-CN'
              onChange={(event) => setDraft({ ...draft, language: event.target.value })} /></label>
            <label className='pbs-admin-field'>性别<select value={draft.gender}
              onChange={(event) => setDraft({ ...draft, gender: event.target.value as Voice['gender'] })}>
              {Object.entries(ttsGenders).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
            </select></label>
            <label className='pbs-admin-field'>分组路由<select value={draft.routing} aria-describedby='tts-routing-help'
              onChange={(event) => setDraft({ ...draft, routing: event.target.value as TtsRouting })}>
              {(Object.keys(ttsRoutes) as TtsRouting[]).map((route) => <option key={route} value={route}>{ttsRoutes[route][0]}</option>)}
            </select></label>
          </div>
          <p id='tts-routing-help' className='pbs-admin-caption'>{ttsRoutes[draft.routing][1]}</p>
          <div className='pbs-admin-actions'>
            <label className='pbs-admin-check'><input type='checkbox' checked={draft.enabled}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />启用音色组</label>
            <label className='pbs-admin-check'><input type='checkbox' checked={draft.listed}
              onChange={(event) => setDraft({ ...draft, listed: event.target.checked })} />在读者音色列表显示</label>
          </div>
        </fieldset>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-actions'>
          <h2>候选优先级与试听</h2>
          {onPreviewGroup && <AdminTtsPreviewButton label={group?.label ?? '已保存的组'} idle='试听已保存的组'
            phase={preview?.id === onPreviewGroup.id ? preview.phase : undefined}
            disabled={disabled} onClick={onPreviewGroup.toggle} />}
        </div>
        <fieldset className='pbs-admin-stack' disabled={disabled}>
          {members.length ? <AdminTable headings={[
            '音色 / 账号', '语言 / 性别', '目录状态', ...(draft.routing === 'weight' ? ['权重'] : []), '优先级与操作',
          ]}>
            {members.map((member, index) => {
              const key = member.voice_id;
              const voice = choices.get(key);
              const label = memberLabel(key);
              return <tr key={key}>
                <th scope='row'>{label}</th>
                <td>{voice ? `${voice.language} · ${ttsGenders[voice.gender]}` : '—'}</td>
                <td><AdminStatus active={!!voice?.available}>{voice ? voice.status : '已从部署目录移除'}</AdminStatus>
                  {voice && <><br /><small>{ttsVisibility[voice.visibility]}</small></>}</td>
                {draft.routing === 'weight' && <td><input type='number' max={Number.MAX_SAFE_INTEGER} step='any' required
                  aria-label={`${label}的权重`} value={member.weight} onChange={(event) => {
                    const weight = event.target.value;
                    event.target.setCustomValidity(validWeight(weight) ? '' : '请输入大于 0 的有效权重。');
                    setMembers((current) => current.map((item) => item.voice_id === key ? { ...item, weight } : item));
                  }} /></td>}
                <td><div className='pbs-admin-actions'>
                  <span>{index + 1}</span>
                  <button type='button' className='pbs-admin-button' disabled={index === 0}
                    aria-label={`上移 ${label}`} onClick={() => move(index, -1)}>上移</button>
                  <button type='button' className='pbs-admin-button' disabled={index === members.length - 1}
                    aria-label={`下移 ${label}`} onClick={() => move(index, 1)}>下移</button>
                  <AdminTtsPreviewButton label={label} phase={preview?.id === key ? preview.phase : undefined}
                    disabled={!voice?.available} onClick={() => { if (voice) onPreviewVoice(voice); }} />
                  <button type='button' className='pbs-admin-button danger' aria-label={`移除 ${label}`} onClick={() => {
                    setMembers((current) => current.filter((item) => item.voice_id !== key));
                    if (manual === key) setManual('');
                  }}>移除</button>
                </div></td>
              </tr>;
            })}
          </AdminTable> : <AdminEmpty>暂无候选音色。添加候选后，该组才能参与合成。</AdminEmpty>}
          {unselected.length ? <div className='pbs-admin-stack'>
            <h3>添加候选音色</h3>
            <div style={{ display: 'flex', height: 'clamp(290px, 48dvh, 500px)' }}>
              <VoiceCatalog mode='group' current='' value={addKey} searchLabel='添加候选音色' autoFocus={false}
                voices={unselected.map(v => ({ id: v.voice_id, label: v.label, language: v.language,
                  provider: v.account, gender: v.gender, disabled: !v.available }))}
                onSelect={setAddKey} previewBusy={disabled}
                loadingId={preview?.phase === 'loading' ? preview.id : undefined}
                playingId={preview?.phase === 'playing' ? preview.id : undefined}
                onPreview={id => { const voice = choices.get(id); if (voice?.available) onPreviewVoice(voice); }} />
            </div>
            <button type='button' className='pbs-admin-button' disabled={!selected} onClick={() => {
              if (!selected) return;
              setMembers((current) => [...current, { voice_id: selected.voice_id, weight: '1' }]);
              setAddKey('');
            }}>添加候选</button>
          </div> : <p className='pbs-admin-caption'>目录中暂无其他可添加的候选音色。</p>}
          {draft.routing === 'manual' && <label className='pbs-admin-field'>指定候选音色
            <select required value={manual} onChange={(event) => setManual(event.target.value)}>
              <option value=''>选择手动路由的成员</option>
              {members.map(({ voice_id }) => <option key={voice_id} value={voice_id}>{memberLabel(voice_id)}</option>)}
            </select>
          </label>}
        </fieldset>
      </section>
      <button type='submit' className='pbs-admin-button primary' aria-busy={saving || undefined} disabled={!canSave || disabled || submitted}>
        {saving ? '正在保存…' : '保存音色组'}
      </button>
    </form>
    {onDelete && <section className='pbs-admin-panel'>
      <button type='button' className='pbs-admin-button danger' disabled={disabled}
        onClick={onDelete}>删除音色组</button>
    </section>}
  </>;
}
