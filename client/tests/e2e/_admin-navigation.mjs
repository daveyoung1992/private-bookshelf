import assert from 'node:assert/strict';

export function adminNavigation(page) {
  // The shell renders desktop and mobile navigation at the same time.
  return page.getByRole('navigation', { name: '后台导航', exact: true }).filter({ visible: true });
}

export async function openAdminSection(page, name) {
  await adminNavigation(page).getByRole('link', { name, exact: true }).click();
  await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
}

export async function openAdminSetting(page, name) {
  await openAdminSection(page, '设置');
  const paths = {
    分析模型顺序: ['分析服务', '分析模型顺序'],
    操作记录: ['运行记录', '操作审计'],
    播放体验与收听记录: ['运行记录', '今日播放体验'],
    语音用量与额度: ['用量与额度'],
  };
  for (const label of paths[name] ?? [name]) {
    await page.getByRole('main').getByRole('link', { name: label, exact: true }).click();
  }
}

export async function assertAdminNavigation(page) {
  const links = adminNavigation(page).getByRole('link');
  await links.first().waitFor();
  assert.deepEqual(await links.allTextContents(), ['书库', '任务', '音色库', '设置']);
}

export async function openBookImport(page) {
  await openAdminSection(page, '书库');
  await page.getByRole('link', { name: '添加书籍', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: '添加书籍', exact: true }).waitFor();
}

export async function openBookChapters(page, title) {
  await openAdminSection(page, '书库');
  await page.getByRole('list', { name: '书籍列表', exact: true }).getByRole('link', { name: title, exact: true }).click();
  await page.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
}

export async function openBookAction(page, title, action) {
  await openAdminSection(page, '书库');
  await page.getByRole('button', { name: `《${title}》更多操作`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await dialog.waitFor();
  await dialog.getByRole('link', { name: action, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  if (action === '永久删除') {
    await page.getByRole('dialog', { name: action, exact: true }).waitFor();
    return;
  }
  await page.getByRole('heading', { level: 1, name: ({ 上架: '上架状态', 下架: '上架状态', 永久删除: '永久删除', 更新正文: '更新正文' })[action] ?? '编辑资料', exact: true }).waitFor();
}

export async function openBookCast(page, title) {
  await openBookChapters(page, title);
  await page.getByRole('link', { name: '人物与配音', exact: true }).click();
  await page.getByRole('heading', { name: '人物与配音', exact: true }).waitFor();
}

export async function openVoiceGroups(page) {
  await openAdminSection(page, '音色库');
  await page.getByRole('tab', { name: '音色组', exact: true }).click();
  await page.getByRole('link', { name: '新建音色组', exact: true }).waitFor();
}

export async function openAutoPreparation(page) {
  await openAdminSection(page, '任务');
  await page.getByRole('link', { name: /^自动准备(?: 音频与分析库存)?$/ }).click();
  await page.getByRole('heading', { level: 1, name: '自动准备', exact: true }).waitFor();
}
