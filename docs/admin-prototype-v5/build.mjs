import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const client = resolve(directory, "../../client");
const require = createRequire(join(client, "package.json"));
const appRequire = createRequire(join(client, "apps/readest-app/package.json"));
const { build } = require(join(client, "node_modules/.pnpm/node_modules/esbuild"));
const bundle = await build({
  entryPoints: [join(directory, "main.tsx")],
  bundle: true,
  write: false,
  minify: true,
  charset: "utf8",
  jsx: "automatic",
  target: "es2022",
  format: "iife",
  legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    react: dirname(appRequire.resolve("react/package.json")),
    "react-dom": dirname(appRequire.resolve("react-dom/package.json")),
  },
  nodePaths: [join(client, "apps/readest-app/node_modules"), join(client, "node_modules")],
});
const css = (
  await Promise.all(
    ["styles", "base", "library", "settings", "providers", "voices", "tasks", "experience", "window-rows"].map((n) =>
      readFile(join(directory, n + ".css"), "utf8"),
    ),
  )
).join("\n");
const javascript = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
await writeFile(
  join(directory, "index.html"),
  `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>私有书架 · 管理后台交互稿 · V5</title>
  <style>${css}</style>
</head>
<body>
  <div id="root"></div>
  <noscript>打开 JavaScript 后即可操作原型。</noscript>
  <script>${javascript}</script>
</body>
</html>
`,
);
console.log("Generated standalone index.html.");
