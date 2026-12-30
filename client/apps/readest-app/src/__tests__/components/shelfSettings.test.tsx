import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShelfAccountLinks, ShelfSettings, settingsParent, type SettingsPage } from '@/components/privateBookshelf/ShelfSettings';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveCurrentUser } from '@/services/privateBookshelf/session';
import { getShelfPreferences, setShelfPreferences } from '@/services/privateBookshelf/shelfPreferences';
import type { Capabilities, PublicUser } from '@/services/privateBookshelf/types';

vi.mock('@/components/privateBookshelf/AccountSecurity', () => ({ default: () => <p>账号安全内容</p> }));
const member: PublicUser = {
  id: 'member', username: 'reader', display_name: '读者', role: 'member', policy: 'all', age_limit: null, include_unknown: false,
};
const capabilities = { name: '私有书架', api_version: '1', source_url: 'https://example.test/source', capabilities: { tts_provider: 'mock' } } as Capabilities;

beforeEach(() => {
  saveHostConfig('https://example.test');
  saveCurrentUser(member);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function SettingsHarness({ user }: { user: PublicUser }) {
  const [page, navigate] = useState<SettingsPage>('root');
  return <ShelfSettings page={page} navigate={navigate} back={() => navigate(settingsParent(page))} api={null} user={user} capabilities={capabilities} connectionError='' hostForm={<p>连接表单</p>} onClose={vi.fn()}>
    <ShelfAccountLinks ready admin={user.role === 'admin'} onLogout={vi.fn()} />
  </ShelfSettings>;
}

const settings = (user = member) => <SettingsHarness user={user} />;

it('separates reading and listening and updates the preview immediately', () => {
  render(settings());
  expect(screen.getByRole('heading', { name: '设置' })).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull();
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.queryByRole('radiogroup')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^阅读与外观/ }));
  const slider = screen.getByRole('slider', { name: /阅读字号/ });
  fireEvent.change(slider, { target: { value: '32' } });
  expect(getShelfPreferences().fontSize).toBe(32);
  act(() => setShelfPreferences({ fontSize: 25 }));
  expect((slider as HTMLInputElement).value).toBe('25');
  fireEvent.click(screen.getByRole('button', { name: '返回设置' }));
  fireEvent.click(screen.getByRole('button', { name: /^听书/ }));
  expect(screen.queryByRole('slider')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: '整段' }));
  expect(getShelfPreferences().highlight).toBe('paragraph');
  expect(screen.getByRole('radio', { name: '章节' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('radio', { name: '逐句' }));
  expect(screen.getByText('清晨，海面平得像一张纸。')).toBeTruthy();
  expect(getShelfPreferences().lockScreenTitle).toBe('sentence');
  act(() => setShelfPreferences({ lockScreenTitle: 'chapter' }));
  expect(screen.getByText(/第一章\s+出发/)).toBeTruthy();
  expect(screen.queryByText(/音色试听/)).toBeNull();
  expect(screen.queryByRole('link', { name: /后台管理/ })).toBeNull();
});

it('closes only the color sheet on Escape and returns to reading preferences', () => {
  const prototype = HTMLDialogElement.prototype;
  if (!prototype.showModal) Object.defineProperty(prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  if (!prototype.close) Object.defineProperty(prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  const parentEscape = vi.fn();
  render(<div onKeyDown={event => { if (event.key === 'Escape') parentEscape(); }}>{settings()}</div>);
  expect(screen.queryByText('连接表单')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /连接与诊断/ }));
  expect(screen.getByText('连接表单')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回设置' }));
  fireEvent.click(screen.getByRole('button', { name: /^阅读与外观/ }));
  fireEvent.click(screen.getByRole('button', { name: /^配色/ }));
  const sheet = screen.getByTestId('color-scheme-sheet') as HTMLDialogElement;
  expect(sheet.open).toBe(true);
  fireEvent.keyDown(sheet, { key: 'Escape' });
  fireEvent(sheet, new Event('cancel', { cancelable: true }));
  expect(sheet.open).toBe(false);
  expect(parentEscape).not.toHaveBeenCalled();
  expect(screen.queryByText('连接表单')).toBeNull();
  expect(screen.getByRole('heading', { name: '阅读与外观' })).toBeTruthy();
});

it('opens a full about article with source and returns to the settings content', () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  render(settings({ ...member, role: 'admin' }));
  expect(screen.getByRole('link', { name: /后台管理/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /关于私有书架/ }));
  const article = screen.getByRole('article', { name: '关于私有书架' });
  expect(within(article).getByRole('heading', { name: '开发背景' })).toBeTruthy();
  expect(within(article).getByRole('link', { name: /Source/ }).getAttribute('href')).toBe(capabilities.source_url);
  expect(screen.queryByRole('slider', { name: /阅读字号/ })).toBeNull();
  fireEvent.click(within(article).getByRole('button', { name: '设置' }));
  expect(screen.getByRole('button', { name: /^阅读与外观/ })).toBeTruthy();
  expect(screen.queryByRole('article')).toBeNull();
});
