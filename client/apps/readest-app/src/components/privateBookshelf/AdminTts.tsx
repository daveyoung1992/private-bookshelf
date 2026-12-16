import { useCallback, useDeferredValue, useMemo, useState } from 'react';
import type { PrivateBookshelfApi, TtsAccount, TtsVoiceGroup } from '@/services/privateBookshelf';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, matchesSearch, useAdminPage } from './AdminUi';
import { AdminConfigDisclosure } from './AdminProviderConfig';
import { AdminProviderUsageConfig } from './AdminProviderUsage';
import { AdminTtsAccountConfigEditor, AdminTtsAccountForm, AdminTtsAccountSettings, AdminTtsVoiceCatalog, ttsProviderLabel } from './AdminTtsAccountEditor';
import { AdminTtsGroupEditor, ttsGenders, ttsRoutes, type TtsCandidate } from './AdminTtsGroupEditor';
import { AdminTtsImpactDialog, type AdminTtsChange } from './AdminTtsImpact';
import { AdminTtsFeedback, AdminTtsPreviewButton, AdminTtsPreviewPlayer, AdminTtsTabs, ttsAccountHref, ttsBillingLabel, ttsGroupHref, type PreviewStatus } from './AdminTtsUi';

export { ttsProviderLabel } from './AdminTtsAccountEditor';

export function AdminTtsCatalogEmpty({ managed }: { managed: boolean }) {
  return <AdminEmpty>{managed ? '部署端尚未配置 TTS 供应商账号。' : '尚未配置多供应商 TTS。现有听书仍使用原有合成服务。'}</AdminEmpty>;
}

function voiceStatus(voice: TtsAccount['voices'][number], account: TtsAccount) {
  if (voice.visibility === 'off') return '音色已关闭';
  return voice.enabled && account.enabled ? '已启用' : '账号已停用';
}

function groupCanRoute(group: TtsVoiceGroup, candidates: TtsCandidate[]) {
  return group.enabled && group.members.some(({ voice_id }) =>
    (group.routing !== 'manual' || voice_id === group.manual_voice_id) &&
    candidates.some((voice) => voice.voice_id === voice_id && voice.available));
}

function GroupStatus({ group, canRoute }: { group: TtsVoiceGroup; canRoute: boolean }) {
  return <AdminStatus active={canRoute}>{!group.enabled ? '已停用' : canRoute ? '有启用候选' : '暂无可用候选'}</AdminStatus>;
}

export function AdminTtsProviders({ api, accountId }: { api: PrivateBookshelfApi; accountId: string }) {
  const [change, setChange] = useState<AdminTtsChange>();
  const load = useCallback(async () => {
    const catalog = await api.adminTtsAccounts();
    const groups = accountId && catalog.managed ? await api.adminVoiceGroups() : [];
    return { ...catalog, groups };
  }, [api, accountId]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取 TTS 供应商。');
  const mutation = useAiMutation();
  const disabled = loading || mutation.busy || !!error;
  const account = data?.accounts.find(({ id }) => id === accountId);

  function apply(work: () => Promise<unknown>, notice: string) {
    return mutation.run(async () => {
      await work();
      await refresh();
    }, notice);
  }

  return <>
    <AdminTitle title={accountId ? account?.label ?? 'TTS 供应商账号' : 'TTS 供应商'}
      description={account ? ttsProviderLabel(account.provider) : '管理合成账号与各账号的音色目录。'}
      actions={accountId ? <a className='pbs-admin-button' href='#speech'>返回供应商列表</a>
        : <a className='pbs-admin-button primary' href='#voice-groups'>打开统一音色列表</a>} />
    <AdminTtsTabs current='speech' />
    <AdminTtsFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} disabled={mutation.busy}
      retry={error ? () => void refresh() : undefined} />
    {data && (account ? <AdminTtsPreviewPlayer>{(preview, activePreview) => <>
      <div className='pbs-admin-grid'>
        <AdminTtsAccountSettings key={`${account.enabled}:${account.max_parallel}`} enabled={account.enabled}
          concurrency={account.max_parallel} disabled={disabled}
          onSave={(enabled) => {
            const save = () => apply(() => api.adminUpdateTtsAccount(account.id, { enabled }), '账号设置已保存。');
            if (enabled) void save();
            else setChange({ input: { kind: 'account', id: account.id, enabled }, label: account.label, action: '停用账号', apply: save });
          }} />
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>模型与用量</h2>
          <p>{ttsProviderLabel(account.provider)} · {account.local ? '本地合成' : '外部合成'}</p>
          <p className='pbs-admin-caption'>账号提供 {account.voices.length} 个音色。模型 {account.model_label || '未标注'}。</p>
          <p className='pbs-admin-caption'>共享音频保存 {account.allow_storage ? '已启用' : '未启用'}</p>
          <a className='pbs-admin-button' href='#tts-usage'>查看供应商用量</a>
          {account.provider === 'azure' && <AdminProviderUsageConfig api={api} kind='tts' id={account.id}
            disabled={disabled} />}
        </section>
      </div>
      <section className='pbs-admin-panel' style={{ marginTop: 16 }}>
        <AdminConfigDisclosure title='编辑 TTS 账号' disabled={disabled}>{(close) => <AdminTtsAccountConfigEditor
          api={api} id={account.id} disabled={disabled} close={close}
          save={(id, input) => apply(() => api.adminSaveTtsAccountConfig(id, input), 'TTS 账号配置已保存。')} />}
        </AdminConfigDisclosure>
      </section>
      <div style={{ marginTop: 16 }}>
        <AdminTtsVoiceCatalog disabled={disabled} activePreview={activePreview} voices={account.voices.map((voice) => ({
          ...voice, available: account.enabled && voice.enabled, status: voiceStatus(voice, account),
          groups: data.groups.filter(({ members }) => members.some(({ voice_id }) => voice_id === voice.id)),
        }))} onSave={(id, visibility) => {
          const voice = account.voices.find((item) => item.id === id);
          if (!voice) return;
          const save = () => apply(() => api.adminSetTtsVoice(id, { visibility }), '音色可见性已保存。');
          if (visibility === 'off' || (visibility === 'group' && voice.visibility === 'public')) {
            setChange({ input: { kind: 'voice', id, visibility }, label: voice.label,
              action: visibility === 'off' ? '关闭音色' : '限制音色为组内使用', apply: save });
          } else {
            void save();
          }
        }}
          onCreateVoice={(input) => apply(() => api.adminCreateTtsVoice(account.id, input), '音色已创建。')}
          onEditVoice={(id, input) => apply(() => api.adminSaveTtsVoiceConfig(account.id, id, input), '音色已保存。')}
          onPreview={(id, label) => preview(id, label, (signal) => api.adminTtsPreview(id, signal))} />
      </div>
    </>}</AdminTtsPreviewPlayer> : <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>供应商账号</h2>
      {!accountId && <AdminConfigDisclosure title='新增 TTS 账号' disabled={disabled}>{(close) => <AdminTtsAccountForm
        disabled={disabled} close={close} save={(id, input) => mutation.run(async () => {
          const created = await api.adminCreateTtsAccount({ ...input, id });
          window.location.hash = ttsAccountHref(created.id);
        }, 'TTS 账号已创建。')} />}</AdminConfigDisclosure>}
      {accountId ? <AdminEmpty>该供应商账号已不可用。</AdminEmpty> : data.accounts.length ? <AdminTable headings={['供应商 / 账号', '合成位置', '账号状态', '计费方式', '并发上限', '音色数', '操作']}>
          {data.accounts.map((entry) => <tr key={entry.id}>
            <td><strong>{entry.label}</strong><br /><small>{ttsProviderLabel(entry.provider)}</small></td>
            <td>{entry.local ? '本地' : '外部'}</td>
            <td><AdminStatus active={entry.enabled}>{entry.enabled ? '已启用' : '已停用'}</AdminStatus></td>
            <td>{entry.billing ? ttsBillingLabel[entry.billing] : '未知'}</td>
            <td>{entry.max_parallel}</td><td>{entry.voices.length}</td>
            <td><a className='pbs-admin-button' href={ttsAccountHref(entry.id)} aria-label={`管理 ${entry.label}`}>管理账号</a></td>
          </tr>)}
        </AdminTable> : <AdminEmpty>暂无 TTS 供应商账号。</AdminEmpty>}
    </section>)}
    {change && <AdminTtsImpactDialog api={api} change={change} onClose={() => setChange(undefined)} />}
  </>;
}

function UnifiedVoices({ accounts, groups, candidates, disabled, activePreview, preview }: {
  accounts: TtsAccount[];
  groups: TtsVoiceGroup[];
  candidates: TtsCandidate[];
  disabled: boolean;
  activePreview?: PreviewStatus;
  preview: (id: string, label: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [language, setLanguage] = useState('');
  const rows = useMemo(() => [
    ...groups.filter(({ enabled, listed }) => enabled && listed).map((group) => {
      const available = groupCanRoute(group, candidates);
      return { ...group, kind: 'group', account: '', href: ttsGroupHref(group.id), available };
    }),
    ...accounts.filter(({ enabled }) => enabled).flatMap((account) => account.voices.filter(({ visibility }) => visibility === 'public')
      .map((voice) => ({ ...voice, kind: 'voice', account: account.label, href: ttsAccountHref(account.id), available: account.enabled && voice.enabled }))),
  ], [accounts, groups, candidates]);
  const languages = useMemo(() => [...new Set(rows.map((row) => row.language))].sort(), [rows]);
  const filters = useMemo(() => ({ kind, language, query }), [kind, language, query]);
  const deferred = useDeferredValue(filters);
  const applied = rows.length > 30 ? deferred : filters;
  const visible = useMemo(() => rows.filter((row) => (!applied.kind || row.kind === applied.kind)
    && (!applied.language || row.language === applied.language)
    && matchesSearch(applied.query, row.label, row.account, row.language, ttsGenders[row.gender])), [rows, applied]);
  const { pageRows, pagination } = useAdminPage(visible, JSON.stringify(applied));

  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>统一音色选择器</h2>
    {rows.length > 0 && <div className='pbs-admin-toolbar'>
      <input type='search' aria-label='搜索公开音色' placeholder='搜索音色、组名或语言'
        value={query} onChange={(event) => setQuery(event.target.value)} />
      <select aria-label='筛选音色类型' value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value=''>全部类型</option><option value='voice'>独立音色</option><option value='group'>音色组</option>
      </select>
      {languages.length > 1 && <select aria-label='筛选语言' value={language} onChange={(event) => setLanguage(event.target.value)}>
        <option value=''>全部语言</option>{languages.map((item) => <option key={item}>{item}</option>)}
      </select>}
    </div>}
    {applied !== filters ? <p role='status'>正在筛选音色…</p> : visible.length ? <AdminTable headings={['名称', '类型', '语言 / 性别', '目录状态', '操作']}>
      {pageRows.map((row) => <tr key={row.id}>
        <td><strong>{row.label}</strong>{row.account && <><br /><small>{row.account}</small></>}</td>
        <td>{row.kind === 'group' ? '音色组' : '独立音色'}</td><td>{row.language} · {ttsGenders[row.gender]}</td>
        <td><AdminStatus active={row.available}>{row.available ? '已启用' : '暂无可用候选'}</AdminStatus></td>
        <td><div className='pbs-admin-actions'>
          <AdminTtsPreviewButton label={row.label} phase={activePreview?.id === row.id ? activePreview.phase : undefined}
            disabled={disabled || !row.available} onClick={() => preview(row.id, row.label)} />
          <a className='pbs-admin-button' href={row.href} aria-label={`查看 ${row.label}`}>{row.kind === 'group' ? '查看组' : '查看账号'}</a>
        </div></td>
      </tr>)}
    </AdminTable> : <AdminEmpty>{rows.length ? '没有符合条件的音色。' : '暂无公开的独立音色或音色组。'}</AdminEmpty>}
    {applied === filters && pagination}
  </section>;
}

export function AdminTtsGroups({ api, groupId, creating }: { api: PrivateBookshelfApi; groupId: string; creating: boolean }) {
  const [change, setChange] = useState<AdminTtsChange>();
  const load = useCallback(async () => {
    const catalog = await api.adminTtsAccounts();
    const groups = catalog.managed ? await api.adminVoiceGroups() : [];
    return { ...catalog, groups };
  }, [api]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取音色组。');
  const mutation = useAiMutation();
  const group = data?.groups.find(({ id }) => id === groupId);
  const disabled = loading || mutation.busy || !!error;
  const editing = !!groupId || creating;
  const candidates: TtsCandidate[] = data?.accounts.flatMap((account) => account.voices.map((voice) => ({
    voice_id: voice.id, label: voice.label, account: account.label, language: voice.language, gender: voice.gender,
    visibility: voice.visibility, available: account.enabled && voice.enabled, status: voiceStatus(voice, account),
  }))) ?? [];
  return <>
    {change && <AdminTtsImpactDialog api={api} change={change} onClose={() => setChange(undefined)} />}
    <AdminTitle title={creating ? '新建音色组' : groupId ? group?.label ?? '音色组详情' : '音色与音色组'}
      actions={editing ? <a className='pbs-admin-button' href='#voice-groups'>返回音色组列表</a>
        : <a className='pbs-admin-button' href='#speech'>管理供应商</a>} />
    <AdminTtsTabs current='voice-groups' />
    <AdminTtsFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} disabled={mutation.busy}
      retry={error ? () => void refresh() : undefined} />
    {data && (!data.managed || (!data.accounts.length && !data.groups.length) ? <section className='pbs-admin-panel'>
      <AdminTtsCatalogEmpty managed={data.managed} />
    </section> : <AdminTtsPreviewPlayer>{(preview, activePreview) => editing ? (
      creating || group ? <AdminTtsGroupEditor key={JSON.stringify(group)} group={group} candidates={candidates}
        disabled={disabled} preview={activePreview}
        onPreviewVoice={(voice) => preview(voice.voice_id, voice.label, (signal) => api.adminTtsPreview(voice.voice_id, signal))}
        onPreviewGroup={group && groupCanRoute(group, candidates) ? {
          id: group.id, toggle: () => preview(group.id, group.label, (signal) => api.adminTtsPreview(group.id, signal)),
        } : undefined}
        onSave={(draft) => {
          if (!group) {
            void mutation.run(async () => {
              const created = await api.adminCreateVoiceGroup(draft);
              window.location.hash = ttsGroupHref(created.id);
            }, '音色组已创建。');
            return;
          }
          const save = () => mutation.run(async () => {
            await api.adminUpdateVoiceGroup(group.id, draft);
            await refresh();
          }, '音色组已保存。');
          const { enabled, listed, routing, members, manual_voice_id } = draft;
          const disabling = group.enabled && !enabled;
          const hiding = group.enabled && group.listed && !listed;
          const routingChanged = group.routing !== routing || group.manual_voice_id !== manual_voice_id ||
            JSON.stringify(group.members.map(({ voice_id, weight }) => [voice_id, weight])) !==
            JSON.stringify(members.map(({ voice_id, weight }) => [voice_id, weight]));
          if (disabling || hiding || routingChanged) {
            setChange({ input: { kind: 'group', id: group.id, enabled, listed, routing, members, manual_voice_id }, label: group.label,
              action: disabling ? '停用音色组' : hiding ? '隐藏音色组' : '更新音色组路由', apply: save });
          } else {
            void save();
          }
        }}
        onDelete={group ? () => setChange({ input: { kind: 'group', id: group.id, delete: true }, label: group.label,
          action: '删除音色组', apply: async () => {
            const deleted = await mutation.run(() => api.adminDeleteVoiceGroup(group.id), '音色组已删除。');
            if (deleted) window.location.hash = 'voice-groups';
            return deleted;
          } }) : undefined} /> : <section className='pbs-admin-panel'><AdminEmpty>该音色组已不可用。</AdminEmpty></section>
    ) : <>
      <UnifiedVoices accounts={data.accounts} groups={data.groups} candidates={candidates} disabled={disabled}
        activePreview={activePreview} preview={(id, label) => preview(id, label, (signal) => api.adminTtsPreview(id, signal))} />
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-actions'><h2>音色组管理</h2>
          <a className='pbs-admin-button primary' href='#voice-groups/new'>新建音色组</a></div>
        {data.groups.length ? <AdminTable headings={['组名', '语言 / 性别', '候选数', '分组路由', '可见性', '状态', '操作']}>
          {data.groups.map((entry) => <tr key={entry.id}>
            <td><strong>{entry.label}</strong></td><td>{entry.language} · {ttsGenders[entry.gender]}</td>
            <td>{entry.members.length}</td><td>{ttsRoutes[entry.routing][0]}</td>
            <td>{entry.enabled ? entry.listed ? '读者可见' : '仅后台可用' : '停用期间隐藏'}</td>
            <td><GroupStatus group={entry} canRoute={groupCanRoute(entry, candidates)} /></td>
            <td><a className='pbs-admin-button' href={ttsGroupHref(entry.id)} aria-label={`编辑 ${entry.label}`}>编辑组</a></td>
          </tr>)}
        </AdminTable> : <AdminEmpty>暂无音色组。</AdminEmpty>}
      </section>
    </>}</AdminTtsPreviewPlayer>)}
  </>;
}
