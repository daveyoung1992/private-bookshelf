import { Overlayer } from 'foliate-js/overlayer.js';
import { getWordRangeAt, type Point } from '@/utils/sel';
import { getCaretPosition, rangeBetweenPositions, toDocPoint, type SectionAnchor } from './crossDocSelection';

// A detached Range supplies geometry only. Never add it to window.getSelection():
// on iOS that would put the system edit menu and drag handles back on screen.
const name = 'pbs-touch-selection';
const installed = new WeakMap<Document, AbortController>();
const active = new WeakMap<Document, { range: Range; dismiss: () => void }>();
export const touchRange = (doc: Document) => active.get(doc);
export const usesTouchSelection = (doc: Document) => installed.has(doc);
export const detachTouchSelection = (doc: Document) => installed.get(doc)?.abort();

function wordAt(doc: Document, x: number, y: number) {
  const hit = getCaretPosition(doc, x, y);
  if (!hit || hit.node.nodeType !== Node.TEXT_NODE) return null;
  // A caret is between glyphs. Test both neighbouring words, particularly at
  // Chinese word boundaries, and reject carets snapped from the page margin.
  for (const offset of [hit.offset, hit.offset + 1, hit.offset - 1]) {
    const range = getWordRangeAt(hit.node, offset);
    if (range && Array.from(range.getClientRects()).some(rect =>
      x >= rect.left && x <= rect.right && y >= rect.top - 3 && y <= rect.bottom + 3)) return range;
  }
  return null;
}

type SelectionLayer = {
  add(key: string, range: Range, draw: typeof Overlayer.highlight, options: { color: string }): void;
  remove(key: string): void;
};

export function createTouchSelection(layerFor: (doc: Document) => unknown) {
  let layer: SelectionLayer | undefined;
  let current: Document | undefined;
  let cancelHold: (() => void) | undefined;
  const clear = () => {
    cancelHold?.();
    if (!current) return;
    layer?.remove(name);
    layer = undefined;
    current.defaultView?.CSS.highlights.delete(name);
    active.delete(current);
    current = undefined;
  };
  const paint = (doc: Document, range: Range, dismiss: () => void) => {
    const win = doc.defaultView;
    if (!win || !range.toString().trim()) return;
    if (current && current !== doc) clear();
    current = doc;
    active.set(doc, { range, dismiss });
    // WebKit can report a styled ::highlight in a paginated iframe yet paint no
    // pixels. Use the section's existing SVG layer, retaining CSS as a fallback.
    const next = layerFor(doc) as SelectionLayer | undefined;
    if (layer !== next) layer?.remove(name);
    layer = next;
    layer?.add(name, range, Overlayer.highlight, { color: '#3399ff' });
    doc.documentElement.toggleAttribute('data-pbs-selection-layer', !!layer);
    win.CSS.highlights.set(name, new win.Highlight(range));
  };
  const drag = (anchor: SectionAnchor, point: Point) => {
    const { doc } = anchor;
    const live = active.get(doc);
    if (!live) return null;
    const local = toDocPoint(doc, point);
    const caret = local && getCaretPosition(doc, local.x, local.y);
    const range = caret && rangeBetweenPositions(doc, anchor.pos, caret);
    if (range && !range.collapsed) paint(doc, range, live.dismiss);
    return active.get(doc)?.range ?? null;
  };
  const attach = (doc: Document, commit: (range: Range) => void, dismiss: () => void,
    isScrolled: () => boolean) => {
    const win = doc.defaultView;
    if (!win?.CSS?.highlights || !win.Highlight || !Intl.Segmenter ||
        (!doc.caretRangeFromPoint && !doc.caretPositionFromPoint)) return false;
    installed.get(doc)?.abort();
    const controller = new win.AbortController();
    const { signal } = controller;
    installed.set(doc, controller);
    const style = doc.createElement('style');
    style.textContent = `html, body, body *:not(input,textarea,[contenteditable],[contenteditable] *) {
      -webkit-touch-callout:none !important; -webkit-user-select:none !important; user-select:none !important;
    } html:not([data-pbs-selection-layer]) ::highlight(${name}) { background-color: rgba(60,151,255,.38); }`;
    doc.head.append(style);
    let timer: number | undefined;
    let start: Point | undefined;
    let held: Range | null = null;
    let tap: (() => void) | undefined;
    const cancel = () => {
      win.clearTimeout(timer);
      start = undefined;
      held = null;
      tap = undefined;
      if (cancelHold === cancel) cancelHold = undefined;
    };
    const reset = () => {
      cancel();
      if (current === doc) { clear(); dismiss(); }
    };
    const opts = { signal, capture: true, passive: false };
    const eligible = (target: EventTarget | null) => target instanceof win.Element &&
      !target.closest('a,button,input,textarea,select,[contenteditable],img,video,audio,table,sup,[role="button"]');
    doc.addEventListener('selectstart', event => {
      if (eligible(event.target)) event.preventDefault();
    }, opts);
    // Some WebKit selection paths bypass selectstart. A detached range never
    // needs a native selection, even when the browser creates one mid-gesture.
    doc.addEventListener('selectionchange', () => {
      const selection = doc.getSelection();
      if (!selection || selection.isCollapsed || !eligible(doc.activeElement ?? doc.body)) return;
      const node = selection.anchorNode;
      if (eligible(node?.nodeType === 1 ? node : node?.parentElement ?? null)) selection.removeAllRanges();
    }, opts);
    doc.addEventListener('touchstart', event => {
      reset();
      const touch = event.touches[0];
      if (!touch || event.touches.length !== 1 || !eligible(event.target)) return;
      // iOS may start its long-press recognizer before the JS hold timer fires.
      // In paginated mode the renderer already handles swipes via touch events.
      // Cancel only the browser default, then forward short stationary taps once.
      const target = event.target;
      if (!isScrolled() && event.cancelable && target instanceof win.Element) {
        event.preventDefault();
        if (event.defaultPrevented) tap = () => {
          if (!target.isConnected) return;
          const init = { bubbles: true, cancelable: true, view: win, detail: 1,
            clientX: touch.clientX, clientY: touch.clientY, screenX: touch.screenX, screenY: touch.screenY };
          for (const type of ['mousedown', 'mouseup', 'click']) {
            target.dispatchEvent(new win.MouseEvent(type, init));
          }
        };
      }
      start = { x: touch.clientX, y: touch.clientY };
      cancelHold = cancel;
      timer = win.setTimeout(() => {
        if (!start || !win.frameElement?.isConnected) return;
        tap = undefined;
        held = wordAt(doc, start.x, start.y);
        if (held) paint(doc, held, dismiss);
      }, 450);
    }, opts);
    doc.addEventListener('touchmove', event => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      if (!held) {
        if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 9) cancel();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const caret = getCaretPosition(doc, touch.clientX, touch.clientY);
      if (!caret || held.isPointInRange(caret.node, caret.offset)) return paint(doc, held, dismiss);
      const before = held.comparePoint(caret.node, caret.offset) < 0;
      const anchor = before ? { node: held.endContainer, offset: held.endOffset }
        : { node: held.startContainer, offset: held.startOffset };
      const range = rangeBetweenPositions(doc, anchor, caret);
      if (range) paint(doc, range, dismiss);
    }, opts);
    doc.addEventListener('touchend', event => {
      const range = held && active.get(doc)?.range;
      const end = event.changedTouches[0];
      const forward = start && end && Math.hypot(end.clientX - start.x, end.clientY - start.y) <= 9 ? tap : undefined;
      cancel();
      if (forward) queueMicrotask(forward);
      if (!range) return;
      event.preventDefault();
      commit(range);
    }, opts);
    doc.addEventListener('touchcancel', reset, opts);
    doc.addEventListener('contextmenu', event => {
      if (eligible(event.target)) event.preventDefault();
    }, opts);
    win.addEventListener('pagehide', () => controller.abort(), { signal });
    signal.addEventListener('abort', () => {
      reset();
      style.remove();
      doc.documentElement.removeAttribute('data-pbs-selection-layer');
      installed.delete(doc);
    });
    return true;
  };
  return { clear, attach, drag, hasRange: () => !!current };
}
