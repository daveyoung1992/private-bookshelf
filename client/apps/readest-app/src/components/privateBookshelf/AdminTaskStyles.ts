export const taskStyles = `
  .pbs-task-page { width:min(100%,880px); gap:16px; }
  @media (prefers-color-scheme: light) {
    .pbs-task-page { --admin-green:#174c3d; --admin-primary:#174c3d; --admin-ink:#193b30; --admin-line:#e2e2d8;
      --admin-muted:#63716a; --admin-paper:#fffdf8; --admin-subtle:#eef1e9; --admin-red:#a6392b; }
  }
  .pbs-task-page .pbs-admin-title { margin:0; }
  .pbs-task-tabs {display:flex; gap:4px; background:var(--admin-subtle); padding:4px; border-radius:14px}
  .pbs-task-tabs [role=tab] {flex:1; min-height:42px; color:var(--admin-muted); border-radius:10px; font-weight:600}
  .pbs-task-tabs [aria-selected=true] {background:var(--admin-paper); color:var(--admin-green); box-shadow:0 1px 3px #0002}
  .pbs-task-page .pbs-task-counts {grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px}
  .pbs-task-page .pbs-task-counts dd {text-align:left; font-size:22px; font-weight:650; font-variant-numeric:tabular-nums}
  .pbs-task-page .pbs-task-controls {display:flex; align-items:center; gap:10px; flex-wrap:wrap; overflow-wrap:anywhere}
  .pbs-task-page .pbs-task-controls .pbs-admin-actions {justify-content:flex-start}
  .pbs-task-controls .pbs-admin-button {min-height:38px; font-size:14px}
  .pbs-task-page .pbs-task-group {margin:10px 0 0}
  .pbs-task-page .pbs-task-entry {gap:8px; min-width:0}
  .pbs-task-page .pbs-task-entry .pbs-task-row {min-height:96px}
  .pbs-task-page .pbs-task-controls:empty {display:none}
  .pbs-task-page h1 { font-size:clamp(28px,4vw,36px); font-weight:680; letter-spacing:-.035em; }
  .pbs-task-page h2 { font-size:17px; font-weight:650; }
  .pbs-task-page .pbs-admin-stack {gap:12px}
  .pbs-task-page .pbs-admin-actions {justify-content:space-between}
  .pbs-task-page a { text-decoration:none; gap:6px; }
  .pbs-task-page a.pbs-task-link, .pbs-task-page a.pbs-task-row { color:var(--admin-ink); border:1px solid var(--admin-line); border-radius:14px; }
  .pbs-task-page a.pbs-task-link { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:12px; padding:14px; }
  .pbs-task-link small { display:block; margin-top:2px; }
  .pbs-task-page .pbs-task-item { padding:4px 0!important; border:0!important; }
  .pbs-task-page a.pbs-task-row { padding:10px clamp(12px,3.5vw,18px); min-height:140px; }
  .pbs-task-page a:is(.pbs-task-row,.pbs-task-link):is(:hover,:focus-visible) { background:var(--admin-subtle); border-color:var(--admin-control); }
  .pbs-task-page .pbs-task-alert {color:var(--admin-red)}
  .pbs-task-page select { height:44px; min-height:44px; background:var(--admin-bg); border-color:var(--admin-line); font-size:14px; padding:0 8px; }
  .pbs-task-filters, .pbs-task-buttons {display:grid; gap:8px; grid-template-columns:repeat(3,minmax(0,1fr))}
  .pbs-task-page .pbs-task-buttons .pbs-admin-button, .pbs-task-page .pbs-task-submit {width:100%; padding-inline:3px; gap:3px; font-size:14px; }
  .pbs-task-page .pbs-task-buttons.detail { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .pbs-task-page .detail .pbs-admin-button {min-height:48px}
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
  .pbs-task-page .pbs-task-note {display:grid; align-content:center; gap:4px; min-height:88px; margin:0; font-size:14px;}
  .pbs-task-note small {color:inherit}
  @media(max-width:519px){
    .pbs-task-page .pbs-task-counts, .pbs-task-page .pbs-task-filters {grid-template-columns:repeat(2,minmax(0,1fr))}
    .pbs-task-filters select:last-child {grid-column:1/-1}
    .pbs-task-page .pbs-task-buttons {gap:5px}
  }
  @media(max-width:359px){
    .pbs-task-page .pbs-task-buttons .pbs-admin-button {font-size:13px; padding-inline:1px; gap:2px}
    .pbs-task-page .pbs-task-buttons svg {width:12px}
  }
  .pbs-task-page .pbs-task-quote {margin:6px 0 0; padding:8px 12px; border-left:3px solid var(--admin-line); background:var(--admin-subtle); border-radius:0 8px 8px 0; white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.6 }
`;
