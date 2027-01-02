import { Button, Input } from '@headlessui/react';
import { useState } from 'react';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { authRequest } from '@/services/privateBookshelf/authFlows';
import { AdminConfirm, useAdminAction, useAdminRead } from './AdminAuth';
import { SettingsCheck, SettingsPage } from './AdminSettingsSection';
import { useAdminDraft } from './AdminDraft';

const path = '/api/admin/auth/oidc';
type OidcSettings = {
  version: number;
  issuer: string;
  client_id: string;
  has_secret: boolean;
  label: string;
  max_hours: number;
  redirect_uri: string;
  locked: boolean;
};
type Props = { api: PrivateBookshelfApi; onClose: () => void };

function validText(value: string, limit: number) {
  const trimmed = value.trim();
  return !!trimmed && [...trimmed].length <= limit && !/[\x00-\x1f\x7f]/.test(value);
}

function validIssuer(value: string) {
  const issuer = value.trim();
  if (!validText(value, 2048) || /[?#\\\s]/.test(issuer)) return false;
  try {
    const url = new URL(issuer);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function OidcForm({ api, onClose, settings }: Props & { settings: OidcSettings }) {
  const [draft, setDraft] = useState({ issuer: settings.issuer, client_id: settings.client_id,
    label: settings.label, max_hours: String(settings.max_hours) });
  const [secret, setSecret] = useState('');
  const [withoutSecret, setWithoutSecret] = useState(false);
  const [tested, setTested] = useState(false);
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [copied, setCopied] = useState('');
  const { run, writing, feedback, clearError } = useAdminAction();
  const dirty = draft.issuer !== settings.issuer || draft.client_id !== settings.client_id || draft.label !== settings.label ||
    draft.max_hours !== String(settings.max_hours) || !!secret || withoutSecret;
  const guard = useAdminDraft(dirty, '#auth', '将放弃当前 OIDC 配置草稿，清除本次输入的密钥。', writing);
  const { locked } = settings;
  const identityChanged = draft.issuer.trim() !== settings.issuer || draft.client_id.trim() !== settings.client_id;
  const secretRequired = !locked && identityChanged && !secret && !withoutSecret;
  const maxHours = Number(draft.max_hours);
  const issuerValid = validIssuer(draft.issuer);
  const clientIdValid = validText(draft.client_id, 512);
  const labelValid = validText(draft.label, 60);
  const hoursValid = Number.isSafeInteger(maxHours * 3600000) && maxHours * 3600000 >= 60000 && maxHours <= 8760;
  const secretValid = !secret || /^[\x21-\x7e]{1,4096}$/.test(secret);
  const valid = issuerValid && clientIdValid && labelValid && hoursValid && secretValid && !secretRequired;
  const body = {
    version: settings.version, issuer: draft.issuer.trim(), client_id: draft.client_id.trim(),
    label: draft.label.trim(), max_hours: maxHours,
    ...(!locked && (withoutSecret ? { client_secret: null } : secret ? { client_secret: secret } : {})),
  };
  const conflict = 'OIDC 配置已变化，请返回后重新打开配置。';

  function changed() { setTested(false); setDiscoveryFailed(false); clearError(); }
  function submit(test: boolean) {
    return run(async () => {
      setTested(false);
      setDiscoveryFailed(false);
      try {
        const result = await authRequest<{ ok: true }>(api, test ? `${path}/test` : path, body);
        if (result.ok !== true) throw new Error('OIDC discovery failed');
        if (test) setTested(true);
        else { setSecret(''); guard.finish(onClose); }
      } catch (error) {
        if (error instanceof ApiError && error.status === 503) setDiscoveryFailed(true);
        else throw error;
      }
    }, conflict);
  }
  function update(field: keyof typeof draft, value: string) {
    setDraft({ ...draft, [field]: value });
    if (field === 'issuer' || field === 'client_id') {
      setSecret('');
      setWithoutSecret(false);
    }
    changed();
  }

  return <SettingsPage title='配置 OIDC' back={<Button className='set-text' disabled={writing} onClick={() => guard.request(onClose)}>返回认证与安全</Button>}>
    {guard.dialog}
    <section className='set-panel'>
      <h2>统一账号</h2>
      {locked && <p className='set-feedback'>OIDC 已启用或处于切换计划中，发行方、客户端 ID 和密钥已锁定。</p>}
      <label className='set-field'>Issuer（发行方）<Input value={draft.issuer} type='url' autoComplete='off'
        invalid={!issuerValid} disabled={writing || locked} onChange={(e) => update('issuer', e.target.value)} /></label>
      {!issuerValid && <small>请输入合法的 HTTPS 发行方地址（最多 2048 字符），不得包含用户名、密码、查询参数或片段。</small>}
      <label className='set-field'>Client ID<Input value={draft.client_id} autoComplete='off' invalid={!clientIdValid}
        disabled={writing || locked} onChange={(e) => update('client_id', e.target.value)} /></label>
      {!clientIdValid && <small>请输入 1–512 个字符的 Client ID，不得包含控制字符。</small>}
      <label className='set-field'>Client Secret（客户端密钥）<Input type='password' autoComplete='new-password' value={secret}
        placeholder={settings.has_secret ? '已设置密钥' : '未设置密钥'} invalid={!secretValid || secretRequired}
        maxLength={4096} disabled={writing || locked || withoutSecret}
        onChange={(e) => { setSecret(e.target.value); changed(); }} /></label>
      {!secretValid && <small>密钥须为 1–4096 个可打印 ASCII 字符（不含空格）。</small>}
      <SettingsCheck checked={withoutSecret} disabled={writing || locked} onChange={(checked) => {
        setWithoutSecret(checked); setSecret(''); changed();
      }}>无客户端密钥</SettingsCheck>
      {!locked && <small>{identityChanged ? '更改发行方或 Client ID 后，请重新输入密钥，或明确选择无客户端密钥。'
        : '留空将保留现有密钥。勾选无客户端密钥可清除现有密钥。'}</small>}
      <label className='set-field'>登录按钮名称<Input value={draft.label} invalid={!labelValid} disabled={writing}
        onChange={(e) => update('label', e.target.value)} /></label>
      {!labelValid && <small>请输入 1–60 个字符的登录按钮名称，不得包含控制字符。</small>}
      <label className='set-field'>OIDC 会话有效期（小时）<Input type='number' min={1 / 60} max={8760} step='any' value={draft.max_hours}
        invalid={!hoursValid} disabled={writing} onChange={(e) => update('max_hours', e.target.value)} /></label>
      {!hoursValid && <small>有效期最短 1 分钟，最长 8760 小时。可填小数，例如 0.5 表示半小时。</small>}
      <label className='set-field'>回调地址（Redirect URI）<Input readOnly value={settings.redirect_uri}
        onFocus={(e) => e.target.select()} /></label>
      <Button className='set-text' onClick={async () => {
        try { await navigator.clipboard.writeText(settings.redirect_uri); setCopied('回调地址已复制。'); }
        catch { setCopied('请选中并手动复制回调地址。'); }
      }}>复制回调地址</Button>
      {copied && <small role='status'>{copied}</small>}
      <small>测试连接检查 OIDC Discovery，保存时服务端会再次检查。{!locked && '保存配置后，可在登录方式设置中启用 OIDC。'}</small>
      <Button className='set-text' disabled={!valid || writing} onClick={() => void submit(true)}>测试连接</Button>
      {tested && <p className='set-feedback' role='status'>OIDC Discovery 测试成功。</p>}
      <AdminConfirm api={api} disabled={!valid || writing} onConfirm={() => submit(false)}>确认保存 OIDC</AdminConfirm>
      {discoveryFailed && <p className='set-feedback error' role='alert'>OIDC Discovery 暂时无法完成，请检查发行方地址、客户端配置及服务端网络连接后重试。</p>}
      {feedback}
    </section>
  </SettingsPage>;
}

export function AdminOidcSettings(props: Props) {
  const { result, loading } = useAdminRead<OidcSettings>(props.api, path);
  return result ? <OidcForm {...props} settings={result} /> : <SettingsPage title='配置 OIDC'
    back={<Button className='set-text' onClick={props.onClose}>返回认证与安全</Button>}>
    {loading}
  </SettingsPage>;
}
