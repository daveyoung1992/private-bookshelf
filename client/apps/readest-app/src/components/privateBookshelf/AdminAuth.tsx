import { Button, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { authRequest, getSecurity, type AccountInfo } from '@/services/privateBookshelf/authFlows';
import AccountReauth from './AccountReauth';

export const methodLabels = { password: '密码', passkey: '通行密钥', oidc: '统一账号（OIDC）' };
export type Method = keyof typeof methodLabels;
export type AuthMember = {
  id: string; username: string; role: 'admin' | 'member'; methods: Method[];
  status: 'ready' | 'unverified' | 'missing' | 'disabled' | 'pending';
};
export type AuthSettings = {
  methods: Method[]; target: Method[] | null; version: number;
  auto_approve: boolean; auto_redirect: boolean; passkey_ready: boolean; oidc_ready: boolean;
  members: AuthMember[];
};
export const methodNames = (methods: Method[]) => methods.map((method) => methodLabels[method]).join('、');
export const localMethods = (methods: Method[]) => methods.filter((method) => method !== 'oidc');

export function useAdminRead<T>(api: PrivateBookshelfApi, path: string) {
  const [result, setResult] = useState<T>();
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const refresh = () => { setResult(undefined); setFailed(false); setRevision((value) => value + 1); };
  useEffect(() => {
    let active = true;
    void authRequest<T>(api, path).then((value) => {
      if (active) setResult(value);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [api, path, revision]);
  const loading = failed ? <p role='alert'>读取失败。<Button className='set-text' onClick={refresh}>重试读取</Button></p>
    : <p role='status'>读取中…</p>;
  return { result, refresh, loading };
}

export function AdminAuthData({ api, children }: {
  api: PrivateBookshelfApi; children: (settings: AuthSettings, reload: () => void) => ReactNode;
}) {
  const { result, refresh, loading } = useAdminRead<AuthSettings>(api, '/api/admin/auth/settings');
  return result ? children(result, refresh) : loading;
}

const SecurityRead = createContext(getSecurity);

// Share only the reminder. Each confirmation still needs a fresh security response.
export function AdminSecurity({ api, children }: { api: PrivateBookshelfApi; children: ReactNode }) {
  const [unprotected, setUnprotected] = useState(false);
  const sequence = useRef(0);
  const read = useCallback(async (client: PrivateBookshelfApi) => {
    const id = ++sequence.current;
    const info = await getSecurity(client);
    if (id === sequence.current) setUnprotected(info.admin_verification === 'none');
    return info;
  }, []);
  useEffect(() => {
    const refresh = () => { void read(api).catch(() => undefined); };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { ++sequence.current; window.removeEventListener('focus', refresh); };
  }, [api, read]);
  return <SecurityRead.Provider value={read}>
    {unprotected && <div role='alert' className='pbs-admin-message error sticky top-0 z-20 mb-4'>
      <strong>管理员账号未设置通行密钥或本地密码，敏感操作将直接执行。</strong>{' '}
      <a href='/readest/#security'>立即设置通行密钥或本地密码</a>
    </div>}
    {children}
  </SecurityRead.Provider>;
}

type ConfirmProps = {
  api: PrivateBookshelfApi;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
};

// Keep the pending action in this component only. Dismissal, navigation and a
// failed challenge cannot authorize a later click or replay a previous write.
export function AdminConfirm({ api, children, className, disabled, onConfirm }: ConfirmProps) {
  const readSecurity = useContext(SecurityRead);
  const [state, setState] = useState<'checking' | 'failed' | { info: AccountInfo; confirmed: () => void }>();
  const pending = useRef<(() => void) | null>(null);
  const cancel = () => { pending.current = null; setState(undefined); };
  useEffect(() => {
    setState(undefined);
    return () => { pending.current = null; };
  }, [api, disabled]);
  async function begin() {
    if (disabled || pending.current) return;
    const confirmed = () => {
      if (pending.current !== confirmed) return;
      cancel();
      void onConfirm();
    };
    pending.current = confirmed;
    setState('checking');
    const info = await readSecurity(api).catch(() => null);
    if (pending.current !== confirmed) return;
    if (info?.admin_verification === 'none') confirmed();
    else if (info?.admin_verification === 'passkey' || info?.admin_verification === 'password') setState({ info, confirmed });
    else {
      pending.current = null;
      setState('failed');
    }
  }
  const checking = state === 'checking';
  const { info, confirmed } = typeof state === 'object' ? state : {};
  return <>
    <Button type='button' className={className ?? 'set-primary'} disabled={disabled || checking} aria-busy={checking}
      onClick={begin}>{children}</Button>
    {state === 'failed' && <p className='set-feedback error' role='alert'>无法确认管理员验证方式，操作未执行。请重试。</p>}
    {info && confirmed && <Dialog open onClose={cancel} className='relative z-[200]'>
      <DialogBackdrop className='fixed inset-0 bg-black/40' />
      <div className='fixed inset-0 flex items-center justify-center overflow-y-auto p-4'>
        <DialogPanel className='pbs-admin pbs-settings-section max-h-full w-full max-w-sm overflow-y-auto rounded-2xl p-5 shadow-xl'
          style={{ margin: 0, backgroundColor: 'var(--set-paper)' }}
          onSubmit={(event) => event.stopPropagation()}>
          <DialogTitle className='text-lg font-semibold'>验证管理员身份</DialogTitle>
          <p className='my-2 text-sm'>这是管理员敏感操作，需要再次确认是你本人。验证通过后将执行「{children}」；点取消则什么都不会发生。</p>
          <AccountReauth api={api} account={info} adminConfirm onSuccess={confirmed} />
          <Button type='button' className='set-text neutral mt-2 w-full' onClick={cancel}>取消</Button>
        </DialogPanel>
      </div>
    </Dialog>}
  </>;
}

export function useAdminAction() {
  const active = useRef(false);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState('');
  async function run(work: () => Promise<void>, conflict = '记录已变化，请刷新后再试。') {
    if (active.current) return;
    active.current = true;
    setWriting(true);
    setError('');
    try { await work(); }
    catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0;
      setError(status === 403 ? '操作未获授权，请重新确认管理员身份。'
        : status === 401 ? '会话已失效，请返回书架重新登录。'
        : status === 409 ? conflict : status === 429 ? '操作过于频繁，请稍后再试。'
        : status === 400 || status === 422 ? '请检查登录方式、配置和表单内容。'
        : '操作结果未确认，请刷新核对后再试。');
    } finally { active.current = false; setWriting(false); }
  }
  return { run, writing, clearError: () => setError(''),
    feedback: error && <p className='set-feedback error' role='alert'>{error}</p> };
}
