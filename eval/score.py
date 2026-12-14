"""認識結果（AmiVoice の written/spoken）を解釈ロジックに通し、正解と突き合わせて採点する。

  python eval/score.py --truth eval/data/truth.jsonl --asr asr.jsonl [--split test] [--opts '{"acceptScore":0.85}']
  python eval/score.py --mode step --truth eval/data/truth.jsonl --truth-step eval/data/truth_step.jsonl --asr asr.jsonl

asr.jsonl 1行: {"utt": "u001", "condition": "snr10_profile_on", "written": "...", "spoken": "..."}
条件ごとに次を出す:
  exact            : 注文全体が正解と完全一致（確定行だけで、曖昧行・余計な行なし）
  precision/recall : 確定行 (商品, 数量) の適合率・再現率。_item は数量を無視
  assisted_recall  : 曖昧行の候補に正解が含まれていれば拾えたとみなした再現率（利用者が選べる前提）
  wrong_accept     : 確定行のうち誤りの割合
  noise_false_accept / noise_false_any : 雑音のみのクリップで 確定行が出た割合 / 確定か候補が出た割合

--mode step（1品ずつ方式）: 同じ注文を「商品名だけ」「数だけ」の発話に分けて録ったもの（truth_step.jsonl）を採点する。
  画面と同じ判定（src/steps.ts の decideItem と parseQuantity）を通す。数量の段は画面と同じく単語登録なしの条件
  （条件名の _pw_ を _nopw_ に替えたもの）の認識結果を使う。--qty-same で商品の段と同じ条件を使う。
  1行 = 商品の発話1つ + 数の発話1つ。
  exact            : 注文の全行で、商品が1品に決まって正しく、数も正しい
  precision        : 自動で埋まった行（商品が1品に決まり、数も読めた行）のうち正しい割合
  recall           : 正しく自動で埋まった行 / 全行
  assisted_recall  : 1回のタップで正解にできる行の割合（商品は候補から選べる、数は読めなければドロップダウン。
                     誤って埋まった値は気づかれない前提で数えない）
  wrong_accept     : 自動で埋まった行のうち誤りの割合
  item_acc / qty_acc / qty_none : 商品の段の正解率 / 数の段の正解率 / 数が読めなかった割合
"""
from __future__ import annotations

import argparse
import json
import subprocess
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run_cli(rows: list[dict], mode: str = "batch", opts: dict | None = None) -> dict[str, dict]:
    """rows: [{id, written, spoken?}] → {id: 出力}（TypeScript の cli.ts を呼ぶ）。mode は batch|item|qty。"""
    payload = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n"
    cmd = ["node", str(ROOT / "src" / "cli.ts"), "--mode", mode, "--opts", json.dumps(opts or {})]
    out = subprocess.run(cmd, input=payload, capture_output=True, text=True, encoding="utf-8", check=True).stdout
    return {j["id"]: j for j in map(json.loads, filter(None, out.splitlines()))}


def run_interpreter(rows: list[dict], opts: dict | None = None) -> dict[str, dict]:
    """rows: [{id, written, spoken?}] → {id: ParseResult}"""
    return run_cli(rows, "batch", opts)


def score_order(expected: list[dict], lines: list[dict]) -> dict:
    """1 発話ぶんの集計。expected: [{itemId, qty}]、lines: ParsedLine の配列。"""
    exp = Counter((e["itemId"], e["qty"]) for e in expected)
    acc = [l for l in lines if l["status"] == "accept"]
    amb = [l for l in lines if l["status"] == "ambiguous"]
    acc_t = Counter((l["itemId"], l["qty"]) for l in acc)
    correct = sum((acc_t & exp).values())
    exp_i = Counter(e["itemId"] for e in expected)
    acc_i = Counter(l["itemId"] for l in acc)
    correct_i = sum((acc_i & exp_i).values())

    # 曖昧行で補えるぶん（貪欲に1対1で消費）
    remaining = exp - acc_t
    assisted = 0
    pool = [dict(l) for l in amb]
    for (iid, q), cnt in list(remaining.items()):
        for _ in range(cnt):
            for l in pool:
                if l["qty"] == q and any(c["itemId"] == iid for c in l["candidates"]):
                    pool.remove(l)
                    assisted += 1
                    break
    return {
        "expected": sum(exp.values()),
        "accepted": len(acc),
        "ambiguous": len(amb),
        "correct": correct,
        "correct_item": correct_i,
        "assisted": assisted,
        "exact": int(acc_t == exp and not amb and len(acc) == sum(exp.values())),
    }


def summarize(truth: dict[str, dict], asr: list[dict], results: dict[str, dict], split: str = "all") -> dict:
    agg: dict[str, Counter] = defaultdict(Counter)
    for row in asr:
        t = truth.get(row["utt"])
        if t is None or (split != "all" and t["split"] != split):
            continue
        res = results[f"{row['utt']}\t{row['condition']}"]
        a = agg[row["condition"]]
        lines = res["lines"]
        if t["kind"] == "order":
            s = score_order(t["expected"], lines)
            a["n_orders"] += 1
            for k, v in s.items():
                a[k] += v
        else:
            a["n_noise"] += 1
            a["noise_accept"] += int(any(l["status"] == "accept" for l in lines))
            a["noise_any"] += int(bool(lines))
    out = {}
    d = lambda x, y: (x / y) if y else None  # noqa: E731
    for cond, a in sorted(agg.items()):
        out[cond] = {
            "n_orders": a["n_orders"],
            "exact": d(a["exact"], a["n_orders"]),
            "precision": d(a["correct"], a["accepted"]),
            "recall": d(a["correct"], a["expected"]),
            "precision_item": d(a["correct_item"], a["accepted"]),
            "recall_item": d(a["correct_item"], a["expected"]),
            "assisted_recall": d(a["correct"] + a["assisted"], a["expected"]),
            "wrong_accept": d(a["accepted"] - a["correct"], a["accepted"]),
            "n_noise": a["n_noise"],
            "noise_false_accept": d(a["noise_accept"], a["n_noise"]),
            "noise_false_any": d(a["noise_any"], a["n_noise"]),
        }
    return out


def qty_condition(cond: str) -> str:
    """数量の段の条件。画面は数量の段で単語登録を送らないので、_pw_ を _nopw_ に替える。"""
    return cond.replace("_pw_", "_nopw_")


def summarize_step(truth: dict[str, dict], step: list[dict], asr: list[dict], item_res: dict[str, dict],
                   qty_res: dict[str, int | None], split: str = "all", qty_cond: dict[str, str] | None = None) -> dict:
    """1品ずつ方式の集計。
    item_res: {"<utt>\t<条件>": ItemDecision}、qty_res: {"<utt>\t<条件>": 数 or None}
    qty_cond: 商品の段の条件 → 数量の段の条件（省略時は qty_condition）
    """
    have = {(r["utt"], r["condition"]) for r in asr}
    conds = sorted({r["condition"] for r in asr if r["utt"] in {s["id"] for s in step if s["kind"] == "item"}}
                   | {r["condition"] for r in asr if truth.get(r["utt"], {}).get("kind") == "noise"})
    orders: dict[str, list[tuple[dict, dict]]] = defaultdict(list)
    by_id = {s["id"]: s for s in step}
    for s in step:
        if s["kind"] == "item" and (split == "all" or s["split"] == split):
            orders[s["order"]].append((s, by_id[f"{s['order']}q{s['line']}"]))
    out = {}
    d = lambda x, y: (x / y) if y else None  # noqa: E731
    for cond in conds:
        qc = (qty_cond or {}).get(cond, qty_condition(cond))
        a: Counter = Counter()
        for oid, lines in sorted(orders.items()):
            if not all((i["id"], cond) in have and (q["id"], qc) in have for i, q in lines):
                a["n_missing"] += 1
                continue
            a["n_orders"] += 1
            all_ok = True
            for i, q in lines:
                a["n_lines"] += 1
                dec = item_res[f"{i['id']}\t{cond}"]
                got_q = qty_res[f"{q['id']}\t{qc}"]
                item_ok = dec["kind"] == "item" and dec["itemId"] == i["itemId"]
                item_pickable = item_ok or (dec["kind"] in ("choices", "multi") and i["itemId"] in dec["itemIds"])
                qty_ok = got_q == q["qty"]
                filled = dec["kind"] == "item" and got_q is not None
                a["item_ok"] += item_ok
                a["qty_ok"] += qty_ok
                a["qty_none"] += got_q is None
                a["filled"] += filled
                a["correct"] += item_ok and qty_ok
                # 誤って埋まった値（商品の誤確定・数の読み違い）は、利用者が気づかない前提で補えない扱い
                a["assisted"] += item_pickable and (qty_ok or got_q is None) and not (dec["kind"] == "item" and not item_ok)
                all_ok = all_ok and item_ok and qty_ok
            a["exact"] += all_ok
        for r in asr:
            t = truth.get(r["utt"])
            if r["condition"] != cond or t is None or t["kind"] != "noise" or (split != "all" and t["split"] != split):
                continue
            dec = item_res[f"{r['utt']}\t{cond}"]
            a["n_noise"] += 1
            a["noise_accept"] += dec["kind"] in ("item", "multi")
            a["noise_any"] += dec["kind"] != "none"
        out[cond] = {
            "n_orders": a["n_orders"],
            "n_missing": a["n_missing"],
            "n_lines": a["n_lines"],
            "exact": d(a["exact"], a["n_orders"]),
            "precision": d(a["correct"], a["filled"]),
            "recall": d(a["correct"], a["n_lines"]),
            "assisted_recall": d(a["assisted"], a["n_lines"]),
            "wrong_accept": d(a["filled"] - a["correct"], a["filled"]),
            "item_acc": d(a["item_ok"], a["n_lines"]),
            "qty_acc": d(a["qty_ok"], a["n_lines"]),
            "qty_none": d(a["qty_none"], a["n_lines"]),
            "n_noise": a["n_noise"],
            "noise_false_accept": d(a["noise_accept"], a["n_noise"]),
            "noise_false_any": d(a["noise_any"], a["n_noise"]),
        }
    return out


STEP_COLS = ["n_orders", "exact", "precision", "recall", "assisted_recall", "wrong_accept", "item_acc", "qty_acc",
             "qty_none", "n_noise", "noise_false_accept", "noise_false_any"]


def to_markdown(summary: dict, cols: list[str] | None = None) -> str:
    cols = cols or ["n_orders", "exact", "precision", "recall", "assisted_recall", "wrong_accept", "n_noise",
                    "noise_false_accept", "noise_false_any"]
    fmt = lambda v: "-" if v is None else (f"{v:.3f}" if isinstance(v, float) else str(v))  # noqa: E731
    lines = ["| condition | " + " | ".join(cols) + " |", "|" + "---|" * (len(cols) + 1)]
    for cond, m in summary.items():
        lines.append(f"| {cond} | " + " | ".join(fmt(m[c]) for c in cols) + " |")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--truth", required=True)
    ap.add_argument("--asr", required=True)
    ap.add_argument("--split", default="all", choices=["all", "dev", "test"])
    ap.add_argument("--opts", default="{}")
    ap.add_argument("--json", default=None)
    ap.add_argument("--mode", default="batch", choices=["batch", "step"])
    ap.add_argument("--truth-step", default=str(ROOT / "eval" / "data" / "truth_step.jsonl"))
    ap.add_argument("--qty-same", action="store_true", help="数量の段も商品の段と同じ条件の認識結果を使う")
    args = ap.parse_args()
    truth = {r["id"]: r for r in map(json.loads, filter(None, Path(args.truth).read_text(encoding="utf-8").splitlines()))}
    asr = [json.loads(l) for l in Path(args.asr).read_text(encoding="utf-8").splitlines() if l.strip()]
    if args.mode == "step":
        step = [json.loads(l) for l in Path(args.truth_step).read_text(encoding="utf-8").splitlines() if l.strip()]
        kinds = {s["id"]: s["kind"] for s in step}
        opts = json.loads(args.opts)
        key = lambda r: f"{r['utt']}\t{r['condition']}"  # noqa: E731
        as_row = lambda r: {"id": key(r), "written": r.get("written", ""), "spoken": r.get("spoken")}  # noqa: E731
        item_rows = [as_row(r) for r in asr if kinds.get(r["utt"]) == "item" or truth.get(r["utt"], {}).get("kind") == "noise"]
        qty_rows = [as_row(r) for r in asr if kinds.get(r["utt"]) == "qty"]
        item_res = {k: v["decision"] for k, v in run_cli(item_rows, "item", opts).items()}
        qty_res = {k: v["qty"] for k, v in run_cli(qty_rows, "qty", opts).items()}
        conds = {r["condition"] for r in asr}
        qmap = {c: c for c in conds} if args.qty_same else None
        summary = summarize_step(truth, step, asr, item_res, qty_res, args.split, qmap)
        print(to_markdown(summary, STEP_COLS))
        if args.json:
            Path(args.json).write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
        return
    rows = [{"id": f"{r['utt']}\t{r['condition']}", "written": r.get("written", ""), "spoken": r.get("spoken")} for r in asr]
    results = run_interpreter(rows, json.loads(args.opts))
    summary = summarize(truth, asr, results, args.split)
    print(to_markdown(summary))
    if args.json:
        Path(args.json).write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
