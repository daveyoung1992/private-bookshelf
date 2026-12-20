import { launchBrowser } from "../../client/tests/e2e/_launch.mjs";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
const dir = fileURLToPath(new URL(".", import.meta.url));
const home = new URL("index.html", import.meta.url).href;
const browser = await launchBrowser();
try {
  const init = await browser.newPage();
  await init.goto(home);
  const pages = await init.evaluate(() => window.prototypePages);
  console.log("Pages", pages.length);
  assert.equal(new Set(pages.map((x) => x[0])).size, pages.length);
  await init.close();
  const failures = [],
    results = [];
  await mkdir(dir + "screens", { recursive: true });
  for (const [width, height] of [
    [320, 640],
    [390, 844],
    [1366, 900],
  ]) {
    let idx = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        const p = await browser.newPage({
          viewport: { width, height },
          locale: "zh-CN",
          reducedMotion: "reduce",
          isMobile: width < 500,
          hasTouch: width < 500,
        });
        p.setDefaultTimeout(2700);
        let key = "";
        p.on("pageerror", (e) => failures.push([key, width, e.message]));
        p.on("request", (r) => {
          if (/^https?:/.test(r.url())) failures.push([key, width, "network"]);
        });
        while (idx < pages.length) {
          const j = idx++,
            [route, name] = pages[j];
          key = route;
          await p.goto(home + "?test=" + j + "#" + route);
          await p.waitForTimeout(95);
          const check = await p.evaluate(() => {
            const body = document.querySelector("[role=dialog]") || document.querySelector("main");
            if (!body) return { err: "empty" };
            const overflow = [...body.querySelectorAll("*")]
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && (r.left < -2 || r.right > innerWidth + 2);
              })
              .map((el) => el.textContent.slice(0, 24));
            return {
              overflow: [...new Set(overflow)].slice(0, 3),
              title: body.querySelector("h1,h2")?.innerText,
              buttons: [...body.querySelectorAll("button")]
                .filter((b) => b.offsetWidth > 0)
                .map((b) => b.innerText || b.ariaLabel),
              text: body.innerText.slice(0, 100),
              bad: /目录|序号|版本|修订|候选发布|回滚|书籍管理|管理书籍|功能定位示意/.test(body.innerText),
            };
          });
          if (check.err || check.bad || check.overflow?.length) failures.push([route, width, check]);
          if (width === 390) results[j] = [...pages[j], check];
          if (width !== 320 && !process.argv.includes("--check")) {
            await p.mouse.move(0, 0);
            if (width === 390)
              await p.addStyleTag({
                content:
                  "body:has(main){position:relative;min-height:100dvh}aside{position:absolute!important}",
              });
            await p.screenshot({
              path: `${dir}screens/${width === 390 ? "m" : "d"}${j + 1}.png`,
              fullPage: true,
            });
          }
        }
        await p.close();
      }),
    );
    console.log(width, "done");
  }
  await writeFile("/tmp/pbs-v5-check.json", JSON.stringify({ results, failures }, null, 2));
  console.log("issues", failures.length, JSON.stringify(failures).slice(0, 2200));
  if (!process.argv.includes("--check")) {
    const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    const rows = pages.map(
      ([url, name, path, ux, scope], i) =>
        `<section id="p${i + 1}"><h2>${i + 1} · <a href="index.html#${url}">${esc(name)} ↗</a></h2><p>${esc(path)}</p><article><a href="screens/m${i + 1}.png"><img loading="lazy" src="screens/m${i + 1}.png" alt="手机图"></a><div><b>操作是否简洁</b><p>${esc(ux)}</p><b>功能覆盖与限制</b><p>${esc(scope)}</p><a href="screens/d${i + 1}.png"><img loading="lazy" src="screens/d${i + 1}.png" alt="桌面图"></a><p><a href="index.html#${url}">进入此页操作</a>　<a href="#top">回到清单</a></p></div></article></section>`,
    );
    await writeFile(
      dir + "review.html",
      `<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>私有书架 · 逐页评审</title><style>body{margin:24px auto;max-width:1100px;padding:0 16px;color:#173e36;background:#f4f6f3;font:16px/1.65 system-ui}a{color:#096353}section{border-top:1px solid #bacac4;padding:18px 0}article{display:grid;grid-template-columns:32% 1fr;gap:28px}img{width:100%;border:1px solid #ccd7d2}nav{display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:8px}nav a{background:white;padding:10px;text-decoration:none;border-radius:10px}h2{margin:0}p{margin:6px 0 18px} @media(max-width:650px){article{display:block}article img{margin:10px auto;display:block;max-width:390px}nav{grid-template-columns:1fr 1fr;font-size:14px}}</style><body id=top><h1>管理后台 · ${pages.length} 页评审</h1><p><a href="index.html">从书库开始操作</a> · 点击任一页名可进入交互稿。数据和音频均为模拟，刷新复位。每页的说明是设计检查要点，正式功能差距详见 README。</p><nav>${pages.map((x, i) => `<a href="#p${i + 1}">${i + 1}. ${esc(x[1])}</a>`).join("")}</nav>${rows.join("")}</body></html>`,
    );
    await writeFile(
      dir + "pages.md",
      "# 逐页操作与覆盖核对\n\n点击页名进入原型。图为 Chrome 中的手机与桌面布局。\n\n|页|实际入口|操作评审|覆盖与限制|图|\n|---|---|---|---|---|\n" +
        pages
          .map(
            ([u, n, p, x, f], i) =>
              `|[${i + 1} ${n}](index.html#${u})|${p}|${x}|${f}|[手机](screens/m${i + 1}.png) · [桌面](screens/d${i + 1}.png)|`,
          )
          .join("\n") +
        "\n",
    );
  }
} finally {
  await browser.close();
}
