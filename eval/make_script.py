"""読み上げ用の注文スクリプト（正解つき）を作る。固定シードなので再現できる。

  python eval/make_script.py --out-dir eval/data

出力:
  truth.jsonl     {id, kind, split, text, expected:[{itemId, qty}]}   kind=order は注文発話、noise は雑音のみ
  read_script.md  読み上げ用の一覧（録音ファイル名 = id）
  truth_step.jsonl     1品ずつ方式用。同じ注文を「商品名だけ」「数だけ」の発話に分けたもの
                       {id, order, line, kind: item|qty, split, text, itemId | qty}   id は u001i1（1行目の商品）、u001q1（1行目の数）
  read_script_step.md  その読み上げ用の一覧
- 読みにくい名前・紛らわしい組（生ビール/生ビール大、ハイボール/角ハイボール、梅酒ソーダ割り/梅酒ロック）を必ず含める。
- dev / test は交互に割り当てる。しきい値は dev で決め、test では動かさない。
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MUST = ["d11", "d13", "a05", "s08", "d12", "s02", "a04", "a10", "d08", "d09",
        "d01", "d02", "d04", "d05", "y10", "m05", "d03", "d19", "y04", "f02"]
KANJI = {1: "一", 2: "二", 3: "三", 4: "四"}
KANA_TSU = {1: "ひとつ", 2: "ふたつ", 3: "みっつ", 4: "よっつ"}
JOIN = ["と", "、あと", "、それから"]


def counter_for(item: dict) -> str:
    if item["category"] == "ドリンク":
        return "本" if item["id"] == "d03" else "杯"
    if item["category"] == "焼き鳥":
        return "本"
    return "つ"


def qty_text(item: dict, qty: int, rng: random.Random) -> str:
    if qty == 1 and rng.random() < 0.4:
        return ""  # 数量を言わない（既定 1）
    c = counter_for(item)
    return KANA_TSU[qty] if c == "つ" else f"{KANJI[qty]}{c}"


def qty_text_step(item: dict, qty: int) -> str:
    """1品ずつ方式の数量の段で言う数。まとめて言う方式と同じ言い方にし、省略していた 1 も言う。"""
    c = counter_for(item)
    return KANA_TSU[qty] if c == "つ" else f"{KANJI[qty]}{c}"


def build_step(rows: list[dict]) -> list[dict]:
    """まとめて言う方式の注文を、1品ずつ方式（商品名だけ → 数だけ）の発話に分ける。"""
    menu = json.loads((ROOT / "data" / "menu.json").read_text(encoding="utf-8"))
    by_id = {m["id"]: m for m in menu}
    out: list[dict] = []
    for r in rows:
        if r["kind"] != "order":
            continue
        for k, e in enumerate(r["expected"], start=1):
            it = by_id[e["itemId"]]
            base = {"order": r["id"], "line": k, "split": r["split"]}
            out.append({"id": f"{r['id']}i{k}", **base, "kind": "item", "text": it["name"], "itemId": e["itemId"]})
            out.append({"id": f"{r['id']}q{k}", **base, "kind": "qty", "text": qty_text_step(it, e["qty"]), "qty": e["qty"]})
    return out


def build(n_orders: int, n_noise: int, seed: int) -> list[dict]:
    rng = random.Random(seed)
    menu = json.loads((ROOT / "data" / "menu.json").read_text(encoding="utf-8"))
    by_id = {m["id"]: m for m in menu}
    queue = MUST[:]
    rng.shuffle(queue)
    rows: list[dict] = []
    for k in range(n_orders):
        n_items = rng.choices([1, 2, 3], weights=[3, 4, 3])[0]
        chosen: list[str] = []
        while len(chosen) < n_items:
            cand = queue.pop() if queue else rng.choice(menu)["id"]
            if cand not in chosen:
                chosen.append(cand)
        parts, expected = [], []
        for cid in chosen:
            it = by_id[cid]
            q = rng.choices([1, 2, 3, 4], weights=[5, 3, 2, 1])[0]
            qt = qty_text(it, q, rng)
            parts.append(it["name"] + (f"を{qt}" if qt else ""))
            expected.append({"itemId": cid, "qty": q})
        text = ""
        for i, p in enumerate(parts):
            text += p if i == 0 else rng.choice(JOIN) + p
        if rng.random() < 0.5:
            text += "お願いします"
        rows.append({"id": f"u{k + 1:03d}", "kind": "order", "split": "dev" if k % 2 == 0 else "test",
                     "text": text, "expected": expected})
    for k in range(n_noise):
        rows.append({"id": f"noise{k + 1:03d}", "kind": "noise", "split": "test", "text": "", "expected": []})
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", default=str(ROOT / "eval" / "data"))
    ap.add_argument("--orders", type=int, default=50)
    ap.add_argument("--noise", type=int, default=100)
    ap.add_argument("--seed", type=int, default=20261209)
    args = ap.parse_args()
    rows = build(args.orders, args.noise, args.seed)
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "truth.jsonl", "w", encoding="utf-8", newline="\n") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    lines = ["# 読み上げスクリプト", "", "録音ファイル名は ID に合わせる（例 u001.webm）。dev=調整用、test=最終評価用。", "",
             "| ID | split | 読み上げる文 |", "|---|---|---|"]
    lines += [f"| {r['id']} | {r['split']} | {r['text']} |" for r in rows if r["kind"] == "order"]
    (out / "read_script.md").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    step = build_step(rows)
    with open(out / "truth_step.jsonl", "w", encoding="utf-8", newline="\n") as f:
        for r in step:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    lines = ["# 読み上げスクリプト（1品ずつ方式）", "",
             "read_script.md と同じ注文を、商品名だけ（i）と数だけ（q）に分けたもの。録音ファイル名は ID に合わせる（例 u001i1.webm）。",
             "画面の「商品名をお話しください」「おいくつ注文されますか？」に答えるつもりで、書いてある言葉だけを読む。", "",
             "| ID | split | 読み上げる文 |", "|---|---|---|"]
    lines += [f"| {r['id']} | {r['split']} | {r['text']} |" for r in step]
    (out / "read_script_step.md").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print(f"{sum(r['kind'] == 'order' for r in rows)} orders, {sum(r['kind'] == 'noise' for r in rows)} noise -> {out}")


if __name__ == "__main__":
    main()
