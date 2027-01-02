import { Button, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { useLayoutEffect, useRef, useState } from 'react';

// Only route identifiers go into history. A child reached directly has no implicit back entry.
export function openAdminChild(hash: string) {
  const oldURL = location.href;
  const from = ['#users', '#users?pending=1', '#auth'].includes(location.hash) ? location.hash : undefined;
  history.pushState({ pbsAdminFrom: from }, '', hash);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
}

export function returnToAdminParent(parent: string) {
  const source = history.state?.pbsAdminFrom;
  if (source === parent || (parent === '#users' && source === '#users?pending=1')) history.back();
  else location.replace(parent);
}

type Action = () => void;

function historyIndex() {
  const browser = window as Window & { navigation?: { currentEntry?: { index: number } | null } };
  return browser.navigation?.currentEntry?.index;
}

// Native window hashchange handlers can run in registration order even in capture
// mode. Subscribe before the admin page mounts its router. Only mounted editors
// supply a guard. No navigation state survives the editor's layout cleanup.
let activeGuard: (() => boolean) | undefined;
export function blockAdminDraftNavigation() {
  return activeGuard?.() ?? false;
}
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', event => {
    if (blockAdminDraftNavigation()) event.stopImmediatePropagation();
  }, true);
}

export function useAdminParent(parent: string) {
  useAdminDraft(false, parent, '');
}

export function useAdminDraft(dirty: boolean, parent: string, description: string, saving = false) {
  const [leave, setLeave] = useState<Action>();
  const [origin] = useState(() => typeof window === 'undefined' ? null : {
    url: location.href, state: history.state, index: historyIndex(),
  });
  const leaving = useRef(false);
  const request = (action: Action) => {
    if (saving || leaving.current) return;
    if (dirty) setLeave(() => action);
    else action();
  };
  const finish = (action: Action) => {
    leaving.current = true;
    setLeave(undefined);
    action();
  };
  useLayoutEffect(() => {
    if (!origin) return;
    const { url, state, index } = origin;
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      if (!link || link.download || (link.target && link.target !== '_self') || !link.href || link.href === url) return;
      const back = link.href === new URL(parent, url).href;
      if (!back && !dirty && !saving) return;
      event.preventDefault();
      event.stopPropagation();
      request(back ? () => returnToAdminParent(parent) : () => location.assign(link.href));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role="dialog"],dialog[open]')) return;
      event.preventDefault();
      request(() => returnToAdminParent(parent));
    };
    // Stop the admin hash router before it tears down this form. Undo the traversal,
    // then repeat it only after an explicit discard. Never copy the form to history.
    const block = () => {
      if (leaving.current || (!dirty && !saving) || location.href === url) return false;
      const current = historyIndex();
      const delta = index != null && current != null ? current - index : 0;
      if (delta) history.go(-delta);
      else history.pushState(state, '', url);
      if (leave) setLeave(undefined);
      else request(() => history.go(delta || -1));
      return true;
    };
    if (dirty || saving) activeGuard = block;
    const unload = (event: BeforeUnloadEvent) => {
      if (!leaving.current && dirty) { event.preventDefault(); event.returnValue = true; }
    };
    document.addEventListener('click', click, true);
    window.addEventListener('keydown', escape);
    window.addEventListener('beforeunload', unload);
    return () => {
      if (activeGuard === block) activeGuard = undefined;
      document.removeEventListener('click', click, true);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('beforeunload', unload);
    };
  }, [dirty, parent, saving, leave, origin]);

  const dialog = leave && <Dialog open className='relative z-[210]' onClose={() => setLeave(undefined)}>
    <DialogBackdrop className='fixed inset-0 bg-black/40' />
    <div className='fixed inset-0 flex items-center justify-center p-4'>
      <DialogPanel className='pbs-admin pbs-admin-panel pbs-admin-stack max-h-full w-full max-w-sm overflow-y-auto'>
        <DialogTitle>放弃未保存的修改？</DialogTitle>
        <p>{description}</p>
        <Button type='button' className='pbs-admin-button primary' data-autofocus onClick={() => setLeave(undefined)}>继续编辑</Button>
        <Button type='button' className='pbs-admin-button danger' onClick={() => finish(leave)}>放弃修改</Button>
      </DialogPanel>
    </div>
  </Dialog>;
  return { dialog, request, finish };
}
