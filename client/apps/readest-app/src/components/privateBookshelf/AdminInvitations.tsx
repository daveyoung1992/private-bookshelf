import { Button, Input } from '@headlessui/react';
import { QRCodeSVG } from 'qrcode.react';
import { useState } from 'react';
import type { AccessSettings, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { authRequest } from '@/services/privateBookshelf/authFlows';
import { AdminConfirm, localMethods, methodLabels, methodNames, useAdminAction, useAdminRead,
  type AuthSettings, type Method } from './AdminAuth';
import { SettingsCheck, SettingsPage } from './AdminSettingsSection';

const purposes = { new: '邀请成员', activate: '添加登录方式', recover: '恢复账号' };
const statuses = { active: '有效', revoked: '已撤销', expired: '已过期', used: '已使用' };
type Invitation = {
  id: string; purpose: keyof typeof purposes; user_id: string | null; display_name: string;
  created_by: string; methods: Method[]; expires_at: number; status: keyof typeof statuses;
};
type Receipt = { id: string; url: string; expires_at: number };
type Props = { api: PrivateBookshelfApi; settings: AuthSettings };
const date = (ms: number) => new Date(ms).toLocaleString('zh-CN');

function InvitationReceipt({ receipt, close }: { receipt: Receipt; close: () => void }) {
  const [feedback, setFeedback] = useState('');
  const url = new URL(receipt.url, window.location.origin).href;
  return <section className='set-panel' aria-label='单次邀请链接'>
    <h2>邀请已签发</h2>
    <p>链接和二维码仅在此展示一次。持有链接的人可办理邀请，请通过可信渠道转交。</p>
    <small>有效期至 {date(receipt.expires_at)}</small>
    <QRCodeSVG value={url} title='邀请二维码' role='img' size={216} marginSize={4} style={{ maxWidth: '100%', height: 'auto' }} />
    <label className='set-field'>邀请链接<Input value={url} readOnly autoComplete='off' onFocus={(e) => e.target.select()} /></label>
    <Button className='set-primary' onClick={async () => {
      try { await navigator.clipboard.writeText(url); setFeedback('链接已复制。'); }
      catch { setFeedback('请选中并手动复制链接。'); }
    }}>复制链接</Button>
    {feedback && <small role='status'>{feedback}</small>}
    <Button className='set-text' onClick={close}>关闭链接和二维码</Button>
  </section>;
}

type Target = { purpose: 'activate' | 'recover'; user_id: string; method: Method };
export function InviteForm({ api, settings, target, access, replace, close }: Props & {
  target?: Target; access?: AccessSettings | null; replace?: Invitation; close: () => void;
}) {
  const purpose = replace?.purpose ?? target?.purpose ?? 'new';
  const userId = replace?.user_id ?? target?.user_id;
  const available = localMethods(settings.methods).filter((method) =>
    (!replace || replace.methods.includes(method)) && (!target || target.method === method));
  const preferred = available.filter((method) => settings.target?.includes(method));
  const [selected, setSelected] = useState<Method[]>(preferred.length ? preferred : available);
  const [displayName, setDisplayName] = useState('');
  const [ttl, setTtl] = useState(purpose === 'new' ? '1440' : '15');
  const [checked, setChecked] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const { run, writing, feedback } = useAdminAction();
  const max = purpose === 'new' ? 10080 : 60;
  const valid = access !== null && selected.length > 0 && Number.isInteger(Number(ttl)) && Number(ttl) > 0 && Number(ttl) <= max;
  if (receipt) return <InvitationReceipt receipt={receipt} close={close} />;
  return <>
    <section className='set-panel'>
      <h2>{replace ? '重新签发' : purposes[purpose]} · {userId ? settings.members.find((member) => member.id === userId)?.username : '新成员'}</h2>
      {replace && <p>原链接将立即失效，保留原邀请的授权范围。</p>}
      {purpose === 'new' && !replace && <label className='set-field'>显示名称（可选）<Input maxLength={100} value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></label>}
      {purpose === 'new' && <small>受邀人填写用户名，并选择一种允许的方式注册。默认无书籍权限。</small>}
      {available.length === 1 ? <p>登记方式 · {methodNames(available)}</p> : available.map((method) =>
        <SettingsCheck key={method} checked={selected.includes(method)} onChange={(checked) =>
          setSelected(available.filter((item) => item === method ? checked : selected.includes(item)))}>{methodLabels[method]}</SettingsCheck>)}
      <label className='set-field'>有效期（分钟）<Input type='number' min={1} max={max} value={ttl} onChange={(e) => setTtl(e.target.value)} /></label>
      {purpose === 'recover' && <p className='set-feedback error'>恢复成功后，将替换原账号的{methodNames(selected)}并撤销该成员的全部旧会话。</p>}
      {purpose !== 'new' && <SettingsCheck checked={checked} onChange={setChecked}>已核实成员本人身份，确认向原账号签发链接</SettingsCheck>}
    </section>
    <AdminConfirm api={api} allowed={settings.methods} className='set-primary' disabled={!valid || writing || (purpose !== 'new' && !checked)} onConfirm={() => run(async () => {
      const input = replace ? { replace_id: replace.id } : { ...access, ...(purpose === 'new' && displayName.trim() && { display_name: displayName.trim() }) };
      setReceipt(await authRequest<Receipt>(api, '/api/admin/invitations/create', {
        ...input, purpose, methods: selected, ttl_minutes: Number(ttl), ...(userId && { user_id: userId }),
      }));
    })}>{replace ? '确认重新签发' : '生成邀请链接'}</AdminConfirm>
    {feedback}
    <Button className='set-text' disabled={writing} onClick={close}>取消邀请</Button>
  </>;
}

export function AdminInvitations({ api, settings }: Props) {
  const { result, refresh, loading } = useAdminRead<{ invitations: Invitation[] }>(api, '/api/admin/invitations');
  const [selection, setSelection] = useState<{ item: Invitation; action: 'revoke' | 'replace' }>();
  const { run, writing, feedback, clearError } = useAdminAction();
  const members = new Map(settings.members.map((member) => [member.id, member]));
  function close() { setSelection(undefined); clearError(); refresh(); }
  return <SettingsPage title='邀请管理' back={<a className='set-text' href='#users'>返回成员</a>}>
    {!selection && <div className='set-spread'><a className='set-text' href='#invite'>邀请成员</a>
      <Button className='set-text' onClick={refresh}>刷新邀请</Button></div>}
    {!result ? loading : !result.invitations.length ? <p>暂无邀请。</p> : result.invitations.map((item) => {
      if (selection && item.id !== selection.item.id) return null;
      const target = item.user_id ? members.get(item.user_id) : undefined;
      const canReplace = item.status !== 'used' && item.methods.some((method) => settings.methods.includes(method)) &&
        (!item.user_id || (target?.role === 'member' && !['pending', 'disabled'].includes(target.status)));
      return <section className='set-panel' key={item.id}>
        <div className='set-spread'><h2>{purposes[item.purpose]} · {target?.username || item.display_name || '新成员'}</h2><strong>{statuses[item.status]}</strong></div>
        <p>{methodNames(item.methods)}</p>
        <small>签发人 · {members.get(item.created_by)?.username ?? '未知'}　有效期至 {date(item.expires_at)}</small>
        {!selection && <div className='set-spread'>
          {item.status === 'active' && <Button className='set-text danger' onClick={() => setSelection({ item, action: 'revoke' })}>撤销邀请</Button>}
          {canReplace && <Button className='set-text' onClick={() => setSelection({ item, action: 'replace' })}>重新签发</Button>}
        </div>}
      </section>;
    })}
    {selection?.action === 'replace' && <InviteForm api={api} settings={settings} replace={selection.item} close={close} />}
    {selection?.action === 'revoke' && <>
      <AdminConfirm api={api} allowed={settings.methods} className='set-primary red' disabled={writing} onConfirm={() => run(async () => {
        await authRequest(api, '/api/admin/invitations/revoke', { id: selection.item.id });
        close();
      })}>确认撤销邀请</AdminConfirm>
      {feedback}<Button className='set-text' disabled={writing} onClick={close}>取消</Button>
    </>}
  </SettingsPage>;
}
