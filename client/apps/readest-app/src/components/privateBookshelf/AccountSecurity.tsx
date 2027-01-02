import { Button, Input } from '@headlessui/react';
import { WebAuthnAbortService } from '@simplewebauthn/browser';
import { CircleCheck, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiError, clearSession, loadSession, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import {
  authMessage, authRequest, credentials, getMethods, getSecurity, methodName, passkeyAvailable,
  registerPasskey, startOidc, unsupported, verificationMethods, type AccountInfo, type Method,
} from '@/services/privateBookshelf/authFlows';
import AccountReauth from './AccountReauth';
import s from './Shelf.module.css';

function transition(info: AccountInfo) {
  if (!info.target?.length) return '';
  const names = info.target.map(m => methodName[m]).join('或');
  const available = verificationMethods(info);
  if (info.target.some(method => info.verified.includes(method))) return '';
  const registered = info.target.find(m => available.includes(m));
  if (!registered && info.admin_verification !== null && info.target.includes('oidc')) {
    return `本站将改用${names}，请${info.oidc ? '使用统一账号登录' : '绑定统一账号'}。`;
  }
  return `本站将改用${names}，请为当前账号${registered ? `验证${methodName[registered]}`
    : names === '通行密钥' ? '添加通行密钥' : `设置并验证${names}`}。`;
}

export function AccountTransition({ api, onOpen }: { api: PrivateBookshelfApi; onOpen: () => void }) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    const check = async () => {
      const policy = await getMethods(api);
      const next = active && policy.target?.length ? transition(await getSecurity(api)) : '';
      if (active) setMessage(next);
    };
    const refresh = () => void check().catch(() => { /* Account settings also check on open. */ });
    refresh();
    window.addEventListener('focus', refresh);
    return () => { active = false; window.removeEventListener('focus', refresh); };
  }, [api]);
  return message ? <aside className={s['account']}>
    <ShieldCheck /><span>{message}</span><Button className={s['secondary']} onClick={onOpen}>账号与安全</Button>
  </aside> : null;
}

type Action = { kind: 'add' | 'bind' | 'unlink' | 'set' | 'remove' } | { kind: 'delete'; id: string; name: string };
const actionNames = {
  add: '添加通行密钥', bind: '绑定统一账号', unlink: '解除统一账号关联', set: '设置新密码', remove: '移除密码', delete: '删除通行密钥',
};
const date = (value: number | string) => new Date(value).toLocaleString('zh-CN');

type Props = { page: 'methods' | 'devices' | 'history'; api: PrivateBookshelfApi; verified?: boolean; onClose: () => void };
export default function AccountSecurity({ page, api, verified, onClose }: Props) {
  const [account, setAccount] = useState<AccountInfo>();
  const [action, setAction] = useState<Action>();
  const [proof, setProof] = useState(false);
  const [verify, setVerify] = useState<Method>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    getSecurity(api).then(result => {
      if (!active) return;
      setAccount(result);
      if (verified && reload === 0 && result.admin_verification === null) {
        setProof(true);
        setNotice('统一账号认证成功，请确认要继续的操作。');
      }
    }).catch(() => {
      if (active) setError('无法读取账号信息，请重试。');
    });
    return () => { active = false; WebAuthnAbortService.cancelCeremony(); };
  }, [api, reload, verified]);

  function begin(next?: Action) {
    setAction(next);
    setVerify(undefined);
    setError('');
    setNotice('');
  }

  async function change(work: () => Promise<unknown>, message: string, signOut = false, check?: Method) {
    if (busy) return;
    const loginId = loadSession()?.loginId;
    setError('');
    setBusy(true);
    try {
      await work();
      if (signOut && loginId && loadSession()?.loginId === loginId) {
        clearSession();
        return;
      }
      setProof(false);
      setAction(undefined);
      setNotice(message);
      setVerify(check);
      setAccount(undefined);
      setReload(n => n + 1);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 403) setProof(false);
      setError(authMessage(cause, cause instanceof ApiError && cause.status === 409
        ? '无法更改，请先确认还有其他可用的登录方式。' : '操作未完成，请检查登录状态或重新验证后再试。'));
    } finally { setBusy(false); }
  }

  async function submit(action: Action, data: FormData) {
    switch (action.kind) {
      case 'add':
        return change(async () => {
          const registration = await registerPasskey(api, String(data.get('name') ?? ''));
          await authRequest(api, '/api/auth/passkeys/verify', registration);
        }, '已添加，请选择刚创建的通行密钥完成验证。', false, 'passkey');
      case 'delete':
        return change(() => authRequest(api, '/api/account/passkeys/delete', { id: action.id }), '已删除通行密钥。');
      case 'bind':
        return change(() => startOidc(api, 'bind'), '请在统一账号页面完成关联。');
      case 'unlink':
        return change(() => authRequest(api, '/api/account/oidc/unlink', {}), '已解除关联。');
      case 'set':
      case 'remove':
        return change(() => authRequest(api, '/api/account/local-credentials', {
          password: action.kind === 'remove' ? null : data.get('password'),
        }), '请使用原用户名和新密码完成验证。', account?.has_password, 'password');
    }
  }

  if (!account) return error ? <>
    <p role='alert'>{error}</p><Button className={s['secondary']} onClick={() => { setError(''); setReload(n => n + 1); }}>重试</Button>
  </> : <p role='status'>正在读取账号信息…</p>;
  const verification = account.admin_verification;
  const admin = verification !== null;
  const logins = credentials(account);
  const hasOtherLogin = (method: Method) => logins.some(login => login !== method);
  const checks = verificationMethods(account).filter(method => account.target?.includes(method) ||
    (admin && (method === 'passkey' ? account.passkeys.some(key => !key.last_used_at) : !account.verified.includes(method))));
  const hint = transition(account);
  const feedback = <>
    {notice && <p className={s['notice']} role='status'><CircleCheck size={16} aria-hidden='true' />{notice}</p>}
    {error && <p className={s['errorBox']} role='alert'><TriangleAlert size={16} aria-hidden='true' />{error}</p>}
  </>;
  const chip = (on: boolean, onText: string, offText: string) =>
    <span className={`${s['chip']} ${on ? s['chipOn'] : ''}`}>{on ? onText : offText}</span>;
  if (page === 'history') return <>
    <section className={s['securityCard']}>
      <div className={s['securityHead']}><strong>最近登录记录</strong></div>
      {!account.history.length && <small>暂无登录记录</small>}
      {account.history.map((event, index) => <div className={s['row']} key={index}>
        <time>{date(event.created_at)}</time>{chip(event.outcome === 'success', '成功', '未通过')}
      </div>)}
    </section>
  </>;
  if (page === 'devices') return <>
    {feedback}
    <section className={s['securityCard']}>
    <div className={s['securityHead']}><strong>登录会话</strong>{chip(true, `${account.sessions.length} 个`, '')}</div>
    {account.sessions.map(session => <div key={session.id} className={s['row']}>
      <span>{methodName[session.method]}{session.current && ' · 当前设备'}<small>{date(session.created_at)}</small></span>
      <Button className={s['secondary']} disabled={busy} onClick={() => change(() =>
        authRequest(api, '/api/account/sessions/revoke', { id: session.id }), '已撤销会话。', session.current)}>撤销</Button>
    </div>)}
    {account.sessions.some(session => !session.current) && <Button className={`${s['secondary']} ${s['methodButton']}`} disabled={busy}
      onClick={() => change(() => authRequest(api, '/api/account/sessions/revoke', { others: true }), '已退出其他设备。')}>退出其他设备</Button>}
    </section>
  </>;

  if (action || verify) return <div className={s['form']}>
    {action && <strong>{actionNames[action.kind]} · {account.username}</strong>}
    {feedback}
    {verify || (!proof && verification !== 'none') ? <AccountReauth api={api} account={account} allowed={verify && [verify]} onSuccess={() => {
      setError('');
      if (verify) {
        setProof(false);
        setVerify(undefined);
        setReload(n => n + 1);
        if (account.target?.includes(verify)) onClose();
        else setNotice('验证成功。');
      } else setProof(true);
    }} /> : action && <form className={s['form']} onSubmit={event => {
      event.preventDefault();
      void submit(action, new FormData(event.currentTarget));
    }}>
      {action.kind === 'add' && <label>密钥名称（可选）<Input name='name' maxLength={100} /></label>}
      {action.kind === 'delete' && <p>删除「{action.name}」并退出使用该密钥登录的会话。</p>}
      {action.kind === 'bind' && <p>请在统一登录页面选择要关联到 {account.username} 的身份。</p>}
      {action.kind === 'unlink' && <p>将退出使用该统一账号登录的所有会话。</p>}
      {(action.kind === 'set' || action.kind === 'remove') && account.has_password && <p>确认后所有设备将退出登录。</p>}
      {action.kind === 'set' && <label>新密码<Input name='password' type='password' autoComplete='new-password' required minLength={8} maxLength={200} placeholder='8 至 200 个字符' /></label>}
      <Button className={`${s['primary']} ${s['methodButton']} ${['delete', 'unlink', 'remove'].includes(action.kind) ? s['dangerButton'] : ''}`}
        type='submit' disabled={busy} aria-busy={busy}>确认{actionNames[action.kind]}</Button>
    </form>}
    <Button className={s['secondary']} disabled={busy} onClick={() => { setProof(false); begin(); }}>稍后继续</Button>
  </div>;

  return <>
    {feedback}
    {hint && <strong>{hint}</strong>}
    {admin && <p>{verification === 'none'
      ? `请设置密码${account.passkey_available ? '或添加通行密钥' : ''}，用于管理员安全验证。`
      : `管理员安全验证使用${methodName[verification]}。`}本站启用相应登录方式时，登录和验证共用同一凭据。</p>}
    {checks.map(method => <Button key={method} className={s['secondary']}
      disabled={busy} onClick={() => { begin(); setVerify(method); }}>验证{methodName[method]}</Button>)}
    {(admin ? account.passkey_available : account.methods.includes('passkey')) && <section className={s['securityCard']}>
      <div className={s['securityHead']}><strong>通行密钥</strong>
        {chip(account.passkeys.length > 0, `已添加 ${account.passkeys.length} 个`, '未添加')}</div>
      <small>用指纹、面容或设备 PIN 登录，不用记密码。</small>
      {account.passkeys.map(key => <form key={key.id} className={s['form']} onSubmit={event => {
        event.preventDefault();
        const name = String(new FormData(event.currentTarget).get('name')).trim();
        void change(() => authRequest(api, '/api/account/passkeys/rename', { id: key.id, name }), '已保存密钥名称。');
      }}>
        <label>密钥名称<Input name='name' defaultValue={key.name} required maxLength={100} /></label>
        <small>添加于 {date(key.created_at)} · {key.last_used_at ? `最近使用 ${date(key.last_used_at)}` : '待验证'}</small>
        <div className={s['actions']}>
          <Button className={s['secondary']} type='submit' disabled={busy}>重命名</Button>
          <Button className={`${s['secondary']} ${s['dangerButton']}`} type='button' disabled={busy || (!hasOtherLogin('passkey') && account.passkeys.length === 1)}
            onClick={() => begin({ kind: 'delete', id: key.id, name: key.name })}>删除</Button>
        </div>
      </form>)}
      {passkeyAvailable() ? <Button className={`${s['secondary']} ${s['methodButton']}`} disabled={busy} onClick={() => begin({ kind: 'add' })}>添加通行密钥</Button>
        : <p className={s['notice']}><TriangleAlert size={16} aria-hidden='true' />{unsupported}</p>}
    </section>}
    {(admin || account.methods.includes('password')) && <section className={s['securityCard']}>
      <div className={s['securityHead']}><strong>本站用户名 · {account.username}</strong>
        {chip(account.has_password, '已设置密码', '未设置密码')}</div>
      <Button className={`${s['secondary']} ${s['methodButton']}`} disabled={busy} onClick={() => begin({ kind: 'set' })}>{account.has_password ? '修改密码' : '设置密码'}</Button>
      {account.has_password && hasOtherLogin('password') && <Button className={`${s['secondary']} ${s['methodButton']} ${s['dangerButton']}`} disabled={busy} onClick={() => begin({ kind: 'remove' })}>移除密码</Button>}
    </section>}
    {account.methods.includes('oidc') && <section className={s['securityCard']}>
      <div className={s['securityHead']}><strong>统一账号</strong>{chip(account.oidc, '已绑定', '未绑定')}</div>
      <small>绑定后可以用统一账号一键登录，书和进度都在这个账号里。</small>
      {account.oidc
        ? hasOtherLogin('oidc') && <Button className={`${s['secondary']} ${s['methodButton']} ${s['dangerButton']}`} disabled={busy} onClick={() => begin({ kind: 'unlink' })}>解除统一账号关联</Button>
        : <Button className={`${s['secondary']} ${s['methodButton']}`} disabled={busy} onClick={() => begin({ kind: 'bind' })}>绑定统一账号</Button>}
    </section>}
  </>;
}
