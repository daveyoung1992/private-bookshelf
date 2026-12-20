import { launchBrowser } from "../../client/tests/e2e/_launch.mjs";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const sharp = createRequire(import.meta.url)("../../client/node_modules/.pnpm/node_modules/sharp");
const dir = fileURLToPath(new URL("screens/", import.meta.url));
await mkdir(dir, { recursive: true });
const browser = await launchBrowser();
try {
  for (const [width, height] of [
    [390, 844],
    [320, 640],
    [430, 932],
    [1366, 900],
  ]) {
    const p = await browser.newPage({ viewport: { width, height }, locale: "zh-CN" });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("request", (r) => {
      if (/^https?:/.test(r.url())) errors.push("remote request");
    });
    p.setDefaultTimeout(3000);
    const btn = (name) => p.getByRole("button", { name, exact: true });
    const click = async (name) => btn(name).click();
    const shot = async (name) => {
      await p.waitForTimeout(90);
      assert.deepEqual(errors, []);
      const overflow = await p.evaluate(
        () =>
          document.documentElement.scrollWidth > innerWidth ||
          [...document.querySelectorAll(".sheet,.detail,.directory,main")].some(
            (e) => e.scrollWidth > e.clientWidth + 1,
          ),
      );
      assert.ok(!overflow, `${width} ${name} overflow`);
      if (width === 390 || width > 1000)
        await p.screenshot({ path: `${dir}${width === 390 ? "mobile" : "desktop"}-${name}.png` });
    };
    await p.goto(new URL("index.html", import.meta.url).href);
    await shot("books");
    await p.getByText("雾港来信", { exact: true }).last().click();
    await shot("list");
    await p.getByLabel("查找章节").fill("147");
    await shot("search");
    await p
      .getByText(/第 147 章/)
      .first()
      .click();
    if (width > 1000) await btn("清空").click();
    await shot("audio");
    await click("播放音频");
    await p.getByLabel("播放进度").fill("120");
    await click("暂停");
    await click("重新生成音频");
    await p.getByLabel("结束章节").selectOption("151");
    await shot("range");
    await click("下一步，核对范围");
    await shot("check");
    await click("确认重录 2 章");
    await click("任务");
    await shot("tasks");
    await p.getByText("重新生成音频", { exact: true }).click();
    await click("分析");
    await p.reload();
    await shot("analysis");
    await click("重新分析");
    await p.getByRole("checkbox").click();
    await shot("options");
    await click("下一步，核对范围");
    await click("关闭");
    await click("音频");
    await click("删除本章音频");
    await shot("delete");
    await click("确认删除音频");
    await btn("生成音频").waitFor();
    await shot("empty");
    await click("下一章");
    await btn("播放音频").waitFor();
    assert.deepEqual(await p.locator(".detail .tabs button").allTextContents(), ["音频", "分析"]);
    assert.equal(await p.locator(".bookbar button:visible").count(), 1);
    await click("音色库");
    await click("音色组");
    await shot("voices");
    await click("设置");
    await shot("settings");
    if (width === 390) {
      await p.goto(new URL("index.html#0/0/150/2", import.meta.url).href);
      await p.reload();
      await click("重新分析");
      await click("下一步，核对范围");
      await click("确认分析 1 章");
      await p.getByText("分析已完成", { exact: true }).waitFor({ timeout: 8500 });
      await shot("analyzed");
    }
    await p.close();
    console.log(width, "passed");
  }
  for (const [filename, names] of Object.entries({
    flow: ["books", "list", "audio"],
    actions: ["analysis", "range", "check"],
    more: ["options", "delete", "empty"],
    nav: ["tasks", "voices", "settings"],
  })) {
    await sharp({ create: { width: 1250, height: 884, channels: 3, background: "#d5deda" } })
      .composite(names.map((name, i) => ({ input: `${dir}mobile-${name}.png`, left: 20 + 410 * i, top: 20 })))
      .png()
      .toFile(`${dir}${filename}.png`);
  }
  const pdf = await browser.newPage();
  const frames = [
    "books",
    "list",
    "search",
    "audio",
    "range",
    "check",
    "tasks",
    "analysis",
    "options",
    "analyzed",
    "delete",
    "empty",
    "voices",
    "settings",
  ];
  await pdf.goto(new URL("index.html", import.meta.url).href);
  await pdf.setContent(
    "<style>@page{size:390px 844px;margin:0}body{margin:0}img{display:block;width:390px;height:844px;break-inside:avoid}</style>" +
      frames.map((f) => '<img src="screens/mobile-' + f + '.png">').join(""),
  );
  await pdf.evaluate(async () => {
    for (const i of document.images) await i.decode();
  });
  await pdf.pdf({ path: dir + "mobile.pdf", preferCSSPageSize: true, printBackground: true });
} finally {
  await browser.close();
}
