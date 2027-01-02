import { Button, Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/react';
import { ChevronRight, Mic2, Plus, Tags, Users } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import type { PrivateBookshelfApi, TtsAccount, TtsVisibility, TtsVoiceGroup } from '@/services/privateBookshelf';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AdminEmpty, AdminTitle, matchesSearch } from './AdminUi';
import { AdminProviderUsageConfig } from './AdminProviderUsage';
import { ProviderPage, ProviderPanel, ProviderRow, usageHref } from './AdminProviderUi';
import { AdminTtsAccountConfigEditor, AdminTtsAccountForm, AdminTtsAccountSettings, AdminTtsVoiceCatalog, ttsProviderLabel } from './AdminTtsAccountEditor';
import { AdminTtsGroupEditor, ttsGenders, ttsRoutes, type TtsCandidate } from './AdminTtsGroupEditor';
import { AdminTtsImpactDialog, type AdminTtsChange } from './AdminTtsImpact';
import { AdminTtsFeedback, AdminTtsPreviewButton, AdminTtsPreviewPlayer, AdminTtsStyles, TtsDialog, TtsLink, TtsPreviewVoice, TtsProgress, TtsRows, TtsSearch,
  ttsAccountHref, ttsBillingLabel, ttsGroupHref, useTtsListPosition, useTtsSearch, type PreviewStatus } from './AdminTtsUi';
import { AdminVoiceTags, saveTtsTags } from './AdminVoiceTags';

export { ttsProviderLabel } from './AdminTtsAccountEditor';

export function AdminTtsCatalogEmpty({ managed }: { managed: boolean }) {
  return <AdminEmpty>{managed ? '尚未配置合成账号。' : '尚未配置多供应商合成。现有听书仍使用原有合成服务。'}</AdminEmpty>;
}

function catalogVoices(accounts: TtsAccount[], groups: TtsVoiceGroup[]) {
  const labels = new Map(accounts.flatMap((a) => a.voices.map((v) => [v.id, v.label] as const)));
  const membership = new Map<string, { id: string; label: string; order: string }[]>();
  for (const { id, label, members } of groups) {
    const order = members.map(({ voice_id }) => labels.get(voice_id) ?? '已移除').join(' → ');
    for (const { voice_id } of members) {
      const list = membership.get(voice_id) ?? [];
      list.push({ id, label, order });
      membership.set(voice_id, list);
    }
  }
  return accounts.flatMap((account) => account.voices.map((voice) => ({
    ...voice, account, groups: membership.get(voice.id) ?? [],
    available: account.enabled && voice.enabled && voice.visibility !== 'off',
    status: voice.visibility === 'off' ? '音色已停用' : !account.enabled ? '账号已停用' : voice.enabled ? '已启用' : '音色不可用',
  })));
}

function useTtsAdmin(api: PrivateBookshelfApi, includeGroups: boolean) {
  const [change, setChange] = useState<AdminTtsChange>();
  const [tagWarning, warn] = useState('');
  const load = useCallback(async () => {
    const catalog = await api.adminTtsAccounts();
    const groups = includeGroups && catalog.managed ? await api.adminVoiceGroups() : [];
    return { ...catalog, groups };
  }, [api, includeGroups]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取合成账号和音色目录。');
  const mutation = useAiMutation();
  const disabled = loading || mutation.busy || !!error;
  const voices = useMemo(() => data && includeGroups ? catalogVoices(data.accounts, data.groups) : [], [data, includeGroups]);

  function apply(work: () => Promise<unknown>, notice: string) {
    warn('');
    return mutation.run(async () => {
      await work();
      await refresh();
    }, notice);
  }

  function visibility(id: string, visibility: TtsVisibility) {
    const voice = voices.find((item) => item.id === id);
    if (!voice || disabled || visibility === voice.visibility) return;
    const save = () => apply(() => api.adminSetTtsVoice(id, { visibility }), '音色可见性已保存。');
    if (visibility === 'off' || (visibility === 'group' && voice.visibility === 'public')) {
      setChange({ input: { kind: 'voice', id, visibility }, label: voice.label,
        action: visibility === 'off' ? '关闭音色' : '限制音色为组内使用', apply: save });
    } else void save();
  }

  const feedback = <>
    <AdminTtsStyles />
    <AdminTtsFeedback error={mutation.error || error || tagWarning} notice={mutation.notice} loading={loading} disabled={mutation.busy}
      retry={error ? () => void refresh() : undefined} />
    {change && <AdminTtsImpactDialog api={api} change={change} onClose={() => setChange(undefined)} />}
  </>;

  function catalog(account?: TtsAccount, onGroups?: () => void) {
    return <AdminTtsPreviewPlayer>{(preview, active, stop) => <AdminTtsVoiceCatalog api={api} disabled={disabled}
      voices={account ? voices.filter((voice) => voice.account.id === account.id) : voices}
      accounts={account ? undefined : data?.accounts} activePreview={active} onStop={stop} onSave={visibility} onGroups={onGroups}
      onCreateVoice={(input, id, tags) => {
        const owner = account?.id ?? id;
        if (!owner) return Promise.resolve(false);
        return apply(async () => {
          const created = await api.adminCreateTtsVoice(owner, input);
          if (tags) try {
            await saveTtsTags(api, { kind: 'voice', id: created.id }, tags);
          } catch {
            warn(`「${input.label}」已创建，初始标签未能确认。请打开音色标签核对。`);
          }
        }, '音色已创建。');
      }}
      onEditVoice={(id, input) => {
        const owner = voices.find((voice) => voice.id === id)?.account;
        if (!owner) return Promise.resolve(false);
        return apply(() => api.adminSaveTtsVoiceConfig(owner.id, id, input), '音色已保存。');
      }}
      onPreview={(id, label) => preview(id, label, (signal) => api.adminTtsPreview(id, signal))} />}</AdminTtsPreviewPlayer>;
  }
  return { data, disabled, voices, mutation, apply, setChange, feedback, catalog };
}

export function AdminTtsProviders({ api, accountId }: { api: PrivateBookshelfApi; accountId: string }) {
  const { data, disabled, mutation, apply, setChange, feedback, catalog } = useTtsAdmin(api, !!accountId);
  const account = data?.accounts.find(({ id }) => id === accountId);
  const { query, filter, offset, onScroll } = useTtsListPosition(api, 'providers');
  const [panel, setPanel] = useState<'add' | 'edit' | 'auth' | 'tags'>();
  const [tagAccount, setTagAccount] = useState<string>();
  const [tagBusy, setTagBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const accounts = data?.accounts.filter((entry) => matchesSearch(query, entry.label, ttsProviderLabel(entry.provider), entry.model_label));
  const close = () => setPanel(undefined);
  const titles = { add: '新增合成账号', edit: '编辑账号', auth: '账号授权', tags: '账号通用标签' };
  return <div className='pbs-tts-root pbs-tts-provider'>
    <ProviderPage title={accountId ? account?.label ?? '合成账号' : '合成供应商'} back={accountId ? '#speech' : undefined}
      actions={!accountId && <Button className='pbs-admin-button primary' aria-label='新增 TTS 账号' disabled={disabled}
        onClick={() => { setTagAccount(undefined); setPanel('add'); }}><Plus size={16} />新增</Button>}>
    {feedback}
    {panel && <TtsDialog page title={titles[panel]} busy={mutation.busy || tagBusy} onClose={close}>
      <section className='pbs-admin-panel pbs-admin-stack'>
        {panel === 'add' ? <AdminTtsAccountForm disabled={disabled} close={close} save={(id, input) => mutation.run(async () => {
          const created = await api.adminCreateTtsAccount({ ...input, id });
          window.location.replace(ttsAccountHref(created.id));
        }, '合成账号已创建。')} /> : account && (panel === 'tags' ? <>
          <h2>{account.label}</h2>
          <AdminVoiceTags api={api} target={{ kind: 'account', id: account.id }} defaultOpen onBusyChange={setTagBusy}
            onSaved={() => setRevision((value) => value + 1)} />
        </> : <AdminTtsAccountConfigEditor api={api} id={account.id} disabled={disabled} close={close} authorization={panel === 'auth'}
          save={(id, input) => apply(async () => {
            await api.adminSaveTtsAccountConfig(id, input);
            setRevision((value) => value + 1);
          }, panel === 'auth' ? '账号授权已保存。' : 'TTS 账号配置已保存。')} />)}
      </section>
    </TtsDialog>}
    {data && !panel && (account ? <div className='pbs-admin-stack'>
      <div className='pbs-admin-stack pbs-tts-base'>
        <AdminTtsAccountSettings key={`${account.id}:${account.enabled}:${revision}`} api={api} account={account}
          disabled={disabled} onSave={(enabled) => {
            const save = () => apply(() => api.adminUpdateTtsAccount(account.id, { enabled }), '账号设置已保存。');
            if (enabled) void save();
            else setChange({ input: { kind: 'account', id: account.id, enabled }, label: account.label, action: '停用账号', apply: save });
          }} />
        <section className='pbs-admin-panel'>
          <TtsLink title='账号配置' label='编辑 TTS 账号' sub={account.model_label || ttsProviderLabel(account.provider)} disabled={disabled} onClick={() => setPanel('edit')} />
          {account.provider !== 'mock' && <TtsLink title='账号授权' sub='查看凭据状态或替换密钥' disabled={disabled} onClick={() => setPanel('auth')} />}
          <TtsLink title='音色列表' sub={`${account.voices.length} 个音色 · 浏览、试听及管理`} onClick={() => {
            const list = document.getElementById('pbs-tts-catalog');
            list?.focus({ preventScroll: true });
            list?.scrollIntoView?.({ block: 'start' });
          }} />
          <TtsLink title='账号通用标签' sub='由此账号的音色继承' disabled={disabled} onClick={() => setPanel('tags')} />
          <TtsLink title='用量与额度' href={usageHref('tts', account.id)} sub={account.free ? '免费' : account.billing ? ttsBillingLabel[account.billing] : '查看账期与调用明细'} />
          {account.provider === 'azure' && <AdminProviderUsageConfig api={api} kind='tts' id={account.id} disabled={disabled} />}
        </section>
      </div>
      {catalog(account, returnToGroups)}
    </div> : accountId ? <AdminEmpty>该供应商账号已不可用。</AdminEmpty> : <div className='pbs-admin-stack'>
      <ProviderPanel><ProviderRow title='统一音色列表' sub='浏览、试听及管理音色' href='#voice-groups' /></ProviderPanel>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>供应商账号</h2>
        {(data.accounts.length > 6 || query) && <TtsSearch label='搜索供应商或账号' query={query} change={(value) => filter({ query: value })} count={accounts?.length ?? 0} />}
        {accounts?.length ? <TtsRows key={query} items={accounts} height={68} offset={offset} onScroll={onScroll}>{(entry) => <>
          <a className='pbs-tts-entry' href={ttsAccountHref(entry.id)} aria-label={`管理 ${entry.label}`}>
            <strong>{entry.label}</strong>
            <small>{ttsProviderLabel(entry.provider)} · {entry.enabled ? '启用' : '停用'} · {entry.voices.length} 个音色</small>
          </a>
          <fieldset aria-label={`${entry.label}的标签`}>
            <Button className='pbs-admin-button pbs-tts-tags' aria-label='标签' title='账号通用标签' disabled={disabled}
              onClick={() => setTagAccount(entry.id)}><Tags size={16} /></Button>
            {tagAccount === entry.id && <TtsDialog title={`${entry.label} · 账号通用标签`} busy={tagBusy} onClose={() => setTagAccount(undefined)}>
              <AdminVoiceTags api={api} target={{ kind: 'account', id: entry.id }} defaultOpen onBusyChange={setTagBusy} />
            </TtsDialog>}
          </fieldset>
          <ChevronRight size={16} aria-hidden />
        </>}</TtsRows> : <AdminEmpty>{query ? '没有匹配的合成账号。' : '暂无合成账号。'}</AdminEmpty>}
      </section>
      <a className='pbs-admin-button pbs-tts-text' href='#tts-usage'>用量与额度</a>
    </div>)}
    </ProviderPage>
  </div>;
}

function GroupList({ api, groups, candidates, disabled, active, preview, stop }: {
  api: PrivateBookshelfApi; groups: TtsVoiceGroup[]; candidates: Map<string, TtsCandidate>;
  disabled: boolean; active?: PreviewStatus; preview: (group: TtsVoiceGroup) => void; stop: () => void;
}) {
  const { query, filter, offset, onScroll } = useTtsListPosition(api, 'groups');
  const members = (group: TtsVoiceGroup) => group.members.map(({ voice_id }) => candidates.get(voice_id)?.label ?? '已移除').join(' → ');
  const search = useTtsSearch(api, 'group', groups, query, (g) => [g.label, g.language, ttsGenders[g.gender], ttsRoutes[g.routing][0], members(g)].join(' '));
  return <section className='pbs-admin-stack'>
    <a className='pbs-admin-button primary pbs-tts-wide' href='#voice-groups/new'><Plus size={18} />新建音色组</a>
    <TtsSearch label='搜索音色组、成员或标签' query={query} count={search.visible.length} loading={search.loading}
      change={(value) => { stop(); filter({ query: value }); }} />
    {search.feedback}
    {search.visible.length ? <TtsRows key={query} items={search.visible} offset={offset} onScroll={onScroll} onPageChange={stop}>{(group) => {
      const available = groupCanRoute(group, candidates);
      const status = active?.id === group.id ? active : undefined;
      const order = group.routing === 'manual' ? `固定使用 · ${candidates.get(group.manual_voice_id ?? '')?.label ?? '暂无成员'}` : members(group);
      return <>
        <Users size={18} aria-hidden />
        <a className='pbs-tts-entry' href={ttsGroupHref(group.id)} aria-label={`编辑 ${group.label}`}>
          <strong>{group.label}</strong>
          {status?.actualVoiceLabel ? <TtsPreviewVoice label={status.actualVoiceLabel} />
            : <small title={order}>{order || '暂无成员'}</small>}
          {(!available || !group.listed || group.routing !== 'order' || search.tags(group.id)) && <small>
            {!group.enabled ? '已停用 · ' : !available ? '暂无可用成员 · ' : !group.listed ? '仅后台 · ' : ''}
            {ttsRoutes[group.routing][0]} {search.tags(group.id)}</small>}
        </a>
        <ChevronRight className='pbs-tts-arrow' size={16} aria-hidden />
        <AdminTtsPreviewButton label={group.label} phase={status?.phase} disabled={disabled || !available} onClick={() => preview(group)} />
        <TtsProgress status={status} />
      </>;
    }}</TtsRows> : !search.loading && <AdminEmpty>{groups.length ? '没有匹配的音色组。' : '暂无音色组。'}</AdminEmpty>}
  </section>;
}

function groupCanRoute(group: TtsVoiceGroup, candidates: Map<string, TtsCandidate>) {
  return group.enabled && group.members.some(({ voice_id }) =>
    (group.routing !== 'manual' || voice_id === group.manual_voice_id) && candidates.get(voice_id)?.available);
}

function returnToGroups() {
  window.location.hash = 'voice-groups';
  window.history.replaceState({ ...window.history.state, ttsGroups: true }, '');
}

export function AdminTtsGroups({ api, groupId, creating }: { api: PrivateBookshelfApi; groupId: string; creating: boolean }) {
  const { data, disabled, voices, mutation, apply, setChange, feedback, catalog } = useTtsAdmin(api, true);
  const group = data?.groups.find(({ id }) => id === groupId);
  const editing = !!groupId || creating;
  const candidates = useMemo(() => new Map(voices.map((voice) => [voice.id, {
    voice_id: voice.id, label: voice.label, account: voice.account.label, language: voice.language, gender: voice.gender,
    visibility: voice.visibility, available: voice.available, status: voice.status,
  }])), [voices]);
  const [tab, setTab] = useState(() => typeof window !== 'undefined' && window.history.state?.ttsGroups ? 1 : 0);
  function selectTab(next: number) {
    setTab(next);
    window.history.replaceState({ ...window.history.state, ttsGroups: next === 1 }, '');
  }
  return <div className='pbs-tts-root pbs-tts-library'>
    <AdminTitle title={creating ? '新建音色组' : groupId ? '编辑音色组' : '音色库'}
      actions={editing ? <Button className='pbs-admin-button pbs-tts-text' onClick={returnToGroups}>返回音色组列表</Button>
        : <a className='pbs-admin-button pbs-tts-text' href='#speech'><Mic2 size={17} />合成供应商</a>} />
    {feedback}
    {!editing ? <TabGroup selectedIndex={tab} onChange={selectTab} className='pbs-admin-stack'>
      <TabList aria-label='音色库' className='pbs-tts-tabs'><Tab>音色</Tab><Tab>音色组</Tab></TabList>
      <TabPanels>
        <TabPanel>{data && (data.managed && data.accounts.length ? catalog(undefined, () => selectTab(1)) : <AdminTtsCatalogEmpty managed={data.managed} />)}</TabPanel>
        <TabPanel>{data && (data.managed ? <AdminTtsPreviewPlayer>{(preview, active, stop) =>
          <GroupList api={api} groups={data.groups} disabled={disabled} candidates={candidates} active={active} stop={stop}
            preview={(entry) => preview(entry.id, entry.label, (signal) => api.adminTtsPreview(entry.id, signal))} />}
        </AdminTtsPreviewPlayer> : <AdminTtsCatalogEmpty managed={false} />)}</TabPanel>
      </TabPanels>
    </TabGroup> : data && (!data.managed ? <AdminTtsCatalogEmpty managed={false} /> : !creating && !group ?
      <AdminEmpty>该音色组已不可用。</AdminEmpty> : <div className='pbs-admin-stack'>
      {group && window.history.state?.ttsTagFailure === group.id && <p role='alert'>音色组已创建，组标签未能确认。请打开标签核对。</p>}
      <AdminTtsPreviewPlayer>{(preview, activePreview, stop) => <AdminTtsGroupEditor key={JSON.stringify(group)} group={group} api={api}
        otherNames={data.groups.filter((entry) => entry.id !== groupId).map((entry) => entry.label)}
        candidates={Array.from(candidates.values())} disabled={disabled} preview={activePreview} onStop={stop}
        onPreviewVoice={(voice) => preview(voice.voice_id, voice.label, (signal) => api.adminTtsPreview(voice.voice_id, signal))}
        onPreviewGroup={group && groupCanRoute(group, candidates) ? {
          id: group.id, toggle: () => preview(group.id, group.label, (signal) => api.adminTtsPreview(group.id, signal)),
        } : undefined}
        onSave={(draft, tags) => {
          stop();
          if (!group) {
            void mutation.run(async () => {
              const created = await api.adminCreateVoiceGroup(draft);
              let failed = false;
              if (tags) try {
                await saveTtsTags(api, { kind: 'group', id: created.id }, tags);
              } catch { failed = true; }
              window.location.hash = ttsGroupHref(created.id);
              if (failed) window.history.replaceState({ ...window.history.state, ttsTagFailure: created.id }, '');
            }, '音色组已创建。');
            return;
          }
          const save = () => apply(() => api.adminUpdateVoiceGroup(group.id, draft), '音色组已保存。');
          const { enabled, listed, routing, members, manual_voice_id, same_voice } = draft;
          const disabling = group.enabled && !enabled;
          const hiding = group.enabled && group.listed && !listed;
          const routingChanged = group.routing !== routing || group.manual_voice_id !== manual_voice_id ||
            (group.same_voice ?? false) !== same_voice || group.members.length !== members.length ||
            members.some(({ voice_id, weight }, index) =>
              group.members[index]?.voice_id !== voice_id || group.members[index]?.weight !== weight);
          if (disabling || hiding || routingChanged) {
            setChange({ input: { kind: 'group', id: group.id, enabled, listed, routing, members, manual_voice_id, same_voice }, label: group.label,
              action: disabling ? '停用音色组' : hiding ? '隐藏音色组' : '更新音色组路由', apply: save });
          } else void save();
        }}
        onDelete={group ? () => {
          stop();
          setChange({ input: { kind: 'group', id: group.id, delete: true }, label: group.label,
            action: '删除音色组', apply: async () => {
              const deleted = await mutation.run(() => api.adminDeleteVoiceGroup(group.id), '音色组已删除。');
              if (deleted) returnToGroups();
              return deleted;
            } });
        } : undefined} />}</AdminTtsPreviewPlayer>
    </div>)}
  </div>;
}
