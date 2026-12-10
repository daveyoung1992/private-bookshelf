import { describe, expect, it } from 'vitest';
import { createCastAnchor } from '@/services/privateBookshelf/castAnchor';
import type { Chapter } from '@/services/privateBookshelf/types';

function chapter(title: string, text: string): Chapter {
  return { id: 'c1', ordinal: 1, title, text, word_count: text.length };
}

function rangeFor(document: Document, element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range;
}

describe('book cast anchors', () => {
  it('maps the generated TXT heading and identical sentences at distinct UTF-16 positions', () => {
    const parsed = new DOMParser().parseFromString('<div cfi-inert="">跳到位置</div><h1>第一章</h1><p>好。</p><p>😀</p><p>好。</p>', 'text/html');
    const text = '  好。\n\n😀\n  好。';
    const locate = createCastAnchor(parsed, chapter('第一章', text));
    const [, heading, first, emoji, last] = Array.from(parsed.body.children);
    expect(locate(rangeFor(parsed, heading!))).toEqual({ chapter: 1, start: 0, end: 3, source: 'heading' });
    expect(locate(rangeFor(parsed, first!))).toEqual({ chapter: 1, start: 2, end: 4, source: 'text' });
    const picture = locate(rangeFor(parsed, emoji!))!;
    expect(text.slice(picture.start, picture.end)).toBe('😀');
    expect(locate(rangeFor(parsed, last!))?.start).toBe(text.lastIndexOf('好。'));
  });

  it('rejects half of a surrogate pair and a DOM range whose text changed after alignment', () => {
    const parsed = new DOMParser().parseFromString('<p>甲😀乙</p>', 'text/html');
    const node = parsed.querySelector('p')!.firstChild as Text;
    const locate = createCastAnchor(parsed, chapter('第一章', '甲😀乙'));
    const range = parsed.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 2);
    expect(locate(range)).toBeNull();
    range.setEnd(node, 3);
    expect(locate(range)).toEqual({ chapter: 1, source: 'text', start: 1, end: 3 });
    node.replaceData(1, 2, '🐈');
    range.setStart(node, 1);
    range.setEnd(node, 3);
    expect(locate(range)).toBeNull();
  });

  it('maps EPUB inline elements and confirms the whole chapter before assigning a role', () => {
    const parsed = new DOMParser().parseFromString('<h1>站台</h1><p><em>林舟</em>说：好的。</p>', 'text/html');
    const locate = createCastAnchor(parsed, chapter('不同的目录名', '站台\n林舟说：好的。'));
    expect(locate(rangeFor(parsed, parsed.querySelector('em')!))).toEqual({ chapter: 1, start: 3, end: 5, source: 'text' });
    const mismatch = createCastAnchor(parsed, chapter('不同的目录名', '站台\n别人说：好的。'));
    expect(mismatch(rangeFor(parsed, parsed.querySelector('p')!))).toBeNull();
  });
});
