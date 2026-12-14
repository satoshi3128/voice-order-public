// 使い方: node src/cli.ts [--menu data/menu.json] [--opts '{"acceptScore":0.85}'] [--mode batch|item|qty] < in.jsonl > out.jsonl
// 入力1行: {"id": "...", "written": "...", "spoken": "..."}（spoken は省略可）
// 出力1行:
//   batch（既定）: {"id": "...", ...ParseResult}            … まとめて言う方式
//   item         : {"id": "...", "decision": ItemDecision}  … 1品ずつ方式の商品の段（画面と同じ decideItem）
//   qty          : {"id": "...", "qty": number|null}        … 1品ずつ方式の数量の段（画面と同じ parseQuantity）
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterpreter } from "./interpret.ts";
import { decideItem, parseQuantity } from "./steps.ts";
import type { MenuItem } from "./types.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
}

/** 画面の数量ドロップダウンの上限（web/main.ts の QTY_CHOICES と同じ） */
const QTY_CHOICES = 20;

const menuPath = arg("--menu", fileURLToPath(new URL("../data/menu.json", import.meta.url)));
const opts = JSON.parse(arg("--opts", "{}"));
const mode = arg("--mode", "batch");
if (!["batch", "item", "qty"].includes(mode)) throw new Error(`--mode は batch|item|qty: ${mode}`);
const menu = JSON.parse(readFileSync(menuPath, "utf-8")) as MenuItem[];
const it = createInterpreter(menu, opts);

const input = readFileSync(0, "utf-8");
const out: string[] = [];
for (const raw of input.split("\n")) {
  if (!raw.trim()) continue;
  const row = JSON.parse(raw) as { id: string; written: string; spoken?: string };
  const spoken = row.spoken ?? "";
  if (mode === "qty") {
    out.push(JSON.stringify({ id: row.id, qty: parseQuantity(row.written, spoken, QTY_CHOICES) }));
    continue;
  }
  const r = it.interpret({ written: row.written, spoken: row.spoken });
  if (mode === "item") {
    const d = decideItem(r, row.written, spoken, menu);
    // multi の result は大きいので、採点に要る確定行の商品だけ残す
    const decision = d.kind === "multi" ? { kind: "multi", itemIds: r.lines.filter((l) => l.status === "accept").map((l) => l.itemId) } : d;
    out.push(JSON.stringify({ id: row.id, decision }));
  } else {
    out.push(JSON.stringify({ id: row.id, ...r }));
  }
}
process.stdout.write(out.join("\n") + (out.length ? "\n" : ""));
