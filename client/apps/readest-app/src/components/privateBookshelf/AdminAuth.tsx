import { Button, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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

// A quick invitation and its nested confirmation each own one dismissible layer.
// Store no action or proof in history. Returning forward cannot replay a challenge.
export function useInvitationBack(open: boolean, close: () => void) {
  const id = useId();
  const dismiss = useRef(close);
  dismiss.current = close;
  useEffect(() => {
    if (!open) return;
    const url = location.href;
    const parent = history.state?.pbsInvitation;
    const back = (event: PopStateEvent) => {
      if (location.href === url && event.state?.pbsInvitation === parent) dismiss.current();
    };
    const timer = window.setTimeout(() => {
      if (location.href !== url) return;
      history.pushState({ pbsInvitation: id }, '');
      window.addEventListener('popstate', back);
    }, 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('popstate', back);
      if (location.href === url && history.state?.pbsInvitation === id) history.back();
    };
  }, [open, id]);
}

type ConfirmProps = {
  api: PrivateBookshelfApi;
  children: ReactNode;
  className?: string;
  context?: string;
  quickInvite?: boolean;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
};

// Keep the pending action in this component only. Dismissal, navigation and a
// failed challenge cannot authorize a later click or replay a previous write.
export function AdminConfirm({ api, children, className, disabled, onConfirm, context, quickInvite }: ConfirmProps) {
  const readSecurity = useContext(SecurityRead);
  const [state, setState] = useState<'checking' | 'failed' | { info: AccountInfo; confirmed: () => void }>();
  const pending = useRef<(() => void) | null>(null);
  const cancel = () => { pending.current = null; setState(undefined); };
  const trigger = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const dismiss = () => {
    cancel();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const verifying = typeof state === 'object';
  useInvitationBack(!!quickInvite && verifying, dismiss);
  useLayoutEffect(() => {
    const screen = window.visualViewport;
    const node = viewport.current;
    if (!verifying || !screen || !node) return;
    const resize = () => {
      node.style.height = `${screen.height}px`;
      node.style.top = `${screen.offsetTop}px`;
    };
    resize();
    screen.addEventListener('resize', resize);
    screen.addEventListener('scroll', resize);
    return () => { screen.removeEventListener('resize', resize); screen.removeEventListener('scroll', resize); };
  }, [verifying]);
  useLayoutEffect(() => {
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
    <Button ref={trigger} type='button' className={className ?? 'set-primary'} disabled={disabled || checking || verifying} aria-busy={checking}
      onClick={begin}>{children}</Button>
    {state === 'failed' && <p className='set-feedback error' role='alert'>无法确认管理员验证方式，操作未执行。请重试。</p>}
    {info && confirmed && <Dialog open onClose={dismiss} className='relative z-[200]'>
      <DialogBackdrop className='fixed inset-0 bg-black/40' />
      <div ref={viewport} className='fixed inset-x-0 top-0 flex h-dvh items-center justify-center p-3'>
        <DialogPanel className='pbs-admin pbs-settings-section max-h-full w-full max-w-sm rounded-2xl p-3 shadow-xl'
          style={{ margin: 0, backgroundColor: 'var(--set-paper)', gridTemplateRows: 'minmax(0, 1fr) auto', gap: 4 }}
          onSubmit={(event) => event.stopPropagation()}>
          <div className='min-h-0 overflow-y-auto overscroll-contain p-1'>
            <DialogTitle className='text-lg font-semibold'>验证管理员身份</DialogTitle>
            <div className='my-2 text-sm'>{context && <strong className='block'>{context}</strong>}验证后执行「{children}」。取消不会执行此操作。</div>
            <AccountReauth api={api} account={info} adminConfirm onSuccess={confirmed} />
          </div>
          <Button type='button' className='set-text neutral w-full' onClick={dismiss}>取消</Button>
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
