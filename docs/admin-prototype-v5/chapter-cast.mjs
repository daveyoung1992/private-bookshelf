import { webkit, chromium } from "../../client/node_modules/playwright/index.mjs";
import assert from "node:assert/strict";
const home = process.argv[2] || new URL("index.html", import.meta.url).href;
await Promise.all(
  [webkit, chromium].map(async (engine) => {
    const b = await engine.launch();
    try {
      const p = await b.newPage({
        viewport: { width: engine === webkit ? 402 : 320, height: engine === webkit ? 748 : 640 },
        hasTouch: true,
        isMobile: true,
      });
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.setDefaultTimeout(3600);
      const tap = async (label) => {
        await p.getByRole("button", { name: label, exact: true }).first().tap();
        await p.waitForTimeout(400);
      };
      const people = p.locator(".chapter-person");
      const names = () => people.locator("strong").allTextContents();
      await p.goto(home + "#0/0/150/2");
      assert.equal(await people.count(), 0);
      await tap("角色");
      await people.first().waitFor();
      assert.deepEqual(await names(), ["林秋", "温远", "陆叔"]);
      const row = people.nth(1);
      const h = (await row.boundingBox()).height;
      await tap("试听长风");
      assert.equal((await row.boundingBox()).height, h);
      await tap("更换温远的音色");
      await p
        .locator("[role=dialog] .vrow")
        .filter({ hasText: "小禾" })
        .getByText("选用", { exact: true })
        .first()
        .tap();
      await p.waitForTimeout(480);
      await p.getByRole("button", { name: /只用于今后/ }).tap();
      await tap("保存配音，不重录");
      assert.ok(p.url().endsWith("#0/0/150/3"));
      assert.match(await row.innerText(), /小禾[\s\S]*录音仍用长风/);
      await tap("下一章");
      assert.deepEqual(await names(), ["温远", "陆叔"]);
      assert.match(await people.first().innerText(), /小禾/);
      await tap("温远的人物详情");
      await p.getByRole("button", { name: /换声试听/ }).tap();
      await p.waitForTimeout(420);
      await tap("绑定音色组");
      await tap("选用此组");
      await tap("确认换声重录 1 章");
      assert.ok(p.url().endsWith("#0/0/151/3"));
      assert.match(await people.first().innerText(), /沉稳叙述/);
      await p.waitForTimeout(5400);
      await tap("音频");
      await tap("录音详情");
      assert.match(await p.locator("[role=dialog]").innerText(), /沉稳叙述/);
      await tap("完成");
      await tap("上一章");
      await tap("录音详情");
      assert.match(await p.locator("[role=dialog]").innerText(), /长风/);
      await p.goto(home + "#cast/2/aliases/2");
      await p.locator("textarea").fill("Ada Lake");
      const tab = async (name) => p.getByRole("tab", { name }).tap();
      await tab("角色合并");
      await p.getByPlaceholder("搜索要保留的人物或别名").fill("阿秋");
      await p.locator(".merge-option").click();
      assert.ok(await p.getByRole("button", { name: "确认合并人物" }).isDisabled());
      await tab("别名");
      assert.equal(await p.locator("textarea").inputValue(), "Ada Lake");
      await p.locator("textarea").fill("");
      await tab("角色合并");
      await tap("确认合并人物");
      await p.goto(home + "#0/2/100/3");
      await people.first().waitFor();
      assert.deepEqual(await names(), ["林秋", "陆叔"]);
      assert.deepEqual(errors, []);
      console.log(engine.name(), "chapter and merge passed");
    } finally {
      await b.close();
    }
  }),
);
