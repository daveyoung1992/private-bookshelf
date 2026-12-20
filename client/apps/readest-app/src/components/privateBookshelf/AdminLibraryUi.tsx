import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { AdminTitle } from './AdminUi';

export function LibraryPage({ title, back, children }: { title: string; back?: ReactNode; children: ReactNode }) {
  return <section className='library-page pbs-admin-stack'>
    <AdminTitle title={title} actions={back ?? <a href='#books'>返回书库</a>} />
    {children}
    <LibraryStyles />
  </section>;
}

export function LibraryOptions({ title, children, open = false }: { title: string; children: ReactNode; open?: boolean }) {
  return <Disclosure as='div' className='library-options' defaultOpen={open}>
    <DisclosureButton type='button' className='library-subtle'>{title}<ChevronDown size={18} aria-hidden /></DisclosureButton>
    <DisclosurePanel unmount={false} className='pbs-admin-stack'>{children}</DisclosurePanel>
  </Disclosure>;
}

export function LibraryAction({ icon: Icon, title, hint, href, onClick, danger, disabled }: {
  icon: LucideIcon; title: string; hint: string; href?: string; onClick?: () => void; danger?: boolean; disabled?: boolean;
}) {
  const body = <><Icon size={19} aria-hidden /><span><strong>{title}</strong><small>{hint}</small></span><ChevronRight size={17} aria-hidden /></>;
  const props = { className: 'library-action', 'aria-label': title, 'data-danger': danger };
  return href ? <a {...props} href={href}>{body}</a> : <Button type='button' {...props} onClick={onClick} disabled={disabled}>{body}</Button>;
}

export function LibraryStyles() {
  return <style>{`
    .pbs-admin.library-sheet, .pbs-admin .library-page {
      --admin-primary:#205b49; --admin-green:#205b49; --admin-line:#e4e4da; --admin-control:#cdd5ca;
      --admin-paper:#fcfbf7; --admin-ink:#173e34; --admin-muted:#52645a; --admin-subtle:#edf3ef;
      --admin-red:#a23627; color-scheme:light; color:var(--admin-ink); font-size:16px; overflow-wrap:anywhere;
    }
    .library-page.pbs-admin-stack { width:min(100%,680px); gap:16px; align-content:start; }
    .library-page .pbs-admin-title { margin:0 0 2px; }
    .library-page .pbs-admin-title a { text-decoration:none; font-size:14px; }
    .library-page .pbs-admin-title h1 { font-size:clamp(28px,6vw,34px); letter-spacing:-.035em; }
    .library-page .pbs-admin-panel { padding:14px; border-radius:14px; margin:0; }
    .library-page .pbs-admin-stack { gap:12px; }
    .library-page h2 { font-size:17px; }
    .library-page :is(header,.library-spread) { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; }
    .pbs-admin :is(.library-page,.library-sheet) .pbs-admin-field { gap:4px; color:var(--admin-muted); font-size:14px; font-weight:400; }
    .pbs-admin :is(.library-page,.library-sheet) :is(input:not([type=checkbox],[type=radio]),select,textarea) {
      background:#fffefa; color:#203430; padding:10px 12px; margin:0; min-height:44px;
    }
    .pbs-admin .library-page textarea { line-height:1.7; }
    .pbs-admin .library-page input[type=file] { font-size:14px; padding:4px; }
    .library-page input[type=file]::file-selector-button { min-height:44px; padding:0 10px; margin-right:8px;
      background:#e8eee5; color:var(--admin-ink); font:inherit; border:0; border-radius:6px; cursor:pointer; }
    .pbs-admin :is(.library-page,.library-sheet) .pbs-admin-button.primary { width:100%; min-height:50px; border-radius:12px; }
    .pbs-admin .library-remove { background:#a23627; color:white; min-height:50px; border:0; border-radius:12px; font:inherit; font-weight:600; }
    .pbs-admin .library-remove:disabled { opacity:.45; }
    .pbs-admin .library-subtle, .pbs-admin .library-action { display:flex; align-items:center; justify-content:center;
      color:var(--admin-green); font:inherit; font-weight:600; text-decoration:none; background:none; border:0; padding:0 2px; gap:8px; min-height:44px; }
    .pbs-admin .library-action { display:grid; grid-template-columns:auto minmax(0,1fr) auto; text-align:left; width:100%;
      padding:12px 2px; min-height:52px; gap:12px; font-weight:400; border-bottom:1px solid var(--admin-line); }
    .pbs-admin .library-action:hover { background:#246c5109; }
    .pbs-admin .library-action:last-child { border-bottom:0; }
    .library-action strong { color:var(--admin-ink); }
    .library-action small { display:block; margin-top:4px; font-size:13px; }
    .pbs-admin .library-subtle[data-danger=true], .library-action[data-danger=true] strong { color:var(--admin-red); }
    .library-options { min-width:0; border-top:1px solid var(--admin-line); }
    .library-page > .library-options { border:1px solid var(--admin-line); border-radius:12px; padding:0 14px; background:var(--admin-paper); }
    .library-options > button.library-subtle { width:100%; justify-content:space-between; min-height:48px; }
    .library-options > button[data-open] svg { transform:rotate(180deg); }
    .library-options > div { padding:4px 0 12px; }
    .library-page .library-selection { display:grid; gap:5px; background:#e9f2eb; padding:14px; color:#205b49; border-radius:12px; }
    .library-page .library-sample { overflow:auto; max-height:260px; white-space:pre-wrap; line-height:1.8; padding:14px; border-radius:9px; background:#f0f1e9; }
    @media(min-width:600px) { .library-page .pbs-admin-panel { padding:20px; } }
    @media(prefers-color-scheme:dark) {
      .pbs-admin .library-page { --admin-ink:#eff8f5; --admin-paper:#152522; --admin-line:#344a45; --admin-muted:#b0c5bf;
        --admin-green:#8de0c8; --admin-subtle:#20342f; --admin-red:#ffb4a9; color-scheme:dark; }
      .library-page .library-sample { background:var(--admin-subtle); }
      .library-page input[type=file]::file-selector-button { color:#173e34; }
    }
  `}</style>;
}
