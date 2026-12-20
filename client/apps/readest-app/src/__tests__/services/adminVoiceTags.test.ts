import { expect, test, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import type { TtsTag, TtsTagBindings, TtsTagTarget } from '@/services/privateBookshelf/types';

const tag: TtsTag = { id: 'warm', name: '温暖', category: '音质', required: false, aliases: ['暖声'], builtin: true };
const snapshot: TtsTagBindings = { tags: [tag], effective: [], inherited: [], added: [], removed: [], revision: 'rev1' };
const target: TtsTagTarget = { kind: 'character', id: 'role/甲', book_id: 'book/1', analysis_revision_id: 'rev&2' };
const host = { baseUrl: 'https://books.example.org' };

test('uses the admin tag contract with encoded coordinates, direct tag responses and ID-only bindings', async () => {
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.method && !String(_url).endsWith('/bindings') ? tag : snapshot));
  const api = new PrivateBookshelfApi({ host, session: () => ({ accessToken: 'access', refreshToken: 'refresh' }), fetchImpl });
  const signal = new AbortController().signal;
  expect(await api.adminVoiceTags(target, signal)).toEqual(snapshot);
  expect(await api.adminVoiceTags({ kind: 'account', id: 'tts' })).toEqual(snapshot);
  expect(await api.adminCreateVoiceTag('暖声')).toEqual(tag);
  expect(await api.adminUpdateVoiceTag(tag.id, true)).toEqual(tag);
  const binding = { target, added: [tag.id], removed: [], revision: snapshot.revision };
  expect(await api.adminSaveVoiceTagBindings(binding)).toEqual(snapshot);

  const [read, account, create, update, save] = fetchImpl.mock.calls;
  expect(new URL(String(read?.[0])).pathname).toBe('/api/admin/tts/tags');
  expect(Object.fromEntries(new URL(String(read?.[0])).searchParams)).toEqual(target);
  expect(read?.[1]).toMatchObject({ cache: 'no-store', signal });
  expect(Object.fromEntries(new URL(String(account?.[0])).searchParams)).toEqual({ kind: 'account', id: 'tts' });
  expect(create?.[1]?.method).toBe('POST');
  expect(JSON.parse(String(create?.[1]?.body))).toEqual({ name: '暖声' });
  expect(update?.[1]?.method).toBe('PUT');
  expect(JSON.parse(String(update?.[1]?.body))).toEqual({ id: 'warm', required: true });
  expect(new URL(String(save?.[0])).pathname).toBe('/api/admin/tts/tags/bindings');
  expect(save?.[1]?.method).toBe('PUT');
  expect(JSON.parse(String(save?.[1]?.body))).toEqual(binding);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access');
    expect(init?.redirect).toBe('error');
  }
});

test('does not send anonymous admin tag requests or automatically retry rejected writes', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'stale' }, { status: 409 }));
  const anonymous = new PrivateBookshelfApi({ host, session: () => null, fetchImpl });
  const binding = { target, added: [], removed: [], revision: 'old' };
  for (const work of [() => anonymous.adminVoiceTags(target), () => anonymous.adminCreateVoiceTag('暖声'),
    () => anonymous.adminUpdateVoiceTag(tag.id, true), () => anonymous.adminSaveVoiceTagBindings(binding)]) {
    await expect(work()).rejects.toMatchObject({ status: 401 });
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  const api = new PrivateBookshelfApi({ host, session: () => ({ accessToken: 'access', refreshToken: 'refresh' }), fetchImpl });
  await expect(api.adminSaveVoiceTagBindings(binding)).rejects.toMatchObject({ status: 409 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
