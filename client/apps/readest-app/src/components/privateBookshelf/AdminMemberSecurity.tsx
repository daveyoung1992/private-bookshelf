import { Button, Input } from '@headlessui/react';
import { useState } from 'react';
import type { AdminUser, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { authRequest } from '@/services/privateBookshelf/authFlows';
import { AdminConfirm, localMethods, methodLabels, useAdminAction, useAdminRead, type AuthSettings, type Method } from './AdminAuth';
import { InviteForm } from './AdminInvitations';
import type { AdminMutation } from './AdminUi';
import { SettingsOptions } from './AdminSettingsSection';

type Credentials = { has_password: boolean; passkeys: { id: string; name: string }[]; oidc: { id: string }[] };
type Operation = { action: 'approve' | 'revoke'; title: string; credential?: { method: Method; credential_id: string } };

export function AdminMemberSecurity({ api, user, settings, reload, mutate, busy }: {
  api: PrivateBookshelfApi; user: AdminUser; settings: AuthSettings; reload: () => void; mutate: AdminMutation; busy: boolean;
}) {
  const { result, loading } = useAdminRead<Credentials>(api, `/api/admin/auth/member?id=${encodeURIComponent(user.id)}`);
  const [invite, setInvite] = useState<{ purpose: 'recover' | 'activate'; method: Method }>();
  const [operation, setOperation] = useState<Operation>();
  const [password, setPassword] = useState('');
  const { run, writing, feedback, clearError } = useAdminAction();
  const member = settings.members.find((item) => item.id === user.id);
  if (!result) return loading;
  if (invite) return <InviteForm api={api} settings={settings} target={{ ...invite, user_id: user.id }} close={() => setInvite(undefined)} />;
  if (operation) return <>
    <section className='set-panel'>
      <h2>{user.username} · {operation.title}</h2>
      <p>{operation.action === 'approve' ? '审批通过后成员可重新登录。书籍授权保持不变。'
        : operation.credential ? '该凭据会被删除，并撤销通过它建立的所有会话。必须保留至少一种可用的登录方式。'
        : '该成员将在所有设备上退出，需要重新登录。'}</p>
    </section>
    <AdminConfirm api={api} disabled={writing} className={operation.action === 'approve' ? 'set-primary' : 'set-primary red'} onConfirm={() => run(async () => {
      if (operation.action === 'approve') await authRequest(api, '/api/admin/auth/approve', { id: user.id });
      else await authRequest(api, '/api/admin/auth/revoke', { user_id: user.id, ...operation.credential });
      reload();
    }, '账号状态已变化或没有其他可用的登录方式，请核对后再试。')}>确认{operation.title}</AdminConfirm>
    {feedback}
    <Button className='set-text' disabled={writing} onClick={() => { clearError(); setOperation(undefined); }}>取消操作</Button>
  </>;
  const canInvite = !user.disabled && member?.role === 'member' && member.status !== 'pending' && member.status !== 'disabled';
  const local = localMethods(settings.methods);
  const credentials = [
    ...result.passkeys.map((key) => ({ ...key, method: 'passkey' as const, title: `通行密钥 · ${key.name}` })),
    ...result.oidc.map((item, index) => ({ ...item, method: 'oidc' as const, title: `统一账号 ${index + 1}` })),
  ];
  return <>
    {member?.status === 'pending' && !user.disabled && <section className='set-panel'>
      <h2>待审批 · {user.username}</h2>
      {!local.length && !member.methods.includes('oidc') ? <p>该成员未关联统一账号。请先在认证设置开启本地登录方式，再审批并为原账号补办。</p>
        : <Button className='set-primary' onClick={() => setOperation({ action: 'approve', title: '批准加入' })}>批准加入</Button>}
    </section>}
    <section className='set-panel'>
      <h2>登录凭据与会话</h2>
      {settings.methods.includes('password') && <p>密码 · {result.has_password ? '已设置' : '未设置'}</p>}
      {credentials.map(({ id, method, title }) => <div className='set-spread set-item' key={`${method}/${id}`}>
        <span className='min-w-0'>{title}{!settings.methods.includes(method) && <small>未开放登录</small>}</span>
        <Button className='set-text danger shrink-0' aria-label={`撤销${title}`} onClick={() => setOperation({ action: 'revoke', title: `撤销${title}`,
          credential: { method, credential_id: id } })}>撤销</Button>
      </div>)}
      <Button className='set-text danger justify-self-start' onClick={() => setOperation({ action: 'revoke', title: '撤销全部会话' })}>撤销全部会话</Button>
    </section>
    {settings.methods.includes('password') && result.has_password && !user.disabled && member?.status !== 'pending' &&
      <SettingsOptions standalone title='修改密码'>
        <p>仅在核实本人身份后修改「{user.username}」的密码。修改将撤销该账号的全部会话。</p>
        <label className='set-field'>新口令（至少 8 字符）<Input type='password' autoComplete='new-password' value={password}
          maxLength={200} disabled={busy} onChange={(event) => setPassword(event.target.value)} /></label>
        <AdminConfirm api={api} className='set-primary red' disabled={busy || password.length < 8} onConfirm={async () => {
          const saved = await mutate(() => api.adminUpdateUser(user.id, { password }), '密码已修改，旧会话已撤销。');
          setPassword('');
          if (saved) reload();
        }}>确认修改密码并撤销会话</AdminConfirm>
      </SettingsOptions>}
    {canInvite && !!local.length && <section className='set-panel'>
      <h2>为原账号补办</h2>
      {local.map((method) => {
        const registered = method === 'passkey' ? result.passkeys.length > 0 : result.has_password;
        return <Button key={method} className={`set-text justify-self-start text-left${registered ? ' danger' : ''}`}
          onClick={() => setInvite({ method, purpose: registered ? 'recover' : 'activate' })}>
          {registered ? '恢复账号' : '添加登录方式'} · {methodLabels[method]}</Button>;
      })}
    </section>}
    {user.role === 'admin' && <small>管理员账号恢复请使用本机维护工具。</small>}
  </>;
}
