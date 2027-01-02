import type { MouseEvent } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';

// Only opaque keys go into browser history. An administrator change replaces the API client.
type Entry = { key: string; source: string; form: string; offset: number; trigger: string };
const entries = new WeakMap<PrivateBookshelfApi, Entry>();

export function openTaskForm(event: MouseEvent<HTMLAnchorElement>, api: PrivateBookshelfApi, trigger: string) {
  if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.currentTarget;
  const main = link.closest('main');
  const offset = link.getBoundingClientRect().top - (main?.getBoundingClientRect().top ?? 0);
  const key = crypto.randomUUID();
  entries.set(api, { key, offset, trigger, source: location.hash, form: link.hash });
  event.preventDefault();
  // Next rewrites __N entries on popstate and drops our restoration marker.
  const oldURL = location.href;
  history.replaceState({ taskOrigin: key }, '');
  history.pushState({ taskForm: key }, '', link.hash);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
}

export function showAcceptedTask(api: PrivateBookshelfApi, detail: string) {
  const entry = entries.get(api);
  if (entry && history.state?.taskForm === entry.key && entry.form === location.hash) {
    const oldURL = location.href;
    entry.form = detail;
    history.replaceState({ taskForm: entry.key }, '', detail);
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
  } else location.replace(detail);
}

export function taskOrigin(api: PrivateBookshelfApi) {
  const entry = entries.get(api);
  return entry && history.state?.taskOrigin === entry.key && entry.source === location.hash ? entry : undefined;
}

export function returnFromForm(event: MouseEvent<HTMLAnchorElement>, api: PrivateBookshelfApi) {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const entry = entries.get(api);
  if (entry && history.state?.taskForm === entry.key && entry.form === location.hash) {
    event.preventDefault();
    history.back();
  }
}

export function restoreTaskTrigger(link: HTMLAnchorElement, offset: number) {
  const main = link.closest('main');
  if (!main) return;
  main.scrollTop += link.getBoundingClientRect().top - main.getBoundingClientRect().top - offset;
  link.focus({ preventScroll: true });
}
