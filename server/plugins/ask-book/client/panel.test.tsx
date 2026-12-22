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
function ask(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.click(send());
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
  expect(send().disabled).toBe(true);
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
