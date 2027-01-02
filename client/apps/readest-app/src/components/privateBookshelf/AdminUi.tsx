import { adminMobileQuery, useAdminMobile } from './AdminMobile';
import { AdminMobileRows } from './AdminMobileRows';
import { Button } from '@headlessui/react';
import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { layoutStyles } from './AdminLayoutStyles';
import { adminTouchStyles } from './AdminTouchStyles';

export type AdminMutation = (work: () => Promise<unknown>, success: string) => Promise<boolean>;

export function AdminTitle({ title, description, actions, count }: {
  title: string;
  description?: string;
  actions?: ReactNode;
  count?: number;
}) {
  return <header className='pbs-admin-title'>
    <div><h1 tabIndex={-1}>{title}</h1>{count !== undefined && <small>{count}</small>}
      {description && <p>{description}</p>}</div>
    {actions && <div className='pbs-admin-actions'>{actions}</div>}
  </header>;
}

export function AdminEmpty({ children }: { children: ReactNode }) {
  return <p className='pbs-admin-empty'>{children}</p>;
}

export function AdminStatus({ active, children, warning }: { active: boolean; children: ReactNode; warning?: boolean }) {
  return <span className={`pbs-admin-status${warning ? ' warning' : active ? ' active' : ''}`}>{children}</span>;
}

// Slice data before building row controls, cover loaders and dialogs.
export function useAdminPage<T>(items: readonly T[], filterKey: string) {
  const mobile = useAdminMobile();
  const size = 30;
  const [selection, select] = useState({ filterKey, index: 0 });
  if (selection.filterKey !== filterKey) select({ filterKey, index: 0 });
  const pages = Math.ceil(items.length / size);
  const index = selection.filterKey === filterKey ? Math.max(0, Math.min(selection.index, pages - 1)) : 0;
  const pageRows = mobile ? items : items.slice(index * size, (index + 1) * size);
  const pagination = !mobile && pages > 1 && <div className='pbs-admin-actions'>
    <Button type='button' className='pbs-admin-button' disabled={!index}
      onClick={() => select({ filterKey, index: index - 1 })}>上一页</Button>
    <span role='status'>第 {index + 1} / {pages} 页 · 共 {items.length} 项</span>
    <Button type='button' className='pbs-admin-button' disabled={index + 1 >= pages}
      onClick={() => select({ filterKey, index: index + 1 })}>下一页</Button>
  </div>;
  function renderRows(keyOf: (item: T) => string | number, render: (item: T) => ReactNode, estimate?: number) {
    return mobile ? <AdminMobileRows key={filterKey} items={items} keyOf={keyOf} render={render} estimate={estimate} /> : pageRows.map(render);
  }
  return { pageRows, pagination, renderRows, mobile };
}

export function AdminTable({ headings, children }: { headings: string[]; children: ReactNode }) {
  // Keep real headers, row components, disclosure panels and form controls mounted across resizes.
  const labels = Object.fromEntries(headings.map((heading, index) => [`--col-${index + 1}`, JSON.stringify(heading)]));
  return <div className='pbs-admin-table' data-wide={headings.length >= 7}>
    <table style={labels as CSSProperties}>
      <thead><tr>{headings.map((heading) => <th key={heading} scope='col'>{heading}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function ConfirmAction({ label, confirm, children, disabled, onConfirm }: {
  label: string;
  confirm: string;
  children: ReactNode;
  disabled: boolean;
  onConfirm: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className='pbs-admin-confirm'>
    <Button type='button' className='pbs-admin-button danger' disabled={disabled} aria-expanded={open}
      onClick={() => setOpen(!open)}>{label}</Button>
    {open && <div className='pbs-admin-inset' role='group' aria-labelledby={id}>
      <p id={id}>{children}</p>
      <div className='pbs-admin-actions'>
        <Button type='button' className='pbs-admin-button' disabled={disabled} onClick={() => setOpen(false)}>取消</Button>
        <Button type='button' className='pbs-admin-button danger' disabled={disabled} onClick={async () => {
          if (await onConfirm()) setOpen(false);
        }}>{confirm}</Button>
      </div>
    </div>}
  </div>;
}

export function matchesSearch(query: string, ...values: Array<string | undefined>) {
  const term = query.trim().toLocaleLowerCase();
  return !term || values.some((value) => value?.toLocaleLowerCase().includes(term));
}

export function BookPicker({ books, selected, onChange }: {
  books: Array<{ id: string; title: string; author: string; enabled: boolean }>;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const visible = books.filter((book) => (!onlySelected || selected.includes(book.id)) &&
    matchesSearch(query, book.title, book.author));
  return <div className='pbs-admin-stack'>
    <div className='pbs-admin-toolbar'>
      <input type='search' aria-label='查找可选书籍' placeholder='搜索书名或作者' value={query}
        onChange={(event) => setQuery(event.target.value)} />
      <label className='pbs-admin-check'><input type='checkbox' checked={onlySelected}
        onChange={(event) => setOnlySelected(event.target.checked)} /> 仅显示已选（{selected.length}）</label>
    </div>
    {visible.length ? <div className='pbs-admin-options'>
      {visible.map((book) => <label className='pbs-admin-check' key={book.id}>
        <input type='checkbox' checked={selected.includes(book.id)} onChange={(event) => onChange(event.target.checked
          ? [...selected, book.id] : selected.filter((id) => id !== book.id))} />
        <span>{book.title}{book.author && <small> · {book.author}</small>}{!book.enabled && <small> · 未上架</small>}</span>
      </label>)}
    </div> : <AdminEmpty>{books.length ? '没有符合条件的书籍。' : '书库暂无书籍。'}</AdminEmpty>}
  </div>;
}

// Headless UI renders comboboxes and cast dialogs in portals outside the page root.
const themeRoots = '.pbs-admin, .pbs-model-options, .pbs-cast-dialog-root';
const theme = `
  ${themeRoots} {
    color-scheme: var(--pbs-chrome-scheme, light);
    --admin-bg: var(--pbs-chrome-bg, #f1e7d2); --admin-paper: var(--pbs-chrome-surface, #faf2df);
    --admin-ink: var(--pbs-chrome-ink, #3c3122); --admin-muted: var(--pbs-chrome-sub, #75644a);
    --admin-line: var(--pbs-chrome-line, #dfd0ae); --admin-control: color-mix(in srgb, var(--admin-muted) 46%, var(--admin-paper));
    --admin-green: var(--pbs-chrome-accent, #12685a); --admin-primary: light-dark(var(--admin-green), #146d5b);
    --admin-hover: color-mix(in srgb, var(--admin-primary) 85%, black);
    --admin-soft: var(--pbs-chrome-accent-soft, #e6dcbc); --admin-subtle: var(--pbs-chrome-surface2, #eadfc6);
    --admin-red: light-dark(#9b302c, #ffb4a9); --admin-error-bg: light-dark(#fff0ec, #452725);
    --admin-warn: light-dark(#8a4316, #ffca8d); --admin-warn-bg: light-dark(#fff1df, #47331f);
    --admin-focus: var(--admin-green); --pbs-source-link: var(--admin-green);
  }
  .pbs-admin {
    color: var(--admin-ink); font: 15px/1.55 system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
    overflow-wrap: anywhere; text-align: start;
  }
  .pbs-admin, .pbs-admin *, .pbs-admin *::before, .pbs-admin *::after { box-sizing: border-box; }
  .pbs-admin :where(a, button, summary, select, input:not([type=checkbox],[type=radio]), label:has(input:is([type=checkbox],[type=radio]))) {
    min-height: 44px; min-width: 44px; max-width: 100%;
  }
  .pbs-admin a { display: inline-flex; align-items: center; color: var(--admin-green); text-underline-offset: .18em; text-decoration: underline; }
  .pbs-admin button, .pbs-admin summary { cursor: pointer; }
  .pbs-admin summary { padding-block: 10px; color: var(--admin-green); font-weight: 600; }
  .pbs-admin p { margin: 0; }
  .pbs-admin small { color: var(--admin-muted); font-size: .87em; }
  .pbs-admin :is(h1,h2,h3) { margin: 0; font-weight: 700; line-height: 1.35; }
  .pbs-admin h1 { font-size: clamp(26px, 3vw, 30px); }
  .pbs-admin h2 { font-size: 18px; }
  .pbs-admin h3 { font-size: 16px; }
  .pbs-admin :focus-visible { outline: 2px solid var(--admin-focus); outline-offset: 2px; }
  .pbs-admin h1[tabindex='-1']:focus { outline: none; }
  .pbs-admin [hidden] { display: none !important; }
  .pbs-admin :is(audio,img,progress,meter,pre) { max-width: 100%; }
  .pbs-admin pre { white-space: pre-wrap; }
  .pbs-admin :is(progress,meter) { accent-color: var(--admin-green); }
  .pbs-admin-title { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
  .pbs-admin-title h1 { display: inline; vertical-align: middle; }
  .pbs-admin-title small { margin-left: 10px; vertical-align: middle; font-size: 15px; }
  .pbs-admin-title p { margin-top: 6px; color: var(--admin-muted); }
  .pbs-admin-grid, .pbs-admin-form-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 16px; align-items: start; }
  .pbs-admin-grid.detail { grid-template-columns: minmax(0,5fr) minmax(0,3fr); }
  .pbs-admin-grid.metrics { margin-bottom: 16px; }
  .pbs-admin-grid.metrics, .pbs-admin-grid:has(> .pbs-admin-metric) {
    grid-template-columns: repeat(auto-fit,minmax(min(100%,180px),1fr)); align-items: stretch;
  }
  .pbs-admin-metric { display: grid; align-content: start; gap: 6px; font-variant-numeric: tabular-nums; }
  .pbs-admin-metric strong { font-size: clamp(22px,3vw,32px); color: var(--admin-green); }
  .pbs-admin-metric h2 { font-size: 15px; color: var(--admin-muted); }
  .pbs-admin-panel, .pbs-admin-inset {
    min-width: 0; border: 1px solid var(--admin-line); border-radius: 14px; padding: 20px;
    background: var(--admin-paper); color: var(--admin-ink);
  }
  .pbs-admin-panel + .pbs-admin-panel { margin-top: 16px; }
  :is(.pbs-admin-grid,.pbs-admin-stack) > .pbs-admin-panel { margin-top: 0; }
  .pbs-admin-inset { padding: 14px; border-radius: 10px; background: var(--admin-subtle); }
  .pbs-admin-stack, .pbs-admin-field { display: grid; grid-template-columns: minmax(0,1fr); gap: 14px; min-width: 0; }
  .pbs-admin-toolbar, .pbs-admin-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
  :is(.pbs-admin-toolbar,.pbs-admin-actions,.pbs-admin-stack,.pbs-admin-grid,.pbs-admin-title) > * { min-width: 0; max-width: 100%; }
  .pbs-admin-caption { color: var(--admin-muted); font-size: 14px; }
  .pbs-admin-field { gap: 6px; font-weight: 600; }
  .pbs-admin fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
  .pbs-admin input:not([type=checkbox],[type=radio]), .pbs-admin select, .pbs-admin textarea {
    min-width: 0; width: 100%; max-width: 100%; min-height: 44px; padding: 8px 11px; border: 1px solid var(--admin-control);
    border-radius: 9px; background: var(--admin-paper); color: var(--admin-ink); font: inherit; font-size: 16px;
  }
  .pbs-admin select:not([multiple]), .pbs-cast-dialog-panel select:not([multiple]) {
    -webkit-appearance: none; appearance: none; min-height:44px; padding: 8px 34px 8px 12px;
    border-radius: 12px; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 18 18'%3E%3Cpath d='M4 7l5 5 5-5' stroke='%23586d66' fill='none' stroke-width='1.7'/%3E%3C/svg%3E");
    background-size:18px; background-position: right 10px center; background-repeat:no-repeat;
  }
  .pbs-admin input::placeholder, .pbs-admin textarea::placeholder { color: var(--admin-muted); opacity: 1; }
  .pbs-admin input:is([type=checkbox],[type=radio]) { accent-color: var(--admin-primary); width: 20px; height: 20px; flex: none; }
  .pbs-admin textarea { min-height: 94px; resize: vertical; }
  .pbs-admin .pbs-admin-toolbar > :is(input,select) { width: auto; }
  .pbs-admin .pbs-admin-toolbar > input[type=search] { flex: 1 1 200px; }
  .pbs-admin-check { display: flex; gap: 8px; align-items: center; width: fit-content; padding-block: 4px; }
  .pbs-admin-options { display: grid; max-height: 280px; overflow: auto; padding-inline: 4px; }
  .pbs-admin .pbs-admin-button, .pbs-admin .txt-import button {
    display: inline-flex; align-items: center; justify-content: center; gap: 7px; width: fit-content; min-height: 44px; min-width: 44px;
    padding: 7px 14px; border: 1px solid var(--admin-line); border-radius: 999px; background: var(--admin-paper);
    color: var(--admin-green); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer;
  }
  .pbs-admin :is(.pbs-admin-button:hover,.pbs-admin-button[aria-expanded=true],.txt-import .txt-secondary:hover) { background: var(--admin-soft); }
  .pbs-admin .pbs-admin-button.primary, .pbs-admin .txt-import button:not(.txt-secondary,.pbs-admin-button) {
    background: var(--admin-primary); color: #fff; border-color: var(--admin-primary);
  }
  .pbs-admin .pbs-admin-button.primary:hover, .pbs-admin .txt-import button:not(.txt-secondary,.pbs-admin-button):hover { background: var(--admin-hover); }
  .pbs-admin .pbs-admin-button.danger { color: var(--admin-red); }
  .pbs-admin button:disabled { opacity: .6; cursor: default; }
  .pbs-admin-cover { margin: 0; text-align: center; color: var(--admin-muted); }
  .pbs-admin-cover img { display: block; width: 112px; height: 150px; object-fit: contain; background: var(--admin-bg); border: 1px solid var(--admin-line); border-radius: 8px; }
  .pbs-admin-cover figcaption { margin-top: 4px; }
  .pbs-admin-status { display: inline-block; border-radius: 6px; padding: 4px 9px; background: var(--admin-subtle); color: var(--admin-muted); font-size: 12px; font-weight: 650; }
  .pbs-admin-status.active { background: var(--admin-soft); color: var(--admin-green); }
  .pbs-admin-status.warning, .pbs-book-status .pbs-admin-status:not(.active) { color: var(--admin-warn); background: var(--admin-warn-bg); }
  .pbs-admin-empty { padding: 22px 12px; text-align: center; color: var(--admin-muted); }
  .pbs-admin-message { padding: 12px 14px; border-radius: 10px; background: var(--admin-soft); color: var(--admin-green); }
  .pbs-admin-message.error { background: var(--admin-error-bg); color: var(--admin-red); }
  .pbs-admin-feedback:not(:empty) { display: grid; gap: 8px; margin-bottom: 16px; }
  .pbs-admin-confirm .pbs-admin-inset { display: grid; gap: 10px; margin-top: 10px; }
  @media (max-width: 1000px) {
    .pbs-admin-grid.detail, .pbs-admin-grid { grid-template-columns: minmax(0,1fr); }
  }
  @media ${adminMobileQuery} {
    .pbs-admin-title { margin-bottom: 16px; }
    .pbs-admin-panel { padding: 14px; }
    .pbs-admin-grid.metrics, .pbs-admin-grid:has(> .pbs-admin-metric) {
      gap: 10px; grid-template-columns: repeat(auto-fit,minmax(min(100%,144px),1fr));
    }
    .pbs-admin-metric { padding: 12px; }
    .pbs-admin-toolbar > select { flex: 1 1 120px; }
  }
  @media (max-width: 540px) {
    .pbs-admin-form-grid { grid-template-columns: minmax(0,1fr); }
    .pbs-admin-inset { padding: 12px; }
  }
`;

const columnLabels = Array.from({ length: 12 }, (_, index) =>
  `.pbs-admin-table td:nth-child(${index + 1})::before { content: var(--col-${index + 1}) / ''; }`).join('\n');

const tables = `
  .pbs-admin-table { position: relative; min-width: 0; container: admin-table / inline-size; }
  .pbs-admin-table[data-wide=true] { container-name: admin-table admin-wide; }
  .pbs-admin-table table { width: 100%; border-collapse: collapse; text-align: start; font-size: 14px; }
  .pbs-admin-table :is(th,td) { padding: 11px 10px; border-bottom: 1px solid var(--admin-line); text-align: start; vertical-align: middle; }
  .pbs-admin-table th { background: var(--admin-subtle); color: var(--admin-muted); font-size: 13px; }
  .pbs-admin-table tr:last-child td { border-bottom: 0; }
  .pbs-admin-table tbody tr:hover { background: color-mix(in srgb, var(--admin-subtle) 55%, transparent); }
  .pbs-admin .pbs-voice-visibility select { flex: 1 1 108px; }
  @container admin-table (max-width: 660px) {
    ${summaryRows()}
    .pbs-admin-table td[style*='nowrap'] { white-space: normal !important; }
    .pbs-account-voices tr:has(td[colspan]) { background: var(--admin-subtle); border-radius: 10px; }
  }
  @container admin-wide (max-width: 920px) {
    ${summaryRows()}
    .pbs-task-board .pbs-admin-table tbody > tr { grid-template-columns: repeat(auto-fit,minmax(min(47%,160px),1fr)); gap: 8px; }
    .pbs-task-board .pbs-admin-table td:first-child { grid-column: 1 / -1; }
    .pbs-task-board .pbs-admin-table td:not(:first-child) { padding: 6px; border-radius: 8px; background: var(--admin-subtle); }
    .pbs-task-board .pbs-admin-table td:not(:first-child)::before { display: block; float: none; margin: 0 0 4px; width: auto; }
  }
`;

function summaryRows() {
  return `
    .pbs-admin-table table, .pbs-admin-table tbody { display: block; }
    .pbs-admin-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .pbs-admin-table tbody > tr { display: grid; grid-template-columns: minmax(0,1fr); padding: 12px 0; border-bottom: 1px solid var(--admin-line); }
    .pbs-admin-table tbody > tr:last-child { border-bottom: 0; }
    .pbs-admin-table td { --label: min(32cqi,112px); display: flow-root; min-width: 0; padding: 5px 0 5px var(--label); border: 0; }
    .pbs-admin-table td::before {
      float: inline-start; margin: 2px 0 0 calc(-1 * var(--label)); width: calc(var(--label) - 8px);
      color: var(--admin-muted); font-size: 12px; line-height: 1.35;
    }
    ${columnLabels}
    .pbs-admin-table td:first-child, .pbs-admin-table td[colspan] { padding-inline-start: 0; }
    .pbs-admin-table td:first-child:not([colspan]) { font-size: 16px; font-weight: 650; }
    .pbs-admin-table td:is(:first-child,[colspan])::before, .pbs-admin-table td:empty { display: none; }
  `;
}

const integrations = `
  .pbs-model-control { position: relative; }
  .pbs-admin .pbs-model-control input { padding-inline-end: 48px; }
  .pbs-model-control button {
    position: absolute; inset-block: 0; inset-inline-end: 0; width: 44px;
    display: grid; place-items: center; padding: 0; border: 0; border-radius: 9px;
    background: transparent; color: var(--admin-muted); cursor: pointer;
  }
  .pbs-model-control button::before {
    content: ''; width: 8px; height: 8px; border-inline-end: 1.5px solid currentColor;
    border-block-end: 1.5px solid currentColor; transform: translateY(-2px) rotate(45deg);
  }
  .pbs-model-control button[aria-expanded='true']::before { transform: translateY(2px) rotate(225deg); }
  .pbs-model-options {
    --anchor-gap: 6px; --anchor-padding: 12px;
    z-index: 100; box-sizing: border-box; width: var(--input-width);
    max-width: calc(100vw - 24px); max-height: min(280px, 45dvh);
    overflow-y: auto; overscroll-behavior: contain; padding: 4px; border: 1px solid var(--admin-line);
    border-radius: 9px; background: var(--admin-paper); color: var(--admin-ink);
    box-shadow: 0 8px 24px #192d2626; font: 14px/1.45 system-ui, sans-serif;
  }
  .pbs-model-options [role='option'] { min-height: 44px; padding: 8px 10px; border-radius: 5px; cursor: pointer; overflow-wrap: anywhere; }
  .pbs-model-options small { display: block; margin-top: 2px; color: var(--admin-muted); font-size: 12px; }
  .pbs-model-options [data-selected] { color: var(--admin-green); font-weight: 600; }
  .pbs-model-options [data-focus] { background: var(--admin-soft); }
  .pbs-model-options [data-disabled] { opacity: .6; cursor: default; }
  .pbs-model-empty { padding: 8px 10px; color: var(--admin-muted); }
  .pbs-admin .txt-import { max-width: none; color: var(--admin-ink); }
  .pbs-admin .txt-import :is(h3,p) { margin-block: 8px; }
  .pbs-admin .txt-import fieldset { margin-block: 12px; }
  .pbs-admin .txt-import :is(.txt-confirm,.txt-filename,.txt-sample,.txt-trace details) { border-color: var(--admin-line); background: var(--admin-subtle); }
  .pbs-admin .txt-import [role=alert] { color: var(--admin-red); }
  .pbs-admin .pbs-cast-panel .pbs-cast-search, .pbs-admin .pbs-cast-panel .pbs-cast-column-head {
    background: var(--admin-subtle); border-color: var(--admin-line);
  }
  .pbs-admin .pbs-cast-panel .pbs-cast-search input { padding: 0; background: transparent; }
  .pbs-admin .pbs-cast-list .pbs-cast-icon.save, .pbs-cast-dialog-root .pbs-cast-dialog-panel .pbs-cast-button.primary {
    border-color: var(--admin-primary); background: var(--admin-primary);
  }
  .pbs-admin .pbs-cast-list .pbs-cast-row-error, .pbs-cast-dialog-root .pbs-cast-dialog-error { background: var(--admin-error-bg); }
  .pbs-admin .pbs-cast-panel .pbs-cast-dirty { color: var(--admin-warn); background: var(--admin-warn-bg); }
  .pbs-admin .pbs-cast-list .pbs-cast-icon, .pbs-cast-dialog-root :is(button,input,textarea),
  .pbs-cast-editor .pbs-cast-button { min-width: 44px; min-height: 44px; }
  .pbs-admin .pbs-cast-panel .pbs-cast-enable { background: var(--admin-soft); border: 0; }
  .pbs-admin .pbs-cast-panel .pbs-cast-disclosure > summary { padding-block: 10px; }
  @media (max-width: 720px) {
    .pbs-admin .pbs-cast-panel { padding: 0; border: 0; }
    .pbs-admin .pbs-cast-panel .pbs-cast-list { border: 0; padding: 0; }
    .pbs-admin .pbs-cast-panel .pbs-cast-row { padding-block: 14px; }
    .pbs-admin .pbs-cast-panel .pbs-cast-search { width: 100%; }
    .pbs-admin .pbs-cast-panel .pbs-cast-enable .pbs-admin-button { width: fit-content; }
  }
  @media (prefers-reduced-motion: reduce) {
    .pbs-admin .pbs-cast-list .pbs-cast-spin { animation: none; }
  }
`;

export function AdminStyles() {
  return <style>{theme + tables + integrations + layoutStyles + adminTouchStyles}</style>;
}
