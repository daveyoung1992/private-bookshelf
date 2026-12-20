import { Button, Disclosure, DisclosureButton, DisclosurePanel, Input, Select } from '@headlessui/react';
import { AudioLines, ChevronRight, Plus, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AdminEmpty, AdminStatus } from './AdminUi';
import type { PrivateBookshelfApi, TtsAccount, TtsAccountConfig, TtsAccountConfigInput, TtsBilling, TtsVisibility, TtsVoiceConfigInput, Voice } from '@/services/privateBookshelf';
import { aiError, useAiRead } from './AdminAiState';
import { AdminConfigField, AdminConfigForm, AdminCredentialField, configText } from './AdminProviderConfig';
import { ProviderFlag, ProviderRefresh } from './AdminProviderUi';
import { ttsGenders, ttsVisibility } from './AdminTtsGroupEditor';
import { AdminTtsFeedback, AdminTtsPreviewButton, TtsDialog, TtsLink, TtsPreviewVoice, TtsProgress, TtsRows, TtsSearch, ttsAccountHref, ttsBillingLabel, ttsGroupHref, useTtsListPosition, useTtsSearch, type PreviewStatus } from './AdminTtsUi';
import { AdminVoiceTags } from './AdminVoiceTags';
import { languageName } from './VoiceCatalog';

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
        <Select name='provider' value={provider} disabled={!!config}
          onChange={(event) => {
            setProvider(event.target.value as TtsAccountConfigInput['provider']);
            setTarget('');
          }}>
          {Object.entries(providerLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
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
        <Select name='billing' defaultValue={config?.billing ?? 'auto'}>
          {Object.entries(ttsBillingLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </label>
    </div>
    {allowsLocal && <label className='pbs-admin-check'><input name='local' type='checkbox'
      defaultChecked={config?.local} />本地合成</label>}
    <label className='pbs-admin-check'><input name='allow_storage' type='checkbox'
      defaultChecked={config?.allow_storage} />允许保存共享音频</label>
    <label className='pbs-admin-check'><input name='free' type='checkbox' defaultChecked={config?.free} />免费账号</label>
    {provider !== 'mock' && <section className='pbs-admin-inset pbs-admin-stack'>
      <h3>账号授权</h3>
      <AdminCredentialField key={provider} configured={config?.credential_configured}
        required={moved || (needsCredential && !config?.credential_configured)} />
    </section>}
  </AdminConfigForm>;
}

export function AdminTtsAccountConfigEditor({ api, id, disabled, save, close, authorization }: {
  authorization?: boolean;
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
    {data && (authorization ? <AdminConfigForm title='账号授权' submitLabel='保存授权' close={close}
      disabled={disabled || loading || !!error} save={(fields) => {
        const api_key = configText(fields, 'api_key');
        if (!api_key) return Promise.resolve(false);
        const { label, provider, local } = data;
        return save(id, { label, provider, local, api_key });
      }}>
      <h2>{data.label}</h2>
      <p>当前凭据 {data.credential_configured ? '已配置' : '未配置'}</p>
      <AdminConfigField label='API 密钥' name='api_key' type='password' autoComplete='new-password' required maxLength={4096} />
    </AdminConfigForm> : <AdminTtsAccountForm config={data} disabled={disabled || loading || !!error} save={save} close={close} />)}
  </>;
}

export function AdminTtsAccountSettings({ api, account, disabled, onSave }: {
  api: PrivateBookshelfApi;
  account: TtsAccount;
  disabled: boolean;
  onSave: (enabled: boolean) => void;
}) {
  const voice = account.voices.find((item) => item.enabled && item.visibility !== 'off');
  const [result, setResult] = useState('');
  const [testing, setTesting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function testConnection() {
    if (!account.enabled || !voice || pending.current || disabled) return false;
    const controller = new AbortController();
    pending.current = controller;
    setTesting(true);
    const start = performance.now();
    try {
      const audio = await api.adminTtsPreview(voice.id, controller.signal);
      if (!audio.size) throw new Error('empty preview');
      if (!controller.signal.aborted) setResult(`连通 · ${Math.round(performance.now() - start)} ms`);
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setResult(aiError(error, '测试失败，请核对授权和服务状态。'));
      return false;
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setTesting(false);
    }
  }
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <div className='pbs-tts-spread'>
      <strong>{ttsProviderLabel(account.provider)}</strong>
      <ProviderFlag label='启用' name='启用此供应商账号' checked={account.enabled} disabled={disabled || testing} onChange={onSave} />
    </div>
    <small>{account.id} · {account.local ? '本地服务' : '外部服务'} · {account.max_parallel} 并发 · {account.allow_storage ? '允许保存' : '禁止保存'}</small>
    <ProviderRefresh probe disabled={disabled || !account.enabled || !voice} run={testConnection}>
      <strong role='status'>{!account.enabled ? '账号已停用' : !voice ? '暂无可用音色' : testing ? '正在测试…' : result || '尚未测试'}</strong>
      {account.enabled && voice && <small>使用「{voice.label}」合成试听，可能消耗额度。</small>}
    </ProviderRefresh>
  </section>;
}

type CatalogVoice = {
  id: string;
  label: string;
  language: string;
  gender: Voice['gender'];
  kind?: 'voice' | 'group';
  formats: string[];
  visibility: TtsVisibility;
  status: string;
  available: boolean;
  groups: { id: string; label: string; order: string }[];
  account?: { id: string; label: string; provider: string };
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
    <Select aria-label={`${voice.label}的可见性`} value={value} disabled={disabled}
      onChange={(event) => setValue(event.target.value as TtsVisibility)}>
      {Object.entries(ttsVisibility).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </Select>
    <button type='submit' className='pbs-admin-button' aria-label={`保存 ${voice.label} 的可见性`}
      disabled={disabled || value === voice.visibility}>保存</button>
  </form>;
}

type NewVoiceInput = TtsVoiceConfigInput & { id: string; provider_voice_id: string };

function VoiceConfigForm({ voice, accounts, disabled, save, close }: {
  voice?: CatalogVoice;
  accounts?: AccountOption[];
  disabled: boolean;
  save: (input: NewVoiceInput, accountId?: string, tags?: string) => Promise<boolean>;
  close: () => void;
}) {
  const voiceIdHint = useId();
  return <AdminConfigForm title={voice ? `编辑音色 ${voice.label}` : '新增音色'} submitLabel='保存音色'
    disabled={disabled} close={close} save={(fields) => save({
      id: voice?.id ?? configText(fields, 'id'), provider_voice_id: configText(fields, 'provider_voice_id'),
      label: configText(fields, 'label'), language: configText(fields, 'language'),
      gender: configText(fields, 'gender') as Voice['gender'],
      ...(!voice && { visibility: fields.has('enabled') ? 'public' : 'off' }),
    }, configText(fields, 'account'), configText(fields, 'tags'))}>
    <AdminConfigField label='音色名称' name='label' defaultValue={voice?.label} required />
    {accounts && <label className='pbs-admin-field'>来自合成账号
      <Select name='account' required>{accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</Select>
    </label>}
    <div className='pbs-admin-form-grid'>
      <AdminConfigField label='音色 ID' name='id' defaultValue={voice?.id} readOnly={!!voice} required
        pattern={idPattern} maxLength={128} />
      <AdminConfigField label='语言' name='language' defaultValue={voice?.language} placeholder='zh-CN' required />
      <label className='pbs-admin-field'>性别
        <Select name='gender' defaultValue={voice?.gender ?? 'unknown'}>
          {Object.entries(ttsGenders).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </Select>
      </label>
    </div>
    <AdminConfigField label='供应商音色 ID' name='provider_voice_id' required={!voice}
      aria-describedby={voice ? voiceIdHint : undefined} />
    {voice ? <p id={voiceIdHint} className='pbs-admin-caption'>留空保留现有供应商音色 ID。</p> : <>
      <AdminConfigField label='初始标签' name='tags' placeholder='输入标签，用空格分隔' />
      <small>新词可能交给 AI 归类，仅发送词名。</small>
      <label className='pbs-admin-check'><Input type='checkbox' name='enabled' defaultChecked />参与选声</label>
    </>}
  </AdminConfigForm>;
}

type AccountOption = { id: string; label: string };

export function AdminTtsVoiceCatalog({ api, voices, accounts, disabled, activePreview, onSave, onPreview, onStop, onCreateVoice, onEditVoice, onGroups }: {
  onGroups?: () => void;
  api: PrivateBookshelfApi;
  voices: CatalogVoice[];
  disabled: boolean;
  activePreview?: PreviewStatus;
  onSave: (id: string, visibility: TtsVisibility) => void;
  onPreview: (id: string, label: string) => void;
  accounts?: AccountOption[];
  onStop?: () => void;
  onCreateVoice: (input: NewVoiceInput, accountId?: string, tags?: string) => Promise<boolean>;
  onEditVoice: (id: string, input: TtsVoiceConfigInput) => Promise<boolean>;
}) {
  const { query, filter, offset, onScroll, language, provider, gender, kind } = useTtsListPosition(api, accounts ? 'voices' : `account:${voices[0]?.account?.id ?? ''}`);
  const [detail, setDetail] = useState<string>();
  const [panel, setPanel] = useState<'new' | 'tags' | 'quick' | 'settings'>();
  const [editingTagsVoice, setEditingTagsVoice] = useState(false);
  const [tagBusy, setTagBusy] = useState(false);
  const languages = [...new Set(voices.map((voice) => voice.language))].sort();
  const providers = [...new Set(voices.map((voice) => voice.account?.provider).filter((value): value is string => !!value))].sort();
  const kinds = [...new Set(voices.map((voice) => voice.kind ?? 'voice'))].sort();
  const genders = [...new Set(voices.map((voice) => voice.gender))];
  const filtered = voices.filter((v) => (!language || v.language === language) && (!provider || v.account?.provider === provider) &&
    (!gender || v.gender === gender) && (!kind || (v.kind ?? 'voice') === kind));
  const search = useTtsSearch(api, 'voice', filtered, query, (v) => [v.label, v.id, v.language, ttsGenders[v.gender],
    v.account?.label, v.account && ttsProviderLabel(v.account.provider), v.status, ttsVisibility[v.visibility],
    ...v.groups.map((g) => g.label)].join(' '));
  function open(id: string, next: typeof panel) {
    onStop?.();
    setDetail(id);
    setPanel(next);
  }
  const [tagsChanged, setTagsChanged] = useState(false);
  function close() {
    onStop?.();
    setDetail(undefined);
    setPanel(undefined);
    setEditingTagsVoice(false);
    if (tagsChanged) search.invalidate();
    setTagsChanged(false);
  }
  function visibility(voice: CatalogVoice) {
    return <VoiceVisibilityField key={voice.visibility} voice={voice} disabled={disabled}
      onSave={(value) => { close(); onSave(voice.id, value); }} />;
  }
  function preview(voice: CatalogVoice) {
    const status = activePreview?.id === voice.id ? activePreview : undefined;
    return <><AdminTtsPreviewButton label={voice.label} phase={status?.phase} disabled={disabled || !voice.available}
      onClick={() => onPreview(voice.id, voice.label)} />{status?.actualVoiceLabel && <TtsPreviewVoice label={status.actualVoiceLabel} />}<TtsProgress status={status} /></>;
  }
  const selected = voices.find((voice) => voice.id === detail);
  function tags(voice: CatalogVoice, quick = false) {
    return <TtsDialog title={voice.label} page={!quick} active={!editingTagsVoice} busy={disabled || tagBusy} onClose={close} actions={preview(voice)}>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <TtsLink title='音色设置' sub={voice.account?.label} disabled={disabled || tagBusy} onClick={() => { onStop?.(); setEditingTagsVoice(true); }} />
        <AdminVoiceTags api={api} target={{ kind: 'voice', id: voice.id }} defaultOpen
          onBusyChange={setTagBusy} onSaved={() => setTagsChanged(true)} />
        {tagsChanged && <small role='status'>标签已保存。</small>}
      </section>
      <h2>所属音色组</h2>
      {voice.groups.length ? voice.groups.map((g) => <TtsLink key={g.id} href={ttsGroupHref(g.id)} title={g.label} sub={g.order} />) : <small>暂无所属音色组</small>}
      {onGroups && <Button className='pbs-admin-button pbs-tts-text' disabled={tagBusy} onClick={() => { close(); onGroups(); }}>管理音色组</Button>}
    </TtsDialog>;
  }
  const filters = language || provider || gender || kind || languages.length > 1 || providers.length > 1 || genders.length > 1 || kinds.length > 1;
  return <>
    {panel === 'new' && <TtsDialog page title='添加音色' busy={disabled} onClose={close}>
      <section className='pbs-admin-panel'>
        <VoiceConfigForm accounts={accounts} disabled={disabled} close={close} save={onCreateVoice} />
      </section>
    </TtsDialog>}
    {selected && panel === 'tags' && tags(selected)}
    {selected && (panel === 'settings' || editingTagsVoice) && <TtsDialog page title='音色设置' busy={disabled}
      onClose={() => editingTagsVoice ? setEditingTagsVoice(false) : close()}>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-tts-spread'><strong>{selected.label}</strong><AdminStatus active={selected.available}>{selected.status}</AdminStatus></div>
        {selected.account && <TtsLink title='来自合成账号' sub={selected.account.label} href={ttsAccountHref(selected.account.id)} />}
        <small>{languageName(selected.language)} · {ttsGenders[selected.gender]} · {selected.formats.join('、')}</small>
        {visibility(selected)}
        <small>停用或限制使用前会先核对影响，已有录音不变。</small>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>编辑音色</h2>
        <VoiceConfigForm voice={selected} disabled={disabled} close={close} save={({ id, provider_voice_id, ...input }) =>
          onEditVoice(id, { ...input, ...(provider_voice_id && { provider_voice_id }) })} />
      </section>
    </TtsDialog>}
    <section className='pbs-admin-stack pbs-account-voices pbs-tts-base' id='pbs-tts-catalog' tabIndex={-1} hidden={!!panel && panel !== 'quick'}>
    {!accounts && <h2>本账号音色目录</h2>}
    <Button className='pbs-admin-button primary pbs-tts-wide' disabled={disabled || accounts?.length === 0}
      onClick={() => open('', 'new')}><Plus size={18} />{accounts ? '添加音色' : '新增音色'}</Button>
    <Disclosure defaultOpen={!!language || !!provider || !!gender || !!kind}>
      <TtsSearch label={accounts ? '搜索音色或标签' : '搜索音色目录'} query={query} count={search.visible.length}
        loading={search.loading} change={(value) => { onStop?.(); filter({ query: value }); }}>
        {filters && <DisclosureButton aria-label='筛选' data-filtered={!!language || !!provider || !!gender || !!kind}><SlidersHorizontal size={17} /></DisclosureButton>}
      </TtsSearch>
      {filters && <DisclosurePanel className='pbs-admin-toolbar'>
        <Select aria-label='筛选语言' value={language} onChange={(event) => { onStop?.(); filter({ language: event.target.value }); }}>
          <option value=''>全部语言</option>{languages.map((item) => <option key={item} value={item}>{languageName(item)}</option>)}
        </Select>
        <Select aria-label='筛选供应商' value={provider} onChange={(event) => { onStop?.(); filter({ provider: event.target.value }); }}>
          <option value=''>全部供应商</option>{providers.map((item) => <option key={item}>{ttsProviderLabel(item)}</option>)}
        </Select>
        <Select aria-label='筛选性别' value={gender} onChange={(event) => { onStop?.(); filter({ gender: event.target.value }); }}>
          <option value=''>全部性别</option>{genders.map((item) => <option key={item} value={item}>{ttsGenders[item]}</option>)}
        </Select>
        <Select aria-label='筛选类型' value={kind} onChange={(event) => { onStop?.(); filter({ kind: event.target.value }); }}>
          <option value=''>全部类型</option>{kinds.map((item) => <option key={item} value={item}>{item === 'group' ? '音色组' : '独立音色'}</option>)}
        </Select>
      </DisclosurePanel>}
    </Disclosure>
    {search.feedback}
    {search.visible.length ? <TtsRows key={JSON.stringify([query, language, gender])} items={search.visible} height={accounts ? 88 : 152}
      offset={offset} onScroll={onScroll} onPageChange={onStop}>
      {(voice) => {
        const summary = [!voice.available && voice.status, voice.visibility === 'group' && '仅组内',
          search.tags(voice.id) || ttsGenders[voice.gender], languageName(voice.language), voice.account?.label].filter(Boolean).join(' · ');
        return <div style={{ width: '100%', minWidth: 0 }}>
          <div className='pbs-tts-member' style={{ border: 0, minHeight: 76 }}>
            <Button className='pbs-tts-entry' aria-label={accounts ? `音色标签 ${voice.label}` : `编辑音色 ${voice.label}`}
              disabled={disabled} onClick={() => open(voice.id, accounts ? 'tags' : 'settings')}>
              <strong title={voice.label}>{voice.label}</strong><small title={summary}>{summary}</small>
            </Button>
            <ChevronRight className='pbs-tts-arrow' size={16} aria-hidden />
            <fieldset aria-label={`${voice.label}的标签`} style={{ order: -1 }}>
              <Button className='pbs-admin-button pbs-tts-tags' aria-label='标签' title='标签' disabled={disabled} onClick={() => open(voice.id, 'quick')}>
                <AudioLines size={18} aria-hidden />
              </Button>
              {detail === voice.id && panel === 'quick' && tags(voice, true)}
            </fieldset>
            {detail !== voice.id && preview(voice)}
          </div>
          {!accounts && visibility(voice)}
        </div>;
      }}
    </TtsRows> : !search.loading && (query || language || provider || gender || kind ? <Button className='pbs-admin-button pbs-tts-wide'
      onClick={() => { onStop?.(); filter({ query: '', language: '', provider: '', gender: '', kind: '' }); }}>没有匹配音色，清空筛选</Button> : <AdminEmpty>暂无音色。</AdminEmpty>)}
    </section>
  </>;
}
