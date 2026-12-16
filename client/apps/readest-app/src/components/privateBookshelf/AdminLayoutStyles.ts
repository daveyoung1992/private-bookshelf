export const layoutStyles = `
  .pbs-admin-shell {
    --pbs-nav-height: 0px;
    --admin-bottom: calc(var(--pbs-player-height, 0px) + var(--pbs-nav-height));
    --admin-gutter: clamp(20px, 3vw, 36px);
    display: grid; grid-template-columns: 222px minmax(0,1fr); grid-template-rows: minmax(0,1fr);
    width: 100%; height: 100dvh; min-height: 0; background: var(--admin-bg);
  }
  .pbs-admin-sidebar, .pbs-admin-main, .pbs-admin-more {
    min-width: 0; overflow-y: auto; overscroll-behavior-y: contain;
    padding-bottom: calc(24px + var(--admin-bottom)); scroll-padding-block: 14px calc(14px + var(--admin-bottom));
  }
  .pbs-admin-sidebar {
    display: flex; flex-direction: column; gap: 20px; padding-inline: 16px;
    padding-top: max(22px,env(safe-area-inset-top)); background: #123a32; color: #f3faf6;
  }
  .pbs-admin-sidebar :focus-visible { outline-color: #b8efdd; }
  .pbs-admin-brand { display: flex; align-items: center; gap: 12px; padding-inline: 12px; font-size: 18px; }
  .pbs-admin-brand small { display: block; color: #bbd5cd; font-size: 12px; }
  .pbs-admin-nav-group + .pbs-admin-nav-group { margin-top: 18px; }
  .pbs-admin-nav-group h2 { margin-bottom: 8px; }
  .pbs-admin-nav h2 { color: #b2cec5; font-size: 13px; padding-inline: 12px; }
  .pbs-admin-nav a, .pbs-admin-sidebar .pbs-admin-back {
    display: flex; gap: 12px; padding: 8px 12px; border-radius: 9px; color: #edf8f4; text-decoration: none;
  }
  .pbs-admin-sidebar a:hover, .pbs-admin-nav a[aria-current] { color: #fff; background: #285449; }
  .pbs-admin-nav a[aria-current] { font-weight: 700; box-shadow: inset 3px 0 #9de1cf; }
  .pbs-admin-sidebar .pbs-admin-back { margin-top: auto; }
  .pbs-admin-top {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
    min-height: 62px; padding: 8px var(--admin-gutter); background: var(--admin-paper); color: var(--admin-muted);
    border-bottom: 1px solid var(--admin-line);
  }
  .pbs-admin-content { max-width: 1440px; margin: 0 auto; padding: 28px var(--admin-gutter) 0; }
  .pbs-admin :is(.pbs-admin-top,.pbs-admin-mobile-links,.pbs-admin-more) span[style] { color: var(--admin-warn) !important; }
  .pbs-admin-mobile, .pbs-admin-mobile-links { display: none; }
  .pbs-library-tools { display: flex; align-items: center; gap: 10px; }
  .pbs-library-tools label {
    flex: 1; min-width: 0; display: flex; gap: 8px; align-items: center; padding-inline: 13px;
    border-radius: 11px; background: var(--admin-subtle); color: var(--admin-muted);
  }
  .pbs-library-tools label:focus-within { outline: 2px solid var(--admin-focus); }
  .pbs-library-tools label svg { flex: none; }
  .pbs-admin .pbs-library-tools input[type=search] { padding: 0; outline: 0; border: 0; background: transparent; }
  .pbs-library-filters { margin-block: 14px; }
  .pbs-library-states, .pbs-library-tools .pbs-admin-button, .pbs-book-category { display: none; }
  .pbs-admin-library .pbs-admin-caption { margin-top: 14px; }
  .pbs-admin a.pbs-admin-book-cell { display: flex; gap: 14px; color: var(--admin-ink); text-decoration: none; }
  .pbs-admin-book-cell:hover strong { color: var(--admin-green); text-decoration: underline; }
  .pbs-admin-book-cell small { display: block; margin-top: 3px; font-size: 13px; font-weight: 400; }
  .pbs-admin-book-cell > [aria-hidden] { width: 50px; }
  .pbs-admin-book-cell > span:last-child { min-width: 0; }
  .pbs-admin .pbs-book-status { white-space: nowrap; }
  @media (max-width: 800px) {
    .pbs-admin-shell {
      --admin-gutter: clamp(14px,5vw,24px); grid-template-columns: minmax(0,1fr); background: var(--admin-paper);
    }
    .pbs-admin-shell[data-ready=true] { --pbs-nav-height: calc(68px + env(safe-area-inset-bottom, 0px)); }
    .pbs-admin-sidebar, .pbs-admin-shell[data-ready=true] .pbs-admin-top { display: none; }
    .pbs-admin-main, .pbs-admin-more {
      padding-top: env(safe-area-inset-top,0px); padding-inline: env(safe-area-inset-left,0px) env(safe-area-inset-right,0px);
    }
    .pbs-admin-content { padding-top: 15px; }
    .pbs-admin-mobile-links { display: flex; gap: 8px 16px; align-items: center; flex-wrap: wrap; padding: 18px var(--admin-gutter) 0; font-size: 14px; }
    .pbs-admin-mobile { display: block; position: fixed; inset: auto 0 0; z-index: 30; }
    .pbs-admin-main[inert] { visibility: hidden; }
    .pbs-admin-bottom {
      position: fixed; inset: auto 0 0; z-index: 30; height: var(--pbs-nav-height);
      padding: 0 env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);
      display: grid; grid-template-columns: repeat(5,minmax(0,1fr)); background: var(--admin-paper); border-top: 1px solid var(--admin-line);
    }
    .pbs-admin-bottom :is(a,button) {
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
      color: var(--admin-muted); text-decoration: none; background: transparent; border: 0; padding: 0; font: inherit; font-size: 12px;
    }
    .pbs-admin-bottom :focus-visible { outline-offset: -4px; }
    .pbs-admin-bottom :is([aria-current],[data-active=true]) { color: var(--admin-green); font-weight: 700; }
    .pbs-admin-bottom :is([aria-current],[data-active=true]) svg { stroke-width: 2.5; }
    .pbs-admin-more {
      position: fixed; inset: 0; z-index: 20; background: var(--admin-paper);
      padding-inline: max(var(--admin-gutter),env(safe-area-inset-left)) max(var(--admin-gutter),env(safe-area-inset-right));
    }
    .pbs-admin-more header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-block: 15px; }
    .pbs-admin-more a { text-decoration: none; font-weight: 600; gap: 4px; }
    .pbs-admin-more .pbs-admin-nav-group { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px; }
    .pbs-admin-more .pbs-admin-nav-group h2 { grid-column: 1/-1; margin: 0 0 2px; font-size: 16px; }
    .pbs-admin-more .pbs-admin-nav-group a { justify-content: center; background: var(--admin-subtle); border-radius: 10px; padding: 6px; }
    .pbs-admin-more .pbs-admin-nav-group a[aria-current] { background: var(--admin-soft); box-shadow: inset 0 0 0 1px var(--admin-green); }
    .pbs-admin-more .pbs-admin-nav-group svg { display: none; }
    .pbs-admin-more > a { margin-top: 8px; }
    .pbs-admin-library > .pbs-admin-panel { padding: 0; border: 0; }
    .pbs-admin-library .pbs-admin-title { margin-bottom: 15px; }
    .pbs-admin .pbs-library-tools .pbs-admin-button { display: inline-flex; padding-inline: 12px; }
    .pbs-library-filters[data-expanded=false], .pbs-library-filters select:first-child { display: none; }
    .pbs-admin .pbs-library-filters > select { flex: 1 1 124px; width: 0; }
    .pbs-library-states { display: flex; gap: clamp(10px,5vw,24px); flex-wrap: wrap; border-bottom: 1px solid var(--admin-line); }
    .pbs-library-states button {
      padding: 0; min-height: 59px; border: 0; border-bottom: 3px solid transparent; background: transparent;
      color: var(--admin-muted); font: inherit; font-variant-numeric: tabular-nums;
    }
    .pbs-library-states button[aria-pressed=true] { border-color: currentColor; color: var(--admin-green); font-weight: 700; }
    .pbs-admin-library .pbs-admin-table :is(table,tbody) { display: block; }
    .pbs-admin-library thead { display: none; }
    .pbs-admin-library .pbs-admin-table tbody tr {
      display: grid; grid-template-columns: minmax(0,1fr) auto 44px; align-items: center;
      border-bottom: 1px solid var(--admin-line); padding: 13px 0;
    }
    .pbs-admin-library .pbs-admin-table tr td { padding: 0; border: 0; min-width: 0; }
    .pbs-admin-library .pbs-admin-table td::before,
    .pbs-admin-library .pbs-admin-table td:not(:first-child,.pbs-book-manage,.pbs-book-status),
    .pbs-admin-library .pbs-book-manage span { display: none; }
    .pbs-admin-library .pbs-admin-book-cell { font-size: 16px; padding-right: 8px; }
    .pbs-book-category { display: inline; }
    .pbs-admin-library .pbs-book-manage .pbs-admin-button { width: 44px; height: 70px; justify-content: flex-end; padding: 0; color: var(--admin-ink); border: 0; background: transparent; }
    .pbs-admin-library .pbs-admin-title .pbs-admin-button { min-width: 84px; }
  }
`;
