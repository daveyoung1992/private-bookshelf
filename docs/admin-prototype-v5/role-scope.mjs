import { launchBrowser } from "../../client/tests/e2e/_launch.mjs";
import assert from "node:assert/strict";
const browser = await launchBrowser(),
  home = process.argv[2] || new URL("index.html", import.meta.url).href;
try {
  await Promise.all(
    [false, true].map(async (all) => {
      const p = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      p.setDefaultTimeout(4000);
      const btn = (name) => p.getByRole("button", { name }).first();
      const tap = async (name) => {
        await p.getByRole("button", { name }).first().tap();
        await p.waitForTimeout(270);
      };
      await p.goto(home + "#cast/2/pick/1");
      await p.locator(".vlist .spread").filter({ hasText: "长风" }).getByText("选用", { exact: true }).tap();
      assert.equal(await p.locator(".role-scope button").count(), 3);
      assert.equal(await btn(/仅当前收听章节/).getAttribute("aria-pressed"), "true");
      if (all) await tap(/该角色的全部已有录音/);
      await p.screenshot({
        path: new URL(`screens/role-${all ? "all" : "current"}.png`, import.meta.url).pathname,
      });
      await tap(all ? "确认换声重录 2 章" : "确认换声重录 1 章");
      await tap(/^任务$/);
      await tap(/重录林秋/);
      await p.getByText("已有录音 · 共 " + (all ? 2 : 1) + " 章", { exact: true }).waitFor();
      assert.doesNotMatch(await p.locator("main").innerText(), /第 (1|100) 章|查看重录章节/);
      await p.waitForTimeout(5500);
      await p.evaluate(() => (location.hash = "cast/2/role/1"));
      await p.waitForTimeout(450);
      if (!all) {
        await btn(/1 章仍使用其他音色/).waitFor();
        await tap(/换声后更新录音/);
        assert.ok(await btn(/确认同音色重录/).isDisabled());
        await tap("该角色的全部已有录音");
        assert.ok(await btn(/确认换声重录/).isDisabled());
        await p.getByRole("checkbox").check();
        assert.ok(await btn(/确认换声重录/).isEnabled());
      } else assert.equal(await btn(/换声后更新录音/).count(), 0);
      for (const [n, voice] of [
        [100, "长风"],
        [1, all ? "长风" : "小禾"],
        [2, null],
        [99, null],
      ]) {
        await p.evaluate((n) => (location.hash = "0/2/" + n + "/1"), n);
        await p.waitForTimeout(390);
        if (voice) {
          await tap("录音详情");
          assert.equal(
            await p
              .locator("[role=dialog] .spread")
              .filter({ hasText: "林秋" })
              .locator("strong")
              .innerText(),
            voice,
          );
          await tap("完成");
        } else assert.equal(await p.getByRole("button", { name: "播放音频" }).count(), 0);
      }
      console.log(all ? "all" : "current", "ok");
      await p.close();
    }),
  );
} finally {
  await browser.close();
}
