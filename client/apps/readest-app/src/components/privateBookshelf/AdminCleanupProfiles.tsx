import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, type CleanupProfile, type CleanupProfileInput, type PrivateBookshelfApi, type TxtCleanupRule } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, ConfirmAction } from './AdminUi';
import { TxtCleanupRules, type CleanupRuleRow } from './TxtCleanupRules';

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
type Draft = { kind: 'new' } | { kind: 'edit'; profile: CleanupProfile } | { kind: 'import'; document: ProfileDocument };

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
    throw new ProfileValidationError(`${label}必须作用于全书。指定章节请在 TXT 预览中设置。`);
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
  if (!Array.isArray(rules) || rules.length > maxRules) {
    throw new ProfileValidationError(`规则组最多包含 ${maxRules} 条规则。`);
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

async function readProfileFile(file: File): Promise<ProfileDocument> {
  if (!/\.json$/i.test(file.name)) throw new ProfileValidationError('请选择扩展名为 .json 的规则组文件。');
  if (!file.size || file.size > maxFileBytes) throw new ProfileValidationError('规则组文件须为非空文件，且不超过 256 KiB。');

  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    value = JSON.parse(text);
  } catch {
    throw new ProfileValidationError('无法读取规则组文件，请选择有效的 UTF-8 JSON 文件。');
  }
  if (!isRecord(value) || value['format'] !== format || value['version'] !== version || Object.keys(value).length !== 5) {
    throw new ProfileValidationError('规则组文件的格式、版本或字段不受支持。');
  }
  return readFields(value);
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

function CleanupProfileForm({ draft, disabled, save, close }: {
  draft: Draft;
  disabled: boolean;
  save: (fields: Record<string, unknown>, enabled: boolean) => void;
  close: () => void;
}) {
  const initial = draft.kind === 'edit' ? draft.profile : draft.kind === 'import' ? draft.document : undefined;
  const [description, setDescription] = useState(initial?.description ?? '');
  const [rows, setRows] = useState<CleanupRuleRow[]>(() => (initial?.rules ?? []).map((rule, key) => ({ key, rule })));
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    save({ name: fields.get('name'), description, rules: rows.map(({ rule }) => rule) },
      draft.kind !== 'import' && fields.has('enabled'));
  }

  return <form className='pbs-admin-panel pbs-admin-stack' data-testid='cleanup-profile-form' onSubmit={submit}>
    <h2 ref={heading} tabIndex={-1}>{draft.kind === 'edit' ? '编辑规则组' : draft.kind === 'import' ? '核对导入草稿' : '新建规则组'}</h2>
    {draft.kind === 'import' && <p className='pbs-admin-caption'>请逐条核对导入的规则。首次保存为停用，核对后可在列表手动启用，再用实际 TXT 预览试跑。</p>}
    {draft.kind === 'new' && <p className='pbs-admin-caption'>可从下方的「追加空行清理示例」开始。新规则组默认停用。</p>}
    <fieldset className='pbs-admin-stack' disabled={disabled}>
      <div className='pbs-admin-form-grid'>
        <label className='pbs-admin-field'>规则组名称<input name='name' maxLength={maxName} required defaultValue={initial?.name} /></label>
        <label className='pbs-admin-field'>规则组说明<textarea name='description' maxLength={maxDescription} rows={2}
          value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      </div>
      <label className='pbs-admin-check'><input type='checkbox' name='enabled' disabled={draft.kind === 'import'}
        defaultChecked={draft.kind === 'edit' && draft.profile.enabled} /> 启用规则组</label>
      <TxtCleanupRules rows={rows} onChange={setRows} />
      <div className='pbs-admin-actions'>
        <button type='submit' className='pbs-admin-button primary'>{draft.kind === 'import' ? '保存为停用规则组' : '保存规则组'}</button>
        <button type='button' className='pbs-admin-button' onClick={close}>取消</button>
      </div>
    </fieldset>
  </form>;
}

export function AdminCleanupProfiles({ api }: { api: PrivateBookshelfApi }) {
  const [profiles, setProfiles] = useState<CleanupProfile[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api.adminCleanupProfiles(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setProfiles(result);
      setLoadFailed(false);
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
    setError('');
    setNotice('');
    setLoading(true);
    setRefreshCount((count) => count + 1);
  }

  async function run(work: () => Promise<void>, fallback: string, success = '') {
    if (pending.current || loading) return false;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      setNotice(success);
      return true;
    } catch (failure) {
      setError(requestError(failure, fallback));
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function store(saved: CleanupProfile) {
    setProfiles((current) => current.some(({ id }) => id === saved.id)
      ? current.map((profile) => profile.id === saved.id ? saved : profile)
      : [...current, saved]);
  }

  function openDraft(next: Draft | null) {
    setNotice('');
    setError('');
    setDraft(next);
  }

  const blocked = busy || loading;
  const listLocked = blocked || loadFailed || !!draft;
  return <div data-testid='admin-cleanup-profiles'>
    <AdminTitle title='清理规则组' description='管理可复用的 TXT 清理规则。在导入 TXT 或书库的「重新清理」中选书试跑，核对预览后再确认。'
      actions={<>
        <a className='pbs-admin-button' href='#upload'>前往导入 TXT</a>
        <button type='button' className='pbs-admin-button primary' disabled={listLocked} onClick={() => openDraft({ kind: 'new' })}>新建规则组</button>
        <button type='button' className='pbs-admin-button' disabled={listLocked} onClick={() => fileInput.current?.click()}>导入 JSON</button>
        <input ref={fileInput} type='file' hidden accept='.json,application/json' aria-label='导入规则组 JSON'
          data-testid='cleanup-profile-import' disabled={listLocked} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void run(async () => setDraft({ kind: 'import', document: await readProfileFile(file) }), '暂时无法打开规则组文件，请重新选择。');
          }} />
      </>} />
    <div className='pbs-admin-feedback'>
      {loading && <p role='status'>正在读取清理规则组…</p>}
      {error && <p className='pbs-admin-message error' role='alert'>{error}</p>}
      {notice && <p className='pbs-admin-message' role='status'>{notice}</p>}
    </div>
    {draft && <CleanupProfileForm draft={draft} disabled={blocked} close={() => openDraft(null)}
      save={(fields, enabled) => void run(async () => {
        const input = { ...readFields(fields), enabled };
        const saved = draft.kind === 'edit'
          ? await api.adminUpdateCleanupProfile(draft.profile.id, checkedRequest({ ...input, revision: draft.profile.revision }))
          : await api.adminCreateCleanupProfile(checkedRequest(input));
        store(saved);
        setDraft(null);
      }, '暂时无法保存规则组，请重试。', draft.kind === 'import' ? '规则组已保存为停用。' : '规则组已保存。')} />}
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-toolbar'>
        <h2>规则组列表</h2>
        <button type='button' className='pbs-admin-button' disabled={blocked} onClick={refresh}>刷新列表</button>
      </div>
      {profiles.length > 0 ? <AdminTable headings={['规则组', '规则数', '状态', '操作']}>
        {profiles.map((profile) => <tr key={`${profile.id}:${profile.revision}`} data-profile-id={profile.id}>
          <td><strong>{profile.name}</strong>{profile.description && <p>{profile.description}</p>}</td>
          <td>{profile.rules.length}</td>
          <td><AdminStatus active={profile.enabled}>{profile.enabled ? '已启用' : '已停用'}</AdminStatus></td>
          <td><div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button' disabled={listLocked} onClick={() => openDraft({ kind: 'edit', profile })}>编辑</button>
            <button type='button' className='pbs-admin-button' disabled={listLocked} onClick={() => void run(async () => {
              const { id, name, description, rules, revision, enabled } = profile;
              store(await api.adminUpdateCleanupProfile(id, checkedRequest({ name, description, rules, revision, enabled: !enabled })));
            }, '暂时无法更新规则组状态，请重试。', profile.enabled ? '规则组已停用。' : '规则组已启用，可在 TXT 预览中选用。')}>
              {profile.enabled ? '停用' : '启用'}
            </button>
            <button type='button' className='pbs-admin-button' disabled={blocked || loadFailed} onClick={() => {
              try {
                downloadProfile(profile);
              } catch {
                setNotice('');
                setError('无法下载规则组 JSON，请重试。');
              }
            }}>导出 JSON</button>
            <ConfirmAction label='删除规则组' confirm='确认删除规则组' disabled={listLocked} onConfirm={() => run(async () => {
              await api.adminRemoveCleanupProfile(profile.id, profile.revision);
              setProfiles((current) => current.filter(({ id }) => id !== profile.id));
            }, '暂时无法删除规则组，请重试。', '规则组已删除。')}>
              确认删除「{profile.name}」？
            </ConfirmAction>
          </div></td>
        </tr>)}
      </AdminTable> : !loading && !loadFailed && <AdminEmpty>暂无清理规则组。</AdminEmpty>}
    </section>
  </div>;
}
