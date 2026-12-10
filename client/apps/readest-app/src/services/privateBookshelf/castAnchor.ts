import type { Chapter } from './types';

export type CastRange = { chapter: number; start: number; end: number; source: 'text' | 'heading' };
export type ReaderSentence = { chapter: number; mark: string; range: Range };

const compact = (text: string) => text.replace(/\s/gu, '');

export function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function indexText(text: string) {
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (!/\s/u.test(text[index]!)) offsets.push(index);
  }
  return offsets;
}

function isReaderDecoration(element: Element) {
  return element.hasAttribute('cfi-inert') || /^(style|script)$/i.test(element.localName);
}

function textNodes(root: Node): Text[] {
  const document = root.ownerDocument!;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        return isReaderDecoration(node as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
  return texts;
}

/** Align a whole chapter first, then locate by DOM position even for identical dialogue. */
export function createCastAnchor(document: Document, chapter: Chapter) {
  const body = document.body;
  if (!body) return () => null;
  const nodes = new WeakMap<Node, number>();
  let position = 0;
  const rendered = textNodes(body).map((node) => {
    nodes.set(node, position);
    const value = compact(node.data);
    position += value.length;
    return value;
  }).join('');
  const expected = compact(chapter.text);
  const title = compact(chapter.title);
  const firstElement = Array.from(body.children).find((element) => !isReaderDecoration(element));
  const generatedHeading = rendered !== expected && title && firstElement?.localName === 'h1' &&
    compact(firstElement.textContent ?? '') === title && rendered === title + expected ? title.length : 0;
  if (rendered !== expected && !generatedHeading) return () => null;
  const bodyOffsets = indexText(chapter.text);
  const titleOffsets = generatedHeading ? indexText(chapter.title) : [];

  function boundary(container: Node, offset: number) {
    if (!body!.contains(container)) return null;
    const element = container.nodeType === Node.ELEMENT_NODE ? container as Element : container.parentElement;
    if (element?.closest('[cfi-inert], style, script')) return null;
    const start = nodes.get(container);
    if (start !== undefined) return start + compact((container as Text).data.slice(0, offset)).length;
    const prefix = document.createRange();
    prefix.selectNodeContents(body!);
    prefix.setEnd(container, offset);
    return textNodes(prefix.cloneContents()).reduce((size, node) => size + compact(node.data).length, 0);
  }

  return (range: Range): CastRange | null => {
    const from = boundary(range.startContainer, range.startOffset);
    const to = boundary(range.endContainer, range.endOffset);
    if (from === null || to === null || from >= to || to > rendered.length) return null;
    const heading = to <= generatedHeading;
    if (!heading && from < generatedHeading) return null;
    const table = heading ? titleOffsets : bodyOffsets;
    const shift = heading ? 0 : generatedHeading;
    const start = table[from - shift];
    const last = table[to - shift - 1];
    if (start === undefined || last === undefined) return null;
    const end = last + 1;
    const text = heading ? chapter.title : chapter.text;
    if (splitsSurrogatePair(text, start) || splitsSurrogatePair(text, end)) return null;
    const selected = textNodes(range.cloneContents()).map((node) => compact(node.data)).join('');
    if (selected !== compact(text.slice(start, end))) return null;
    return { chapter: chapter.ordinal, start, end, source: heading ? 'heading' : 'text' };
  };
}
