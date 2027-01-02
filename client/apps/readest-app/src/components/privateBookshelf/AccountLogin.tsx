import { Button, Input, Select } from '@headlessui/react';
import { browserSupportsWebAuthnAutofill, WebAuthnAbortService } from '@simplewebauthn/browser';
import { Building2, Fingerprint, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { canAutoLogin, loginFromResponse, type LoginResponse } from '@/services/privateBookshelf/apiAuth';
import {
  authenticatePasskey, authMessage, authRequest, getMethods, methodName,
  passkeyAvailable, registerPasskey, startOidc, unsupported,
  type AuthEntry, type AuthMethods, type Invitation, type OidcResult,
} from '@/services/privateBookshelf/authFlows';
import s from './Shelf.module.css';

type Props = {
  api: PrivateBookshelfApi;
  entry: AuthEntry | null;
  current?: string;
  initialError: string;
  onLogin: (login: ReturnType<typeof loginFromResponse>, link: boolean) => void;
  onReturn: (security: 'setup' | 'verified' | null) => void;
};
type View = 'loading' | 'login' | 'existing' | 'invite' | 'profile' | 'join' | 'pending' | 'disabled' | 'failed';
const title: Record<View, string> = {
  loading: '正在连接书架…', login: '登录', existing: '关联已有书架账号', invite: '接受邀请',
  profile: '统一账号尚未关联', join: '首次加入书架', pending: '等待审批', disabled: '账号已停用', failed: '无法继续',
};
const inviteTitles = { new: '加入书架', activate: '激活登录方式', recover: '恢复账号' };
const subtitles: Partial<Record<View, string>> = {
  login: '选择一种方式登录，书架和进度都在原来的账号里。',
  existing: '先登录原账号，之后再绑定统一账号，不会丢书和进度。',
  profile: '这个统一账号还没关联书架账号。',
  join: '设置登录方式后，管理员可以为你分配书籍。',
  pending: '管理员通过后，用刚才的方式重新登录即可。',
  disabled: '这个账号暂时不能访问书架。',
};

export default function AccountLogin({ api, entry, current, initialError, onLogin, onReturn }: Props) {
  const [policy, setPolicy] = useState<AuthMethods>();
  const [view, setView] = useState<View>('loading');
  const [invite, setInvite] = useState<Invitation>();
  const [method, setMethod] = useState('');
  const [profile, setProfile] = useState('');
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState(false);
  const [cooling, setCooling] = useState(false);
  const [focused, setFocused] = useState(false);
  const timer = useRef<number>(undefined);
  const autofill = useRef<AbortController | null>(null);
  const active = useRef(true);
  const usedInvite = useRef(false);
  const canSwitch = () => !current || window.confirm(`当前登录账号为 ${current}。继续将切换账号并停止当前朗读，确定继续吗？`);

  function receive(result: OidcResult) {
    if (!active.current) return;
    if ('status' in result) {
      if (result.status === 'profile') setProfile(result.transaction);
      setView(result.status);
    } else if ('ok' in result) {
      onReturn('verified');
    } else if (canSwitch()) onLogin(loginFromResponse(result), false);
    else onReturn(null);
  }

  async function load(start: AuthEntry | null, auto = false) {
    setView('loading');
    try {
      if (start?.kind === 'blocked') {
        setError('请将后台地址设为本站地址，再重新打开邀请或登录。');
        setView('failed');
        return;
      }
      if (start?.kind === 'invite') {
        const result = await authRequest<Invitation>(api, '/api/auth/invitations/resolve', { token: start.value });
        setInvite(result);
        setMethod(result.methods.includes('passkey') && passkeyAvailable() ? 'passkey' : result.methods[0]!);
        setView('invite');
        return;
      }
      if (start?.kind === 'oidc') {
        const result = await authRequest<OidcResult>(api, '/api/auth/oidc/exchange', { code: start.value });
        if (!('status' in result && result.status === 'profile')) return receive(result);
        setPolicy(await getMethods(api));
        return receive(result);
      }
      if (start?.kind === 'oidc_error') setError('统一账号认证已取消或失败，请重试。');
      const methods = await getMethods(api);
      if (!methods.methods?.length) throw new Error('missing login methods');
      if (!active.current) return;
      setPolicy(methods);
      setView('login');
      if (auto && !initialError && methods.auto_redirect && methods.methods.length === 1 &&
          methods.methods[0] === 'oidc' && canAutoLogin()) {
        void run(() => startOidc(api, 'login'), '无法打开统一账号登录，请手动重试。');
      }
    } catch {
      setView('failed');
      setError(start?.kind === 'invite' ? '邀请已过期、已使用或不可用，请重新打开原链接或联系管理员。'
        : start ? '统一账号认证未完成，请重新登录或联系管理员。' : '无法读取登录方式，请检查连接后重试。');
    }
  }

  useEffect(() => {
    active.current = true;
    // Defer the single-use POST until after React's development effect replay.
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) void load(entry, !entry); });
    return () => {
      cancelled = true;
      active.current = false;
      clearTimeout(timer.current);
      WebAuthnAbortService.cancelCeremony();
    };
  }, [api, entry]);

  const login = view === 'login' || view === 'existing';
  const local = policy?.methods.some(m => m !== 'oidc');
  const passwordLogin = login && policy?.methods.includes('password');
  const passkeyLogin = login && policy?.methods.includes('passkey');
  const disabled = busy || cooling;
  useEffect(() => {
    // Wait for user intent. Some authenticators can fulfill a conditional request immediately after logout.
    if (!focused || !passkeyLogin || disabled || !passkeyAvailable()) return;
    const controller = new AbortController();
    autofill.current = controller;
    const { signal } = controller;
    void browserSupportsWebAuthnAutofill().then(async supported => {
      if (!supported || signal.aborted) return;
      const result = await authenticatePasskey(api, 'login', signal);
      if (!signal.aborted) onLogin(loginFromResponse(result), view === 'existing');
    }).catch(() => { /* The explicit button remains available. */ });
    return () => { controller.abort(); WebAuthnAbortService.cancelCeremony(); };
  }, [api, passkeyLogin, disabled, view, focused]);

  async function run(work: () => Promise<void>, fallback: string, password = false) {
    if (disabled) return;
    setFocused(false);
    autofill.current?.abort();
    WebAuthnAbortService.cancelCeremony();
    setBusy(true);
    setError('');
    try { await work(); }
    catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) {
        setCooling(true);
        timer.current = window.setTimeout(() => setCooling(false), Math.max(1, cause.retryAfterSeconds ?? 1) * 1000);
      }
      const conflict = cause instanceof ApiError && cause.status === 409 && (view === 'join' || invite?.purpose === 'new');
      const reason = password && cause instanceof ApiError && cause.status === 401
        ? '用户名或密码不正确，请重新输入。'
        : password && (cause instanceof TypeError || (cause instanceof Error && cause.name === 'TimeoutError') ||
          (cause instanceof ApiError && cause.status === 0))
          ? '暂时无法连接书架，请检查网络和后台地址。' : fallback;
      setError(authMessage(cause, conflict ? '用户名已被使用，请更换用户名或返回原账号登录。' : reason));
    } finally { setBusy(false); }
  }

  function back() {
    if (current) return onReturn(null);
    setError('');
    setInvite(undefined);
    setProfile('');
    if (entry) onReturn(null);
    else if (policy) setView('login');
    else void load(null);
  }

  async function enroll(data: FormData) {
    const username = String(data.get('username') ?? '').trim();
    const display_name = String(data.get('display_name') ?? '').trim();
    const fields = !invite || invite.purpose === 'new' ? { username, display_name } : {};
    if ('username' in fields && !username) { setError('请填写用户名。'); return; }
    if (!invite) {
      return receive(await authRequest<OidcResult>(api, '/api/auth/oidc/complete-profile', { transaction: profile, ...fields }));
    }
    if (entry?.kind !== 'invite' || !canSwitch()) return;
    // options and complete each consume their transaction, including cancellation and name conflicts.
    const fresh = usedInvite.current
      ? await authRequest<Invitation>(api, '/api/auth/invitations/resolve', { token: entry.value }) : invite;
    if (!fresh.methods.some(m => m === method)) { setError('登录方式已更改，请重新打开邀请链接。'); return; }
    usedInvite.current = true;
    const subject = { transaction: fresh.transaction, ...fields };
    const credential = method === 'passkey' ? await registerPasskey(api, String(data.get('name') ?? ''), subject)
      : { ...subject, password: data.get('password') };
    const result = await authRequest<LoginResponse>(api, '/api/auth/invitations/complete', { method, ...credential });
    if (active.current) onLogin(loginFromResponse(result), false);
  }

  const alternatives = login && (passkeyLogin || (view === 'login' && policy?.methods.includes('oidc')));
  return <>
    <h2>{view === 'invite' && invite ? inviteTitles[invite.purpose] : title[view]}</h2>
    {view === 'loading'
      ? <p className={s['authSubtitle']} role='status'><LoaderCircle className={s['spin']} size={16} aria-hidden='true' /> 正在确认本站可用的登录方式…</p>
      : subtitles[view] && <p className={s['authSubtitle']}>{subtitles[view]}</p>}
    {view === 'invite' && invite && <p className={s['authSubtitle']}>
      {invite.purpose === 'new' ? '设置登录方式后，管理员可以为你分配书籍。'
        : invite.purpose === 'activate' ? '为原账号激活一种新的登录方式，书和进度不变。'
        : '重新设置登录方式后，原账号的书和进度都会保留。'}
    </p>}
    {passwordLogin && <form className={s['form']} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void run(async () => {
        const result = await api.login(String(data.get('username')).trim(), String(data.get('password')));
        if (active.current) onLogin(result, view === 'existing');
      }, '暂时无法登录，请稍后重试。', true);
    }}>
      <label>用户名<Input name='username' onFocus={() => setFocused(true)} autoComplete={passkeyLogin ? 'username webauthn' : 'username'} required maxLength={100} /></label>
      <label>密码<Input name='password' autoComplete='current-password' type='password' required /></label>
      <Button className={`${s['primary']} ${s['methodButton']}`} type='submit' disabled={disabled} aria-busy={busy}>
        {busy && <LoaderCircle className={s['spin']} size={18} aria-hidden='true' />}
        {busy ? '登录中…' : cooling ? '请稍候…' : '登录'}</Button>
    </form>}
    {passwordLogin && alternatives && <div className={s['divider']} aria-hidden='true'>或</div>}
    {passkeyLogin && <>
      {!passwordLogin && <Input aria-label='自动填充通行密钥' onFocus={() => setFocused(true)} autoComplete='username webauthn' placeholder='选择通行密钥（可选）' />}
      <Button className={`${passwordLogin ? s['secondary'] : s['primary']} ${s['methodButton']}`}
        disabled={disabled || !passkeyAvailable()} aria-busy={busy}
        onClick={() => run(async () => {
          const result = await authenticatePasskey(api, 'login');
          if (active.current) onLogin(loginFromResponse(result), view === 'existing');
        }, '通行密钥验证未完成，请重试。')}>
        {busy ? <LoaderCircle className={s['spin']} size={19} aria-hidden='true' /> : <Fingerprint size={19} aria-hidden='true' />}
        使用通行密钥登录</Button>
      {!passkeyAvailable() && <p className={s['notice']}><TriangleAlert size={16} aria-hidden='true' />{unsupported}</p>}
      <p>尚未登记或已丢失通行密钥？请联系管理员激活或恢复原账号。</p>
    </>}
    {view === 'login' && policy?.methods.includes('oidc') && <Button
      className={`${local ? s['secondary'] : s['primary']} ${s['methodButton']}`}
      disabled={disabled} aria-busy={busy} onClick={() => run(() => startOidc(api, 'login'), '无法打开统一账号登录，请重试。')}>
      {busy ? <LoaderCircle className={s['spin']} size={19} aria-hidden='true' /> : <Building2 size={19} aria-hidden='true' />}
      使用{policy.oidc_label || '统一账号'}登录</Button>}
    {(view === 'profile' || view === 'join') && <>
      {local ? <Button className={s['secondary']} disabled={disabled} onClick={() => {
        setProfile(''); setError('');
        if (current) onReturn('setup');
        else setView('existing');
      }}>{view === 'profile' ? '关联已有书架账号' : '返回原账号登录'}</Button>
        : <p>已有书架账号？请联系管理员协助关联，避免重复开户。</p>}
      {view === 'profile' && <Button className={s['primary']} onClick={() => setView('join')}>首次加入书架</Button>}
    </>}
    {(view === 'join' || view === 'invite') && <form className={s['form']} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void run(() => enroll(data), invite ? '办理未完成，可重试或重新打开原链接。若已完成登记，请直接登录。' : '未能加入书架，请重新认证。');
    }}>
      {current && <p>当前登录账号为 {current}，继续前需确认切换账号。</p>}
      {invite && invite.purpose !== 'new' ? <>
        <strong>{invite.display_name}（{invite.username}）</strong>
        {invite.purpose === 'recover' && <p>恢复后将替换该方式的旧凭据，并退出所有旧会话。</p>}
      </> : <>
        <label>用户名<Input name='username' autoComplete='username' required maxLength={100} /></label>
        <label>显示名称（可选）<Input name='display_name' defaultValue={invite?.display_name} maxLength={100} /></label>
      </>}
      {invite && invite.methods.length > 1 && <label>登录方式<Select value={method} onChange={e => setMethod(e.target.value)}>
        {invite.methods.map(m => <option key={m} value={m}>{methodName[m]}</option>)}
      </Select></label>}
      {method === 'password' && <label>设置密码<Input name='password' type='password' autoComplete='new-password' minLength={8} maxLength={200} required placeholder='8 至 200 个字符' /></label>}
      {method === 'passkey' && (passkeyAvailable() ? <label>密钥名称（可选）<Input name='name' maxLength={100} /></label>
        : <p className={s['notice']}><TriangleAlert size={16} aria-hidden='true' />{unsupported}</p>)}
      <Button className={`${s['primary']} ${s['methodButton']}`} type='submit' aria-busy={busy}
        disabled={disabled || (method === 'passkey' && !passkeyAvailable())}>
        {busy && <LoaderCircle className={s['spin']} size={18} aria-hidden='true' />}
        {method === 'passkey' ? '创建通行密钥并' : method === 'password' ? '设置密码并' : ''}{invite ? inviteTitles[invite.purpose] : '加入书架'}
      </Button>
    </form>}
    {view === 'pending' && <p>请等待管理员审批，通过后重新登录。</p>}
    {view === 'disabled' && <p>当前无法访问书架，请联系管理员。</p>}
    {error && view !== 'loading' && <p className={s['errorBox']} role='alert'>
      <TriangleAlert size={16} aria-hidden='true' />{error}</p>}
    {view !== 'loading' && (view !== 'login' || current) && <Button className={s['secondary']} disabled={busy} onClick={back}>
      {current ? '返回原书架' : view === 'failed' && !entry ? '重试' : '返回登录'}
    </Button>}
  </>;
}
