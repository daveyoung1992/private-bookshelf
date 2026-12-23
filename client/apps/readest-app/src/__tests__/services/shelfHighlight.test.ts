import { afterEach, expect, it, vi } from 'vitest';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveCurrentUser } from '@/services/privateBookshelf/session';
import { setShelfPreferences } from '@/services/privateBookshelf/shelfPreferences';
import { PrivateBookshelfTTSClient } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { registerPrivateBookshelfTTSClient, unregisterPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { TTSController } from '@/services/tts/TTSController';
import type { FoliateView } from '@/types/view';

afterEach(() => {
  unregisterPrivateBookshelfTTSClient();
  localStorage.clear();
});

it('redraws the active range for paragraph and sentence choices and clears it when highlighting is off', async () => {
  saveHostConfig('https://example.test');
  saveCurrentUser({ id: 'reader', username: 'reader', display_name: '', role: 'member', policy: 'all', age_limit: null, include_unknown: false });
  const text = 'First sentence. Second sentence.';
  const doc = new DOMParser().parseFromString(`<p>${text}</p>`, 'text/html');
  const painted: string[] = [];
  const overlayer = { add: vi.fn((_key: string, range: Range) => painted.push(range.toString())), remove: vi.fn() };
  const view = {
    tts: null,
    book: { sections: [{ id: 'OPS/chapter-1.xhtml', createDocument: async () => doc }] },
    language: { isCJK: false, canonical: 'en' },
    renderer: { primaryIndex: 0, getContents: () => [{ doc, index: 0, overlayer }] },
    getCFI: (_index: number, range: Range) => range.toString(),
    resolveCFI: (cfi: string) => ({ anchor: () => {
      const node = doc.querySelector('p')!.firstChild!;
      const range = doc.createRange();
      const start = text.indexOf(cfi);
      range.setStart(node, start);
      range.setEnd(node, start + cfi.length);
      return range;
    } }),
  } as unknown as FoliateView;
  const client = new PrivateBookshelfTTSClient({} as PrivateBookshelfApi);
  vi.spyOn(client, 'init').mockResolvedValue(true);
  vi.spyOn(client, 'getAllVoices').mockResolvedValue([{ id: 'v1', name: 'Voice', lang: 'en' }]);
  vi.spyOn(client, 'stop').mockResolvedValue(undefined);
  registerPrivateBookshelfTTSClient(async () => client);
  const controller = new TTSController(null, view);
  try {
    await controller.init();
    await controller.initViewTTS();
    view.tts?.start();
    controller.dispatchSpeakMark({ name: '0', text: 'First sentence.', offset: 0, language: 'en' });
    expect(painted.at(-1)?.trim()).toBe('First sentence.');
    setShelfPreferences({ highlight: 'paragraph' });
    expect(painted.at(-1)).toBe(text);
    setShelfPreferences({ highlight: 'off' });
    expect(overlayer.remove).toHaveBeenCalledWith('tts-highlight');
    const count = painted.length;
    controller.reapplyCurrentHighlight();
    expect(painted).toHaveLength(count);
    setShelfPreferences({ highlight: 'sentence' });
    expect(painted.at(-1)?.trim()).toBe('First sentence.');
  } finally { await controller.shutdown(); }
});
