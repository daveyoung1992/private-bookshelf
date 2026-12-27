import { adminMobileQuery } from './AdminMobile';
export function AdminBookCastStyles() {
  return <style>{`
    .pbs-admin .pbs-role-panel { gap: 16px; min-width: 0; color: var(--admin-ink); }
    .pbs-role-page { max-width: 960px; width: 100%; margin-inline: auto; }
    /* The chapter workspace hosts the same full-page editor as the book route. */
    .pbs-chapters:has(.pbs-role-page) > header,
    .pbs-ch-columns:has(.pbs-role-page) > .pbs-ch-list,
    .pbs-ch-detail:has(.pbs-role-page) > :not(.pbs-role-panel,style,:has(.pbs-role-page)),
    .pbs-ch-content:has(.pbs-role-page) > :not(.pbs-role-panel,style) { display: none; }
    .pbs-ch-columns:has(.pbs-role-page) { display: block; }
    .pbs-chapters .pbs-ch-columns > .pbs-ch-detail:has(.pbs-role-page) { padding: 0; background: transparent; border: 0; }
    .pbs-role-spread, .pbs-role-row, .pbs-role-task, .pbs-role-alias-row, .pbs-role-option {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0;
    }
    .pbs-admin .pbs-role-panel a { text-decoration: none; }
    .pbs-role-panel .pbs-role-back, .pbs-role-center { display: inline-flex; align-items: center; color: var(--admin-green); gap: 6px; font-weight: 600; }
    .pbs-role-back { justify-self: start; font-size: 14px; }
    .pbs-role-center { justify-content: center; }
    .pbs-role-panel .pbs-admin-button.primary { border-radius: 12px; min-height: 48px; width: 100%; box-shadow: 0 2px 5px #15382a1a; }
    .pbs-role-panel header .pbs-admin-button.primary { width: auto; flex: none; min-height: 44px; padding-inline: 12px; }
    .pbs-role-panel header > div { min-width: 0; }
    .pbs-role-panel header small, .pbs-role-action small, .pbs-role-row small { display: block; font-size: 13px; }
    .pbs-role-panel strong { font-size: 16px; font-weight: 650; }
    .pbs-role-box, .pbs-role-search { min-width: 0; background: var(--admin-paper); border: 1px solid var(--admin-line); border-radius: 18px; }
    .pbs-role-box { padding: 20px; box-shadow: 0 2px 8px #253e3006; }
    .pbs-role-box .pbs-admin-field { font-size: 14px; font-weight: 400; }
    .pbs-admin .pbs-role-box textarea { min-height: 65px; line-height: 1.45; }
    .pbs-role-search { display: flex; align-items: center; color: var(--admin-muted); gap: 10px; padding-inline: 14px; min-height: 48px; border-radius: 14px; }
    .pbs-role-search > :is(svg, small) { flex: none; }
    .pbs-role-search:focus-within { outline: 2px solid var(--admin-focus); }
    .pbs-admin .pbs-role-search input[type=search] { flex: 1; border: 0; padding: 0; background: transparent; outline: 0; }
    .pbs-role-list.pbs-role-box { padding: 0 16px; overflow: hidden; }
    .pbs-role-row { position: relative; height: 88px; border-bottom: 1px solid var(--admin-line); line-height: 1.35; }
    .pbs-role-row > span, .pbs-role-name > span, .pbs-role-action span { min-width: 0; flex: 1; }
    .pbs-role-row :is(strong,small), .pbs-role-change-label, .pbs-role-task > span, .pbs-role-alias-row > button:first-child, .pbs-role-option :is(strong,small) {
      display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    }
    .pbs-role-row small { margin-top: 3px; }
    .pbs-role-row .pbs-role-change-label { max-width: 50%; color: var(--admin-green); text-align: end; }
    .pbs-role-name, .pbs-role-action { display: flex; gap: 14px; align-items: center; text-align: start; width: 100%; }
    .pbs-role-name { min-width: 0; flex: 1; height: 100%; }
    .pbs-role-name > svg, .pbs-role-action > svg { flex: none; color: var(--admin-green); }
    .pbs-role-name > svg:last-child, .pbs-role-action > svg:last-child, .pbs-role-name strong svg { color: var(--admin-muted); }
    .pbs-role-name strong svg { display: inline; vertical-align: middle; margin-left: 4px; }
    .pbs-role-action { padding: 12px 10px; min-height: 80px; border-radius: 12px; border-bottom: 1px solid var(--admin-line); }
    .pbs-role-action small { margin-top: 5px; }
    .pbs-role-more { text-align: start; color: var(--admin-muted); padding: 12px 10px; }
    .pbs-role-more::before { content: '▸'; margin-right: 7px; }
    .pbs-role-more[aria-expanded=true]::before { content: '▾'; }
    .pbs-role-switch, .pbs-role-list > .pbs-role-spread button, .pbs-role-box .pbs-role-spread button { color: var(--admin-green); padding-inline: 6px; font-weight: 600; }
    .pbs-role-panel .pbs-role-preview { width: 72px; padding: 0 5px; background: transparent; flex: none; }
    .pbs-role-panel .pbs-role-preview[aria-pressed=true], .pbs-role-panel button:enabled:hover { background: var(--admin-subtle); border-radius: 10px; }
    .pbs-role-panel button.primary:enabled:hover { background: var(--admin-hover); }
    .pbs-role-panel .pbs-role-old { color: var(--admin-warn); }
    .pbs-role-audition { position: relative; flex: none; }
    .pbs-role-panel .pbs-role-preview-status { position: absolute; inset: auto 0 -1px; height: 3px; border: 0; }
    .pbs-role-panel .pbs-role-preview-status progress { position: absolute; inset: 0; width: 100%; height: 3px; }
    .pbs-role-panel .pbs-role-preview-status:has([role=alert]) { height: auto; background: var(--admin-error-bg); color: var(--admin-red); }
    .pbs-role-audition .pbs-role-preview-status:has([role=alert]) { left: auto; width: min(75vw, 300px); }
    .pbs-role-task > strong { flex: none; display: flex; align-items: center; }
    .pbs-admin .pbs-role-chapter { gap: 6px; }
    .pbs-role-chapter h2 { font-size: 16px; }
    .pbs-role-chapter h2 small { font-weight: 400; }
    .pbs-role-chapter .pbs-ch-link { font-size: 14px; }
    .pbs-role-chapter .pbs-role-row { min-height: 69px; height: auto; gap: 6px; padding: 6px 0; }
    .pbs-role-chapter .pbs-role-name { padding: 5px 6px; }
    .pbs-role-tabs { display: grid; grid-template-columns: 1fr 1fr; padding: 4px; background: var(--admin-subtle); border-radius: 14px; }
    .pbs-role-tabs button { border-radius: 10px; color: var(--admin-muted); font-weight: 600; }
    .pbs-role-tabs button[aria-selected=true] { color: var(--admin-green); background: var(--admin-paper); box-shadow: 0 1px 4px #263b3020; }
    .pbs-role-alias-row { border-bottom: 1px solid var(--admin-line); }
    .pbs-role-alias-row > button:first-child { flex: 1; min-width: 0; padding-inline: 4px; text-align: start; color: var(--admin-green); }
    .pbs-role-danger { color: var(--admin-red); padding: 0 8px; }
    .pbs-role-option { height: 52px; width: 100%; padding-inline: 12px; border-radius: 12px; }
    .pbs-role-option small { margin-left: auto; }
    .pbs-role-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .pbs-role-chips button { border: 1px solid var(--admin-line); border-radius: 10px; padding: 6px 10px; font-weight: 600; }
    .pbs-role-option[aria-pressed=true], .pbs-role-chips button[aria-pressed=true] { background: var(--admin-soft); color: var(--admin-green); }
    .pbs-role-list button:focus-visible, .pbs-role-box button:focus-visible { outline-offset: -3px; }
    @media ${adminMobileQuery} {
      .pbs-admin .pbs-role-page { gap: 12px; }
      .pbs-role-panel h1 { font-size: 22px; }
      .pbs-role-box { padding: 14px; }
      .pbs-role-list.pbs-role-box { padding-inline: 10px; }
      .pbs-role-action, .pbs-role-name, .pbs-role-row { gap: 7px; }
    }
    @media(max-width: 420px) {
      .pbs-role-search input::placeholder { font-size: 14px; }
      .pbs-role-name > svg:last-child { display: none; }
    }
  `}</style>;
}
