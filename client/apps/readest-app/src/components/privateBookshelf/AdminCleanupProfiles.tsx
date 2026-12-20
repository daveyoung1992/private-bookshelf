import { Button, Input, Select, Textarea } from '@headlessui/react';
import { ChevronRight, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type CleanupProfile, type CleanupProfileInput, type PrivateBookshelfApi, type TxtCleanupRule } from '@/services/privateBookshelf';
import { AdminEmpty } from './AdminUi';
import { SettingsPage, SettingsRow, SettingsCheck, SettingsOptions } from './AdminSettingsSection';
import { CleanupTrial } from './AdminCleanupTrial';

const format = 'private-bookshelf.cleanup-profile';
const version = 1;
const maxFileBytes = 256 * 1024;
const maxJsonBytes = 64 * 1024;
const maxName = 100;
const maxDescription = 1000;
const maxRules = 20;

const loneSurrogate = /[\ud800-\udfff]/u;
// eslint-disable-next-line no-control-regex
const unsupportedName = /[\x00-\x1f\x7f]/u;
// eslint-disable-next-line no-control-regex
const unsupportedReplacement = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u;

type ProfileDocument = Pick<CleanupProfileInput, 'name' | 'description' | 'rules'>;
type RulePage = { kind: 'new'; groupId?: string } | { kind: 'edit'; profile: CleanupProfile; index: number };
type Page = { kind: 'list' } | RulePage | { kind: 'trial' } | { kind: 'import' } | { kind: 'group'; profile: CleanupProfile };

class ProfileValidationError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !loneSurrogate.test(value);
}

function readRule(value: unknown, index: number): TxtCleanupRule {
  const label = `规则 ${index + 1}`;
  if (!isRecord(value) || Object.keys(value).length !== 9) {
    throw new ProfileValidationError(`${label}的字段不符合规则组格式。`);
  }
  const { name, find, replacement, target, chapter_ordinal, enabled, regex, multiline, crossline } = value;
  if (chapter_ordinal !== null) {
    throw new ProfileValidationError(`${label}必须作用于全书。指定章节请在本书的清理预览中设置。`);
  }
  if (!isText(name, 80) || !name.trim() || !isText(find, 300) || !find.length ||
    !isText(replacement, 1000) || unsupportedReplacement.test(replacement) ||
    (target !== 'text' && target !== 'title') || typeof enabled !== 'boolean' ||
    typeof regex !== 'boolean' || typeof multiline !== 'boolean' || typeof crossline !== 'boolean') {
    throw new ProfileValidationError(`${label}的名称、查找、替换或选项无效，请检查。`);
  }
  if (regex) {
    try {
      new RegExp(find, `gu${multiline ? 'm' : ''}${crossline ? 's' : ''}`);
    } catch {
      throw new ProfileValidationError(`${label}的正则表达式无效。`);
    }
  }
  return { name, find, replacement, target, chapter_ordinal, enabled, regex, multiline, crossline };
}

function readFields(value: Record<string, unknown>): ProfileDocument {
  const { name, description, rules } = value;
  if (!isText(name, maxName) || !name.trim() || unsupportedName.test(name)) {
    throw new ProfileValidationError(`请填写有效的规则组名称，最多 ${maxName} 个字符。`);
  }
  if (!isText(description, maxDescription) || description.includes('\0')) {
    throw new ProfileValidationError(`规则组说明须为有效文本，最多 ${maxDescription} 个字符。`);
  }
  if (!Array.isArray(rules) || !rules.length || rules.length > maxRules) {
    throw new ProfileValidationError(`规则组须包含 1 至 ${maxRules} 条规则。`);
  }
  const parsedRules = rules.map(readRule);
  if (jsonBytes(parsedRules) > maxJsonBytes) {
    throw new ProfileValidationError('规则总大小超过 64 KiB，请缩短规则或减少条数。');
  }
  return { name: name.trim(), description, rules: parsedRules };
}

function jsonBytes(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function checkedRequest<T extends CleanupProfileInput>(input: T): T {
  if (jsonBytes(input) > maxJsonBytes) {
    throw new ProfileValidationError('保存请求超过 64 KiB，请缩短规则或说明后重试。');
  }
  return input;
}

function parseImport(text: string): { document: ProfileDocument; isRuleArray: boolean } {
  if (new TextEncoder().encode(text).byteLength > maxFileBytes) throw new ProfileValidationError('规则组文件不超过 256 KiB。');
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new ProfileValidationError('请输入有效的 JSON。'); }
  if (Array.isArray(value)) {
    if (!value.length || value.length > maxRules) throw new ProfileValidationError('请导入 1 至 20 条规则。');
    const rules = value.map((rule, index) => {
      if (!isRecord(rule) || Object.keys(rule).some((key) => !Object.hasOwn(emptyRule, key)) ||
        (rule['regex'] !== undefined && rule['regex'] !== false) || (rule['multiline'] !== undefined && rule['multiline'] !== false) ||
        (rule['crossline'] !== undefined && rule['crossline'] !== false) || rule['chapter_ordinal'] != null) {
        throw new ProfileValidationError(`规则 ${index + 1} 须为全书文字替换规则。高级匹配请使用版本化规则组 JSON。`);
      }
      return readRule({ ...rule, regex: false, multiline: false, crossline: false, chapter_ordinal: null }, index);
    });
    return { document: readFields({ name: rules[0]!.name, description: '', rules }), isRuleArray: true };
  }
  if (!isRecord(value) || value['format'] !== format || value['version'] !== version || Object.keys(value).length !== 5) {
    throw new ProfileValidationError('规则组文件的格式、版本或字段不受支持。');
  }
  return { document: readFields(value), isRuleArray: false };
}

async function readProfileFile(file: File): Promise<string> {
  if (!/\.json$/i.test(file.name)) throw new ProfileValidationError('请选择扩展名为 .json 的规则组文件。');
  if (!file.size || file.size > maxFileBytes) throw new ProfileValidationError('规则组文件须为非空文件，且不超过 256 KiB。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new ProfileValidationError('无法读取规则组文件，请选择有效的 UTF-8 JSON 文件。'); }
}

function downloadProfile({ name, description, rules }: CleanupProfile) {
  const json = JSON.stringify({ format, version, ...readFields({ name, description, rules }) }, null, 2);
  const url = URL.createObjectURL(new Blob([json, '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'cleanup-profile.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function requestError(failure: unknown, fallback: string) {
  if (failure instanceof ProfileValidationError) return failure.message;
  if (failure instanceof ApiError) {
    if (failure.status === 401 || failure.status === 403) return '请使用管理员账号重新登录。';
    if (failure.status === 404) return '规则组已不存在，请刷新列表。';
    if (failure.status === 409 || failure.status === 412) return '规则组已被更新，请刷新列表核对最新版本，再重新编辑。';
    if (failure.status === 400 || failure.status === 422) return '规则组未通过服务端校验，请检查名称、说明和规则。';
    if (failure.status === 413) return '保存请求超过 64 KiB，请缩短规则或说明后重试。';
  }
  return fallback;
}

const emptyRule: TxtCleanupRule = {
  name: '', find: '', replacement: '', target: 'text', enabled: true,
  chapter_ordinal: null, regex: false, multiline: false, crossline: false,
};

function ruleSummary(rule: TxtCleanupRule) {
  return `${rule.target === 'text' ? '正文' : '章标题'} · ${rule.find} → ${rule.replacement || '删除'}`;
}

function ProfilePicker({ profiles, value, onChange, allowNew = false, disabled = false }: {
  profiles: CleanupProfile[]; value: string; onChange: (value: string) => void; allowNew?: boolean; disabled?: boolean;
}) {
  return <label className='set-field'>规则组<Select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
    {allowNew && <option value=''>新建规则组</option>}
    {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}（{profile.rules.length} 条）</option>)}
  </Select></label>;
}

function RuleEditor({ page, profiles, blocked, save, manage }: {
  page: RulePage; profiles: CleanupProfile[]; blocked: boolean;
  save: (profile: CleanupProfile | undefined, rule: TxtCleanupRule) => void;
  manage: (profile: CleanupProfile, index: number, action: 'up' | 'down' | 'delete') => void;
}) {
  const initial = page.kind === 'edit' ? page.profile.rules[page.index]! : emptyRule;
  const [rule, setRule] = useState(initial);
  const initialGroup = page.kind === 'edit' ? page.profile.id : page.groupId ?? '';
  const [group, setGroup] = useState(initialGroup);
  const [confirm, setConfirm] = useState(false);
  const profile = page.kind === 'edit' ? page.profile : profiles.find((item) => item.id === group);
  const dirty = JSON.stringify(rule) !== JSON.stringify(initial) || group !== initialGroup;
  const full = page.kind === 'new' && !!profile && profile.rules.length >= maxRules;
  const valid = !!rule.name.trim() && !!rule.find && !full;
  const edit = (patch: Partial<TxtCleanupRule>) => { setRule((old) => ({ ...old, ...patch })); setConfirm(false); };
  const reset = () => { setRule(initial); setGroup(initialGroup); setConfirm(false); };
  return <form className='set-panel' data-testid='cleanup-profile-form' onSubmit={(event) => {
    event.preventDefault();
    if (valid && !blocked) save(profile, rule);
  }}>
    <fieldset className='set-panel-fields' disabled={blocked}>
      <label className='set-field'>名称<Input maxLength={80} value={rule.name} onChange={(e) => edit({ name: e.target.value })} /></label>
      <label className='set-field'>作用位置<Select value={rule.target} onChange={(e) => edit({ target: e.target.value === 'title' ? 'title' : 'text' })}>
        <option value='text'>正文</option><option value='title'>章标题</option></Select></label>
      <label className='set-field'>查找文字<Textarea className='set-rule-text' rows={rule.crossline || rule.find.includes('\n') ? 2 : 1} maxLength={300} value={rule.find} onChange={(e) => edit({ find: e.target.value })} /></label>
      <label className='set-field'>替换为<Textarea className='set-rule-text' rows={rule.crossline || rule.replacement.includes('\n') ? 2 : 1} maxLength={1000} placeholder='留空即删除' value={rule.replacement} onChange={(e) => edit({ replacement: e.target.value })} /></label>
      <SettingsCheck checked={rule.enabled} disabled={blocked} onChange={(enabled) => edit({ enabled })}>启用规则</SettingsCheck>
      {full && <small>当前规则组已达 20 条，请在更多规则设置中选择其他规则组。</small>}
      <Button type='submit' className='set-primary' disabled={blocked || !valid}>保存</Button>
      {dirty && <Button type='button' className='set-text' onClick={reset}>放弃草稿</Button>}
      <SettingsOptions title={page.kind === 'edit' ? '规则管理' : '更多规则设置'} defaultOpen={full || rule.regex || rule.crossline || rule.multiline}>
        {page.kind === 'new' && !!profiles.length && <ProfilePicker profiles={profiles} value={group} onChange={setGroup} allowNew disabled={blocked} />}
        <SettingsCheck checked={rule.regex} disabled={blocked} onChange={(regex) => edit({ regex, multiline: false })}>正则表达式</SettingsCheck>
        <SettingsCheck checked={rule.multiline} disabled={!rule.regex || blocked} onChange={(multiline) => edit({ multiline })}>按行匹配</SettingsCheck>
        <SettingsCheck checked={rule.crossline} disabled={blocked} onChange={(crossline) => edit({ crossline })}>跨行匹配</SettingsCheck>
        {page.kind === 'new' && <Button type='button' className='set-text' onClick={() => edit({ ...emptyRule, name: '合并多余空行', find: '\\n{3,}', replacement: '\n\n', regex: true, crossline: true })}>追加空行清理示例</Button>}
        {page.kind === 'edit' && <>
          {dirty && <small>请先保存或放弃草稿，再调整顺序或删除。</small>}
          <Button type='button' className='set-text neutral' disabled={blocked || dirty || page.index === 0} onClick={() => manage(page.profile, page.index, 'up')}>上移一位</Button>
          <Button type='button' className='set-text neutral' disabled={blocked || dirty || page.index === page.profile.rules.length - 1} onClick={() => manage(page.profile, page.index, 'down')}>下移一位</Button>
          <Button type='button' className='set-text danger' disabled={blocked || dirty} onClick={() => setConfirm(true)}>删除规则</Button>
          {confirm && !dirty && <><p>删除「{rule.name}」？{page.profile.rules.length === 1 && '此规则组也将删除。'}</p>
            <Button type='button' className='set-primary red' disabled={blocked} onClick={() => manage(page.profile, page.index, 'delete')}>确认删除规则</Button>
            <Button type='button' className='set-text neutral' onClick={() => setConfirm(false)}>取消</Button></>}
        </>}
      </SettingsOptions>
    </fieldset>
  </form>;
}

function ImportRules({ profiles, initialProfileId, blocked, save }: {
  profiles: CleanupProfile[]; initialProfileId?: string; blocked: boolean;
  save: (document: ProfileDocument, profile?: CleanupProfile) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const readSequence = useRef(0);
  useEffect(() => () => { readSequence.current++; }, []);
  let parsed: ProfileDocument | undefined;
  let document: ProfileDocument | undefined;
  let profile: CleanupProfile | undefined;
  let validation = '需为文字替换规则 JSON 或规则组文件，合计最多 20 条。';
  if (text.trim()) {
    try {
      const imported = parseImport(text);
      parsed = imported.document;
      const destination = group ?? (imported.isRuleArray ? initialProfileId : undefined);
      profile = profiles.find((item) => item.id === destination);
      document = profile ? parsed : readFields({ name: name ?? parsed.name, description: description ?? parsed.description, rules: parsed.rules });
      if (profile) {
        if (profile.rules.length + document.rules.length > maxRules) throw new ProfileValidationError('追加后规则组超过 20 条。');
        checkedRequest({ ...readFields({ ...profile, rules: [...profile.rules, ...document.rules] }), enabled: profile.enabled, revision: profile.revision });
      } else checkedRequest({ ...document, enabled: false });
      validation = `校验通过 · 将追加 ${document.rules.length} 条`;
    } catch (failure) {
      document = undefined;
      validation = requestError(failure, '无法校验 JSON。');
    }
  }
  function editText(value: string) {
    readSequence.current++;
    setText(value); setName(null); setDescription(null); setReading(false); setReadError('');
  }
  return <section className='set-panel'>
    <label className='set-field'>选择 JSON 文件<Input type='file' accept='.json,application/json' data-testid='cleanup-profile-import' disabled={blocked}
      onChange={async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        const sequence = ++readSequence.current;
        setReading(true); setReadError('');
        try {
          const value = await readProfileFile(file);
          if (sequence === readSequence.current) editText(value);
        } catch (failure) {
          if (sequence !== readSequence.current) return;
          setReadError(requestError(failure, '读取文件失败。')); setReading(false);
        }
      }} /></label>
    <label className='set-field'>或粘贴规则 JSON<Textarea rows={9} disabled={blocked} value={text} onChange={(e) => editText(e.target.value)} /></label>
    {reading && <small role='status'>正在读取文件…</small>}
    {readError && <p role='alert' className='set-feedback error'>{readError}</p>}
    <small role='status'>{validation}</small>
    {document && <div className='set-preview' aria-label='导入预览'>{document.rules.map((rule, index) => <p key={index}>{rule.name} · {rule.find} → {rule.replacement || '删除'}</p>)}</div>}
    <Button className='set-primary' disabled={blocked || reading || !!readError || !document} onClick={async () => {
      if (document && await save(document, profile)) { editText(''); setGroup(null); }
    }}>确认导入</Button>
    {parsed && <SettingsOptions title={`导入到规则组 · ${profile?.name ?? '新建'}`}>
      {!!profiles.length && <ProfilePicker profiles={profiles} value={profile?.id ?? ''} onChange={setGroup} allowNew disabled={blocked} />}
      {profile ? <small>将保留 JSON 中的规则启用状态，按导入顺序追加。</small> : <>
        <label className='set-field'>规则组名称<Input value={name ?? parsed.name} maxLength={maxName} disabled={blocked} onChange={(e) => setName(e.target.value)} /></label>
        <label className='set-field'>规则组说明<Textarea rows={2} value={description ?? parsed.description} maxLength={maxDescription} disabled={blocked} onChange={(e) => setDescription(e.target.value)} /></label>
        <small>导入的新规则组默认停用。</small>
      </>}
    </SettingsOptions>}
    {readError && <Button className='set-text' onClick={() => setReadError('')}>继续使用已录入 JSON</Button>}
    {(text || reading) && <Button className='set-text' disabled={blocked} onClick={() => { editText(''); setGroup(null); }}>放弃草稿</Button>}
  </section>;
}

function GroupEditor({ profile, blocked, save, remove }: {
  profile: CleanupProfile; blocked: boolean; save: (input: CleanupProfileInput) => void; remove: () => void;
}) {
  const [name, setName] = useState(profile.name);
  const [description, setDescription] = useState(profile.description);
  const [enabled, setEnabled] = useState(profile.enabled);
  const [confirm, setConfirm] = useState(false);
  const dirty = name !== profile.name || description !== profile.description || enabled !== profile.enabled;
  return <form className='set-panel' onSubmit={(event) => { event.preventDefault(); if (!blocked && name.trim()) save({ name, description, enabled, rules: profile.rules }); }}>
    <label className='set-field'>规则组名称<Input value={name} disabled={blocked} maxLength={maxName} onChange={(e) => { setName(e.target.value); setConfirm(false); }} /></label>
    <label className='set-field'>规则组说明<Textarea value={description} disabled={blocked} maxLength={maxDescription} rows={2} onChange={(e) => { setDescription(e.target.value); setConfirm(false); }} /></label>
    <SettingsCheck checked={enabled} disabled={blocked} onChange={(value) => { setEnabled(value); setConfirm(false); }}>启用规则组</SettingsCheck>
    <Button type='submit' className='set-primary' disabled={blocked || !name.trim()}>保存规则组</Button>
    {dirty && <Button type='button' className='set-text' disabled={blocked} onClick={() => { setName(profile.name); setDescription(profile.description); setEnabled(profile.enabled); }}>放弃草稿</Button>}
    <SettingsOptions title='规则组管理'>
      <Button type='button' className='set-text danger' disabled={blocked || dirty} onClick={() => setConfirm(true)}>删除规则组</Button>
      {confirm && !dirty && <><p>确认删除「{profile.name}」及其中的 {profile.rules.length} 条规则？</p>
        <Button type='button' className='set-primary red' disabled={blocked} onClick={remove}>确认删除规则组</Button>
        <Button type='button' className='set-text neutral' onClick={() => setConfirm(false)}>取消</Button></>}
    </SettingsOptions>
  </form>;
}

export function AdminCleanupProfiles({ api }: { api: PrivateBookshelfApi }) {
  const [profiles, setProfiles] = useState<CleanupProfile[]>([]);
  const [page, setPage] = useState<Page>({ kind: 'list' });
  const [selectedGroup, setSelectedGroup] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.adminCleanupProfiles(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setProfiles(result); setLoadFailed(false);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      setLoadFailed(true);
      setError(requestError(failure, '暂时无法读取清理规则组，请刷新列表。'));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api, refreshCount]);

  function refresh() {
    setError(''); setNotice(''); setLoading(true); setRefreshCount((count) => count + 1);
  }

  async function run(work: () => Promise<void>, fallback: string, success: string) {
    if (pending.current || loading || loadFailed) return false;
    pending.current = true;
    setBusy(true); setError(''); setNotice('');
    try { await work(); setNotice(success); return true; }
    catch (failure) { setError(requestError(failure, fallback)); return false; }
    finally { pending.current = false; setBusy(false); }
  }

  function store(saved: CleanupProfile) {
    setProfiles((current) => current.some(({ id }) => id === saved.id)
      ? current.map((profile) => profile.id === saved.id ? saved : profile) : [...current, saved]);
  }

  function open(next: Page) {
    setError(''); setNotice(''); setPage(next);
  }

  async function saveProfile(profile: CleanupProfile | undefined, input: CleanupProfileInput) {
    const checked = { ...readFields(input), enabled: input.enabled };
    const saved = profile ? await api.adminUpdateCleanupProfile(profile.id, checkedRequest({ ...checked, revision: profile.revision }))
      : await api.adminCreateCleanupProfile(checkedRequest(checked));
    store(saved);
    setSelectedGroup(saved.id);
    return saved;
  }

  async function removeProfile(profile: CleanupProfile) {
    await api.adminRemoveCleanupProfile(profile.id, profile.revision);
    setProfiles((current) => current.filter(({ id }) => id !== profile.id));
  }

  const blocked = busy || loading || loadFailed;
  const selected = profiles.find((profile) => profile.id === selectedGroup) ?? profiles[0];
  const title = { list: '清理规则', new: '添加清理规则', edit: '编辑清理规则', trial: '规则试算', import: '导入规则', group: '规则组管理' }[page.kind];
  return <div data-testid='admin-cleanup-profiles'><SettingsPage title={title} back={page.kind !== 'list' && <Button className='set-text' disabled={busy} onClick={() => open({ kind: 'list' })}>返回清理规则</Button>}>
    {loading && <p role='status'>正在读取清理规则组…</p>}
    {error && <p role='alert' className='set-feedback error'>{error}</p>}
    {notice && <small role='status' className='set-feedback'>{notice}</small>}
    {(page.kind === 'new' || page.kind === 'edit') && <RuleEditor key={page.kind === 'new' ? 'new' : `${page.profile.id}:${page.profile.revision}:${page.index}`} page={page} profiles={profiles} blocked={blocked}
      save={(profile, rule) => void run(async () => {
        const rules = profile ? [...profile.rules] : [];
        const index = page.kind === 'edit' ? page.index : rules.length;
        rules[index] = readRule(rule, index);
        const name = !profile || (page.kind === 'edit' && profile.rules.length === 1 && profile.name === profile.rules[0]!.name) ? rule.name : profile.name;
        const saved = await saveProfile(profile, { name, description: profile?.description ?? '', enabled: profile?.enabled ?? rule.enabled, rules });
        setPage({ kind: 'edit', profile: saved, index });
      }, '暂时无法保存规则，请重试。', '保存规则成功。')}
      manage={(profile, index, action) => void run(async () => {
        const rules = [...profile.rules];
        if (action === 'delete') rules.splice(index, 1);
        else {
          const position = index + (action === 'up' ? -1 : 1);
          [rules[index], rules[position]] = [rules[position]!, rules[index]!];
        }
        if (rules.length) await saveProfile(profile, { ...profile, rules });
        else await removeProfile(profile);
        setPage({ kind: 'list' });
      }, '暂时无法更新规则，请重试。', action === 'delete' ? '删除规则成功。' : '调整规则顺序成功。')} />}
    {page.kind === 'trial' && <CleanupTrial profiles={profiles} initialProfileId={selected?.id} />}
    {page.kind === 'import' && <ImportRules profiles={profiles} initialProfileId={selected?.id} blocked={blocked} save={(document, profile) => run(async () => {
      if (profile) await saveProfile(profile, { ...profile, rules: [...profile.rules, ...document.rules] });
      else await saveProfile(undefined, { ...document, enabled: false });
    }, '暂时无法导入规则，请重试。', profile ? '导入规则成功。' : '规则组已保存为停用。')} />}
    {page.kind === 'group' && <GroupEditor key={`${page.profile.id}:${page.profile.revision}`} profile={page.profile} blocked={blocked}
      save={(input) => void run(async () => setPage({ kind: 'group', profile: await saveProfile(page.profile, input) }), '暂时无法保存规则组，请重试。', '规则组已保存。')}
      remove={() => void run(async () => { await removeProfile(page.profile); setPage({ kind: 'list' }); }, '暂时无法删除规则组，请重试。', '规则组已删除。')} />}
    {page.kind === 'list' && <>
      <section className='set-panel'><div className='set-spread'><h2>按顺序执行</h2><Button className='set-text' disabled={blocked} onClick={() => open({ kind: 'new', groupId: selected?.id })}><Plus size={18} aria-hidden />添加</Button></div>
        {profiles.length > 1 && <ProfilePicker profiles={profiles} value={selected?.id ?? ''} onChange={setSelectedGroup} disabled={blocked} />}
        {selected && !selected.enabled && <div className='set-spread'><small>规则组「{selected.name}」已停用</small>
          <Button className='set-text' disabled={blocked} onClick={() => void run(async () => {
            await saveProfile(selected, { ...selected, enabled: true });
          }, '暂时无法启用规则组，请重试。', '规则组已启用。')}>启用规则组</Button></div>}
        {selected && <div className='set-rule-group' data-profile-id={selected.id}>
          {selected.rules.map((rule, index) => <div className='set-item set-spread' key={index}>
            <Button className='set-edit' disabled={blocked} onClick={() => open({ kind: 'edit', profile: selected, index })}>
              <span>{rule.name}<small>{ruleSummary(rule)}</small></span><ChevronRight size={18} aria-hidden />
            </Button>
            <SettingsCheck checked={rule.enabled} label={`${rule.name} ${rule.enabled ? '启用' : '停用'}`} disabled={blocked}
              onChange={(enabled) => void run(async () => {
                const rules = selected.rules.map((item, position) => position === index ? { ...item, enabled } : item);
                await saveProfile(selected, { ...selected, rules });
              }, '暂时无法更新规则状态，请重试。', rule.enabled ? '停用规则成功。' : '启用规则成功。')}>
              {rule.enabled ? '启用' : '停用'}
            </SettingsCheck>
          </div>)}
        </div>}
        {!profiles.length && !loading && !loadFailed && <AdminEmpty>暂无清理规则。</AdminEmpty>}
      </section>
      <section className='set-panel'>
        <SettingsRow title='规则试算' sub='查看文字清理前后差异' disabled={blocked} onClick={() => open({ kind: 'trial' })} />
        <SettingsRow title='导入规则' sub='JSON 校验与追加' disabled={blocked} onClick={() => open({ kind: 'import' })} />
        <SettingsOptions title='更多规则操作'>
          {selected && <><Button className='set-text neutral' disabled={blocked} onClick={() => {
            try { downloadProfile(selected); setError(''); setNotice('导出规则成功。'); }
            catch { setNotice(''); setError('无法下载规则组 JSON，请重试。'); }
          }}>导出全部规则</Button>
            <Button className='set-text' disabled={blocked} onClick={() => open({ kind: 'group', profile: selected })}>管理规则组</Button>
            <Button className='set-text' disabled={blocked} onClick={() => open({ kind: 'new' })}>新建规则组</Button></>}
          <Button className='set-text' disabled={busy || loading} onClick={refresh}>刷新列表</Button>
          <a className='set-text' href='#upload'>前往导入书籍</a>
        </SettingsOptions>
      </section>
      {loadFailed && <Button className='set-text' disabled={loading} onClick={refresh}>刷新列表</Button>}
    </>}
  </SettingsPage></div>;
}
