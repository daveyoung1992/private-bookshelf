import { launchBrowser } from "../../client/tests/e2e/_launch.mjs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const home = new URL("index.html", import.meta.url).href;
const browser = await launchBrowser();
try {
  for (const width of [390, 320, 1366, 430]) {
    const p = await browser.newPage({
      viewport: { width, height: width === 320 ? 640 : width === 390 ? 844 : 900 },
      isMobile: width < 600,
      hasTouch: width < 600,
      reducedMotion: width === 430 ? "reduce" : "no-preference",
    });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.setDefaultTimeout(3500);
    const click = async (name) => {
      await p
        .getByRole("button", { name, exact: typeof name === "string" })
        .first()
        .click();
      await p.waitForTimeout(310);
    };
    const goto = async (path) => {
      await p.goto(home + "?path=" + encodeURIComponent(path) + "#" + path);
      await p.waitForTimeout(450);
    };
    const snapshot = () =>
      p.locator(".vcast .vlist .spread:visible").evaluateAll((rows) =>
        rows.map((row) => {
          const { x, y, width, height } = row.getBoundingClientRect();
          return [x, y, width, height, window.scrollY];
        }),
      );
    for (const page of ["voices", "cast/0/pick/1", "cast/0/pickgroup/1"]) {
      await goto(page);
      const previews = p.locator(".vlist .vpreview:visible");
      const first = previews.nth(0),
        second = previews.nth(1);
      await second.scrollIntoViewIfNeeded();
      const before = await snapshot();
      assert.ok(before.length > 1);
      await second.click();
      await p.waitForTimeout(140);
      assert.deepEqual(await snapshot(), before);
      await p.waitForTimeout(410);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await second.getAttribute("data-phase"), "playing");
      assert.equal(await p.locator(".vpreview[data-phase]").count(), 1);
      if (width === 390 && page === "voices") {
        await p.waitForTimeout(1150);
        await p.screenshot({ path: fileURLToPath(new URL("screens/listening.png", import.meta.url)) });
      }
      await first.click();
      await p.waitForTimeout(480);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await second.getAttribute("data-phase"), null);
      await first.click();
      await p.waitForTimeout(200);
      assert.deepEqual(await snapshot(), before);
    }
    await goto("0/0");
    await p.getByLabel("查找章节").fill("雾中的桥");
    await p.waitForTimeout(200);
    const list = p.locator(".chapters");
    await list.evaluate((el) => {
      el.scrollTop = 362;
    });
    await p.waitForTimeout(200);
    const top = await list.evaluate((el) => el.scrollTop);
    await click("人物与配音");
    await click(/林秋 ·/);
    await click(/换声试听/);
    await p.locator("[role=dialog] .vpreview").first().click();
    await p.goBack();
    await p.waitForTimeout(350);
    assert.equal(await p.locator("[role=dialog]").count(), 0);
    assert.match(p.url(), /cast\/0\/role\/1$/);
    assert.equal(await p.locator(".vpreview[data-phase]").count(), 0);
    await p.goBack();
    await p.waitForTimeout(150);
    await p.goBack();
    await list.waitFor();
    await p.waitForTimeout(280);
    assert.equal(await p.getByLabel("查找章节").inputValue(), "雾中的桥");
    assert.equal(await list.evaluate((el) => el.scrollTop), top);
    await goto("0/0/150/1");
    const title = p.locator(".detail h2").first();
    let y = (await title.boundingBox()).y;
    await click("分析");
    assert.equal((await title.boundingBox()).y, y);
    await click("音频");
    await click("重新生成音频");
    await click("连续章节");
    await p.goBack();
    await p.waitForTimeout(260);
    assert.equal(await p.locator("[role=dialog]").count(), 0);
    assert.match(p.url(), /150\/1$/);
    await goto("tasks/fill/0");
    await click(/起始章节/);
    await p.goBack();
    await p.waitForTimeout(220);
    assert.equal(await p.locator("[role=dialog]").count(), 0);
    assert.match(p.url(), /tasks\/fill\/0$/);
    assert.deepEqual(errors, []);
    console.log(width, "stable");
    await p.close();
  }
} finally {
  await browser.close();
}
