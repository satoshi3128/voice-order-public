// web/ をバンドルして public/ に出す（public/ は生成物。git 管理外）。
//   node scripts/build-web.ts [--watch]
import { build, context, type BuildOptions } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { MenuItem } from "../src/types.ts";
import { renderPrintPage } from "../web/print.ts";

const watch = process.argv.includes("--watch");
mkdirSync("public", { recursive: true });
for (const f of ["index.html", "style.css", "kitchen.html", "kitchen.css"]) copyFileSync(`web/${f}`, `public/${f}`);
// ファビコン（web/icons/ の元画像から作ったもの）。サイトの直下に置く
for (const f of readdirSync("web/icons")) copyFileSync(`web/icons/${f}`, `public/${f}`);
// 印刷用の A4 メニュー（表：お品書き、裏：声で注文するコツ）
const menu = JSON.parse(readFileSync("data/menu.json", "utf-8")) as MenuItem[];
const store = JSON.parse(readFileSync("data/store.json", "utf-8")) as { name: string; seats: { id: string; label: string }[] };
writeFileSync("public/print.html", renderPrintPage(menu, store.seats, store.name), "utf-8");

// 商品写真（任意）：web/photos/<menu.json の photo のファイル名> を置くと画面に出る。無ければカテゴリの絵で代用
const photos = existsSync("web/photos") ? readdirSync("web/photos").filter((f) => /\.(webp|jpe?g|png|avif)$/i.test(f)) : [];
if (photos.length) {
  mkdirSync("public/photos", { recursive: true });
  for (const f of photos) copyFileSync(`web/photos/${f}`, `public/photos/${f}`);
}

// 効果音・掛け声（任意）：web/sounds/yorokonde.mp3 を置くと、注文が通ったときに鳴らす。無ければブラウザの読み上げで代用
const sounds = existsSync("web/sounds") ? readdirSync("web/sounds").filter((f) => /\.(mp3|m4a|ogg|wav|webm)$/i.test(f)) : [];
if (sounds.length) {
  mkdirSync("public/sounds", { recursive: true });
  for (const f of sounds) copyFileSync(`web/sounds/${f}`, `public/sounds/${f}`);
}

const opts: BuildOptions = {
  // お客さんの画面（app.js）と厨房の画面（kitchen.js）
  entryPoints: { app: "web/main.ts", kitchen: "web/kitchen.ts", "print-qr": "web/print-qr.ts" },
  outdir: "public",
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: !watch,
  sourcemap: watch,
  legalComments: "none",
  logLevel: "info",
  define: { __PHOTOS__: JSON.stringify(photos), __SOUNDS__: JSON.stringify(sounds) },
};
if (watch) {
  const ctx = await context(opts);
  await ctx.watch();
} else {
  await build(opts);
}
