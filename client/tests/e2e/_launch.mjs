/**
 * Shared browser launcher for the own-protocol e2e scripts.
 *
 * Local runs use the installed system Chrome (channel 'chrome'). CI sets
 * PBS_E2E_CHANNEL=chromium and installs Playwright's bundled chromium, so the
 * same scripts work in both environments without hardcoding a channel.
 */
import { chromium } from 'playwright';

export function launchBrowser() {
  const channel = process.env.PBS_E2E_CHANNEL || 'chrome';
  return chromium.launch({
    channel,
    headless: true,
    args: ['--no-sandbox'],
  });
}
