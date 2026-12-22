import { Button, Input } from '@headlessui/react';
import { useEffect, useState } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import {
  authenticatePasskey, authMessage, authRequest, getSecurity, passkeyAvailable,
  startOidc, unsupported, verificationMethods, type AccountInfo, type Method,
} from '@/services/privateBookshelf/authFlows';
import s from './Shelf.module.css';

type Props = {
  api: PrivateBookshelfApi;
  onSuccess: () => void;
  allowed?: string[];
  account?: AccountInfo;
  adminConfirm?: boolean;
};

export default function AccountReauth({ api, onSuccess, allowed, account, adminConfirm }: Props) {
  const [loaded, setLoaded] = useState<AccountInfo>();
  const info = account ?? loaded;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError('');
    setLoaded(undefined);
    if (account) return;
    let active = true;
    getSecurity(api).then(result => { if (active) setLoaded(result); }).catch(() => {
      if (active) setError('无法读取可用的验证方式。');
    });
    return () => { active = false; };
  }, [api, account, attempt]);

  async function verify(work: () => Promise<{ ok: true } | void>, redirect = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await work();
      if (redirect) return;
      if (result?.ok !== true) throw new Error('Missing verification result');
      onSuccess();
    } catch (cause) {
      setError(authMessage(cause, '验证失败，请使用当前账号已登记的方式重试。'));
    } finally { setBusy(false); }
  }

  let methods: Method[] = [];
  if (info) {
    const preferred = info.admin_verification;
    // Only a standalone credential check can select a non-preferred local method.
    if (adminConfirm || (preferred !== null && !allowed)) {
      if (preferred === 'password' || (preferred === 'passkey' && info.passkey_available)) methods = [preferred];
    } else {
      methods = verificationMethods(info).filter(method => !allowed || allowed.includes(method));
    }
  }
  return <div className={s['form']} aria-busy={busy}>
    {info ? <strong>重新验证 · {info.username}</strong> : !error && <p role='status'>正在读取验证方式…</p>}
    {info && !methods.length && <p role='alert'>当前账号还没有符合要求的验证方式。</p>}
    {methods.includes('password') && <form className={s['form']} onSubmit={event => {
      event.preventDefault();
      const password = new FormData(event.currentTarget).get('password');
      event.currentTarget.reset();
      void verify(() => authRequest<{ ok: true }>(api, '/api/account/reauth', { password }));
    }}>
      <input type='hidden' autoComplete='username' value={info!.username} />
      <label className={adminConfirm ? 'set-field' : undefined}>{adminConfirm ? '管理员密码' : '当前密码'}<Input autoFocus={adminConfirm} name='password' required type='password' autoComplete='current-password' disabled={busy} /></label>
      <Button className={adminConfirm ? 'set-primary' : s['primary']} type='submit' disabled={busy}>{adminConfirm ? '验证并执行' : '验证密码'}</Button>
    </form>}
    {methods.includes('passkey') && (passkeyAvailable()
      ? <Button className={s['secondary']} disabled={busy} onClick={() => verify(() => authenticatePasskey(api, 'reauth'))}>验证通行密钥</Button>
      : <p>{unsupported}</p>)}
    {methods.includes('oidc') && <Button className={s['secondary']} disabled={busy}
      onClick={() => verify(() => startOidc(api, 'reauth'), true)}>使用统一账号重新验证</Button>}
    {error && <p className={s['error']} role='alert'>{error}</p>}
    {error && !info && <Button className={s['secondary']} onClick={() => setAttempt(n => n + 1)}>重试</Button>}
  </div>;
}
