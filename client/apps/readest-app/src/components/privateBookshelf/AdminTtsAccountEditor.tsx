import { Fragment, useCallback, useId, useRef, useState } from 'react';
import { AdminEmpty, AdminStatus, AdminTable, matchesSearch } from './AdminUi';
import type { PrivateBookshelfApi, TtsAccountConfig, TtsAccountConfigInput, TtsBilling, TtsVisibility, TtsVoiceConfigInput, Voice } from '@/services/privateBookshelf';
import { useAiRead } from './AdminAiState';
import { AdminConfigDisclosure, AdminConfigField, AdminConfigForm, AdminCredentialField, configText } from './AdminProviderConfig';
import { ttsGenders, ttsVisibility } from './AdminTtsGroupEditor';
import { AdminTtsFeedback, AdminTtsPreviewButton, ttsBillingLabel, ttsGroupHref, type PreviewStatus } from './AdminTtsUi';

const providerLabels = {
  azure: 'Azure Speech', qwen: 'Qwen TTS', fish: 'Fish Audio', speechify: 'Speechify', mock: 'Mock',
} satisfies Record<TtsAccountConfigInput['provider'], string>;

export function ttsProviderLabel(provider: string) {
  return Object.hasOwn(providerLabels, provider) ? providerLabels[provider as keyof typeof providerLabels] : provider;
}

const idPattern = '[A-Za-z0-9][A-Za-z0-9._\\-]{0,127}';

type SaveTtsAccount = (id: string, input: TtsAccountConfigInput) => Promise<boolean>;

export function AdminTtsAccountForm({ config, disabled, save, close }: {
  config?: TtsAccountConfig;
  disabled: boolean;
  save: SaveTtsAccount;
  close: () => void;
}) {
  const [provider, setProvider] = useState<TtsAccountConfigInput['provider']>(config?.provider ?? 'qwen');
  const [target, setTarget] = useState(config?.region ?? '');
  const moved = config?.credential_configured && ((provider === 'azure' && target.trim() !== config.region)
    || (provider === 'qwen' && !!target.trim()));
  const hasModel = provider === 'fish' || provider === 'speechify';
  const allowsLocal = provider === 'qwen' || provider === 'mock';
  const needsCredential = provider === 'azure' || hasModel;

  return <AdminConfigForm title={config ? '编辑 TTS 账号' : '新增 TTS 账号'} submitLabel='保存 TTS 账号'
    disabled={disabled} close={close} save={(fields) => {
      const baseUrl = configText(fields, 'base_url');
      const region = configText(fields, 'region');
      const model = configText(fields, 'model');
      const modelLabel = configText(fields, 'model_label');
      const apiKey = configText(fields, 'api_key');
      return save(config?.id ?? configText(fields, 'id'), {
        label: configText(fields, 'label'), provider, local: fields.has('local'),
        ...(baseUrl && { base_url: baseUrl }), ...(region && { region }),
        ...(model && { model }), ...(modelLabel && { model_label: modelLabel }),
        max_parallel: Number(fields.get('max_parallel')), billing: configText(fields, 'billing') as TtsBilling,
        free: fields.has('free'), allow_storage: fields.has('allow_storage'),
        background_reserve_chars: Number(fields.get('background_reserve_chars')),
        ...(apiKey && { api_key: apiKey }),
      });
    }}>
    <div className='pbs-admin-form-grid'>
      <AdminConfigField label='账号 ID' name='id' defaultValue={config?.id} readOnly={!!config} required
        pattern={idPattern} maxLength={128} />
      <AdminConfigField label='账号名称' name='label' defaultValue={config?.label} required />
      <label className='pbs-admin-field'>供应商
        <select name='provider' value={provider} disabled={!!config}
          onChange={(event) => {
            setProvider(event.target.value as TtsAccountConfigInput['provider']);
            setTarget('');
          }}>
          {Object.entries(providerLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {provider === 'qwen' && <div className='pbs-admin-stack'>
        <AdminConfigField label='服务地址' name='base_url' type='url' value={target}
          onChange={(event) => setTarget(event.target.value)} required={!config}
          placeholder={config ? '留空保持原值' : undefined} />
        {config && <div><AdminStatus active>地址已配置</AdminStatus></div>}
      </div>}
      {provider === 'azure' && <AdminConfigField label='Azure 区域' name='region' value={target}
        onChange={(event) => setTarget(event.target.value)} placeholder='eastus'
        pattern='[a-z0-9]+(-[a-z0-9]+)*' maxLength={63} required />}
      {hasModel && <AdminConfigField key={provider} label='模型 ID' name='model' defaultValue={config?.model}
        pattern={idPattern} maxLength={128} />}
      <AdminConfigField label='模型名称' name='model_label' defaultValue={config?.model_label} />
      <AdminConfigField label='并发上限' name='max_parallel' type='number' min={1} max={Number.MAX_SAFE_INTEGER}
        defaultValue={config?.max_parallel ?? 1} required />
      <AdminConfigField label='后台预留字符数' name='background_reserve_chars' type='number' min={0}
        max={Number.MAX_SAFE_INTEGER} defaultValue={config?.background_reserve_chars ?? 0} required />
      <label className='pbs-admin-field'>计费方式
        <select name='billing' defaultValue={config?.billing ?? 'auto'}>
          {Object.entries(ttsBillingLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {allowsLocal && <label className='pbs-admin-check'><input name='local' type='checkbox'
      defaultChecked={config?.local} />本地合成</label>}
    <label className='pbs-admin-check'><input name='allow_storage' type='checkbox'
      defaultChecked={config?.allow_storage} />允许保存共享音频</label>
    <label className='pbs-admin-check'><input name='free' type='checkbox' defaultChecked={config?.free} />免费账号</label>
    {provider !== 'mock' && <AdminCredentialField key={provider} configured={config?.credential_configured}
      required={moved || (needsCredential && !config?.credential_configured)} />}
  </AdminConfigForm>;
}

export function AdminTtsAccountConfigEditor({ api, id, disabled, save, close }: {
  api: PrivateBookshelfApi;
  id: string;
  disabled: boolean;
  save: SaveTtsAccount;
  close: () => void;
}) {
  const load = useCallback(() => api.adminTtsAccountConfig(id), [api, id]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取 TTS 账号配置。');
  return <>
    <AdminTtsFeedback loading={loading} error={error} retry={error ? () => void refresh() : undefined} />
    {data && <AdminTtsAccountForm config={data} disabled={disabled || loading || !!error} save={save} close={close} />}
  </>;
}

export function AdminTtsAccountSettings({ enabled, concurrency, disabled, onSave }: {
  enabled: boolean;
  concurrency: number;
  disabled: boolean;
  onSave: (enabled: boolean) => void;
}) {
  const [active, setActive] = useState(enabled);
  const changed = enabled !== active;
  return <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
    event.preventDefault();
    if (changed && !disabled) onSave(active);
  }}>
    <h2>账号设置</h2>
    <fieldset className='pbs-admin-stack' disabled={disabled}>
      <label className='pbs-admin-check'><input type='checkbox' checked={active}
        onChange={(event) => setActive(event.target.checked)} />启用此供应商账号</label>
      <p>并发上限 {concurrency}</p>
      <p className='pbs-admin-caption'>停用账号后，其音色将从新的合成请求中排除。</p>
      <button type='submit' className='pbs-admin-button primary' disabled={!changed}>保存账号设置</button>
    </fieldset>
  </form>;
}

type CatalogVoice = {
  id: string;
  label: string;
  language: string;
  gender: Voice['gender'];
  formats: string[];
  visibility: TtsVisibility;
  status: string;
  available: boolean;
  groups: { id: string; label: string }[];
};

function VoiceVisibilityField({ voice, disabled, onSave }: {
  voice: CatalogVoice;
  disabled: boolean;
  onSave: (visibility: TtsVisibility) => void;
}) {
  const [value, setValue] = useState(voice.visibility);
  return <form className='pbs-admin-actions pbs-voice-visibility' onSubmit={(event) => {
    event.preventDefault();
    if (value !== voice.visibility && !disabled) onSave(value);
  }}>
    <select aria-label={`${voice.label}的可见性`} value={value} disabled={disabled}
      onChange={(event) => setValue(event.target.value as TtsVisibility)}>
      {Object.entries(ttsVisibility).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    <button type='submit' className='pbs-admin-button' aria-label={`保存 ${voice.label} 的可见性`}
      disabled={disabled || value === voice.visibility}>保存</button>
  </form>;
}

type NewVoiceInput = TtsVoiceConfigInput & { id: string; provider_voice_id: string };

function VoiceConfigForm({ voice, disabled, save, close }: {
  voice?: CatalogVoice;
  disabled: boolean;
  save: (input: NewVoiceInput) => Promise<boolean>;
  close: () => void;
}) {
  const voiceIdHint = useId();
  return <AdminConfigForm title={voice ? `编辑音色 ${voice.label}` : '新增音色'} submitLabel='保存音色'
    disabled={disabled} focusOnMount={!!voice} close={close} save={(fields) => save({
      id: voice?.id ?? configText(fields, 'id'), provider_voice_id: configText(fields, 'provider_voice_id'),
      label: configText(fields, 'label'), language: configText(fields, 'language'),
      gender: configText(fields, 'gender') as Voice['gender'],
    })}>
    <div className='pbs-admin-form-grid'>
      <AdminConfigField label='音色 ID' name='id' defaultValue={voice?.id} readOnly={!!voice} required
        pattern={idPattern} maxLength={128} />
      <AdminConfigField label='音色名称' name='label' defaultValue={voice?.label} required />
      <AdminConfigField label='语言' name='language' defaultValue={voice?.language} placeholder='zh-CN' required />
      <label className='pbs-admin-field'>性别
        <select name='gender' defaultValue={voice?.gender ?? 'unknown'}>
          {Object.entries(ttsGenders).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
      </label>
    </div>
    <AdminConfigField label='供应商音色 ID' name='provider_voice_id' required={!voice}
      aria-describedby={voice ? voiceIdHint : undefined} />
    {voice && <p id={voiceIdHint} className='pbs-admin-caption'>留空保留现有供应商音色 ID。</p>}
  </AdminConfigForm>;
}

export function AdminTtsVoiceCatalog({ voices, disabled, activePreview, onSave, onPreview, onCreateVoice, onEditVoice }: {
  voices: CatalogVoice[];
  disabled: boolean;
  activePreview?: PreviewStatus;
  onSave: (id: string, visibility: TtsVisibility) => void;
  onPreview: (id: string, label: string) => void;
  onCreateVoice: (input: NewVoiceInput) => Promise<boolean>;
  onEditVoice: (id: string, input: TtsVoiceConfigInput) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [language, setLanguage] = useState('');
  const [gender, setGender] = useState('');
  const [limit, setLimit] = useState(40);
  const [editingVoice, setEditingVoice] = useState<string>();
  const voiceEditButton = useRef<HTMLButtonElement>(null);
  const languages = [...new Set(voices.map((voice) => voice.language))].sort();
  const genders = [...new Set(voices.map((voice) => voice.gender))];
  const visible = voices.filter((voice) => (!language || voice.language === language) && (!gender || voice.gender === gender)
    && matchesSearch(query, voice.label, voice.id, voice.language, ttsGenders[voice.gender]));

  function resetResults() {
    setLimit(40);
    setEditingVoice(undefined);
  }

  return <section className='pbs-admin-panel pbs-admin-stack pbs-account-voices'>
    <div className='pbs-admin-toolbar'><h2>本账号音色目录</h2>
      <span className='pbs-admin-caption' role='status'>{visible.length} / {voices.length} 个音色</span>
    </div>
    <AdminConfigDisclosure title='新增音色' disabled={disabled}>{(close) => <VoiceConfigForm disabled={disabled} close={close}
      save={onCreateVoice} />}</AdminConfigDisclosure>
    {voices.length > 0 && <div className='pbs-admin-toolbar'>
      <input type='search' aria-label='搜索音色目录' placeholder='搜索音色、ID 或语言'
        value={query} onChange={(event) => { setQuery(event.target.value); resetResults(); }} />
      {languages.length > 1 && <select aria-label='筛选语言' value={language} onChange={(event) => { setLanguage(event.target.value); resetResults(); }}>
        <option value=''>全部语言</option>{languages.map((item) => <option key={item}>{item}</option>)}
      </select>}
      {genders.length > 1 && <select aria-label='筛选性别' value={gender} onChange={(event) => { setGender(event.target.value); resetResults(); }}>
        <option value=''>全部性别</option>{genders.map((item) => <option key={item} value={item}>{ttsGenders[item]}</option>)}
      </select>}
    </div>}
    {visible.length ? <AdminTable headings={['音色', '语言 / 性别', '使用中的组', '状态', '可见性', '操作']}>
      {visible.slice(0, limit).map((voice) => <Fragment key={voice.id}>
        <tr>
          <td><strong>{voice.label}</strong>{voice.formats.length > 0 && <><br /><small>{voice.formats.join('、')}</small></>}</td>
          <td>{voice.language} · {ttsGenders[voice.gender]}</td>
          <td>{voice.groups.length ? voice.groups.map((group) => <div key={group.id}>
            <a href={ttsGroupHref(group.id)}>{group.label}</a>
          </div>) : '—'}</td>
          <td><AdminStatus active={voice.available} warning={!voice.available}>{voice.status}</AdminStatus></td>
          <td><VoiceVisibilityField key={voice.visibility} voice={voice} disabled={disabled}
            onSave={(visibility) => onSave(voice.id, visibility)} /></td>
          <td><div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button' disabled={disabled}
              aria-label={`编辑音色 ${voice.label}`} aria-expanded={editingVoice === voice.id}
              onClick={(event) => {
                voiceEditButton.current = event.currentTarget;
                setEditingVoice(editingVoice === voice.id ? undefined : voice.id);
              }}>编辑音色</button>
            <AdminTtsPreviewButton label={voice.label} phase={activePreview?.id === voice.id ? activePreview.phase : undefined}
              disabled={disabled || !voice.available} onClick={() => onPreview(voice.id, voice.label)} />
          </div></td>
        </tr>
        {editingVoice === voice.id && <tr><td colSpan={6}>
          <VoiceConfigForm voice={voice} disabled={disabled} close={() => {
            setEditingVoice(undefined);
            requestAnimationFrame(() => voiceEditButton.current?.focus());
          }} save={({ id, provider_voice_id, ...input }) => onEditVoice(id, {
            ...input, ...(provider_voice_id && { provider_voice_id }),
          })} />
        </td></tr>}
      </Fragment>)}
    </AdminTable> : <AdminEmpty>{voices.length ? '没有符合条件的音色。' : '此账号暂无供货音色。'}</AdminEmpty>}
    {visible.length > limit && <div className='pbs-admin-actions'>
      <span>已显示 {limit} / {visible.length}</span>
      <button type='button' className='pbs-admin-button' onClick={() => setLimit((current) => current + 40)}>显示更多音色</button>
    </div>}
    {voices.length > 0 && <p className='pbs-admin-caption'>独立可见的音色可直接选择或加入组。仅在组内使用的音色只能通过组选择。关闭后，该音色从新的直接合成和组内合成中排除。</p>}
  </section>;
}
