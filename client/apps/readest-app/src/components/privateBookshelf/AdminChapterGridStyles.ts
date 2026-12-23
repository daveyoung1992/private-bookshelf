export const chapterGridStyles = `
  .pbs-ch-overview .pbs-ch-spread { flex-wrap: wrap; gap: 4px 12px; }
  .pbs-ch-overview .pbs-ch-spread a { gap: 5px; font-size: 14px; }
  .pbs-ch-stock { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 12px; }
  .pbs-ch-stock dt { color: var(--admin-muted); font-size: 13px; margin-bottom: 4px; }
  .pbs-ch-stock dd { margin: 0; font-weight: 600; }
  .pbs-ch-stock a { min-height: 0; }
  .pbs-ch-tasks, .pbs-ch-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px;
    padding-top: 14px; border-top: 1px solid var(--admin-line); }
  .pbs-ch-tasks article { display: grid; gap: 3px; font-size: 14px; }
  .pbs-ch-tasks article + article { padding-top: 10px; border-top: 1px solid var(--admin-line); }
  .pbs-ch-tasks article small { color: var(--admin-warn); }
  .pbs-ch-grid [data-state=failed] { --ch-color: var(--admin-red); }
  .pbs-ch-grid :is([data-state=audio_processing], [data-state=analyzing]) { --ch-color: light-dark(#2465be, #91caff); }
  .pbs-ch-grid [data-state=audio_ready] { --ch-color: var(--admin-green); }
  .pbs-ch-grid [data-state=analysis_ready] { --ch-color: light-dark(#946c00, #f9d057); }
  .pbs-ch-grid [data-state=reclaimed] { --ch-color: var(--admin-muted); }
  .pbs-ch-grid [data-state=empty] { --ch-color: var(--admin-control); }
  .pbs-ch-legend { display: flex; flex-wrap: wrap; gap: 5px; }
  .pbs-ch-legend .badge { gap: 4px; font-size: 12px; padding-inline: 6px; color: var(--admin-muted); border-color: var(--admin-line); }
  .pbs-ch-legend svg { color: var(--ch-color, currentColor); }
  .pbs-ch-hollow { width: 12px; height: 12px; border: 1px solid var(--ch-color); border-radius: 3px; }
  .pbs-ch-grid-row { display: grid; justify-content: space-evenly; }
  .pbs-ch-cell { margin: 3px; padding: 5px 7px; border-radius: 10px; display: grid; justify-items: center;
    grid-template-columns: minmax(0, 1fr); align-content: center; gap: 4px; font-size: 14px; color: var(--admin-ink);
    border: 1px solid color-mix(in srgb, var(--ch-color) 28%, var(--admin-paper));
    background: color-mix(in srgb, var(--ch-color) 7%, var(--admin-paper)); }
  .pbs-ch-cell[data-state=empty] { background: transparent; color: var(--admin-muted); border-color: var(--admin-line); }
  .pbs-ch-cell:hover { border-color: var(--ch-color); }
  .pbs-ch-cell:focus-visible { outline-offset: -2px; }
  .pbs-ch-symbol { position: relative; display: inline-flex; align-items: center; gap: 4px; min-height: 20px;
    color: var(--ch-color); font-size: 11px; white-space: nowrap; }
  .pbs-ch-flags { position: absolute; display: flex; gap: 1px; left: calc(100% + 1px); bottom: -3px; color: var(--admin-ink); }
  .pbs-ch-cell-title { width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  @media (max-width: 879px) {
    .pbs-ch-cell { font-size: 13px; padding-inline: 4px; }
    .pbs-ch-symbol:has(.pbs-ch-flags > svg + svg) { margin-right: 12px; }
  }
  @media (max-width: 520px), (min-width: 880px) and (max-width: 1140px) {
    .pbs-ch-stock { grid-template-columns: minmax(0, 1fr); gap: 6px; }
    .pbs-ch-stock > div { display: grid; grid-template-columns: 6em minmax(0, 1fr); align-items: baseline; }
  }
`;
