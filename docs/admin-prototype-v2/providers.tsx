import { Combobox, ComboboxButton, ComboboxInput, ComboboxOption, ComboboxOptions, Field, Input, Label, Select, Switch } from '@headlessui/react';
import { useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Badge, Button, Icon, Modal, Page, Panel, Tabs } from './ui';

type Go = (page: string) => void;
type Service = 'ai' | 'tts';
type Billing = 'plan' | 'metered' | 'local';
type Account = {
  id: string; service: Service; name: string; url: string; enabled: boolean;
  credential: boolean; test: string; billing: Billing; capacity: boolean;
};
type Voice = {
  id: string; account: string; name: string; language: string; style: string;
  enabled: boolean; visibility: 'public' | 'group'; latency: number; free: boolean;
};
const policies = {
  smart: '额度优先', order: '按顺序', rotate: '轮流', usage: '用量少的优先',
  pace: '到期前用完', weight: '按权重', fast: '速度优先', manual: '手动', free: '免费优先',
};
type Policy = keyof typeof policies;
type Group = {
  id: string; name: string; language: string; style: string; enabled: boolean; visible: boolean;
  policy: Policy; manual: string; members: { id: string; weight: number }[];
};
type Entry = {
  id: string; date: string; account: string; voice: string; group: string; book: string;
  source: '实时朗读' | '预生成'; quantity: number; unit: string; state: 'pending' | 'settled' | 'free';
};

const accountSeed: Account[] = [
  { id: 'ai-lan', service: 'ai', name: '岚谷 AI · 套餐', url: 'https://langu.example.invalid/v1', enabled: true, credential: true, test: '连接正常', billing: 'plan', capacity: true },
  { id: 'ai-bridge', service: 'ai', name: '白桥 AI · 本地', url: 'https://baiqiao.example.invalid/v1', enabled: true, credential: false, test: '连接正常', billing: 'local', capacity: true },
  { id: 'ai-bay', service: 'ai', name: '晴湾 AI · 按量', url: 'https://qingwan.example.invalid/v1', enabled: true, credential: true, test: '目录暂不可用', billing: 'metered', capacity: true },
  { id: 'tts-lan', service: 'tts', name: '松岚语音 · 主账号', url: 'https://speech-lan.example.invalid/v1', enabled: true, credential: true, test: '连接正常', billing: 'plan', capacity: true },
  { id: 'tts-bridge', service: 'tts', name: '白桥语音 · 本地', url: 'https://speech-bridge.example.invalid/v1', enabled: true, credential: false, test: '连接正常', billing: 'local', capacity: true },
  { id: 'tts-bay', service: 'tts', name: '晴湾语音 · 按量', url: 'https://speech-bay.example.invalid/v1', enabled: true, credential: true, test: '连接正常', billing: 'metered', capacity: false },
];
const voiceSeed: Voice[] = [
  { id: 'wen', account: 'tts-lan', name: '闻溪', language: '普通话', style: '沉稳', enabled: true, visibility: 'public', latency: 280, free: false },
  { id: 'qing', account: 'tts-lan', name: '清柚', language: '普通话', style: '轻快', enabled: true, visibility: 'public', latency: 250, free: false },
  { id: 'yuan', account: 'tts-bridge', name: '远杉', language: '普通话', style: '沉稳', enabled: true, visibility: 'group', latency: 190, free: true },
  { id: 'lin', account: 'tts-bay', name: '林汐', language: '粤语', style: '温和', enabled: true, visibility: 'public', latency: 320, free: false },
];
const groupSeed: Group[] = [
  { id: 'narration', name: '沉稳旁白', language: '普通话', style: '沉稳', enabled: true, visible: true, policy: 'smart', manual: 'wen', members: [{ id: 'wen', weight: 2 }, { id: 'yuan', weight: 1 }] },
  { id: 'dialogue', name: '轻快对白', language: '普通话', style: '轻快', enabled: true, visible: false, policy: 'order', manual: 'qing', members: [{ id: 'qing', weight: 1 }] },
];
const bindings = [
  { book: '《灯港来信》', role: '旁白', target: 'narration' },
  { book: '《灯港来信》', role: '小禾', target: 'dialogue' },
  { book: '《纸舟过桥》', role: '旁白', target: 'wen' },
];
const modelCatalog = [
  { id: 'langu-dialogue', account: 'ai-lan', name: 'Langu Dialogue', structured: true },
  { id: 'langu-lite', account: 'ai-lan', name: 'Langu Lite', structured: false },
  { id: 'baiqiao-story', account: 'ai-bridge', name: 'Baiqiao Story', structured: true },
  { id: 'qingwan-text', account: 'ai-bay', name: 'Qingwan Text', structured: true },
];
const entrySeed: Entry[] = [
  { id: 'S-1042', date: '2026-12-04', account: 'tts-bay', voice: 'lin', group: '', book: '《纸舟过桥》', source: '实时朗读', quantity: 6, unit: '秒', state: 'pending' },
  { id: 'S-1041', date: '2026-12-04', account: 'tts-lan', voice: 'wen', group: 'narration', book: '《灯港来信》', source: '预生成', quantity: 184, unit: '字符', state: 'pending' },
  { id: 'S-1040', date: '2026-12-03', account: 'tts-lan', voice: 'qing', group: 'dialogue', book: '《灯港来信》', source: '预生成', quantity: 260, unit: '字符', state: 'settled' },
  { id: 'S-1039', date: '2026-12-02', account: 'tts-bridge', voice: 'yuan', group: 'narration', book: '《灯港来信》', source: '实时朗读', quantity: 97, unit: '字符', state: 'free' },
];
const billingLabels = { plan: '套餐', metered: '按量付费', local: '本地用量' };
const entryLabels = { pending: '待对账', settled: '已结清', free: '无需扣费' };

// A single prototype snapshot survives navigation within the current document.
let state = {
  accounts: accountSeed, voices: voiceSeed, groups: groupSeed, model: 'langu-dialogue', entries: entrySeed,
  aiId: 'ai-lan', ttsId: 'tts-lan', groupId: 'narration', aiUsageAccount: '',
};
const subscribers = new Set<() => void>();
const snapshot = () => state;
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
function update(patch: Partial<typeof state>) {
  state = { ...state, ...patch };
  subscribers.forEach((listener) => listener());
}

const searchMatches = (query: string, ...values: string[]) => values.join(' ').toLowerCase().includes(query.trim().toLowerCase());
const accountName = (id: string) => state.accounts.find((item) => item.id === id)?.name ?? id;
const voiceName = (id: string) => state.voices.find((item) => item.id === id)?.name ?? id;
const groupName = (id: string) => state.groups.find((item) => item.id === id)?.name ?? '独立音色';

function DataTable({ headers, rows, label }: { headers: string[]; rows: { id: string; cells: ReactNode[] }[]; label: string }) {
  return <div style={{ overflowX: 'auto' }}><table className="table" aria-label={label}>
    <thead><tr>{headers.map((header) => <th key={header} scope="col">{header}</th>)}</tr></thead>
    <tbody>{rows.map(({ id, cells }) => <tr key={id} data-testid={id}>
      {cells.map((cell, index) => <td key={headers[index]}>{cell}</td>)}
    </tr>)}{!rows.length && <tr><td colSpan={headers.length} className="muted">没有符合条件的记录。</td></tr>}</tbody>
  </table></div>;
}

function TextField({ label, value, onChange, type = 'text', placeholder }: {
  label: string; value: string; onChange: (value: string) => void; type?: string; placeholder?: string;
}) {
  return <Field className="field"><Label>{label}</Label>
    <Input type={type} value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} autoComplete={type === 'password' ? 'new-password' : undefined} />
  </Field>;
}

function Choice<T extends string>({ label, value, onChange, options }: {
  label: string; value: T; onChange: (value: T) => void; options: readonly (readonly [T, string])[];
}) {
  return <Field className="field"><Label>{label}</Label>
    <Select value={value} onChange={(event) => onChange(event.target.value as T)}>
      {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </Select>
  </Field>;
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <Field className="row" style={{ alignItems: 'center', gap: 8 }}>
    <Switch checked={checked} onChange={onChange} style={{ minWidth: 50, padding: '3px 8px', border: '1px solid currentColor', borderRadius: 16, font: 'inherit', cursor: 'pointer', color: 'inherit', background: checked ? 'rgba(46, 140, 103, .16)' : 'transparent' }}>
      <span aria-hidden="true">{checked ? '开启' : '关闭'}</span>
    </Switch><Label>{label}</Label>
  </Field>;
}

function enabledBadge(enabled: boolean) {
  return <Badge tone={enabled ? 'green' : 'neutral'}>{enabled ? '已启用' : '已停用'}</Badge>;
}

function AccountList({ service, open, go }: { service: Service; open: (account: string) => void; go: Go }) {
  const ai = service === 'ai';
  const title = ai ? 'AI 供应商' : 'TTS 供应商';
  return <Page title={title} subtitle={ai ? '管理分析服务的连接、凭据和账号状态。' : '维护合成账号、连通状态和各自的音色目录。'} actions={<Button tone="primary" onClick={() => open('new')}>新增供应商</Button>}>
    <Panel title="供应商账号" actions={<div className="row">
      <Button tone="quiet" onClick={() => go(ai ? 'analysis-settings' : 'voices')}>{ai ? '人物分析设置' : '音色与音色组'}</Button>
      <Button tone="quiet" onClick={() => {
        if (ai) update({ aiUsageAccount: '' });
        go(ai ? 'ai-usage' : 'usage');
      }}>{ai ? 'AI 用量' : 'TTS 用量'}</Button>
    </div>}>
      <DataTable label={title} headers={['供应商账号', '账号状态', '最近连接测试', ...(ai ? [] : ['计费方式']), '操作']} rows={state.accounts.filter((item) => item.service === service).map((account) => ({
        id: `account-${account.id}`, cells: [<strong>{account.name}</strong>, enabledBadge(account.enabled), account.test, ...(ai ? [] : [billingLabels[account.billing]]),
          <Button tone="quiet" onClick={() => open(account.id)}>管理账号</Button>],
      }))} />
    </Panel>
  </Page>;
}

function AccountDetail({ service, account, go }: { service: Service; account?: Account; go: Go }) {
  const ai = service === 'ai';
  const list = `${service}-providers`;
  const [draft, setDraft] = useState<Account>(account ?? {
    id: '', service, name: '', url: '', enabled: true, credential: false, test: '尚未测试', billing: 'metered', capacity: true,
  });
  const [credential, setCredential] = useState('');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState(false);
  const changed = !account || JSON.stringify(draft) !== JSON.stringify(account) || Boolean(credential.trim());
  function validConnection() {
    try { return Boolean(draft.name.trim()) && ['http:', 'https:'].includes(new URL(draft.url).protocol); }
    catch { return false; }
  }
  function save() {
    const saved: Account = {
      ...draft, id: account?.id ?? `${service}-${crypto.randomUUID()}`, name: draft.name.trim(), url: draft.url.trim(),
      credential: draft.credential || Boolean(credential.trim()),
    };
    update({ accounts: account ? state.accounts.map((item) => item.id === saved.id ? saved : item) : [...state.accounts, saved] });
    setCredential('');
    setPreview(false);
    if (account) {
      setDraft(saved);
      setMessage('账号设置已保存。');
    } else go(list);
  }
  const voices = state.voices.filter((voice) => voice.account === account?.id);
  return <Page title={account?.name ?? `新增 ${ai ? 'AI' : 'TTS'} 供应商`} subtitle="连接设置 · 演示数据" actions={<>
    {ai && account && <Button tone="quiet" onClick={() => { update({ aiUsageAccount: account.id }); go('ai-usage'); }}>查看该账号用量</Button>}
    <Button tone="quiet" onClick={() => go(list)}>返回供应商列表</Button>
  </>}>
    <div className="stack">
      <Panel title="账号连接">
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          if (!validConnection()) { setMessage('请填写账号名称和有效的 HTTP(S) 服务地址。'); return; }
          if (!ai && account?.enabled && !draft.enabled) setPreview(true);
          else save();
        }}>
          <div className="form-grid">
            <TextField label="账号名称" value={draft.name} onChange={(name) => setDraft({ ...draft, name })} />
            <TextField label="服务地址" value={draft.url} onChange={(url) => setDraft({ ...draft, url, test: '尚未测试' })} placeholder="https://example.invalid/v1" />
            <TextField label="替换凭据（演示）" type="password" value={credential} placeholder={draft.credential ? '已配置，留空保留' : '未配置'} onChange={(value) => { setCredential(value); setDraft({ ...draft, test: '尚未测试' }); }} />
            {!ai && <Choice label="计费方式" value={draft.billing} onChange={(billing) => setDraft({ ...draft, billing })} options={Object.entries(billingLabels) as [Billing, string][]} />}
          </div>
          <Toggle label="启用账号" checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} />
          <div className="row">
            <Button type="button" tone="quiet" onClick={() => {
              if (!validConnection()) { setMessage('请填写账号名称和有效的 HTTP(S) 服务地址。'); return; }
              setDraft({ ...draft, test: draft.test === '目录暂不可用' ? draft.test : '连接正常' });
              setMessage('连接测试通过（模拟）。');
            }}>测试连接</Button>
            <Button type="submit" tone="primary" disabled={!changed}>保存账号</Button>
          </div>
          <div className="muted">最近测试 · {draft.test}</div>
          <div role="status">{message}</div>
        </form>
      </Panel>
      {ai ? <Panel title="人物分析" actions={<Button tone="quiet" onClick={() => go('analysis-settings')}>前往人物分析设置</Button>}>
        <p className="muted">分析模型在人物分析设置中跨供应商选择。</p>
      </Panel> : <VoiceCatalog voices={voices} />}
    </div>
    {preview && <ImpactModal title="停用供应商的影响" onClose={() => setPreview(false)} onConfirm={save}>
      <VoiceImpact voices={voices} changes={voices.map((voice) => ({ ...voice, enabled: false }))} />
    </ImpactModal>}
  </Page>;
}

function AnalysisSettings({ go }: { go: Go }) {
  const [selected, setSelected] = useState(state.model);
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const models = modelCatalog.map((model) => {
    const account = state.accounts.find((item) => item.id === model.account);
    const reason = !account?.enabled ? '账号已停用' : account.test === '目录暂不可用' ? account.test : !model.structured ? '不支持结构化输出' : '';
    return { ...model, label: `${model.name} · ${account?.name ?? model.account}`, reason };
  });
  const options = models.filter((model) => searchMatches(query, model.label, model.id));
  const unavailable = state.accounts.filter((account) => account.service === 'ai' && account.enabled && (account.test === '目录暂不可用' || !models.some((model) => model.account === account.id)));
  const current = models.find((model) => model.id === state.model);
  const allowed = models.some((model) => model.id === selected && !model.reason);
  return <Page title="人物分析设置" subtitle="为后续人物分析请求选择模型。" actions={<Button tone="quiet" onClick={() => go('ai-providers')}>AI 供应商</Button>}>
    <Panel title="分析模型">
      <div className="stack">
        <div className="inset" data-testid="analysis-current-model">
          当前模型 · <strong>{current?.label ?? '未设置'}</strong> {current?.reason && <Badge tone="amber">{current.reason}</Badge>}
        </div>
        <Combobox as="div" className="field" style={{ position: 'relative', maxWidth: 560 }} value={selected} onChange={(value) => { if (value) setSelected(value); setMessage(''); }} onClose={() => setQuery('')} immediate>
            <Label>搜索模型或供应商</Label>
            <div className="model-control">
              <ComboboxInput data-testid="analysis-model-search" placeholder="输入模型名或供应商账号" displayValue={(value: string) => models.find((model) => model.id === value)?.label ?? ''} onChange={(event) => setQuery(event.target.value)} />
              <ComboboxButton className="button icon-button bare" aria-label="展开模型选项"><Icon name="chevron" size={15} /></ComboboxButton>
            </div>
            <ComboboxOptions modal={false} anchor="bottom start" className="voice-popover model-options">
              {options.map((model) => <ComboboxOption key={model.id} value={model.id} disabled={Boolean(model.reason)} data-testid={`model-${model.id}`} className="voice-option">
                <span><strong>{model.label}</strong><small>{model.reason || model.id}</small></span>
              </ComboboxOption>)}
              {!options.length && <div className="voice-empty muted">没有匹配的模型。</div>}
            </ComboboxOptions>
        </Combobox>
        {unavailable.length > 0 && <p className="muted">目录暂不可用 · {unavailable.map((account) => account.name).join('、')}</p>}
        <p className="muted">保存后，下一次请求采用新选择。已保存的章节分析可继续使用。</p>
        <div className="row"><Button tone="primary" disabled={!allowed || selected === state.model} onClick={() => {
          update({ model: selected }); setMessage('分析模型已保存。');
        }}>保存模型</Button><span role="status">{message}</span></div>
      </div>
    </Panel>
  </Page>;
}

function voiceBlock(voice: Voice, accounts = state.accounts) {
  const account = accounts.find((item) => item.id === voice.account);
  if (!voice.enabled) return '音色已停用';
  if (!account?.enabled) return '账号已停用';
  if (account.test !== '连接正常') return '连接待核验';
  if (!account.capacity) return '余额不足';
  return '';
}

function ImpactModal({ title, onClose, onConfirm, children }: { title: string; onClose: () => void; onConfirm: () => void; children: ReactNode }) {
  return <Modal open title={title} description="预览对书籍配音与新增合成的影响。" onClose={onClose} actions={<>
    <Button tone="quiet" onClick={onClose}>取消</Button>
    <Button tone="primary" data-testid="impact-confirm" onClick={onConfirm}>确认变更</Button>
  </>}><div data-testid="impact-preview" className="stack">{children}</div></Modal>;
}

function BindingImpact({ targets }: { targets: string[] }) {
  const affected = bindings.filter((binding) => targets.includes(binding.target));
  return affected.length ? <DataTable label="受影响的书籍与角色" headers={['书籍', '角色', '当前绑定']} rows={affected.map((binding) => ({
    id: `impact-${binding.target}`, cells: [binding.book, binding.role, voiceName(binding.target) !== binding.target ? voiceName(binding.target) : groupName(binding.target)],
  }))} /> : <p className="muted">当前没有书籍角色绑定这些条目。</p>;
}

function VoiceImpact({ voices, changes }: { voices: Voice[]; changes: Voice[] }) {
  const nextVoices = state.voices.map((voice) => changes.find((change) => change.id === voice.id) ?? voice);
  const directChanges = voices.filter((voice) => readerCanSelect(voice) !== readerCanSelect(nextVoices.find((item) => item.id === voice.id)!));
  const leavingReader = directChanges.filter(readerCanSelect);
  const enteringReader = directChanges.filter((voice) => !readerCanSelect(voice));
  const groups = state.groups.filter((group) => group.members.some((member) => voices.some((voice) => voice.id === member.id))).map((group) => ({
    group, before: effectiveGroup(group), after: effectiveGroup(group, nextVoices),
  }));
  const routingChanges = groups.filter(({ before, after }) => before.length !== after.length || before.some((member, index) => member.id !== after[index]?.id));
  return <>
    {leavingReader.length > 0 && <p>{leavingReader.map((voice) => voice.name).join('、')} 将从读者的直接合成选项移除，已选读者需重新选声。</p>}
    {enteringReader.length > 0 && <p>{enteringReader.map((voice) => voice.name).join('、')} 将显示在读者的直接合成选项中。</p>}
    {groups.length > 0 && <DataTable label="相关音色组" headers={['音色组', '当前候选', '变更后候选']} rows={groups.map(({ group, before, after }) => ({
      id: `impact-group-${group.id}`, cells: [group.name, candidateNames(before), candidateNames(after)],
    }))} />}
    <BindingImpact targets={[...directChanges.map((voice) => voice.id), ...routingChanges.map(({ group }) => group.id)]} />
  </>;
}

function DemoModal({ label, result, onClose }: { label: string; result: string; onClose: () => void }) {
  const [ran, setRan] = useState(false);
  return <Modal open title="示例合成" description={`${label} · 原型模拟`} onClose={onClose} actions={<>
    <Button tone="quiet" onClick={onClose}>关闭</Button>
    <Button tone="primary" data-testid="run-demo-synthesis" onClick={() => setRan(true)}>运行示例合成</Button>
  </>}><div className="stack">
    <blockquote className="inset">夜风穿过栈桥，灯塔在远处亮起。</blockquote>
    <p className="muted">使用固定示例文案，仅展示路由及合成结果。</p>
    {ran && <div role="status" data-testid="demo-synthesis-result">{result}</div>}
  </div></Modal>;
}

function VoiceCatalog({ voices }: { voices: Voice[] }) {
  const [query, setQuery] = useState('');
  const [change, setChange] = useState<Voice>();
  const [demo, setDemo] = useState<Voice>();
  const filtered = voices.filter((voice) => searchMatches(query, voice.name, voice.language, voice.style));
  return <Panel title="账号音色目录">
    <div className="stack">
      <TextField label="搜索账号音色" placeholder="音色名称、语言或风格" value={query} onChange={setQuery} />
      <DataTable label="账号音色目录" headers={['音色', '语言 / 风格', '启用', '可见性', '合成状态', '操作']} rows={filtered.map((voice) => ({
        id: `voice-${voice.id}`, cells: [<strong>{voice.name}</strong>, `${voice.language} · ${voice.style}`,
          <Toggle label={`启用 ${voice.name}`} checked={voice.enabled} onChange={(enabled) => setChange({ ...voice, enabled })} />,
          <Choice label={`${voice.name}的可见性`} value={voice.visibility} onChange={(visibility) => setChange({ ...voice, visibility })} options={[["public", "独立可见"], ["group", "仅组内使用"]]} />,
          voiceBlock(voice) || '可合成', <Button tone="quiet" onClick={() => setDemo(voice)}>示例合成</Button>],
      }))} />
    </div>
    {change && <ImpactModal title={`音色变更影响 · ${change.name}`} onClose={() => setChange(undefined)} onConfirm={() => {
      update({ voices: state.voices.map((voice) => voice.id === change.id ? change : voice) }); setChange(undefined);
    }}><VoiceImpact voices={[voices.find((voice) => voice.id === change.id)!]} changes={[change]} /></ImpactModal>}
    {demo && <DemoModal label={demo.name} result={voiceBlock(demo) || `模拟合成完成 · ${accountName(demo.account)} / ${demo.name}`} onClose={() => setDemo(undefined)} />}
  </Panel>;
}

function readerCanSelect(voice: Voice) {
  return voice.enabled && voice.visibility === 'public' && state.accounts.some((account) => account.id === voice.account && account.enabled);
}

function effectiveGroup(group: Group, voices = state.voices) {
  return group.members.flatMap((member) => {
    const voice = voices.find((item) => item.id === member.id);
    if (!group.enabled || !voice || voice.language !== group.language || voiceBlock(voice)) return [];
    if (group.policy === 'manual' && member.id !== group.manual) return [];
    return [{ ...member, voice, account: state.accounts.find((item) => item.id === voice.account)! }];
  });
}

function candidateNames(candidates: ReturnType<typeof effectiveGroup>) {
  return candidates.length ? candidates.map(({ voice }) => voice.name).join('、') : <Badge tone="amber">暂无可用候选</Badge>;
}

function pickVoice(group: Group, run: number) {
  const candidates = effectiveGroup(group);
  const recent = (id: string) => state.entries.filter((entry) => entry.account === id).length;
  switch (group.policy) {
    case 'rotate': return candidates[run % candidates.length];
    case 'weight': {
      const total = candidates.reduce((sum, member) => sum + member.weight, 0);
      let position = run % total;
      return candidates.find((member) => (position -= member.weight) < 0);
    }
    case 'usage': return candidates.sort((a, b) => recent(a.account.id) - recent(b.account.id))[0];
    case 'fast': return candidates.sort((a, b) => a.voice.latency - b.voice.latency)[0];
    case 'free': return candidates.find((candidate) => candidate.voice.free) ?? candidates[0];
    case 'smart':
    case 'pace': return candidates.find((candidate) => candidate.account.id === 'tts-lan') ?? candidates[0];
    default: return candidates[0];
  }
}

function VoiceIndex({ open, openAccount, go }: { open: (id: string) => void; openAccount: (id: string) => void; go: Go }) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [reader, setReader] = useState(false);
  const groupRows = state.groups.filter((group) => (!reader || (group.visible && group.enabled)) && searchMatches(query, group.name, group.language, group.style));
  const voiceRows = state.voices.filter((voice) => (!reader || readerCanSelect(voice)) && searchMatches(query, voice.name, voice.language, voice.style));
  return <Page title="音色与音色组" subtitle="浏览独立音色和跨供应商的替补组合。" actions={<Button tone="primary" onClick={() => open('new')}>新建音色组</Button>}>
    <Panel title="统一音色目录" actions={<Button tone="quiet" onClick={() => go('tts-providers')}>TTS 供应商</Button>}>
      <div className="stack">
        <div className="toolbar">
          <TextField label="搜索音色或音色组" placeholder="名称、语言或风格" value={query} onChange={setQuery} />
          <Choice label="条目类型" value={kind} onChange={setKind} options={[["all", "全部"], ["voice", "独立音色"], ["group", "音色组"]]} />
          <Toggle label="预览读者列表" checked={reader} onChange={setReader} />
        </div>
        <DataTable label="统一音色目录" headers={['名称', '类型', '语言 / 风格', '可见性', '状态', '操作']} rows={[
          ...(kind === 'voice' ? [] : groupRows.map((group) => ({ id: `group-${group.id}`, cells: [<strong>{group.name}</strong>, '音色组', `${group.language} · ${group.style}`, group.visible ? '读者可见' : '仅后台可用', group.enabled ? `${effectiveGroup(group).length} 个可用候选` : '已停用', <Button tone="quiet" onClick={() => open(group.id)}>编辑音色组</Button>] }))),
          ...(kind === 'group' ? [] : voiceRows.map((voice) => ({ id: `catalog-${voice.id}`, cells: [<strong>{voice.name}</strong>, '独立音色', `${voice.language} · ${voice.style}`, voice.visibility === 'public' ? '独立可见' : '仅组内使用', voiceBlock(voice) || '可合成', <Button tone="quiet" onClick={() => openAccount(voice.account)}>打开账号目录</Button>] }))),
        ]} />
      </div>
    </Panel>
  </Page>;
}

function GroupDetail({ id, go }: { id: string; go: Go }) {
  const previous = state.groups.find((group) => group.id === id);
  const [draft, setDraft] = useState<Group>(previous ?? { id: '', name: '', language: '普通话', style: '', enabled: true, visible: false, policy: 'smart', manual: '', members: [] });
  const [adding, setAdding] = useState('');
  const [preview, setPreview] = useState(false);
  const [demo, setDemo] = useState<Voice>();
  const [run, setRun] = useState(0);
  const [routeResult, setRouteResult] = useState('');
  const candidates = state.voices.filter((voice) => voice.language === draft.language && !draft.members.some((member) => member.id === voice.id));
  const eligible = effectiveGroup(draft);
  const changed = !previous || JSON.stringify(draft) !== JSON.stringify(previous);
  const canSave = Boolean(draft.name.trim() && draft.members.length && (draft.policy !== 'manual' || draft.members.some((member) => member.id === draft.manual)));
  function changeDraft(patch: Partial<Group>) {
    setDraft({ ...draft, ...patch }); setRun(0); setRouteResult('');
  }
  function move(index: number, direction: number) {
    const members = [...draft.members];
    const target = index + direction;
    [members[index], members[target]] = [members[target], members[index]];
    changeDraft({ members });
  }
  function save() {
    const saved = { ...draft, id: previous?.id ?? `group-${crypto.randomUUID()}`, name: draft.name.trim(), style: draft.style.trim() };
    update({ groups: previous ? state.groups.map((group) => group.id === saved.id ? saved : group) : [...state.groups, saved] });
    setPreview(false);
    if (previous) setDraft(saved);
    else go('voices');
  }
  return <Page title={previous?.name ?? '新建音色组'} subtitle="配置具体音色、可见性和新增合成的选声策略。" actions={<Button tone="quiet" onClick={() => go('voices')}>返回音色目录</Button>}>
    <div className="stack">
      <Panel title="分组设置" actions={<Button tone="primary" disabled={!canSave || !changed} onClick={() => setPreview(true)}>预览影响并保存</Button>}>
        <div className="form-grid">
          <TextField label="分组名称" value={draft.name} onChange={(name) => changeDraft({ name })} />
          <TextField label="风格标签" value={draft.style} onChange={(style) => changeDraft({ style })} />
          <Choice label="分组语言" value={draft.language} onChange={(language) => { setAdding(''); changeDraft({ language }); }} options={[["普通话", "普通话"], ["粤语", "粤语"]]} />
          <Choice label="路由策略" value={draft.policy} onChange={(policy) => changeDraft({ policy })} options={Object.entries(policies) as [Policy, string][]} />
          <Toggle label="启用音色组" checked={draft.enabled} onChange={(enabled) => changeDraft({ enabled })} />
          <Toggle label="读者列表可见" checked={draft.visible} onChange={(visible) => changeDraft({ visible })} />
          {draft.policy === 'manual' && <Choice label="指定成员" value={draft.manual} onChange={(manual) => changeDraft({ manual })} options={[["", "选择一个成员"], ...draft.members.map((member): [string, string] => [member.id, voiceName(member.id)])]} />}
        </div>
      </Panel>
      <Panel title="候选音色">
        <div className="stack">
          <div className="toolbar">
            <Choice label="选择候选音色" value={adding} onChange={setAdding} options={[["", "选择音色"], ...candidates.map((voice): [string, string] => [voice.id, `${voice.name} · ${accountName(voice.account)}`])]} />
            <Button disabled={!adding} onClick={() => { changeDraft({ members: [...draft.members, { id: adding, weight: 1 }] }); setAdding(''); }}>添加候选</Button>
          </div>
          <DataTable label="音色组候选" headers={['优先级', '音色 / 账号', '合成状态', '操作']} rows={draft.members.map((member, index) => {
            const voice = state.voices.find((item) => item.id === member.id)!;
            return { id: `member-${voice.id}`, cells: [index + 1, `${voice.name} · ${accountName(voice.account)}`,
              voice.language !== draft.language ? '语言不匹配' : voiceBlock(voice) || '可合成', <div className="row" style={{ flexWrap: 'wrap' }}>
                {draft.policy === 'weight' && <Choice label={`${voice.name}的权重`} value={String(member.weight)} onChange={(weight) => changeDraft({ members: draft.members.map((item) => item.id === voice.id ? { ...item, weight: Number(weight) } : item) })} options={['1', '2', '3', '4', '5'].map((weight) => [weight, weight])} />}
                <Button tone="quiet" aria-label={`上移 ${voice.name}`} disabled={index === 0} onClick={() => move(index, -1)}>上移</Button>
                <Button tone="quiet" aria-label={`下移 ${voice.name}`} disabled={index === draft.members.length - 1} onClick={() => move(index, 1)}>下移</Button>
                <Button tone="quiet" onClick={() => setDemo(voice)}>示例合成</Button>
                <Button tone="quiet" aria-label={`移除 ${voice.name}`} onClick={() => changeDraft({ members: draft.members.filter((item) => item.id !== voice.id), manual: draft.manual === voice.id ? '' : draft.manual })}>移除</Button>
              </div>] };
          })} />
        </div>
      </Panel>
      <Panel title="路由演示" actions={<Button tone="quiet" data-testid="simulate-routing" onClick={() => {
        const chosen = pickVoice(draft, run);
        setRouteResult(chosen ? `第 ${run + 1} 次模拟 · ${chosen.voice.name} / ${chosen.account.name}` : '暂无可用候选，合成请求等待恢复。');
        setRun(run + 1);
      }}>模拟下一次合成</Button>}>
        <p className="muted">策略 · {policies[draft.policy]}　可用候选 · {eligible.length}</p>
        <div role="status" data-testid="route-result">{routeResult}</div>
      </Panel>
    </div>
    {preview && <ImpactModal title="音色组变更影响" onClose={() => setPreview(false)} onConfirm={save}>
      <p>路由策略 · {previous ? `${policies[previous.policy]} → ` : ''}{policies[draft.policy]}</p>
      <p>读者列表 · {draft.visible && draft.enabled ? '可见' : '隐藏'}　可用候选 · {candidateNames(eligible)}</p>
      <BindingImpact targets={[id]} />
    </ImpactModal>}
    {demo && <DemoModal label={demo.name} result={voiceBlock(demo) || `模拟合成完成 · ${accountName(demo.account)} / ${demo.name}`} onClose={() => setDemo(undefined)} />}
  </Page>;
}

const usageTabs = [{ id: 'ledger', label: '本站合成' }, { id: 'quota', label: '供应商账期' }, { id: 'settlement', label: '待对账' }];
const emptyFilters = { account: '', group: '', book: '', status: '', source: '', from: '', to: '' };
const playback = [
  { book: '《灯港来信》', plays: 182, shared: 164, minutes: 428 },
  { book: '《纸舟过桥》', plays: 74, shared: 52, minutes: 113 },
];

function QuotaPanels() {
  return <div className="stack">{state.accounts.filter((account) => account.service === 'tts').map((account) => <Panel key={account.id} title={account.name} actions={<Badge tone="neutral">{billingLabels[account.billing]}</Badge>}>
    <div className="stack">
      {account.id === 'tts-lan' && account.billing === 'plan' && <>
        <div className="inset"><div className="row between"><strong>每周窗口</strong><span>72% 已用</span></div><progress aria-label="每周窗口" value={72} max={100} style={{ width: '100%' }} /><small>12 月 7 日 08:00 重置</small></div>
        <div className="inset"><div className="row between"><strong>每月窗口</strong><span>48% 已用</span></div><progress aria-label="每月窗口" value={48} max={100} style={{ width: '100%' }} /><small>1 月 1 日 00:00 重置</small></div>
      </>}
      {account.id === 'tts-bay' && account.billing === 'metered' && <div className="inset">上游余额 US$ 0.00 · 本期费用估算 US$ 1.16 · 按秒计量</div>}
      {account.billing === 'local' && <p className="muted">显示本地请求用量和并发状态。</p>}
      <div className="row between"><span>账号状态</span>{enabledBadge(account.enabled)}</div>
      <div className="row between"><span>本地账本记录</span><strong>{state.entries.filter((entry) => entry.account === account.id).length} 笔</strong></div>
      <div className="muted">{accountSeed.some((item) => item.id === account.id) ? '快照读取 · 2026-12-04 15:22（示例）' : '暂无供应商快照'}</div>
    </div>
  </Panel>)}</div>;
}

function Usage({ go }: { go: Go }) {
  const [tab, setTab] = useState('ledger');
  const [month, setMonth] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [draft, setDraft] = useState(emptyFilters);
  const [advanced, setAdvanced] = useState(false);
  const [settling, setSettling] = useState<Entry>();
  const [outcome, setOutcome] = useState<'settled' | 'free'>('settled');
  const [message, setMessage] = useState('');
  const rows = state.entries.filter((entry) =>
    (!filters.account || entry.account === filters.account) && (!filters.group || entry.group === filters.group) &&
    (!filters.book || entry.book === filters.book) && (!filters.status || entry.state === filters.status) &&
    (!filters.source || entry.source === filters.source) && (!filters.from || entry.date >= filters.from) && (!filters.to || entry.date <= filters.to) &&
    (!month || entry.date.startsWith(month)) && (tab !== 'settlement' || entry.state === 'pending'));
  const activeFilters = Object.values(filters).filter(Boolean).length;
  const books = [...new Set(state.entries.map((entry) => entry.book))];
  return <Page title="TTS 用量" subtitle="核对供应商额度、实际合成账目及站内播放记录。" actions={<Button tone="quiet" onClick={() => go('tts-providers')}>TTS 供应商</Button>}>
    <div className="stack">
      <Tabs items={usageTabs} active={tab} onChange={(next) => { setTab(next); setFilters(emptyFilters); setMonth(''); }} label="TTS 用量视图" />
      {tab === 'quota' && <QuotaPanels />}
      {tab !== 'quota' && <Panel title={tab === 'settlement' ? '待对账请求' : '合成请求明细'} actions={<div className="row">
        {activeFilters > 0 && <Button tone="quiet" onClick={() => { setFilters(emptyFilters); setDraft(emptyFilters); }}>清除筛选</Button>}
        <Button tone="quiet" onClick={() => { setDraft(filters); setAdvanced(true); }}>高级筛选{activeFilters ? ` (${activeFilters})` : ''}</Button>
      </div>}>
        <div className="stack">
          <div className="toolbar">
            <Choice label="书籍" value={filters.book} onChange={(book) => setFilters({ ...filters, book })} options={[["", "全部书籍"], ...books.map((book): [string, string] => [book, book])]} />
            <Choice label="供应商账号" value={filters.account} onChange={(account) => setFilters({ ...filters, account })} options={[["", "全部账号"], ...state.accounts.filter((account) => account.service === 'tts').map((account): [string, string] => [account.id, account.name])]} />
            <TextField label="账期（UTC 月）" type="month" value={month} onChange={setMonth} />
          </div>
          <div className="summary" data-testid="usage-summary">{rows.length} 笔请求 · {rows.filter((entry) => entry.state === 'pending').length} 笔待对账</div>
          <DataTable label="合成请求明细" headers={['请求 / 日期', '实际供应商 / 音色', '书籍 / 音色组', '来源', '计量', '账目状态', '操作']} rows={rows.map((entry) => ({
            id: `usage-${entry.id}`, cells: [<>{entry.id}<br /><small>{entry.date}</small></>, <>{accountName(entry.account)}<br /><small>{voiceName(entry.voice)}</small></>, <>{entry.book}<br /><small>{groupName(entry.group)}</small></>, entry.source, `${entry.quantity} ${entry.unit}`,
              <Badge tone={entry.state === 'pending' ? 'amber' : entry.state === 'settled' ? 'green' : 'neutral'}>{entryLabels[entry.state]}</Badge>,
              entry.state === 'pending' ? <Button tone="quiet" aria-label={`结清 ${entry.id}`} onClick={() => { setOutcome('settled'); setSettling(entry); }}>结清</Button> : '—'],
          }))} />
          <div role="status">{message}</div>
        </div>
      </Panel>}
      {tab === 'ledger' && <Panel><details className="disclosure" style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }}>
        <summary>查看播放统计</summary>
        <DataTable label="站内播放统计" headers={['书籍', '播放次数', '共享缓存命中', '播放分钟']} rows={playback.map((item, index) => ({ id: `playback-${index}`, cells: [item.book, item.plays, item.shared, item.minutes] }))} />
        <p className="muted">共享缓存命中计入播放统计。</p>
      </details></Panel>}
    </div>
    {advanced && <Modal open title="高级筛选" onClose={() => setAdvanced(false)} actions={<>
      <Button tone="quiet" onClick={() => setDraft(emptyFilters)}>重置筛选条件</Button>
      <Button tone="primary" disabled={Boolean(draft.from && draft.to && draft.from > draft.to)} onClick={() => { setFilters(draft); setAdvanced(false); }}>应用筛选</Button>
    </>}><div className="form-grid" data-testid="usage-filters">
      <Choice label="供应商账号" value={draft.account} onChange={(account) => setDraft({ ...draft, account })} options={[["", "全部账号"], ...state.accounts.filter((account) => account.service === 'tts').map((account): [string, string] => [account.id, account.name])]} />
      <Choice label="音色组" value={draft.group} onChange={(group) => setDraft({ ...draft, group })} options={[["", "全部音色组"], ...state.groups.map((group): [string, string] => [group.id, group.name])]} />
      <Choice label="书籍" value={draft.book} onChange={(book) => setDraft({ ...draft, book })} options={[["", "全部书籍"], ...books.map((book): [string, string] => [book, book])]} />
      <Choice label="账目状态" value={draft.status} onChange={(status) => setDraft({ ...draft, status })} options={[["", "全部状态"], ...Object.entries(entryLabels)]} />
      <Choice label="请求来源" value={draft.source} onChange={(source) => setDraft({ ...draft, source })} options={[["", "全部来源"], ["实时朗读", "实时朗读"], ["预生成", "预生成"]]} />
      <TextField label="开始日期" type="date" value={draft.from} onChange={(from) => setDraft({ ...draft, from })} />
      <TextField label="结束日期" type="date" value={draft.to} onChange={(to) => setDraft({ ...draft, to })} />
      {draft.from && draft.to && draft.from > draft.to && <p role="alert">结束日期须等于或晚于开始日期。</p>}
    </div></Modal>}
    {settling && <Modal open title={`结清请求 ${settling.id}`} description={`${accountName(settling.account)} · 原始计量 ${settling.quantity} ${settling.unit}`} onClose={() => setSettling(undefined)} actions={<>
      <Button tone="quiet" onClick={() => setSettling(undefined)}>取消</Button>
      <Button tone="primary" data-testid="confirm-settlement" onClick={() => {
        update({ entries: state.entries.map((entry) => entry.id === settling.id && entry.state === 'pending' ? { ...entry, state: outcome } : entry) });
        setMessage(`${settling.id} · ${entryLabels[outcome]}。`); setSettling(undefined);
      }}>确认结清</Button>
    </>}><Choice label="核对结果" value={outcome} onChange={setOutcome} options={[["settled", "供应商已确认扣费"], ["free", "供应商确认未扣费"]]} /></Modal>}
  </Page>;
}

const aiUsageRows = [
  { account: 'ai-lan', model: 'Langu Dialogue', month: '2026-12', requests: 46, input: 150820, output: 32740 },
  { account: 'ai-lan', model: 'Langu Lite', month: '2026-12', requests: 8, input: 8360, output: 2250 },
  { account: 'ai-bridge', model: 'Baiqiao Story', month: '2026-12', requests: 17, input: 50410, output: 13280 },
  { account: 'ai-bay', model: 'Qingwan Text', month: '2026-12', requests: 5, input: 12900, output: 3450 },
  { account: 'ai-lan', model: 'Langu Dialogue', month: '2026-11', requests: 53, input: 175000, output: 38600 },
];
const aiUsageTabs = [{ id: 'requests', label: '本站调用' }, { id: 'quota', label: '供应商账期' }];
const formatAiCount = new Intl.NumberFormat('zh-CN');

function AiUsage({ go }: { go: Go }) {
  const [tab, setTab] = useState('requests');
  const [accountId, setAccountId] = useState(state.aiUsageAccount);
  const [month, setMonth] = useState('2026-12');
  const accounts = state.accounts.filter(({ service }) => service === 'ai');
  const quotaAccounts = accounts.filter(({ id }) => !accountId || id === accountId);
  const rows = aiUsageRows.filter((row) => (!accountId || row.account === accountId) && (!month || row.month === month));
  const totals = rows.reduce(({ requests, input, output }, row) => ({
    requests: requests + row.requests, input: input + row.input, output: output + row.output,
  }), { requests: 0, input: 0, output: 0 });
  return <Page title="AI 用量" subtitle="查看本站的模型调用，以及供应商提供的共享额度和费用。"
    actions={<Button onClick={() => go('ai-providers')}>AI 供应商</Button>}>
    <Tabs items={aiUsageTabs} active={tab} onChange={setTab} label="AI 用量视图" />
    <Panel title={tab === 'requests' ? '模型调用记录' : '账号与额度'}>
      <div className="toolbar">
        <Choice label="AI 供应商账号" value={accountId} onChange={setAccountId}
          options={[["", "全部账号"], ...accounts.map((account): [string, string] => [account.id, account.name])]} />
        {tab === 'requests' && <TextField label="账期（UTC 月）" type="month" value={month} onChange={setMonth} />}
      </div>
      {tab === 'requests' ? <div className="stack">
        <div className="summary" data-testid="ai-usage-totals"><strong>{formatAiCount.format(totals.requests)} 次调用</strong>
          <span>{formatAiCount.format(totals.input)} 输入 Token · {formatAiCount.format(totals.output)} 输出 Token</span></div>
        <DataTable label="AI 模型调用汇总" headers={['账号 / 模型', '月份（UTC）', '调用次数', '输入 Token', '输出 Token']} rows={rows.map((row) => ({
          id: `ai-usage-${row.account}-${row.model}-${row.month}`,
          cells: [<><strong>{row.model}</strong><small>{accountName(row.account)}</small></>, row.month,
            formatAiCount.format(row.requests), formatAiCount.format(row.input), formatAiCount.format(row.output)],
        }))} />
        <p className="muted">本站记录按实际使用的账号和模型汇总，包含人物分析、配音建议和连接测试。</p>
      </div> : <div className="stack">
        {quotaAccounts.map((account) => <section key={account.id} className="inset stack" aria-label={`${account.name}账期`}>
          <div className="between"><strong>{account.name}</strong><Badge tone={account.billing === 'local' ? 'neutral' : 'green'}>{billingLabels[account.billing]}</Badge></div>
          {account.id === 'ai-lan' ? <>
            <div className="form-grid">{[
              { name: '5 小时窗口', remaining: 72, reset: '今天 18:20' },
              { name: '7 天窗口', remaining: 38, reset: '12 月 14 日 00:00' },
            ].map((window) => <div key={window.name} className="stack">
              <div className="between"><strong>{window.name}</strong><span>剩余 {window.remaining}%</span></div>
              <progress aria-label={window.name} value={window.remaining} max={100} style={{ width: '100%', accentColor: 'var(--green)' }} />
              <small>{window.reset} 重置</small>
            </div>)}</div>
            <p className="muted">网关共享额度 · 最近读取 15:22</p>
          </> : account.id === 'ai-bay' ? <>
            <div className="row"><strong>余额 US$ 12.80</strong><span>本月已定价费用估算 US$ 1.38</span></div>
            <p className="muted">供应商用量接口 · 最近读取 15:20</p>
          </> : <p className="muted">{account.billing === 'local' ? '本地账号可查看本站调用，无供应商账期读数。' : '暂无供应商账期读数。'}</p>}
        </section>)}
        {!quotaAccounts.length && <p className="muted">暂无该账号的账期读数。</p>}
        <p className="muted">网关共享读数可能包含其他应用的请求。</p>
      </div>}
    </Panel>
  </Page>;
}

export function Providers({ page, go }: { page: string; go: Go }) {
  const data = useSyncExternalStore(subscribe, snapshot, snapshot);
  const { aiId, ttsId, groupId } = data;
  const openAi = (id: string) => { update({ aiId: id }); go('ai-provider'); };
  const openTts = (id: string) => { update({ ttsId: id }); go('tts-provider'); };
  const openGroup = (id: string) => { update({ groupId: id }); go('voice-group'); };
  switch (page) {
    case 'ai-providers': return <AccountList key={page} service="ai" open={openAi} go={go} />;
    case 'ai-provider': return <AccountDetail key={aiId} service="ai" account={data.accounts.find((account) => account.id === aiId)} go={go} />;
    case 'analysis-settings': return <AnalysisSettings go={go} />;
    case 'ai-usage': return <AiUsage go={go} />;
    case 'tts-providers': return <AccountList key={page} service="tts" open={openTts} go={go} />;
    case 'tts-provider': return <AccountDetail key={ttsId} service="tts" account={data.accounts.find((account) => account.id === ttsId)} go={go} />;
    case 'voices': return <VoiceIndex open={openGroup} openAccount={openTts} go={go} />;
    case 'voice-group': return <GroupDetail key={groupId} id={groupId} go={go} />;
    case 'usage': return <Usage go={go} />;
    default: return null;
  }
}
