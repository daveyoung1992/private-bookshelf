import { adminMobileQuery } from './AdminMobile';

export function AdminChaptersStyles() {
  return <style>{`
    .pbs-chapters { max-width: 1052px; margin: auto; }
    .pbs-chapters > header { margin-bottom: 20px; }
    .pbs-chapters > header h1 { text-align: right; font-size: 20px; }
    .pbs-chapters > header a, .pbs-ch-list .pbs-ch-spread a { flex: none; gap: 8px; font-weight: 550; text-decoration: none; }
    .pbs-ch-book { display: grid; grid-template-columns: 58px minmax(0, 1fr); gap: 14px; align-items: start; }
    .pbs-ch-book > span { width: 58px; height: 80px; border-radius: 7px; }
    .pbs-ch-book-copy { display: grid; gap: 4px; justify-items: start; min-width: 0; }
    .pbs-chapters > .pbs-ch-book-header h1 { text-align: start; font-size: 22px; }
    .pbs-ch-book-copy p { color: var(--admin-muted); }
    .pbs-ch-book-copy .pbs-admin-button { margin-top: 4px; }
    .pbs-ch-collapse-trigger { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;
      min-height: 52px; text-align: start; color: var(--admin-ink); }
    .pbs-ch-collapse-trigger svg { flex: none; color: var(--admin-muted); }
    .pbs-ch-collapse-trigger[aria-expanded=true] svg { transform: rotate(180deg); }
    .pbs-ch-collapse .pbs-ch-overview { margin: 0; padding: 0 0 14px; border: 0; background: transparent; }
    .pbs-ch-collapse .pbs-ch-overview > .pbs-ch-spread:first-child h2 { display: none; }
    .pbs-ch-spread { display: flex; align-items: center; gap: 10px; justify-content: space-between; min-width: 0; }
    .pbs-ch-spread > button, .pbs-ch-spread > .pbs-admin-actions { flex: none; }
    .pbs-ch-spread > button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; color: var(--admin-green); }
    .pbs-ch-columns { display: grid; grid-template-columns: minmax(280px, 36%) minmax(0, 1fr); align-items: start; gap: 22px; }
    .pbs-chapters .pbs-ch-columns > .pbs-admin-panel {
      margin: 0; border-radius: 18px; box-shadow: 0 1px 3px #173d3408; padding: 24px clamp(18px, 2.4vw, 32px); gap: 16px;
    }
    .pbs-chapters .pbs-ch-columns > .pbs-ch-list { padding: 20px 20px 4px; overflow: hidden; }
    .pbs-ch-list .pbs-ch-spread select { width: auto; border: none; color: var(--admin-green); font-size: 14px; padding-inline: 6px; }
    .pbs-ch-filters { flex-wrap: wrap; }
    .pbs-ch-filters select { margin-inline-start: auto; }
    .pbs-ch-search { display: flex; align-items: center; gap: 12px; margin: 6px 0; padding-inline: 14px 4px;
      background: color-mix(in srgb, var(--admin-subtle) 60%, var(--admin-paper)); color: var(--admin-muted);
      border: 1px solid var(--admin-line); border-radius: 14px; min-height: 48px; }
    .pbs-ch-search:focus-within { outline: 2px solid var(--admin-focus); }
    .pbs-ch-search svg, .pbs-ch-search button { flex: none; }
    .pbs-ch-search button { display: grid; place-items: center; }
    .pbs-ch-list .pbs-ch-search input[type=search] { padding: 0; border: none; outline: none; background: transparent; }
    .pbs-ch-search input::-webkit-search-cancel-button { display: none; }
    .pbs-ch-list [role=list] { margin-inline: -20px; }
    .pbs-ch-list [role=list] > div { scrollbar-width: thin; overscroll-behavior: contain; }
    .pbs-ch-list a.pbs-ch-row { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 8px; height: 100%; padding-inline: 18px;
      text-decoration: none; border-top: 1px solid var(--admin-line); color: var(--admin-ink); font-size: 14px; font-weight: 550; }
    .pbs-ch-list a.pbs-ch-row:focus-visible { outline-offset: -3px; }
    .pbs-ch-row:hover { background: var(--admin-subtle); }
    .pbs-ch-list a.pbs-ch-row[aria-current] { box-shadow: inset 4px 0 var(--admin-green); background: var(--admin-soft); color: var(--admin-green); font-weight: 650; }
    .pbs-ch-row > span, .pbs-ch-task > span:first-child, .pbs-ch-row small { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pbs-ch-row small { display: block; font-size: 12px; font-weight: 400; }
    .pbs-ch-row small[data-ready=true] { color: var(--admin-green); }
    .pbs-ch-row-chevron { display: none; }
    .pbs-ch-list [role=list] + .pbs-ch-spread { border-top: 1px solid var(--admin-line); padding-top: 4px; }
    .pbs-ch-placeholder p, .pbs-ch-content > p:not([role]), .pbs-admin-panel:has(> .pbs-ch-context) > p { color: var(--admin-muted); line-height: 1.7; }
    .pbs-ch-detail > .pbs-ch-spread h2 { font-size: 22px; }
    .pbs-ch-detail > .pbs-ch-spread .pbs-admin-actions { gap: 8px; flex-wrap: nowrap; }
    .pbs-ch-detail > .pbs-ch-spread button { display: grid; place-items: center; width: 44px; height: 44px; background: var(--admin-subtle); border-radius: 13px; }
    .pbs-ch-tabs { isolation: isolate; position: relative; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); padding: 4px;
      border-radius: 14px; background: color-mix(in srgb, var(--admin-ink) 4%, var(--admin-subtle)); }
    .pbs-ch-tabs::before { content: ''; position: absolute; z-index: -1; inset: 4px auto 4px 4px; width: calc((100% - 8px) / 3);
      border-radius: 10px; background: var(--admin-paper); box-shadow: 0 1px 4px #263b3020; }
    .pbs-ch-tabs[data-tab=analysis]::before { transform: translateX(100%); }
    .pbs-ch-tabs[data-tab=roles]::before { transform: translateX(200%); }
    .pbs-ch-detail .pbs-ch-tabs a { justify-content: center; min-height: 43px; color: var(--admin-muted); border-radius: 10px; text-decoration: none; font-weight: 550; }
    .pbs-ch-detail .pbs-ch-tabs a[aria-current] { color: var(--admin-green); font-weight: 650; }
    .pbs-ch-content { gap: 16px; }
    .pbs-ch-detail .pbs-ch-primary > section > .pbs-admin-button, .pbs-ch-content > a.pbs-admin-button.primary, .pbs-admin .pbs-admin-button.pbs-ch-confirm {
      width: 100%; min-height: 48px; background: var(--admin-primary); color: white; border: 0; border-radius: 13px; box-shadow: 0 2px 4px #173d3421; }
    .pbs-ch-primary { position: relative; }
    .pbs-ch-primary > span { pointer-events: none; position: absolute; inset: auto 0 0; height: 48px; display: flex;
      justify-content: center; align-items: center; gap: 8px; color: white; font-weight: 600; }
    .pbs-ch-detail .pbs-ch-primary > section > .pbs-admin-button { color: transparent; }
    .pbs-ch-detail .pbs-ch-primary > section > .pbs-admin-button:enabled:hover { background: var(--admin-hover); }
    .pbs-ch-primary:has(> section > button:disabled) > span { opacity: .7; }
    @media (forced-colors: active) {
      .pbs-ch-primary > span { display: none; }
      .pbs-ch-detail .pbs-ch-primary > section > .pbs-admin-button { color: ButtonText; }
    }
    .pbs-ch-primary button:disabled, .pbs-ch-hint button:disabled { opacity: .6; cursor: default; }
    .pbs-ch-detail .pbs-ch-link { display: flex; align-items: center; justify-content: center; gap: 8px; text-decoration: none; color: var(--admin-ink); font-weight: 550; }
    .pbs-ch-detail a.pbs-ch-link { color: var(--admin-green); }
    .pbs-ch-detail .pbs-ch-link.danger, .pbs-ch-task [data-warning=true] { color: var(--admin-red); }
    .pbs-ch-content > small { text-align: center; }
    .pbs-admin .pbs-ch-hint { flex-wrap: wrap; padding: 10px 14px; border-radius: 12px; background: var(--admin-warn-bg); color: var(--admin-warn); }
    .pbs-ch-hint > section { max-width: 100%; }
    /* Book-wide job summaries belong in the range dialog. Only show the current chapter's task here. */
    .pbs-ch-content > fieldset > section > [aria-label='最近的章节任务'] { display: none; }
    .pbs-ch-task { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; text-align: left;
      color: var(--admin-green); background: var(--admin-subtle); padding: 10px 12px; border-radius: 12px; min-height: 48px; font-size: 14px; text-decoration: none; }
    .pbs-ch-lines { display: grid; grid-template-columns: minmax(0,1fr); gap: inherit; }
    .pbs-ch-lines article { padding: 5px 0 13px; border-bottom: 1px solid var(--admin-line); }
    .pbs-ch-lines strong { font-size: 16px; }
    .pbs-ch-lines small { display: inline-block; margin-left: 10px; border-radius: 6px; padding: 2px 6px;
      color: var(--admin-green); background: var(--admin-subtle); font-size: 12px; }
    .pbs-ch-lines p { color: var(--admin-muted); margin-top: 7px; font-size: 16px; line-height: 1.65; white-space: pre-wrap; }
    .pbs-ch-player { padding: 23px 26px 14px; border-radius: 20px; color: white; box-shadow: 0 5px 16px #173d3421;
      background: radial-gradient(ellipse at 95% 0, #4b8372, transparent 77%), linear-gradient(128deg, #0c3d38, #1b5046); }
    .pbs-ch-player span { display: inline-flex; align-items: center; gap: 8px; }
    .pbs-admin .pbs-ch-player small { color: #edf9f3; font-size: 12px; }
    .pbs-ch-player .pbs-ch-spread button { color: inherit; padding-inline: 10px; border-radius: 10px; white-space: nowrap; }
    .pbs-ch-player .pbs-ch-spread button:hover { background: #fff2; }
    .pbs-ch-transport { display: grid; align-items: center; grid-template-columns: auto minmax(0,1fr); gap: 18px; margin-block: 24px 6px; }
    .pbs-ch-transport button { display: grid; place-items: center; width: 56px; height: 56px; border-radius: 50%; background: #f5f3de; color: #194338; }
    .pbs-ch-track { position: relative; font-size: 12px; font-variant-numeric: tabular-nums; }
    .pbs-ch-wave { display: flex; align-items: center; height: 48px; gap: min(2px, .5%); }
    .pbs-ch-wave i { flex: 1; border-radius: 3px; background: #85aea5; }
    .pbs-ch-wave i[data-played=true] { background: #faf7ec; }
    .pbs-ch-track input[type=range] { position: absolute; inset: 0; width: 100%; height: 48px; opacity: 0; cursor: pointer; }
    .pbs-ch-track:focus-within { outline: 1px solid white; }
    .pbs-ch-player :focus-visible { outline-color: white; }
    .pbs-ch-player p { max-height: 6em; overflow: auto; }
    .pbs-ch-summary { display: grid; gap: 4px; padding: 13px 16px; background: var(--admin-subtle); color: var(--admin-green); border-radius: 13px; }
    .pbs-admin-panel:has(> .pbs-ch-context) { gap: 16px; overscroll-behavior: contain; border: 0; box-shadow: 0 14px 70px #0b261c25; }
    .pbs-admin-panel:has(> .pbs-ch-context) :is(h2,h3) { font-size: 21px; }
    .pbs-admin-panel:has(> .pbs-ch-context) > button { font-weight: 550; }
    .pbs-admin .pbs-admin-button.pbs-ch-confirm { background: #ac392b; }
    .pbs-admin .pbs-admin-button.pbs-ch-confirm:enabled:hover { background: #922d21; }
    @media ${adminMobileQuery} {
      .pbs-chapters > header { margin-bottom: 12px; }
      .pbs-chapters > header h1 { font-size: 16px; }
      .pbs-ch-columns { grid-template-columns: minmax(0, 1fr); }
      .pbs-chapters .pbs-ch-columns > .pbs-admin-panel { padding: 16px; }
      .pbs-chapters .pbs-ch-columns > .pbs-ch-list { padding: 14px 14px 0; overflow: clip; }
      .pbs-chapters .pbs-ch-columns > .pbs-ch-collapse { padding: 0 14px; }
      .pbs-ch-list [role=list] { margin-inline: -14px; }
      .pbs-ch-list [role=list] > div { overscroll-behavior: auto; }
      .pbs-ch-list .pbs-ch-retry { position: sticky; top: 0; z-index: 1; background: var(--admin-paper); }
      .pbs-ch-list a.pbs-ch-row { padding-inline: 12px; font-size: 15px; line-height: 1.25; align-content: center; column-gap: 12px; row-gap: 3px; }
      .pbs-ch-row-status { grid-column: 1; }
      .pbs-ch-row-chevron { display: block; grid-column: 2; grid-row: 1 / 3; align-self: center; color: var(--admin-muted); }
      .pbs-ch-list a.pbs-ch-row[aria-current] { box-shadow: none; }
      .pbs-ch-detail > .pbs-ch-spread h2 { font-size: 18px; }
      .pbs-ch-detail > .pbs-ch-spread .pbs-admin-actions { gap: 0; }
      .pbs-ch-detail > .pbs-ch-spread button { background: transparent; }
      .pbs-ch-content { gap: 12px; }
      .pbs-ch-content > .danger { margin-top: -9px; }
      .pbs-ch-player { padding: 16px 16px 10px; }
      .pbs-ch-transport { gap: 12px; margin-block: 18px 4px; }
      .pbs-ch-transport button { width: 50px; height: 50px; }
      .pbs-admin-panel:has(> .pbs-ch-context) { max-height: 92dvh !important; }
      .pbs-admin-panel:has(> .pbs-ch-context) > [aria-hidden=true] { width: 120px; height: 25px; margin: auto; cursor: grab; }
    }
    @media (prefers-reduced-motion: no-preference) {
      .pbs-ch-tabs::before { transition: transform 210ms cubic-bezier(.22,.88,.25,1); }
      .pbs-ch-content { animation: pbs-ch-tab 200ms ease-out; }
      .pbs-ch-wave i { transition: background-color 160ms; }
      .pbs-admin-panel:has(> .pbs-ch-context) { animation: pbs-ch-modal 240ms ease-out; }
      @media ${adminMobileQuery} {
        .pbs-ch-columns > .pbs-ch-detail { animation: pbs-ch-tab 230ms ease-out; }
        .pbs-admin-panel:has(> .pbs-ch-context) { animation: pbs-ch-rise 310ms cubic-bezier(.22,.88,.25,1); }
      }
    }
    @keyframes pbs-ch-tab { from { opacity: .5; transform: translateY(4px); } }
    @keyframes pbs-ch-modal { from { opacity: .6; transform: translateY(8px) scale(.98); } }
    @keyframes pbs-ch-rise { from { transform: translateY(95%); } }
  `}</style>;
}
