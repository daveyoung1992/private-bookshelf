import { adminMobileQuery } from './AdminMobile';

export const layoutStyles = `
  .pbs-admin-shell {
    --pbs-nav-height: 0px;
    --admin-bottom: calc(var(--pbs-player-height, 0px) + var(--pbs-nav-height));
    --admin-gutter: clamp(20px, 3vw, 36px);
    display: grid; grid-template-columns: 222px minmax(0,1fr); grid-template-rows: minmax(0,1fr);
    width: 100%; height: 100dvh; min-height: 0; background: var(--admin-bg);
  }
  .pbs-admin-sidebar, .pbs-admin-main {
    min-width: 0; overflow-y: auto; overscroll-behavior-y: contain;
    padding-bottom: calc(24px + var(--admin-bottom)); scroll-padding-block: 14px calc(14px + var(--admin-bottom));
  }
  .pbs-admin-sidebar {
    display: flex; flex-direction: column; gap: 20px; padding-inline: 16px;
    padding-top: max(22px,env(safe-area-inset-top)); background: var(--admin-paper); color: var(--admin-ink); border-right: 1px solid var(--admin-line);
  }
  .pbs-admin-sidebar :focus-visible { outline-color: var(--admin-focus); }
  .pbs-admin-brand { display: flex; align-items: center; gap: 12px; padding-inline: 12px; font-size: 18px; }
  .pbs-admin-brand small { display: block; color: var(--admin-muted); font-size: 12px; }
  .pbs-admin-nav {display:grid;gap:6px}
  .pbs-admin-nav a { min-height: 48px; }
  .pbs-admin .pbs-admin-top a { text-decoration:none;gap:8px;min-height:44px; }
  .pbs-admin .pbs-settings { max-width:960px;margin:auto; }
  .pbs-admin .pbs-settings h2 {font-size:17px;margin:16px 0 10px}
  .pbs-admin .pbs-service-group h2 {font-size:14px;color:var(--admin-muted);margin:20px 4px 8px}
  .pbs-admin .pbs-service-group .pbs-admin-panel {padding-block:0;border-radius:18px}
  .pbs-admin .pbs-service-group a {min-height:72px;padding-block:12px}
  .pbs-service-icon {display:grid;place-items:center;width:38px;height:38px;border-radius:12px;background:var(--admin-soft)}
  .pbs-admin .pbs-settings a:hover {color:var(--admin-green)}
  .pbs-nav-icon {display:grid;place-items:center;position:relative}
  .pbs-nav-icon .badge {position:absolute;top:-4px;left:62%;color:white;background:#b3372a;border:1px solid var(--admin-paper);min-width:18px;height:18px;padding-inline:4px;font-size:11px;font-weight:700}
  .pbs-nav-icon .badge::before {content:attr(data-count)}
  .pbs-admin .pbs-settings .pbs-admin-panel {padding:0 16px 4px;border-radius:16px}
  .pbs-admin .pbs-settings a {display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:12px;min-height:80px;text-decoration:none;color:var(--admin-ink);font-weight:600;font-size:16px}
  .pbs-admin .pbs-settings a:is(.pbs-today,.pbs-log-link) {grid-template-columns:1fr auto}
  .pbs-admin .pbs-settings a.pbs-today {min-height:44px;font-size:18px}
  .pbs-admin .pbs-settings small {display:block;font-size:13px;font-weight:400;margin-top:4px}
  .pbs-today-stats {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:12px 0}
  .pbs-today-stats div {padding:12px;border-radius:10px;background:var(--admin-subtle)}
  .pbs-today-stats strong {font-size:18px}
  .pbs-admin .pbs-admin-main:has(.pbs-ch-workspace) {overflow-x:clip}
  .pbs-admin .pbs-admin-content:has(>.pbs-settings) {padding-top:4px}
  .pbs-admin .pbs-admin-top {background:transparent;border:none;min-height:48px;padding-block:0}
  .pbs-admin .pbs-admin-top a {font-size:14px;font-weight:600}
  .pbs-admin .pbs-admin-top .pbs-admin-actions a {color:var(--admin-muted)!important;font-weight:400}
  .pbs-admin .pbs-admin-top .pbs-admin-actions a::after {content:'→'}
  .pbs-admin .pbs-admin-content {width:100%}
  .pbs-settings a .pbs-service-icon svg { color:var(--admin-green) }
  .pbs-settings a > svg:last-child { color:var(--admin-muted) }
  .pbs-settings a+a {border-top:1px solid var(--admin-line)}
  .pbs-admin-shell :is(button, a) { transition: background-color .15s,color .15s,transform .12s; }
  .pbs-admin-shell :is(button, a):active:not(:disabled) { transform:scale(.98); }
  @media(prefers-reduced-motion:reduce){.pbs-admin-shell :is(button,a){transition:none;transform:none!important}}
  .pbs-admin-nav a, .pbs-admin-sidebar .pbs-admin-back {
    display: flex; gap: 12px; padding: 8px 12px; border-radius: 9px; color: var(--admin-ink); text-decoration: none;
  }
  .pbs-admin-sidebar a:hover, .pbs-admin-nav a[aria-current] { color: var(--admin-green); background: var(--admin-soft); }
  .pbs-admin-nav a[aria-current] { font-weight: 700; box-shadow: inset 3px 0 var(--admin-green); }
  .pbs-admin-sidebar .pbs-admin-back { margin-top: auto; }
  .pbs-admin-top {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
    min-height: 62px; padding: 8px var(--admin-gutter); background: var(--admin-paper); color: var(--admin-muted);
    border-bottom: 1px solid var(--admin-line);
  }
  .pbs-admin-content { max-width: 1440px; margin: 0 auto; padding: 28px var(--admin-gutter) 0; }
  .pbs-admin .pbs-admin-top span[style] { color: var(--admin-warn) !important; }
  .pbs-admin-bottom {display:none}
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
  @media ${adminMobileQuery} {
    html:has(.pbs-admin-shell), body:has(.pbs-admin-shell) { overflow: clip; }
    .pbs-admin-shell { overflow: clip; }
    .pbs-admin-main { min-height: 0; }
    body:has(.pbs-admin-bottom) .pbs-player:not([data-reading]) { bottom: calc(74px + env(safe-area-inset-bottom, 0px)); }
    .pbs-admin-shell {
      --admin-gutter: clamp(12px, 5vw, 20px); grid-template-columns: minmax(0,1fr);
    }
    .pbs-admin-shell[data-ready=true] { --pbs-nav-height: calc(74px + env(safe-area-inset-bottom, 0px)); }
    .pbs-admin-sidebar {display:none}
    .pbs-admin .pbs-admin-top {min-height:48px;padding-block:2px;background:transparent;border:0;font-size:14px}
    .pbs-admin-main {
      padding-top: env(safe-area-inset-top,0px); padding-inline: env(safe-area-inset-left,0px) env(safe-area-inset-right,0px);
    }
    .pbs-admin-content { padding-top: 8px; }
    .pbs-admin h1 {font-size:27px;letter-spacing:-.025em}
    .pbs-admin-title p {font-size:14px;margin-top:4px}
    .pbs-admin .pbs-admin-top > a {padding-inline:12px;border-radius:999px;background:var(--admin-subtle);color:var(--admin-muted)}
    .pbs-admin .pbs-admin-top {margin-top:8px;margin-bottom:6px}
    .pbs-admin-bottom {
      position: fixed; inset: auto 0 0; z-index: 30; height: var(--pbs-nav-height);
      padding: 0 env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);
      display:grid;grid-template-columns:repeat(5,minmax(0,1fr));background:color-mix(in srgb,var(--admin-paper) 92%,transparent);border-top:1px solid var(--admin-line);
      backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);
    }
    body:has(.pbs-player:not([inert])) .pbs-admin-bottom { border-top-color: transparent; }
    .pbs-admin-bottom :is(a,button) {
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
      color: var(--admin-muted); text-decoration: none; background: transparent; border: 0; padding: 0; font: inherit; font-size: 12px;
    }
    .pbs-admin-bottom a { position:relative; z-index:1; justify-content:flex-start; gap:3px; padding-top:10px;font-size:12.5px; }
    .pbs-admin-bottom .pbs-nav-icon {height:29px;}
    .pbs-admin-bottom::before {content:'';position:absolute;inset:10px auto auto 0;height:29px;width:20%;
      background:linear-gradient(var(--admin-soft),var(--admin-soft)) center/52px 100% no-repeat;
      clip-path:inset(0 calc(50% - 26px) round 16px);transform:translateX(calc(var(--tab,0) * 100%));transition:transform .24s cubic-bezier(.22,.75,.28,1)}
    .pbs-admin-bottom[data-index='1'] {--tab:1}
    .pbs-admin-bottom[data-index='2'] {--tab:2}
    .pbs-admin-bottom[data-index='3'] {--tab:3}
    .pbs-admin-bottom[data-index='4'] {--tab:4}
    @media(prefers-reduced-motion:reduce){.pbs-admin-bottom::before{transition:none}}
    .pbs-admin-bottom :focus-visible { outline-offset: -4px; }
    .pbs-admin-bottom :is([aria-current],[data-active=true]) { color: var(--admin-green); font-weight: 700; }
    .pbs-admin-bottom :is([aria-current],[data-active=true]) svg { stroke-width: 2.5; }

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
