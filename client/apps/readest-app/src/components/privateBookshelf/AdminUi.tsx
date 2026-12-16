import { useId, useState, type ReactNode } from 'react';

export type AdminMutation = (work: () => Promise<unknown>, success: string) => Promise<boolean>;

export function AdminTitle({ title, description, actions }: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return <header className='pbs-admin-title'>
    <div><h1 tabIndex={-1}>{title}</h1>{description && <p>{description}</p>}</div>
    {actions && <div className='pbs-admin-actions'>{actions}</div>}
  </header>;
}

export function AdminEmpty({ children }: { children: ReactNode }) {
  return <p className='pbs-admin-empty'>{children}</p>;
}

export function AdminStatus({ active, children }: { active: boolean; children: ReactNode }) {
  return <span className={active ? 'pbs-admin-status active' : 'pbs-admin-status'}>{children}</span>;
}

export function AdminTable({ headings, children }: { headings: string[]; children: ReactNode }) {
  return <div className='pbs-admin-table-scroll' role='region' aria-label='表格，可横向滚动' tabIndex={0}>
    <table><thead><tr>{headings.map((heading) => <th key={heading} scope='col'>{heading}</th>)}</tr></thead>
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
    <button type='button' className='pbs-admin-button danger' disabled={disabled} aria-expanded={open}
      onClick={() => setOpen(!open)}>{label}</button>
    {open && <div className='pbs-admin-inset' role='group' aria-labelledby={id}>
      <p id={id}>{children}</p>
      <div className='pbs-admin-actions'>
        <button type='button' className='pbs-admin-button' disabled={disabled} onClick={() => setOpen(false)}>取消</button>
        <button type='button' className='pbs-admin-button danger' disabled={disabled} onClick={async () => {
          if (await onConfirm()) setOpen(false);
        }}>{confirm}</button>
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

export function AdminStyles() {
  return <style jsx global>{`
    body:has(.pbs-admin) {
      margin: 0;
      --admin-bg: #f2f1ea;
      --admin-paper: #fffefa;
      --admin-ink: #202c26;
      --admin-muted: #59675e;
      --admin-line: #dce1d6;
      --admin-green: #254f3e;
      --admin-soft: #e8efe6;
      --admin-red: #923934;
    }
    .pbs-admin {
      color-scheme: light;
      display: grid;
      grid-template-columns: 224px minmax(0, 1fr);
      min-height: 100dvh;
      background: var(--admin-bg);
      color: var(--admin-ink);
      font: 14px/1.55 Inter, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
      overflow-wrap: anywhere;
    }
    .pbs-admin *, .pbs-admin *::before, .pbs-admin *::after { box-sizing: border-box; }
    .pbs-admin a { color: var(--admin-green); text-decoration: underline; text-underline-offset: .15em; }
    .pbs-admin p { margin: 0; }
    .pbs-admin small { color: var(--admin-muted); font-size: .86em; }
    .pbs-admin h1, .pbs-admin h2, .pbs-admin h3 { margin: 0; font-weight: 700; line-height: 1.25; }
    .pbs-admin h1 { font-size: clamp(25px, 4vw, 34px); }
    .pbs-admin h1[tabindex='-1']:focus { outline: none; }
    .pbs-admin h2 { font-size: 18px; }
    .pbs-admin h3 { font-size: 15px; }
    .pbs-admin :focus-visible { outline: 2px solid #608d72; outline-offset: 3px; }
    .pbs-admin [hidden] { display: none !important; }
    .pbs-admin-sidebar {
      position: sticky; top: 0; height: 100dvh; overflow-y: auto;
      display: flex; flex-direction: column; padding: 24px 17px; background: #192d26; color: #eaf1eb;
    }
    .pbs-admin-brand { display: flex; align-items: center; gap: 12px; padding: 0 8px; margin-bottom: 28px; font-size: 17px; }
    .pbs-admin-brand small { display: block; color: #c4d3c9; font-size: 12px; }
    .pbs-admin-mark {
      display: grid; place-items: center; width: 37px; height: 37px; flex: 0 0 auto;
      border: 1px solid #94ab9c; border-radius: 8px; color: #f4ddac; font: 22px Georgia, serif;
    }
    .pbs-admin-nav { display: grid; gap: 4px; }
    .pbs-admin-nav a {
      display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 8px 14px;
      color: #d5e1d8; text-decoration: none; border-radius: 8px; white-space: nowrap;
    }
    .pbs-admin-nav a[aria-current], .pbs-admin-nav a:hover { background: #334e41; color: #fff; }
    .pbs-admin-sidefoot { margin-top: auto; padding: 16px 8px 0; }
    .pbs-admin-sidefoot a { color: #eaf1eb; }
    .pbs-admin-main { min-width: 0; }
    .pbs-admin-top a { color: var(--admin-green) !important; }
    .pbs-admin-top {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
      min-height: 62px; padding: 10px clamp(16px, 3vw, 36px); border-bottom: 1px solid var(--admin-line);
      background: var(--admin-paper); color: var(--admin-muted);
    }
    .pbs-admin-content { max-width: 1440px; margin: 0 auto; padding: 32px clamp(16px, 3vw, 36px) 48px; }
    .pbs-admin-title { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: end; gap: 12px; margin-bottom: 24px; }
    .pbs-admin-title p { margin-top: 10px; color: var(--admin-muted); }
    .pbs-admin-grid, .pbs-admin-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; }
    .pbs-admin-grid.detail { grid-template-columns: minmax(0, 5fr) minmax(0, 3fr); }
    .pbs-admin-grid.metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); margin-bottom: 16px; }
    .pbs-admin-metric { display: grid; gap: 8px; }
    .pbs-admin-metric strong { font-size: 32px; color: var(--admin-green); }
    .pbs-admin-panel, .pbs-admin-inset { min-width: 0; border: 1px solid var(--admin-line); border-radius: 12px; padding: 20px; background: var(--admin-paper); }
    .pbs-admin-panel + .pbs-admin-panel { margin-top: 16px; }
    .pbs-admin-grid > .pbs-admin-panel { margin-top: 0; }
    .pbs-admin-inset { padding: 14px; }
    .pbs-admin-stack { display: grid; gap: 14px; min-width: 0; }
    .pbs-admin-toolbar, .pbs-admin-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .pbs-admin-caption { color: var(--admin-muted); }
    .pbs-admin-field { display: grid; gap: 6px; font-weight: 600; min-width: 0; }
    .pbs-admin fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
    .pbs-admin input:not([type=checkbox]), .pbs-admin select, .pbs-admin textarea {
      min-width: 0; max-width: 100%; min-height: 42px; padding: 8px 11px; border: 1px solid #c8d2c3;
      border-radius: 8px; background: var(--admin-paper); color: var(--admin-ink); font: inherit; font-size: 16px;
    }
    .pbs-admin input:where(:not([type=checkbox])), .pbs-admin select, .pbs-admin textarea { width: 100%; }
    .pbs-admin input::placeholder, .pbs-admin textarea::placeholder { color: var(--admin-muted); opacity: 1; }
    .pbs-admin input[type=checkbox] { accent-color: var(--admin-green); width: 16px; height: 16px; flex: 0 0 auto; }
    .pbs-admin textarea { min-height: 94px; resize: vertical; }
    .pbs-admin-toolbar { min-width: 0; }
    .pbs-admin-toolbar input, .pbs-admin-toolbar select { width: auto; min-width: 0; max-width: 100%; }
    .pbs-admin-check { display: flex; gap: 8px; align-items: center; width: fit-content; padding-block: 4px; }
    .pbs-admin-options { display: grid; max-height: 250px; overflow: auto; padding-inline: 4px; }
    .pbs-admin-options .pbs-admin-check { min-height: 34px; }
    .pbs-model-control { position: relative; }
    .pbs-admin .pbs-model-control input { padding-inline-end: 44px; }
    .pbs-model-control button {
      position: absolute; inset-block: 1px; inset-inline-end: 1px; width: 40px;
      display: grid; place-items: center; padding: 0; border: 0; border-radius: 7px;
      background: transparent; color: var(--admin-muted); cursor: pointer;
    }
    .pbs-model-control button::before {
      content: ''; width: 8px; height: 8px; border-inline-end: 1.5px solid currentColor;
      border-block-end: 1.5px solid currentColor; transform: translateY(-2px) rotate(45deg);
    }
    .pbs-model-control button[aria-expanded='true']::before { transform: translateY(2px) rotate(225deg); }
    .pbs-model-options {
      --anchor-gap: 6px;
      --anchor-padding: 12px;
      z-index: 100; box-sizing: border-box; width: var(--input-width);
      max-width: calc(100vw - 24px); max-height: min(280px, 45dvh);
      overflow-y: auto; overscroll-behavior: contain; padding: 4px; border: 1px solid var(--admin-line);
      border-radius: 9px; background: var(--admin-paper); color: var(--admin-ink);
      box-shadow: 0 8px 24px #192d2626; font: 14px/1.45 Inter, system-ui, sans-serif;
    }
    .pbs-model-options [role='option'] { padding: 8px 10px; border-radius: 5px; cursor: pointer; overflow-wrap: anywhere; }
    .pbs-model-options small { display: block; margin-top: 2px; color: var(--admin-muted); font-size: 12px; }
    .pbs-model-options [data-selected] { color: var(--admin-green); font-weight: 600; }
    .pbs-model-options [data-focus] { background: var(--admin-soft); }
    .pbs-model-options [data-disabled] { opacity: .6; cursor: default; }
    .pbs-model-empty { padding: 8px 10px; color: var(--admin-muted); }
    .pbs-admin .pbs-admin-button, .pbs-admin .txt-import button {
      display: inline-flex; align-items: center; justify-content: center; width: fit-content; min-height: 42px;
      padding: 7px 13px; border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-paper);
      color: var(--admin-ink); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer;
    }
    .pbs-admin .pbs-admin-button:hover, .pbs-admin .txt-import .txt-secondary:hover { background: var(--admin-soft); }
    .pbs-admin .pbs-admin-button.primary, .pbs-admin .txt-import button:not(.txt-secondary) { background: var(--admin-green); color: #fff; border-color: var(--admin-green); }
    .pbs-admin .pbs-admin-button.primary:hover, .pbs-admin .txt-import button:not(.txt-secondary):hover { background: #1c3b2e; }
    .pbs-admin .pbs-admin-button.danger { color: var(--admin-red); }
    .pbs-admin button:disabled { opacity: .55; cursor: default; }
    .pbs-admin-table-scroll { max-width: 100%; overflow-x: auto; }
    .pbs-task-board td { min-width: 116px; }
    .pbs-task-board :is(th, td):first-child {
      position: sticky; left: 0; z-index: 1; min-width: 118px; max-width: 180px;
      overflow-wrap: anywhere; box-shadow: 1px 0 var(--admin-line);
    }
    .pbs-task-board td:first-child { background: var(--admin-paper); }
    .pbs-admin table { width: 100%; border-collapse: collapse; text-align: left; }
    .pbs-admin th, .pbs-admin td { padding: 11px 12px; border-bottom: 1px solid var(--admin-line); vertical-align: middle; }
    .pbs-admin th { background: #f4f6ef; color: var(--admin-muted); font-size: 12px; white-space: nowrap; }
    .pbs-admin tr:last-child td { border-bottom: 0; }
    .pbs-admin td:last-child .pbs-admin-button { white-space: nowrap; }
    .pbs-admin-book-cell { display: flex; align-items: center; gap: 10px; min-width: 130px; }
    .pbs-admin-book-cell small { display: block; }
    .pbs-admin-book-mark {
      display: grid; place-items: center; width: 36px; height: 44px; flex: 0 0 auto; border-radius: 4px;
      border-left: 4px solid #2b4738; color: #f6e3b8; background: #3c5a48; font: 17px Georgia, serif;
    }
    .pbs-admin-cover { margin: 0; text-align: center; color: var(--admin-muted); }
    .pbs-admin-cover img {
      display: block; width: 112px; max-width: 100%; height: 150px; object-fit: contain;
      background: var(--admin-bg); border: 1px solid var(--admin-line); border-radius: 8px;
    }
    .pbs-admin-cover figcaption { margin-top: 4px; }
    .pbs-admin-status { display: inline-block; border-radius: 99px; padding: 3px 9px; white-space: nowrap; background: #edece5; color: #4d574d; font-size: 12px; font-weight: 650; }
    .pbs-admin-status.active { background: var(--admin-soft); color: var(--admin-green); }
    .pbs-admin-empty { padding: 20px 12px; text-align: center; color: var(--admin-muted); }
    .pbs-admin-message { padding: 12px 14px; border-radius: 8px; background: var(--admin-soft); color: var(--admin-green); }
    .pbs-admin-message.error { background: #faebe7; color: var(--admin-red); }
    .pbs-admin-feedback:not(:empty) { display: grid; gap: 8px; margin-bottom: 16px; }
    .pbs-admin-confirm .pbs-admin-inset { display: grid; gap: 10px; margin-top: 10px; }
    .pbs-admin .txt-import { max-width: none; }
    .pbs-admin .txt-import :is(h3, p) { margin-block: 8px; }
    .pbs-admin .txt-import fieldset { margin-block: 12px; }
    .pbs-admin .txt-import .txt-confirm, .pbs-admin .txt-import .txt-filename { border-color: var(--admin-line); background: var(--admin-soft); }
    @media (max-width: 950px) {
      .pbs-admin-grid.detail { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 720px) {
      .pbs-admin { grid-template-columns: minmax(0, 1fr); }
      .pbs-admin-sidebar { position: static; height: auto; padding: 14px 16px 8px; overflow: visible; }
      .pbs-admin-brand { padding: 0; margin-bottom: 8px; }
      .pbs-admin-nav { display: flex; flex-wrap: wrap; }
      .pbs-admin-nav a { gap: 7px; min-height: 40px; padding: 6px 8px; }
      .pbs-admin-sidefoot { padding: 8px 0 0; }
      .pbs-admin-top { min-height: 42px; }
      .pbs-admin-content { padding-top: 22px; }
      .pbs-admin-grid { grid-template-columns: minmax(0, 1fr); }
      .pbs-admin-panel { padding: 15px; }
    }
    @media (max-width: 420px) {
      .pbs-admin-form-grid { grid-template-columns: minmax(0, 1fr); }
      .pbs-admin-grid.metrics { gap: 6px; }
      .pbs-admin-metric { padding: 10px; }
    }
  `}</style>;
}
