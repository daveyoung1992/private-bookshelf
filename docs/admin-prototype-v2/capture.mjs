import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchBrowser } from '../../client/tests/e2e/_launch.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
await mkdir(join(directory, 'screens'), { recursive: true });
const browser = await launchBrowser();
const routes = [
  'home', 'books', 'book', 'upload', 'versions', 'cleanup', 'profiles', 'collections', 'group', 'members', 'member', 'access',
  'ai-providers', 'ai-provider', 'analysis-settings', 'ai-usage', 'tasks', 'task', 'analysis-jobs', 'characters',
  'cast', 'chapter-audio', 'tts-providers', 'tts-provider', 'voices', 'voice-group', 'usage', 'audio-jobs', 'storage', 'audit',
  'reader-home', 'reader-detail', 'reader-player',
];
const base = pathToFileURL(join(directory, 'index.html')).href;
const errors = [];
const screenshots = new Set();
const links = (page) => (name) => page.getByRole('button', { name, exact: true });

async function open(page, route) {
  await page.goto(`${base}#${route}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  assert.equal(await page.locator('.content h1').count(), 1, route);
}

async function shot(page, name) {
  const modal = await page.getByRole('dialog').first().isVisible();
  await page.screenshot({ path: join(directory, 'screens', `${name}.png`), fullPage: !modal, animations: 'disabled' });
  screenshots.add(name);
}

try {
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  desktop.setDefaultTimeout(4200);
  desktop.on('pageerror', (error) => errors.push(error.message));
  for (const route of routes) {
    await open(desktop, route);
    await shot(desktop, route);
  }

  await open(desktop, 'cast');
  const lin = desktop.getByRole('group', { name: '林舟', exact: true });
  const openVoice = lin.getByRole('button', { name: '林舟的音色' });
  assert.equal(await lin.getByRole('button', { name: '保存林舟的配音' }).count(), 0);
  await openVoice.click();
  const search = desktop.getByRole('combobox', { name: '搜索林舟的音色' });
  await desktop.getByText('当前与最近使用', { exact: true }).waitFor();
  await shot(desktop, 'cast-recent-voices');
  await search.fill('普通话');
  const voiceOptions = desktop.locator('.voice-options');
  await voiceOptions.getByRole('option', { name: /长河/ }).waitFor();
  assert.ok(await voiceOptions.getByRole('option').count() > 1);
  await shot(desktop, 'cast-voice-search');
  await voiceOptions.getByRole('option', { name: /望潮/ }).hover();
  const preview = desktop.getByRole('button', { name: '试听候选 · 长河', exact: true });
  await preview.hover();
  await preview.click();
  const dialog = desktop.getByRole('dialog');
  await dialog.getByText('长河 · Speechify', { exact: true }).waitFor();
  assert.match(await dialog.getByLabel('试听文本').inputValue(), /傍晚之前/);
  await dialog.getByLabel('试听文本').fill('今夜的潮水比往常更高。');
  await dialog.getByRole('button', { name: '试听', exact: true }).click();
  await dialog.getByRole('status').waitFor();
  await shot(desktop, 'cast-audition');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.match(await openVoice.innerText(), /闻舟/);
  assert.equal(await lin.getByRole('button', { name: '保存林舟的配音' }).count(), 0);

  await openVoice.click();
  await search.fill('晚晴');
  await search.press('Tab');
  const keyboardPreview = desktop.getByRole('button', { name: '试听候选 · 晚晴', exact: true });
  assert.equal(await keyboardPreview.evaluate((element) => document.activeElement === element), true);
  await keyboardPreview.press('Enter');
  await dialog.getByText('晚晴 · Azure Speech', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.match(await openVoice.innerText(), /闻舟/);

  await openVoice.click();
  await search.fill('长河');
  await desktop.getByRole('option', { name: /长河/ }).click();
  await lin.getByRole('button', { name: '保存林舟的配音' }).waitFor();
  assert.equal(await desktop.getByRole('button', { name: '保存小秋的配音' }).count(), 0);
  await shot(desktop, 'cast-row-save');
  await lin.getByRole('button', { name: '保存林舟的配音' }).click();
  await lin.getByRole('button', { name: '重生成林舟的音频' }).click();
  assert.equal(await dialog.getByLabel('发声对象').inputValue(), 'lin');
  await dialog.getByLabel('起始章').fill('2');
  await dialog.getByLabel('结束章').fill('4');
  await shot(desktop, 'cast-regeneration');
  await dialog.getByRole('button', { name: '确认重生成' }).click();
  await desktop.getByText(/第 2 至 4 章的林舟音频已进入重生成队列/).waitFor();
  await links(desktop)('查看任务').click();
  await desktop.getByRole('heading', { level: 1, name: /任务详情/ }).waitFor();
  await desktop.getByText('《雾港来信》林舟重生成', { exact: true }).waitFor();
  await desktop.goBack();
  await links(desktop)('章节音频').click();
  await desktop.getByRole('button', { name: '重新生成第 2 章' }).click();
  assert.equal(await dialog.getByLabel('起始章').inputValue(), '2');
  assert.equal(await dialog.getByLabel('发声对象').inputValue(), 'all');
  await dialog.getByRole('button', { name: '全部章节', exact: true }).click();
  assert.equal(await dialog.getByLabel('起始章').inputValue(), '1');
  assert.equal(await dialog.getByLabel('结束章').inputValue(), '6');
  await dialog.getByText('将重生成第 1 至 6 章 · 全部发声对象', { exact: true }).waitFor();
  await shot(desktop, 'chapter-regeneration');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await desktop.getByText(/第 1 至 6 章.*已进入重生成队列/).count(), 0);

  await open(desktop, 'upload');
  await links(desktop)('选择 TXT').click();
  await desktop.getByLabel('预览章节').waitFor();
  await shot(desktop, 'import-preview');
  await links(desktop)('预览清理（可选）').click();
  await desktop.getByText('清理规则', { exact: true }).click();
  await shot(desktop, 'import-cleanup');
  await links(desktop)('应用并继续').click();
  await desktop.getByLabel('入库后立即上架').check();
  await links(desktop)('预览读者权限').click();
  await dialog.getByText('示例少年', { exact: true }).waitFor();
  await shot(desktop, 'import-access-preview');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await links(desktop)('入库并上架').click();
  await links(desktop)('查看书籍').waitFor();
  await shot(desktop, 'import-result');

  await open(desktop, 'analysis-settings');
  await desktop.getByTestId('analysis-model-search').fill('白桥');
  await desktop.getByTestId('model-baiqiao-story').click();
  await desktop.getByRole('button', { name: /保存.*模型/ }).click();
  await desktop.getByTestId('analysis-current-model').getByText(/Baiqiao Story/).waitFor();
  await desktop.getByRole('navigation', { name: '后台导航' }).getByRole('button', { name: 'AI 用量', exact: true }).click();
  await desktop.getByRole('heading', { level: 1, name: 'AI 用量', exact: true }).waitFor();
  await desktop.getByTestId('ai-usage-totals').getByText('76 次调用').waitFor();
  await links(desktop)('供应商账期').click();
  await desktop.getByRole('progressbar', { name: '5 小时窗口' }).waitFor();
  await desktop.getByRole('progressbar', { name: '7 天窗口' }).waitFor();
  await shot(desktop, 'ai-usage-quota');
  await open(desktop, 'ai-provider');
  await links(desktop)('查看该账号用量').click();
  assert.equal(await desktop.getByLabel('AI 供应商账号').inputValue(), 'ai-lan');
  await desktop.getByTestId('ai-usage-totals').getByText('54 次调用').waitFor();
  await open(desktop, 'usage');
  await links(desktop)('待对账').click();
  await desktop.getByRole('button', { name: '结清 S-1041' }).click();
  await shot(desktop, 'usage-settlement');
  await dialog.getByTestId('confirm-settlement').click();
  assert.equal(await desktop.getByTestId('usage-S-1041').count(), 0);
  await open(desktop, 'storage');
  await desktop.getByRole('button', { name: /预览回收/ }).click();
  await shot(desktop, 'storage-confirm');
  await desktop.getByRole('button', { name: /确认回收/ }).click();
  await desktop.getByText(/已回收 [\d.]+ GiB/).first().waitFor();

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true });
  mobile.setDefaultTimeout(4200);
  mobile.on('pageerror', (error) => errors.push(error.message));
  for (const route of ['cast', 'chapter-audio', 'upload', 'analysis-settings', 'reader-player']) {
    await open(mobile, route);
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390, route);
    await shot(mobile, `mobile-${route}`);
  }
  await open(mobile, 'cast');
  await mobile.getByRole('button', { name: '林舟的音色', exact: true }).tap();
  await mobile.getByRole('combobox', { name: '搜索林舟的音色' }).fill('长河');
  await mobile.getByRole('button', { name: '试听候选 · 长河', exact: true }).tap();
  await mobile.getByRole('dialog', { name: '试听 · 林舟' }).getByText('长河 · Speechify', { exact: true }).waitFor();
  await shot(mobile, 'mobile-cast-audition');
  assert.deepEqual(errors, []);
  console.log(`Captured ${screenshots.size} screenshots and verified the interaction paths.`);
} finally {
  await browser.close();
}
