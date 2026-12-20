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
      p.setDefaultTimeout(3700);
      const btn = (name) => p.getByRole("button", { name }).first();
      const tap = async (n) => {
        await btn(n).tap();
        await p.waitForTimeout(320);
      };
      const open = async (path) => {
        await p.goto(home + "#" + path);
        await p.waitForTimeout(370);
      };
      await open("cast/2");
      const search = p.getByPlaceholder(/搜索人物/);
      await search.fill("青舟97");
      assert.match(await btn(/温远 ·/).innerText(), /青舟97 等 100 个别名/);
      await tap(/温远 ·/);
      assert.equal(await btn(/换声后更新录音/).count(), 0);
      assert.equal(await btn(/用相同音色重录/).count(), 0);
      await p.locator("summary").first().tap();
      await tap(/用相同音色重录/);
      assert.ok(await btn("确认同音色重录").isDisabled());
      await p.getByRole("checkbox").check();
      assert.ok(await btn("确认同音色重录").isEnabled());
      await tap("该角色的全部已有录音");
      assert.ok(await btn("确认同音色重录").isDisabled());
      await open("cast/2/aliases/2");
      await p.getByPlaceholder("搜索别名").fill("青舟97");
      await tap("编辑别名青舟97");
      await p.locator("textarea").fill("Old Friend, Old Friend, 阿远\nAnother Name");
      await tap("保存别名");
      await btn(/102 个别名/).waitFor();
      await tap("全部人物与配音");
      await search.fill("Old Friend");
      assert.match(await btn(/温远 ·/).innerText(), /Old Friend 等 102/);
      await open("tasks");
      await p.locator(".task-filters select").first().selectOption("已完成");
      await p.waitForTimeout(250);
      const row = p.locator(".task-row").first();
      await row.focus();
      const result = await row.evaluate((el) => {
        const percent = el.querySelector(".task-track span");
        const c = getComputedStyle(el);
        return [
          percent.innerText,
          percent.offsetHeight,
          parseFloat(getComputedStyle(percent).lineHeight),
          parseFloat(c.borderRadius),
          parseFloat(c.paddingLeft),
        ];
      });
      console.log(engine.name(), result);
      assert.equal(result[0], "100%");
      assert.equal(result[1], result[2]);
      assert.ok(result[3] >= 12 && result[4] >= 12);
      assert.deepEqual(errors, []);
    } finally {
      await b.close();
    }
  }),
);
