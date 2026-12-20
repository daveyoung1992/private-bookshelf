import { launchBrowser } from "../../client/tests/e2e/_launch.mjs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
const browser = await launchBrowser();
try {
  const p = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  p.setDefaultTimeout(3500);
  await p.goto(new URL("index.html#voices", import.meta.url).href);
  await p.waitForTimeout(350);
  const encoder = spawn(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-framerate",
      "24",
      "-i",
      "-",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "17",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      fileURLToPath(new URL("interaction.mp4", import.meta.url)),
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const c = await p.context().newCDPSession(p);
  let frame;
  c.on("Page.screencastFrame", ({ data, sessionId }) => {
    frame = Buffer.from(data, "base64");
    void c.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await c.send("Page.startScreencast", {
    format: "jpeg",
    quality: 96,
    everyNthFrame: 1,
    maxWidth: 780,
    maxHeight: 1688,
  });
  const pulse = setInterval(() => {
    if (frame) encoder.stdin.write(frame);
  }, 1000 / 24);
  const touch = async (name, wait) => {
    const button = p.getByRole("button", { name, exact: typeof name === "string" }).first();
    await button.waitFor();
    const r = await button.boundingBox();
    await p.evaluate(
      ({ x, y }) => {
        const el = document.createElement("div");
        el.style.cssText = `position:fixed;left:${x - 16}px;top:${y - 16}px;width:32px;height:32px;z-index:999;pointer-events:none;background:#b5dbc2aa;border:1px solid #114e40;border-radius:50%`;
        document.body.appendChild(el);
        el.animate(
          [
            { opacity: 0.75, transform: "scale(.6)" },
            { opacity: 0, transform: "scale(1.65)" },
          ],
          { duration: 400 },
        ).onfinish = () => el.remove();
      },
      { x: r.x + r.width / 2, y: r.y + r.height / 2 },
    );
    await button.tap();
    await p.waitForTimeout(wait);
  };
  try {
    await p.waitForTimeout(700);
    await touch("试听小禾", 2550);
    await touch("试听长风", 1860);
    await touch("停止长风", 550);
    await touch("书库", 600);
    await touch(/雾港来信.*沈青禾/, 700);
    await touch(/第 147 章/, 820);
    await touch("分析", 850);
    await touch("音频", 590);
    await touch("重新生成音频", 600);
    await touch("连续章节", 830);
    await touch("关闭", 620);
    await touch("章节列表", 540);
    await touch("人物与配音", 580);
    await touch(/林秋 ·/, 660);
    await touch(/换声试听/, 800);
    await touch("试听长风", 1700);
    await touch("关闭", 820);
  } finally {
    clearInterval(pulse);
    await c.send("Page.stopScreencast");
    encoder.stdin.end();
    const [code] = await once(encoder, "exit");
    if (code) throw Error("ffmpeg " + code);
  }
} finally {
  await browser.close();
}
