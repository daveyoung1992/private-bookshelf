import { Button, Input } from '@headlessui/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { openAdminChild, returnToAdminParent, useAdminDraft } from './AdminDraft';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { authRequest } from '@/services/privateBookshelf/authFlows';
import { AdminConfirm, localMethods, methodLabels, methodNames, useAdminAction,
  type AuthMember, type AuthSettings, type Method } from './AdminAuth';
import { SettingsCheck, SettingsOptions, SettingsPage } from './AdminSettingsSection';
import { matchesSearch } from './AdminUi';
import { AdminOidcSettings } from './AdminOidcSettings';

const methods = Object.keys(methodLabels) as Method[];
const statuses = { missing: '未登记', unverified: '已登记待验证', ready: '已验证', disabled: '停用', pending: '待审批' };
const actions = { start: '开始准备', finish: '完成切换', cancel: '取消计划', save: '保存设置' };
type Action = keyof typeof actions;
type Preview = AuthSettings & { snapshot: string; affected_sessions: number; affected_invitations: number };
type Props = { api: PrivateBookshelfApi; settings: AuthSettings; reload: () => void };
const active = (member: AuthMember) => member.status !== 'disabled' && member.status !== 'pending';
const waiting = (member: AuthMember) => member.status === 'missing' || member.status === 'unverified';

function Progress({ members, confirmed, onConfirm }: {
  members: AuthMember[]; confirmed?: string[]; onConfirm?: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const enabled = members.filter(active);
  const ready = enabled.filter((member) => member.status === 'ready');
  return <section className='set-panel'>
    <h2>在用成员已验证 {ready.length} / {enabled.length}</h2>
    <small>已登记 · {methods.map((method) => `${methodLabels[method]} ${enabled.filter((member) => member.methods.includes(method)).length} 人`).join(' · ')}</small>
    <label className='set-field'><Input type='search' aria-label='查找用户名' placeholder='查找用户名' value={query} onChange={(e) => setQuery(e.target.value)} /></label>
    {(['missing', 'unverified', 'ready', 'disabled', 'pending'] as const).map((status) => {
      const rows = members.filter((member) => member.status === status && matchesSearch(query, member.username));
      return rows.length > 0 && <div key={status}>
        <h3>{statuses[status]} · {rows.length} 人</h3>
        {rows.map((member) => <div className='set-item' key={member.id}>
          <a href={`#users/${encodeURIComponent(member.id)}/account`}>{member.username}</a>{member.role === 'admin' && ' · 管理员'}
          <small>{methodNames(member.methods) || '暂无凭据'}</small>
          {confirmed && onConfirm && waiting(member) && member.role === 'member' && <SettingsCheck checked={confirmed.includes(member.id)}
            onChange={(checked) => onConfirm(checked ? [...confirmed, member.id] : confirmed.filter((id) => id !== member.id))}>
            确认让 {member.username} 稍后补办</SettingsCheck>}
        </div>)}
      </div>;
    })}
  </section>;
}

const oidcOrigins = new WeakSet<PrivateBookshelfApi>();

export function AdminAuthSettings(props: Props) {
  // AdminAuthData is keyed by the hash route and refreshes settings on every return.
  const oidc = typeof window !== 'undefined' && location.hash === '#auth/oidc';
  useLayoutEffect(() => {
    if (oidc && history.state?.pbsAdminFrom === '#auth') oidcOrigins.add(props.api);
  }, [oidc, props.api]);
  if (oidc) {
    return <AdminOidcSettings api={props.api} onClose={() => returnToAdminParent('#auth')} />;
  }
  return <AuthPolicy {...props} />;
}

function AuthPolicy({ api, settings, reload }: Props) {
  const { methods: current, target } = settings;
  const configure = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!oidcOrigins.delete(api) || !history.state?.pbsOidcOrigin) return;
    configure.current?.scrollIntoView?.({ block: 'nearest' });
    configure.current?.focus({ preventScroll: true });
  }, [api]);
  const [selected, setSelected] = useState(target ?? current);
  const [autoApprove, setAutoApprove] = useState(settings.auto_approve);
  const [autoRedirect, setAutoRedirect] = useState(settings.auto_redirect);
  const [review, setReview] = useState<{ action: Action; data: Preview; goal: Method[] }>();
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [restore, setRestore] = useState(false);
  const { run, feedback, writing, clearError } = useAdminAction();
  const union = methods.filter((method) => current.includes(method) || selected.includes(method));
  const narrowing = current.some(method => !selected.includes(method));
  const needsTransition = !current.some(method => selected.includes(method));
  const restoring = settings.members.some(member => member.methods.some(m => selected.includes(m) && !current.includes(m)));
  const ready = { password: true, passkey: settings.passkey_ready, oidc: settings.oidc_ready };
  const preview = (action: Action) => run(async () => {
    const goal = action === 'cancel' ? current : selected;
    try {
      const data = await authRequest<Preview>(api, '/api/admin/auth/preview', { methods: goal });
      if (data.version !== settings.version) { reload(); return; }
      setConfirmed([]);
      setRestore(false);
      setReview({ action, data, goal });
    } catch (failure) { setReview(undefined); throw failure; }
  });
  const finalizing = review?.action === 'finish' || review?.action === 'save';
  const remaining = finalizing && narrowing ? review.data.members.filter(waiting) : [];
  const blocked = finalizing && remaining.length > 0 && (localMethods(selected).length === 0 || remaining.some((member) => member.role === 'admin'));
  const restored = review?.goal.filter((method) => !current.includes(method)) ?? [];
  const restoredMembers = review?.data.members.filter((member) => restored.some((method) => member.methods.includes(method))) ?? [];
  const submit = () => run(async () => {
    const action = review?.action ?? 'save';
    const goal = review?.goal ?? selected;
    const data = review?.data ?? await authRequest<Preview>(api, '/api/admin/auth/preview', { methods: goal });
    if (data.version !== settings.version) { reload(); return; }
    // Never silently restore credentials added after the settings page loaded.
    if (!review && data.members.some(member => member.methods.some(m => goal.includes(m) && !current.includes(m)))) {
      setReview({ action, data, goal });
      return;
    }
    try {
      await authRequest(api, '/api/admin/auth/transition', {
        action, methods: goal, version: data.version, snapshot: data.snapshot,
        ...((action === 'save' || action === 'finish') && { confirmed_ids: confirmed, auto_approve: goal.includes('oidc') && autoApprove,
          auto_redirect: goal.length === 1 && goal.includes('oidc') && autoRedirect }),
      });
      reload();
    } catch (failure) { setReview(undefined); throw failure; }
  }, '成员、凭据或设置已变化，请刷新进度并重新预检。');
  const dirty = methods.some(method => selected.includes(method) !== (target ?? current).includes(method))
    || autoApprove !== settings.auto_approve || autoRedirect !== settings.auto_redirect || !!review;
  const draft = useAdminDraft(dirty, '#users', '将放弃未保存的登录方式设置和预检结果。当前站点策略保持不变。', writing);
  return <SettingsPage title='认证与安全' back={<Button className='set-text' disabled={writing} onClick={() => draft.request(reload)}>刷新进度</Button>}>
    {draft.dialog}
    <section className='set-panel'>
      <h2>当前登录方式</h2><p>{methodNames(current)}</p>
      {target && <><strong>正在准备切换到{methodNames(target)}</strong>
        <small>请先在书架的「账号与安全」登记并验证目标方式。完成切换前，当前登录方式继续有效。</small></>}
      <Button ref={configure} className='set-text' disabled={writing} onClick={() => draft.request(() => {
        history.replaceState({ pbsAdminFrom: history.state?.pbsAdminFrom, pbsOidcOrigin: true }, '');
        openAdminChild('#auth/oidc');
      })}>配置 OIDC</Button>
    </section>
    {!review ? <>
      <section className='set-panel'>
        <h2>{target ? '切换计划' : '更改登录方式'}</h2>
        {!target && methods.map((method) => <SettingsCheck key={method} checked={selected.includes(method)}
          disabled={writing || (!current.includes(method) && !ready[method])}
          onChange={(checked) => { clearError(); setSelected(methods.filter((m) => m === method ? checked : selected.includes(m))); }}>
          {methodLabels[method]}{!ready[method] && ' · 服务端配置未就绪'}
        </SettingsCheck>)}
        {selected.includes('oidc') && <>
          <SettingsCheck checked={autoApprove} disabled={writing} onChange={setAutoApprove}>自动批准 OIDC 新成员</SettingsCheck>
          <small>新成员默认待审批。自动批准也不会授予书籍访问权。</small>
          {selected.length === 1 && <SettingsCheck checked={autoRedirect} disabled={writing} onChange={setAutoRedirect}>登录页自动跳转到统一账号</SettingsCheck>}
        </>}
        {!selected.length && <p role='alert'>请至少保留一种登录方式。</p>}
        {target ? <>
          <Button className='set-primary' disabled={writing} onClick={() => void preview('finish')}>完成切换</Button>
          <Button className='set-text danger' disabled={writing} onClick={() => void preview('cancel')}>取消计划</Button>
        </> : <>
          {narrowing && !!selected.length && <>
            <small>分步切换期间将开放{methodNames(union)}，方便成员登记并验证目标登录方式。{needsTransition && '没有共同登录方式时须分步切换。'}</small>
            <Button className='set-primary' disabled={writing} onClick={() => void preview('start')}>预检分步切换</Button>
          </>}
          {narrowing || restoring ? <Button className='set-text' disabled={writing || needsTransition} onClick={() => void preview('save')}>预检并直接保存</Button>
            : <AdminConfirm api={api} disabled={writing} onConfirm={submit}>确认保存</AdminConfirm>}
        </>}
        {feedback}
      </section>
      {target && <SettingsOptions standalone defaultOpen title='查看进度'><Progress members={settings.members} /></SettingsOptions>}
    </> : <>
      <section className='set-panel'>
        <h2>{actions[review.action]} · 核对影响</h2>
        {review.action === 'cancel' ? <p>仅撤下切换提示，保留现有登录方式及成员已登记的凭据。</p> : <>
          {review.action !== 'save' && <p>过渡期间 · {methodNames(union)}</p>}<p>目标 · {methodNames(review.goal)}</p>
          <p>完成后将撤销 {review.data.affected_sessions} 个会话，{review.data.affected_invitations} 份邀请将失效。其他邀请仅保留仍开放的方式。</p>
          {review.action === 'start' && <small>开始准备只会增加登录方式。请在成员完成登记和验证后，再回来完成切换。审批和自动跳转选项在完成切换时设置。</small>}
          {finalizing && review.goal.includes('oidc') && <small>OIDC 新成员{autoApprove ? '自动批准' : '须审批'}{review.goal.length === 1 && autoRedirect && ' · 自动跳转'}</small>}
          {restoredMembers.length > 0 && <><p>重新启用{methodNames(restored)}将恢复 {restoredMembers.length} 人的历史凭据。</p>
            <small>{restoredMembers.map((member) => member.username).join('、')}</small>
            <SettingsCheck checked={restore} onChange={setRestore}>确认恢复上述历史凭据</SettingsCheck></>}
        </>}
      </section>
      {narrowing && review.action !== 'cancel' && <Progress key={review.data.snapshot} members={review.data.members} confirmed={confirmed}
        onConfirm={finalizing && !blocked ? setConfirmed : undefined} />}
      {blocked && <p role='alert' className='set-feedback error'>所有在用管理员都须先验证目标登录方式。仅保留 OIDC 时，所有在用成员都须先验证统一账号。</p>}
      {finalizing && !blocked && !!remaining.length && <p>建议继续过渡。若确认稍后补办，请逐人勾选，切换后可在原账号办理激活或恢复。</p>}
      <AdminConfirm api={api} disabled={writing || blocked || (finalizing && confirmed.length !== remaining.length) || (!!restoredMembers.length && !restore)}
        onConfirm={submit}>确认{actions[review.action]}</AdminConfirm>
      <Button className='set-text' disabled={writing} onClick={() => setReview(undefined)}>返回修改</Button>
    </>}
  </SettingsPage>;
}
