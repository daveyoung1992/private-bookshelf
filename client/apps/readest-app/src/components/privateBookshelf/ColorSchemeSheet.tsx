import { Button, Radio, RadioGroup } from '@headlessui/react';
import { Check, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useThemeStore } from '@/store/themeStore';
import { markThemeChoice } from '@/services/privateBookshelf/themeChoice';
import { activeScheme, COLOR_SCHEMES, readerPalette, shelfSchemeVars, type ColorScheme } from './colorSchemes';
import s from './Shelf.module.css';

/**
 * Unified 配色 bottom sheet (prototype): sits above the Dock, three-column
 * grid of serif preview cards, selecting applies immediately to the whole
 * app and the sheet stays open for comparison. Settings and in-book entry
 * points open this same sheet over the same themeStore state.
 */
export function ColorSchemeSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { themeColor, themeMode, isDarkMode, setThemeColor, setThemeMode } = useThemeStore();
  const current = activeScheme(themeColor, themeMode, isDarkMode);

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const panel = dialog.current;
    if (!panel || !open) return;
    // Keep the focused preview in view without moving the page behind it.
    panel.showModal();
    const selected = panel.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: 'nearest' });
    return () => panel.close();
  }, [open]);

  const pick = (scheme: ColorScheme | null) => {
    if (!scheme) return;
    setThemeColor(scheme.themeColor);
    setThemeMode(scheme.mode);
    markThemeChoice();
  };

  return (
    <dialog ref={dialog} style={shelfSchemeVars(themeColor, themeMode, isDarkMode)} className={s['sheetWrap']} data-testid='color-scheme-sheet'
      aria-label='配色' onCancel={onClose}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={s['sheet']}>
        <div className={s['sheetHandle']} aria-hidden='true' />
        <div className={s['sheetHead']}>
          <h2>配色</h2>
          <p>当前「{current?.label ?? '自定义'}」</p>
          <Button className={s['sheetClose']} aria-label='关闭' onClick={onClose}><X size={20} /></Button>
        </div>
        <RadioGroup value={current ?? null} onChange={pick} className={s['schemeGrid']} aria-label='配色方案'>
          {COLOR_SCHEMES.map((scheme) => {
            const t = scheme.tokens;
            const palette = readerPalette(scheme);
            const selected = current?.id === scheme.id;
            return (
              <Radio as='button' type='button' value={scheme}
                key={scheme.id} aria-label={scheme.label}
                data-scheme={scheme.id}
                className={`${s['schemeCard']} ${selected ? s['schemeCardOn'] : ''}`}
                style={{ borderColor: selected ? t.accent : undefined }}
                onClick={() => pick(scheme)}
              >
                <span className={s['schemePreview']} style={{ background: palette['base-100'], color: palette['base-content'] }} aria-hidden='true'>
                  <strong>退潮之后</strong>
                  <span>台风过后的第三天清晨，<mark style={{ background: t.hl, color: 'inherit' }}>海面</mark>平得像一张纸。</span>
                </span>
                <span className={s['schemeName']} style={{ background: t.surface, color: t.ink }}>
                  {scheme.label}
                  <span className={s['schemeDot']} style={{ background: t.accent }} aria-hidden='true' />
                </span>
                {selected && (
                  <span className={s['schemeCheck']} style={{ background: t.accent, color: t.onAccent }} aria-label='当前配色'>
                    <Check size={14} />
                  </span>
                )}
              </Radio>
            );
          })}
        </RadioGroup>
      </div>
    </dialog>
  );
}

/** Current scheme label + colour dot, for entry rows in Settings / detail. */
export function useCurrentScheme() {
  const { themeColor, themeMode, isDarkMode } = useThemeStore();
  const scheme = activeScheme(themeColor, themeMode, isDarkMode);
  return {
    scheme,
    label: scheme?.label ?? '自定义',
    dot: scheme?.tokens.accent,
  };
}
