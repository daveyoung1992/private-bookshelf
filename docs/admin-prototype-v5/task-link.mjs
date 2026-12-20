import { webkit, chromium } from "../../client/node_modules/playwright/index.mjs";
import assert from "node:assert/strict";
const home = process.argv[2] || new URL("index.html", import.meta.url).href;
await Promise.all(
  [webkit, chromium].map(async (engine) => {
    const b = await engine.launch();
    try {
      const p = await b.newPage({ viewport: { width: 402, height: 680 }, hasTouch: true, isMobile: true });
      p.setDefaultTimeout(9000);
      await p.goto(home + "#0/2/100/3");
      await p.getByRole("button", { name: "更换林秋的音色" }).tap();
      await p
        .locator("[role=dialog] .vrow")
        .filter({ hasText: "长风" })
        .getByText("选用", { exact: true })
        .first()
        .tap();
      await p.getByRole("button", { name: "确认换声重录 1 章" }).tap();
      const link = p.locator(".chapter-task-link");
      await link.getByText("已完成").waitFor();
      for (const width of [402, 320, 390, 430, 1366]) {
        await p.setViewportSize({ width, height: 780 });
        await p.waitForTimeout(180);
        if (width === 402 && engine === webkit)
          await p.screenshot({ path: "screens/role-done.png", fullPage: true });
        const size = await link.evaluate((el) => {
          const [name, state, icon] = el.children;
          const measured = () => {
            const box = el.getBoundingClientRect(),
              rects = [name, state, icon].map((item) => item.getBoundingClientRect());
            return (
              box.height <= 52 &&
              box.height >= 44 &&
              rects.every((r) => Math.abs(r.y + r.height / 2 - box.y - box.height / 2) < 1) &&
              rects[1].right <= rects[2].left &&
              rects[0].right <= rects[1].left &&
              box.right - rects[2].right >= 10 &&
              state.scrollWidth <= state.clientWidth
            );
          };
          const normal = measured(),
            saved = name.textContent;
          name.textContent = saved.repeat(25);
          const long = measured() && name.scrollWidth > name.clientWidth;
          name.textContent = saved;
          return [normal, long, el.offsetHeight];
        });
        console.log(engine.name(), width, size);
        assert.deepEqual(size, [true, true, 48]);
      }
      await link.click();
      await p.waitForURL(/#tasks\/detail/);
    } finally {
      await b.close();
    }
  }),
);
