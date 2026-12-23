import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginApi } from '@/services/privateBookshelf/apiReaderPlugins';
import Panel from './index';

function client() {
  const json = vi.fn().mockResolvedValue({ turns: [] });
  const stream = vi.fn<PluginApi['stream']>().mockImplementation(async (_, event) => {
    event({ delta: '回答' });
    event({ done: true });
  });
  return { json, stream };
}
const input = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '问题' });
const send = () => screen.getByRole<HTMLButtonElement>('button', { name: '发送问题' });
const noSend = () => expect(screen.queryByRole('button', { name: '发送问题' })).toBeNull();
const stop = () => screen.getByRole('button', { name: '停止回答' });
function ask(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.click(send());
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('starts unfocused, hides send for whitespace and keeps a blurred draft ready to send', async () => {
  const api = client();
  render(<Panel api={api} />);
  await screen.findByText(/想了解书中/);
  expect(document.activeElement).not.toBe(input());
  expect(input().rows).toBe(1);
  noSend();
  fireEvent.focus(input());
  fireEvent.change(input(), { target: { value: ' \n　\t' } });
  noSend();
  fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true });
  expect(api.stream).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: '  草稿  ' } });
  fireEvent.blur(input());
  expect(input().value).toBe('  草稿  ');
  expect(send().disabled).toBe(false);
  fireEvent.change(input(), { target: { value: '' } });
  noSend();
});

it('keeps IME confirmation, Shift+Enter and touch newlines separate from keyboard submission', async () => {
  const api = client();
  render(<Panel api={api} />);
  await screen.findByText(/想了解书中/);
  fireEvent.change(input(), { target: { value: '你好' } });
  const enter = { key: 'Enter', ctrlKey: true };
  fireEvent.compositionStart(input());
  expect(fireEvent.keyDown(input(), enter)).toBe(true);
  fireEvent.submit(input().form!);
  fireEvent.compositionEnd(input());
  expect(fireEvent.keyDown(input(), { ...enter, isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input(), { ...enter, keyCode: 229 })).toBe(true);
  expect(fireEvent.keyDown(input(), { ...enter, shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(true);
  expect(api.stream).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(input(), enter)).toBe(false);
  await screen.findByText('回答');
  expect(api.stream).toHaveBeenCalledTimes(1);
  noSend();
});

it('remeasures wrapped text and resets its height without native field-sizing', async () => {
  render(<Panel api={client()} />);
  await screen.findByText(/想了解书中/);
  const el = input();
  Object.defineProperty(el, 'scrollHeight', { get: () => el.value.length > 8 ? 116 : 44 });
  fireEvent.change(el, { target: { value: '换行\n再换行\n再换行' } });
  expect(el.style.height).toBe('116px');
  fireEvent.change(el, { target: { value: '一行' } });
  expect(el.style.height).toBe('44px');
  fireEvent.change(el, { target: { value: '' } });
  expect(el.style.height).toBe('auto');
});

it('allows free questions without an excerpt', async () => {
  const api = client();
  render(<Panel api={api} />);
  await screen.findByText(/想了解书中/);
  expect(input().maxLength).toBe(2000);
  ask('自由提问');
  await screen.findByText('回答');
  expect(api.stream).toHaveBeenCalledWith('POST chat', expect.any(Function), {
    body: { question: '自由提问', selection: undefined }, signal: expect.anything(),
  });
});

it('streams a selected passage once, matches saved history, and reloads on reopen without browser storage', async () => {
  const api = client();
  const storage = vi.spyOn(Storage.prototype, 'setItem');
  const prior = { question: '「之前选文」\n上次的问题', answer: '上次的回答' };
  api.json.mockResolvedValue({ turns: [prior] });
  const pending = Promise.withResolvers<void>();
  api.stream.mockImplementationOnce(async (_, event) => {
    event({ delta: '第一段' });
    await pending.promise;
    event({ delta: '和第二段' });
    event({ done: true });
  });
  const page = render(<Panel api={api} selection='一段选文' />);
  await screen.findByText('上次的回答');
  expect(screen.getByText('一段选文').tagName).toBe('BLOCKQUOTE');
  expect(screen.getByText('选文引用')).toBeTruthy();
  ask('  问题  ');
  expect(screen.getByText('第一段')).toBeTruthy();
  expect(screen.getByRole('log').querySelector('blockquote')?.textContent).toBe('一段选文');
  noSend();
  expect(input().readOnly).toBe(true);
  expect(stop()).toBeTruthy();
  expect(api.stream.mock.calls[0]?.[2]?.body).toEqual({ question: '问题', selection: '一段选文' });
  await act(async () => pending.resolve());
  expect(screen.getByText('第一段和第二段')).toBeTruthy();
  expect(screen.getByRole('log').querySelector('blockquote')?.textContent).toBe('一段选文');
  expect(screen.getByText('问题')).toBeTruthy();
  ask('追问');
  await screen.findByText('回答');
  expect(api.stream.mock.calls[1]?.[2]?.body).toEqual({ question: '追问', selection: undefined });
  page.unmount();
  render(<Panel api={api} />);
  await screen.findByText('上次的回答');
  expect(api.json).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('第一段和第二段')).toBeNull();
  expect(storage).not.toHaveBeenCalled();
});

it('does not send oversized excerpts or surface remote errors, and discards incomplete answers', async () => {
  const api = client();
  api.json.mockRejectedValueOnce(new Error('internal details'));
  api.stream.mockImplementation(async (_, event) => { event({ delta: '残缺回答' }); throw new Error('internal details'); });
  render(<Panel api={api} selection={'文'.repeat(4001)} />);
  await screen.findByText('暂时无法读取问答记录。');
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  await screen.findByText('想了解这段文字的哪些细节？');
  ask('问题');
  expect(api.stream).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '移除选文' }));
  fireEvent.click(send());
  await screen.findByText('未能完成回答，请稍后再试。');
  expect(input().value).toBe('问题');
  expect(api.stream.mock.calls[0]?.[2]?.body).toEqual({ question: '问题', selection: undefined });
  expect(screen.queryByText(/残缺回答|internal details/)).toBeNull();
});

it('stops immediately, restores the draft and quote, and ignores a late stream during a retry', async () => {
  const api = client();
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  for (const gate of [first, retry]) {
    api.stream.mockImplementationOnce(async (_, event) => {
      event({ delta: gate === first ? '未完成' : '新回答' });
      await gate.promise;
      event({ delta: '末尾' });
      event({ done: true });
    });
  }
  const selection = '文'.repeat(4000);
  render(<Panel api={api} selection={selection} />);
  await screen.findByText(/想了解这段/);
  ask(' 保留草稿 ');
  expect(screen.getByText('未完成')).toBeTruthy();
  fireEvent.click(stop());
  expect(api.stream.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(input().value).toBe(' 保留草稿 ');
  expect(input().readOnly).toBe(false);
  expect(input().form?.querySelector('blockquote')?.textContent).toBe(selection);
  expect(screen.queryByText('未完成')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.stream).toHaveBeenCalledTimes(1);
  fireEvent.click(send());
  await act(async () => first.resolve());
  expect(screen.getByText('新回答')).toBeTruthy();
  expect(screen.queryByText(/未完成|末尾/)).toBeNull();
  fireEvent.click(stop());
  expect(api.stream.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
  await act(async () => retry.resolve());
  expect(screen.getByRole('log').getAttribute('aria-busy')).toBe('false');
  expect(send().disabled).toBe(false);
});

it('aborts pending history and ignores late results on reopen', async () => {
  const api = client();
  const pending = Promise.withResolvers<unknown>();
  api.json.mockReturnValueOnce(pending.promise);
  const page = render(<Panel api={api} />);
  await screen.findByText('正在读取问答记录…');
  page.unmount();
  expect(api.json.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  render(<Panel api={api} />);
  await act(async () => pending.resolve({ turns: [{ question: '旧问题', answer: '旧回答' }] }));
  expect(screen.queryByText('旧回答')).toBeNull();
});

it('aborts a pending answer on close', async () => {
  const api = client();
  const pending = Promise.withResolvers<void>();
  api.stream.mockImplementationOnce(async (_, event) => {
    event({ delta: '此前回答' });
    await pending.promise;
    event({ delta: '迟到回答' });
  });
  const page = render(<Panel api={api} />);
  await screen.findByText(/想了解书中/);
  ask('此前问题');
  page.unmount();
  expect(api.stream.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  render(<Panel api={api} />);
  await act(async () => pending.resolve());
  expect(screen.queryByText(/此前|迟到/)).toBeNull();
  expect(input().value).toBe('');
});
