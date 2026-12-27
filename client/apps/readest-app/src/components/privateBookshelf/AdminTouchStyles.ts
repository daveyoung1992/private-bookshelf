import { adminMobileQuery } from './AdminMobile';

export const adminTouchStyles = `
  @media ${adminMobileQuery} {
    .pbs-admin :is(.pbs-overview-head a, .pbs-role-name, .pbs-role-back, .pbs-role-switch, .pbs-role-preview, .pbs-role-chips button, .pbs-tts-chips button) {
      min-inline-size: 44px;
      min-block-size: 44px;
    }

    .pbs-admin :is(.pbs-overview-head a, .pbs-role-name, .pbs-role-back, .pbs-role-switch, .pbs-role-preview, .pbs-role-chips button, .pbs-tts-chips button,
      .pv-actions button, .pbs-cast-dialog-panel button, .pbs-model-options [role='option']):focus-visible {
      outline: 2px solid var(--admin-focus);
      outline-offset: 2px;
    }

    .pbs-admin :is(.pbs-admin-button, .pbs-role-name, .pbs-role-back, .pbs-role-switch, .pbs-role-preview, .pbs-role-chips button, .pbs-tts-chips button,
      .pbs-overview-head a, .pbs-cast-button) {
      transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
    }

    .pbs-admin :is(.pbs-admin-button, .pbs-role-name, .pbs-role-back, .pbs-role-switch, .pbs-role-preview, .pbs-role-chips button, .pbs-tts-chips button,
      .pbs-overview-head a, .pbs-cast-button):active:not(:disabled,[aria-disabled='true']) {
      box-shadow: inset 0 0 0 2px color-mix(in srgb, currentColor 20%, transparent);
    }

    .pbs-admin :is(.pv-actions, .pbs-admin-actions, .pbs-tts-chips) {
      row-gap: 8px;
    }

    .pbs-cast-dialog-root .pbs-cast-dialog-panel :focus-visible,
    .pbs-model-options [role='option']:focus-visible {
      outline: 2px solid var(--admin-focus);
      outline-offset: 2px;
    }

    .pbs-cast-dialog-root .pbs-cast-dialog-panel button:active:not(:disabled,[aria-disabled='true']) {
      box-shadow: inset 0 0 0 2px color-mix(in srgb, currentColor 20%, transparent);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .pbs-admin :is(.pbs-admin-button, .pbs-role-name, .pbs-role-back, .pbs-role-switch, .pbs-role-preview, .pbs-role-chips button, .pbs-tts-chips button,
      .pbs-overview-head a, .pbs-cast-button) {
      transition: none;
    }
  }
`;
