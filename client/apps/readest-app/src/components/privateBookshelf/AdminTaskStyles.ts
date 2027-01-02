export const taskStyles = `
  .pbs-task-page { width:min(100%,880px); gap:16px; }
  .pbs-task-page .pbs-admin-title { margin:0; }
  .pbs-task-tabs { display:flex; flex-wrap:wrap; gap:8px; }
  .pbs-task-tabs [role=tab] { min-height:44px; padding:6px 16px; border:1px solid var(--admin-line);
    background:var(--admin-paper); color:var(--admin-muted); border-radius:999px; font-weight:650; }
  .pbs-task-tabs [aria-selected=true] { background:var(--admin-soft); color:var(--admin-green); border-color:var(--admin-control); }
  .pbs-task-page .pbs-task-counts { grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; padding:12px; }
  .pbs-task-counts > div { padding:8px 10px; background:var(--admin-subtle); border-radius:10px; }
  .pbs-task-page .pbs-task-counts dd { text-align:left; font-size:20px; font-weight:650; font-variant-numeric:tabular-nums; }
  .pbs-task-page .pbs-task-controls { display:flex; align-items:center; gap:8px 12px; flex-wrap:wrap;
    padding:6px 12px; border-top:1px solid var(--admin-line); overflow-wrap:anywhere; }
  .pbs-task-controls .pbs-admin-actions { gap:6px; }
  .pbs-task-controls :is(a,.pbs-admin-button) { min-height:44px; font-size:14px; }
  .pbs-task-page .pbs-task-group { margin:12px 0 2px; color:var(--admin-muted); }
  .pbs-task-page .pbs-task-entry { min-width:0; border:1px solid var(--admin-line); border-radius:14px; background:var(--admin-paper); }
  .pbs-task-page .pbs-task-entry a.pbs-task-record { border-color:transparent; }
  .pbs-task-page a.pbs-task-back { padding-inline:10px 14px; min-height:44px; }
  .pbs-task-page h1 { font-size:clamp(28px,4vw,36px); font-weight:680; letter-spacing:-.035em; }
  .pbs-task-page h2 { font-size:17px; font-weight:650; }
  .pbs-task-page .pbs-admin-stack {gap:12px}
  .pbs-task-page .pbs-admin-actions {justify-content:space-between}
  .pbs-task-page a { text-decoration:none; gap:6px; }
  .pbs-task-page a.pbs-task-link, .pbs-task-page a.pbs-task-row { color:var(--admin-ink); border:1px solid var(--admin-line); border-radius:14px; }
  .pbs-task-page a.pbs-task-link { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:12px; padding:14px; }
  .pbs-task-link small { display:block; margin-top:2px; }
  .pbs-task-history {display:grid;grid-template-columns:minmax(0,1fr);gap:8px;margin:0;padding:0;list-style:none}
  .pbs-task-mobile-history { overflow-anchor:none; }
  .pbs-task-mobile-history .pbs-task-history > li[data-index] { position:absolute; inset:0 0 auto; padding-bottom:8px; }
  .pbs-task-history .pbs-task-range {height:1.55em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pbs-task-page .pbs-task-item { padding:4px 0!important; border:0!important; }
  .pbs-task-page a.pbs-task-row { padding:12px clamp(10px,3.5vw,18px); min-height:96px; }
  .pbs-task-page a.pbs-task-record { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:start;
    gap:10px; background:var(--admin-paper); }
  .pbs-task-record > svg { align-self:center; color:var(--admin-muted); }
  .pbs-task-icon { display:grid; place-items:center; width:36px; height:36px; border-radius:10px;
    color:var(--admin-green); background:var(--admin-soft); }
  .pbs-task-record-body { display:grid; gap:3px; min-width:0; overflow-wrap:anywhere; }
  .pbs-task-summary { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:4px 8px; overflow-wrap:anywhere; }
  .pbs-task-record .pbs-admin-status { padding:2px 8px; border-radius:999px; white-space:nowrap; }
  .pbs-task-book { font-size:14px; }
  .pbs-task-record-body > small, .pbs-task-filter-note { color:var(--admin-muted); }
  .pbs-task-page a:is(.pbs-task-row,.pbs-task-link):is(:hover,:focus-visible) { background:var(--admin-subtle); border-color:var(--admin-control); }
  .pbs-task-page a.pbs-task-record:focus-visible { outline-offset:-2px; }
  .pbs-task-page .pbs-task-alert { color:var(--admin-red); }
  .pbs-task-page select { height:44px; min-height:44px; background:var(--admin-paper); border-color:var(--admin-control); font-size:14px; padding:0 8px; }
  .pbs-task-filters, .pbs-task-buttons { display:grid; gap:8px; grid-template-columns:repeat(3,minmax(0,1fr)); }
  .pbs-task-filters.pbs-task-active-filters { grid-template-columns:minmax(0,1fr) auto; align-items:center; }
  .pbs-task-active-filters a { min-height:44px; padding-inline:8px; }
  .pbs-task-page .pbs-task-pagination { justify-content:center; }
  .pbs-task-page .pbs-task-buttons .pbs-admin-button, .pbs-task-page .pbs-task-submit {width:100%; padding-inline:3px; gap:3px; font-size:14px; }
  .pbs-task-page .pbs-task-buttons.detail { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .pbs-task-page .detail .pbs-admin-button {min-height:48px}
  .pbs-task-progress-track { display:flex; align-items:center; gap:10px; font-size:13px; font-variant-numeric:tabular-nums; }
  .pbs-task-progress-track progress { flex:1; min-width:0; height:7px; }
  .pbs-task-progress-track span { min-width:3.5em; text-align:right; }
  .pbs-task-progress progress {border:0; border-radius:8px; overflow:hidden; background:var(--admin-line)}
  .pbs-task-progress progress::-webkit-progress-bar {background:var(--admin-line)}
  .pbs-task-progress progress::-webkit-progress-value {background:var(--admin-green);border-radius:8px}
  .pbs-task-progress progress::-moz-progress-bar {background:var(--admin-green);border-radius:8px}
  .pbs-task-page dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 12px; align-items:baseline; font-size:14px; margin:0; }
  .pbs-task-page dt {color:var(--admin-muted)}
  .pbs-task-page dd {text-align:right; min-width:0; margin:0;}
  .pbs-task-page dd a {display:inline; color:inherit;}
  .pbs-task-page dd a:hover {text-decoration:underline}
  .pbs-task-page .pbs-task-stock {padding:14px; gap:8px;}
  .pbs-task-stock dl {border-top:1px solid var(--admin-line); padding-top:8px; row-gap:4px;}
  .pbs-task-page .pbs-task-note { display:grid; gap:6px; margin:0; font-size:14px; }
  .pbs-task-note small { color:inherit; }
  .pbs-task-note .pbs-task-blocker { justify-self:start; min-height:44px; height:auto; text-align:left;
    white-space:normal; overflow-wrap:anywhere; }
  @media(max-width:519px){
    .pbs-task-page .pbs-task-counts, .pbs-task-filters:not(.pbs-task-active-filters) { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .pbs-task-filters:not(.pbs-task-active-filters) select:last-child { grid-column:1/-1; }
    .pbs-task-page .pbs-task-buttons { gap:5px; }
    .pbs-task-page .pbs-admin-panel[aria-label='任务详情'] { padding:12px; }
  }
  @media(max-width:359px){
    .pbs-task-page .pbs-task-buttons .pbs-admin-button {font-size:13px; padding-inline:1px; gap:2px}
    .pbs-task-page .pbs-task-buttons svg {width:12px}
  }
  .pbs-task-page .pbs-task-quote {margin:6px 0 0; padding:8px 12px; border-left:3px solid var(--admin-line); background:var(--admin-subtle); border-radius:0 8px 8px 0; white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.6 }
`;
