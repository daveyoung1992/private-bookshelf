import { Button, Checkbox, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useMediaQuery } from 'react-responsive';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';

export function SettingsPage({ title, back, children }: { title: string; back?: ReactNode; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef(title);
  useLayoutEffect(() => {
    if (previous.current !== title) heading.current?.focus();
    previous.current = title;
  }, [title]);
  return <section className='pbs-settings-section'>
    <header className='set-spread'><h1 ref={heading} tabIndex={-1}>{title}</h1>{back}</header>
    {children}
    <style>{styles}</style>
  </section>;
}

export function SettingsRow({ title, sub, onClick, href, disabled }: {
  title: string; sub: string; onClick?: () => void; href?: string; disabled?: boolean;
}) {
  const content = <><span><strong>{title}</strong><small>{sub}</small></span><ChevronRight size={18} aria-hidden /></>;
  return href ? <a className='set-row' href={href}>{content}</a>
    : <Button className='set-row' type='button' disabled={disabled} onClick={onClick}>{content}</Button>;
}

export function SettingsCheck({ checked, onChange, children, disabled, label }: {
  checked: boolean; onChange: (checked: boolean) => void; children: ReactNode; disabled?: boolean; label?: string;
}) {
  return <Checkbox className='set-check' checked={checked} onChange={onChange} disabled={disabled} aria-label={label}>
    <span className='set-square' aria-hidden>{checked && <Check size={15} />}</span>{children}
  </Checkbox>;
}

export function SettingsOptions({ title, children, defaultOpen = false, standalone = false }: {
  title: string; children: ReactNode; defaultOpen?: boolean; standalone?: boolean;
}) {
  return <Disclosure as='div' className={`set-options${standalone ? ' standalone' : ''}`} defaultOpen={defaultOpen}>
    <DisclosureButton className='set-disclosure'>{title}<ChevronDown size={18} aria-hidden /></DisclosureButton>
    <DisclosurePanel className='set-option-body'>{children}</DisclosurePanel>
  </Disclosure>;
}

const batch = 32;
type WindowData<T> = { items: readonly T[]; start: number; render: (item: T) => ReactNode };
function WindowRow<T>({ data, index, style }: ListChildComponentProps<WindowData<T>>) {
  return <div role='listitem' style={style} className='set-window-item' aria-posinset={data.start + index + 1} aria-setsize={data.items.length}>
    {data.render(data.items[data.start + index]!)}
  </div>;
}

// Bounded rows on desktop and incremental loading on narrow screens, as in the settings prototype.
export function SettingsWindow<T>({ items, label, rowHeight, height, render }: {
  items: readonly T[]; label: string; rowHeight: number; height: number; render: (item: T) => ReactNode;
}) {
  const mobile = useMediaQuery({ maxWidth: 879 });
  const [page, setPage] = useState(0);
  const [loaded, setLoaded] = useState(batch);
  const pages = Math.ceil(items.length / batch);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = mobile ? 0 : current * batch;
  const count = Math.min(items.length - start, mobile ? loaded : batch);
  if (!count) return null;
  return <div role='list' aria-label={label} className='set-window'>
    <FixedSizeList<WindowData<T>> key={`${mobile}-${current}`} width='100%' height={Math.min(count * rowHeight, height)}
      itemCount={count} itemSize={rowHeight} itemData={{ items, start, render }} overscanCount={4}
      onItemsRendered={({ visibleStopIndex }) => {
        if (mobile && count < items.length && visibleStopIndex >= count - 6) setLoaded((value) => Math.max(value, count + batch));
      }}>{WindowRow}</FixedSizeList>
    {!mobile && pages > 1 && <div className='set-spread'>
      <Button className='set-text neutral' disabled={!current} onClick={() => setPage(current - 1)}>上一页</Button>
      <small>{current + 1} / {pages}</small>
      <Button className='set-text neutral' disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一页</Button>
    </div>}
  </div>;
}

const styles = `
  .pbs-settings-section {
    --set-paper: #fcfbf7; --set-ink: #173e34; --set-line: #e4e4da; --set-green: #205b49;
    --set-muted: #526b64; --set-control: #cdd5ca; --set-input: #fffefa; --set-soft: #e9f1eb;
    --set-red: #af3025; display: grid; width: min(100%, 680px); gap: 16px; min-width: 0;
    grid-template-columns: minmax(0,1fr); color: var(--set-ink); overflow-wrap: anywhere;
    margin-inline-start: max(0px, calc((100% - 960px) / 2));
  }
  @media (prefers-color-scheme:dark) { .pbs-settings-section {
    --set-paper: var(--admin-paper); --set-ink: var(--admin-ink); --set-line: var(--admin-line);
    --set-green: var(--admin-green); --set-muted: var(--admin-muted); --set-control: var(--admin-control);
    --set-input: var(--admin-paper); --set-soft: var(--admin-soft); --set-red: var(--admin-red);
  } }
  .pbs-settings-section > header { flex-wrap:wrap; }
  .pbs-settings-section > header h1 { font-size: clamp(28px, 6vw, 34px); letter-spacing: -.035em; color: var(--set-ink); }
  .pbs-settings-section > header .set-text { font-size:14px; }
  .pbs-settings-section :is(.set-stack,.set-panel,.set-option-body) { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; min-width:0; }
  .pbs-settings-section .set-stack { gap:16px; }
  .pbs-settings-section .set-panel { background:var(--set-paper); border:1px solid var(--set-line); border-radius:14px; padding:14px; }
  .pbs-settings-section .set-panel h2 { font-size:17px; color:var(--set-ink); }
  .pbs-settings-section small { display:block; font-size:13px; color:var(--set-muted); }
  .pbs-settings-section .set-spread { display:flex; align-items:center; justify-content:space-between; gap:10px; min-width:0; }
  .pbs-settings-section .set-spread > * { min-width:0; }
  .pbs-settings-section .set-item { padding:8px 0; border-bottom:1px solid var(--set-line); min-width:0; }
  .pbs-settings-section .set-item:last-child { border-bottom:0; padding-bottom:0; }
  .pbs-settings-section .set-rule-group { min-width:0; }
  .pbs-settings-section .set-rule-group .set-item { padding:8px 0 12px; }
  .pbs-settings-section .set-rule-group .set-item + .set-item { padding-top:12px; }
  .pbs-settings-section .set-rule-group .set-item:last-child { padding-bottom:0; }
  .pbs-settings-section .set-actions { display:flex; gap:2px; flex-shrink:0; }
  .pbs-settings-section :is(button,a).set-text, .pbs-settings-section .set-disclosure, .pbs-settings-section .set-check,
  .pbs-settings-section :is(a,button).set-row, .pbs-settings-section .set-edit {
    display:flex; align-items:center; gap:8px; min-height:44px; padding:0 6px; border:0; background:transparent;
    color:var(--set-green); font:inherit; text-decoration:none; cursor:pointer;
  }
  .pbs-settings-section .set-text.neutral, .pbs-settings-section .set-edit, .pbs-settings-section .set-check { color:var(--set-ink); }
  .pbs-settings-section .set-text.danger { color:var(--set-red); }
  .pbs-settings-section .set-text { justify-content:center; }
  .pbs-settings-section .set-panel .set-row { margin-top:-4px; padding:12px 2px; min-height:70px; border-bottom:1px solid var(--set-line); border-radius:0; justify-content:space-between; text-align:left; color:var(--set-ink); width:100%; }
  .pbs-settings-section .set-row:last-child { border-bottom:0; }
  .pbs-settings-section .set-row small { margin-top:4px; }
  .pbs-settings-section .set-row svg { color:var(--set-muted); flex:none; }
  .pbs-settings-section .set-edit { flex:1; min-width:0; padding:4px 0; text-align:left; justify-content:space-between; }
  .pbs-settings-section .set-edit svg { flex:none; }
  .pbs-settings-section label.set-field { display:grid; gap:4px; color:var(--set-muted); font-size:14px; font-weight:400; }
  .pbs-settings-section label.set-field :is(input,select,textarea) { width:100%; min-width:0; min-height:44px; border:1px solid var(--set-control); border-radius:9px; padding:10px 12px; margin:0; background:var(--set-input); color:var(--set-ink); font:inherit; font-size:16px; }
  .pbs-settings-section label.set-field textarea { resize:vertical; }
  .pbs-settings-section label.set-field textarea.set-rule-text { min-height:44px; }
  .pbs-settings-section label.set-field textarea.set-rule-text[rows='1'] { resize:none; }
  .pbs-settings-section label.set-field input[type=file] { padding:10px; font-size:14px; }
  .pbs-settings-section input[type=file]::file-selector-button { min-height:44px; margin-right:8px; padding:0 10px; border:0; border-radius:6px; background:var(--set-soft); color:var(--set-ink); font:inherit; cursor:pointer; }
  .pbs-settings-section .set-check { width:fit-content; padding:0; text-align:left; flex-shrink:0; }
  .pbs-settings-section .set-square { flex:none; display:grid; place-items:center; width:22px; height:22px; border:1px solid #819e93; border-radius:6px; }
  .pbs-settings-section .set-check[data-checked] .set-square { background:#205b49; color:white; }
  .pbs-settings-section .set-options { border-top:1px solid var(--set-line); min-width:0; }
  .pbs-settings-section .set-options.standalone { background:var(--set-paper); border:1px solid var(--set-line); border-radius:14px; padding:0 14px; }
  .pbs-settings-section .set-disclosure { justify-content:space-between; width:100%; min-height:44px; text-align:left; padding:0 2px; }
  .pbs-settings-section .set-disclosure[data-open] svg { transform:rotate(180deg); }
  .pbs-settings-section .set-option-body { gap:10px; padding:4px 0 12px; }
  .pbs-settings-section .set-primary { min-height:44px; width:100%; padding:10px 14px; border:0; border-radius:13px; background:#205b49; color:white; font:inherit; font-weight:600; box-shadow:0 2px 4px #173e341a; cursor:pointer; }
  .pbs-settings-section .set-primary.red { background:#a82e27; }
  .pbs-settings-section .set-primary:disabled, .pbs-settings-section [data-disabled], .pbs-settings-section button:disabled { opacity:.46; cursor:default; }
  .pbs-settings-section .set-feedback, .pbs-settings-section .set-preview { display:grid; gap:8px; padding:12px; border-radius:10px; background:var(--set-soft); color:var(--set-green); }
  .pbs-settings-section .set-feedback.error { color:var(--set-red); background:var(--admin-error-bg,#fff0ec); }
  .pbs-settings-section .set-preview { max-height:240px; overflow:auto; color:var(--set-muted); }
  .pbs-settings-section .set-result { color:var(--set-muted); font-size:13px; }
  .pbs-settings-section .set-result.ready { color:var(--set-green); font-size:15px; }
  .pbs-settings-section .set-window-item { display:flex; flex-direction:column; justify-content:center; padding:0 3px 0 0; }
  .pbs-settings-section .set-window-item .set-item { border:0; padding:8px 0; }
  .pbs-settings-section .set-window-item .set-item span { overflow:hidden; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; }
  .pbs-settings-section .set-window-item .set-check { max-width:100%; }
  .pbs-settings-section pre { margin:0; font:inherit; white-space:pre-wrap; overflow-wrap:anywhere; }
  .pbs-settings-section :is(button,a,[role=checkbox],input,select,textarea):focus-visible { outline:2px solid #ad763a; outline-offset:2px; }
  .pbs-settings-section fieldset { border:0; margin:0; padding:0; min-width:0; }
  .pbs-settings-section .set-panel-fields { display:grid; gap:12px; }
  @media(min-width:600px) { .pbs-settings-section .set-panel { padding:20px; } }
`;
