import { webkit, chromium } from "../../client/node_modules/playwright/index.mjs";
import assert from "node:assert/strict";
const home = (process.argv[2] ?? new URL("index.html", import.meta.url).href) + "?inspect=1";
await Promise.all(
  [webkit, chromium].map(async (engine) => {
    const browser = await engine.launch();
    try {
      const p = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      p.setDefaultTimeout(3400);
      const issues = [];
      p.on("pageerror", (e) => issues.push(e.message));
      for (const path of ["0", "0/0", "tasks", "tasks/stock", "voices", "cast/0", "cast/0/pick/1"]) {
        await p.goto(home + "&case=" + encodeURIComponent(path) + "#" + path);
        await p.waitForTimeout(480);
        const root = p.locator(".window-root:visible").last();
        const scroller = root.locator(".window-scroll");
        await root.waitFor();
        const info = () =>
          root.evaluate((el) => [
            +el.dataset.total,
            +el.dataset.loaded,
            el.querySelectorAll(".window-item").length,
            el.querySelector(".window-scroll").scrollTop,
          ]);
        const before = await info();
        assert.ok(before[0] > 90, path + ": small list");
        assert.equal(await p.getByRole("button", { name: "下一页", exact: true }).count(), 0);
        for (let i = 0; i < 3; i++) {
          await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
          await p.waitForTimeout(250);
        }
        const after = await info();
        console.log(engine.name(), path, before, after);
        assert.ok(after[1] > before[1]);
        assert.ok(after[2] < 25);
        assert.ok(after[3] > before[3]);
        if (path === "0/0") {
          const mid = await root.evaluate((el) => {
            const s = el.querySelector(".window-scroll"),
              rect = s.getBoundingClientRect();
            return document
              .elementFromPoint(rect.left + 55, rect.top + 70)
              .closest("button")
              ?.innerText.split("\n")[0];
          });
          assert.ok(mid);
          await p.getByRole("button", { name: mid }).first().tap();
          await p.waitForTimeout(350);
          await p.goBack();
          await p.waitForTimeout(360);
          assert.ok(
            Math.abs((await info())[3] - after[3]) <= 1,
            "lost chapter scroll " + JSON.stringify(await info()),
          );
        }
        if (engine === chromium)
          await p.screenshot({
            path: new URL("screens/scroll-" + path.replaceAll("/", "-") + ".png", import.meta.url).pathname,
          });
      }
      assert.deepEqual(issues, []);
    } finally {
      await browser.close();
    }
  }),
);
