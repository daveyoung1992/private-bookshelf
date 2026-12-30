import assert from 'node:assert/strict';

// Exercise the public settings UI before using Media Session titles as audible sentence markers.
export async function chooseLockScreenTitle(page, mode) {
  const dock = page.getByTestId('pbs-dockbar');
  await dock.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('region', { name: '设置', exact: true });
  await settings.getByRole('button', { name: /^听书/ }).click();
  const titles = settings.getByRole('radiogroup', { name: '锁屏标题', exact: true });
  await titles.getByRole('radio', { name: '章节', checked: true, exact: true }).waitFor();
  if (mode === '逐句') await titles.getByRole('radio', { name: mode, exact: true }).click();
  await titles.getByRole('radio', { name: mode, checked: true, exact: true }).waitFor();
  assert.equal(await settings.getByLabel('锁屏标题预览').innerText().then(text => text.includes('清晨，海面平得像一张纸。')), mode === '逐句');
  await dock.getByRole('button', { name: '书架', exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
}
