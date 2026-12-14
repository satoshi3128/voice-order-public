"""検証スクリプトのテスト。実行: python3 -m unittest discover -s eval -v"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audio import SR, read_wav_int16, save_wav  # noqa: E402
from babble import make_babble  # noqa: E402
from make_script import MUST, build, build_step  # noqa: E402
from score import run_cli, run_interpreter, score_order, summarize, summarize_step  # noqa: E402
from snr import active_mask, mix_at_snr, snr_from_mixture, snr_spectral, snr_time  # noqa: E402

HERE = Path(__file__).resolve().parent


def fake_speech(seconds: float = 6.0, seed: int = 1) -> np.ndarray:
    """音声っぽい信号（倍音＋音節包絡＋間）。実音声ではなく算術の検算用。"""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    x = sum(np.sin(2 * np.pi * 140 * h * t) / h for h in range(1, 20))
    env = np.zeros(n)
    pos = 0
    while pos < n:
        L = int(rng.uniform(0.12, 0.25) * SR)
        env[pos : pos + L] = np.hanning(L)[: n - pos] if pos + L > n else np.hanning(L)
        pos += L + int(rng.uniform(0.05, 0.4) * SR)
    x = x * env
    return 0.3 * x / np.max(np.abs(x))


class SnrTests(unittest.TestCase):
    def test_three_methods_agree_with_target(self):
        speech = fake_speech()
        noise = make_babble(20, SR, seed=3)
        with tempfile.TemporaryDirectory() as d:
            for target in (20.0, 10.0, 5.0, 0.0, -5.0):
                r = mix_at_snr(speech, noise, target, SR, rng=np.random.default_rng(7))
                path = Path(d) / f"m{target}.wav"
                save_wav(path, r["mix"])
                _, back = read_wav_int16(path)
                a = snr_time(r["speech"], r["noise"], r["mask"])
                b = snr_spectral(r["speech"], r["noise"], r["mask"])
                c = snr_from_mixture(back, r["speech"], r["mask"])
                for name, v in (("A時間", a), ("Bスペクトル", b), ("Cファイル逆算", c)):
                    self.assertAlmostEqual(v, target, delta=0.05, msg=f"target={target} {name}={v}")

    def test_analytic_ratio_is_exactly_ten_for_10db(self):
        # 振幅1の正弦波は平均パワー 0.5。雑音を実測 RMS=1 に正規化 → 10 dB なら雑音パワーは 0.05 のはず
        n = SR * 4
        sine = np.sin(2 * np.pi * 440 * np.arange(n) / SR)
        white = np.random.default_rng(0).standard_normal(n)
        white /= np.sqrt(np.mean(white**2))
        r = mix_at_snr(sine, white, 10.0, SR, gate_db=-80.0, peak=100.0)
        self.assertTrue(r["mask"].all())
        self.assertAlmostEqual(float(np.mean(r["speech"] ** 2)), 0.5, places=3)
        self.assertAlmostEqual(float(np.mean(r["noise"] ** 2)), 0.05, places=3)
        self.assertAlmostEqual(float(np.mean(r["speech"] ** 2) / np.mean(r["noise"] ** 2)), 10.0, places=2)

    def test_silence_is_excluded_from_definition(self):
        # 前半だけ鳴る発話 + 連続する白色雑音。発話区間 SNR は目標どおり。
        # ファイル全体で平均すると発話パワーが半分に薄まるので、見かけの SNR は約 3 dB 低くなる
        n = SR * 10
        speech = np.zeros(n)
        speech[: n // 2] = np.sin(2 * np.pi * 300 * np.arange(n // 2) / SR)
        white = np.random.default_rng(1).standard_normal(n)
        r = mix_at_snr(speech, white, 10.0, SR, peak=100.0)
        active = snr_time(r["speech"], r["noise"], r["mask"])
        whole = snr_time(r["speech"], r["noise"], np.ones(n, dtype=bool))
        self.assertAlmostEqual(active, 10.0, delta=0.05)
        self.assertAlmostEqual(whole - active, -10 * np.log10(2), delta=0.2)

    def test_peak_scaling_keeps_snr(self):
        speech = fake_speech()
        noise = make_babble(20, SR, seed=4)
        r = mix_at_snr(speech, noise, 0.0, SR, peak=0.5, rng=np.random.default_rng(2))
        self.assertLessEqual(float(np.max(np.abs(r["mix"]))), 0.5 + 1e-9)
        self.assertAlmostEqual(snr_time(r["speech"], r["noise"], r["mask"]), 0.0, delta=0.05)

    def test_clean_has_no_noise(self):
        r = mix_at_snr(fake_speech(), make_babble(5, SR), None, SR)
        self.assertEqual(float(np.max(np.abs(r["noise"]))), 0.0)

    def test_active_mask_gate(self):
        x = np.concatenate([np.ones(SR), 0.001 * np.ones(SR)])  # 後半は -60 dB
        m = active_mask(x, SR, gate_db=-35.0)
        self.assertTrue(m[: SR - 1].all())
        self.assertFalse(m[SR + 100 :].any())

    def test_cli_mix_manifest(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = Path(d) / "in", Path(d) / "out"
            save_wav(src / "u001.wav", fake_speech(5.0, seed=5))
            subprocess.run(
                [sys.executable, str(HERE / "mix_noise.py"), "mix", "--in-dir", str(src), "--out-dir", str(out),
                 "--snrs", "clean,20,10,5,0"], check=True, capture_output=True)
            rows = [json.loads(l) for l in (out / "manifest.jsonl").read_text().splitlines()]
            self.assertEqual([r["condition"] for r in rows], ["clean", "snr20", "snr10", "snr5", "snr0"])
            for r in rows[1:]:
                for k in ("measured_A_time", "measured_B_spectral", "measured_C_from_file"):
                    self.assertAlmostEqual(r[k], r["target_snr"], delta=0.1, msg=f"{r['condition']} {k}")
                self.assertTrue(Path(r["file"]).exists())


class BabbleTests(unittest.TestCase):
    def test_unit_rms_length_and_determinism(self):
        a = make_babble(3, SR, seed=11)
        b = make_babble(3, SR, seed=11)
        c = make_babble(3, SR, seed=12)
        self.assertEqual(len(a), 3 * SR)
        self.assertAlmostEqual(float(np.sqrt(np.mean(a**2))), 1.0, places=9)
        self.assertTrue(np.array_equal(a, b))
        self.assertFalse(np.array_equal(a, c))


class ScoreTests(unittest.TestCase):
    @staticmethod
    def acc(i, q):
        return {"status": "accept", "itemId": i, "qty": q, "candidates": [{"itemId": i, "score": 1.0}]}

    @staticmethod
    def amb(ids, q):
        return {"status": "ambiguous", "itemId": None, "qty": q, "candidates": [{"itemId": i, "score": 0.7} for i in ids]}

    def test_score_order_cases(self):
        exp = [{"itemId": "d01", "qty": 2}, {"itemId": "a01", "qty": 1}]
        s = score_order(exp, [self.acc("d01", 2), self.acc("a01", 1)])
        self.assertEqual((s["exact"], s["correct"], s["accepted"]), (1, 2, 2))
        s = score_order(exp, [self.acc("d01", 2), self.acc("f04", 1)])
        self.assertEqual((s["exact"], s["correct"], s["accepted"]), (0, 1, 2))
        s = score_order(exp, [self.acc("d01", 2), self.amb(["a02", "a01"], 1)])
        self.assertEqual((s["exact"], s["correct"], s["assisted"]), (0, 1, 1))
        s = score_order([{"itemId": "d01", "qty": 2}], [self.acc("d01", 1)])
        self.assertEqual((s["correct"], s["correct_item"], s["exact"]), (0, 1, 0))
        s = score_order(exp, [self.acc("d01", 2), self.acc("a01", 1), self.acc("a02", 1)])
        self.assertEqual((s["exact"], s["correct"]), (0, 2))  # 余計な確定行があれば完全一致にしない

    def test_summarize_by_hand(self):
        truth = {
            "u1": {"id": "u1", "kind": "order", "split": "dev", "expected": [{"itemId": "d01", "qty": 2}]},
            "u2": {"id": "u2", "kind": "order", "split": "dev",
                   "expected": [{"itemId": "a01", "qty": 1}, {"itemId": "f04", "qty": 1}]},
            "n1": {"id": "n1", "kind": "noise", "split": "test", "expected": []},
        }
        asr = [{"utt": u, "condition": c} for c in ("A", "B") for u in ("u1", "u2", "n1")]
        res = {
            "u1\tA": {"lines": [self.acc("d01", 2)]},
            "u2\tA": {"lines": [self.acc("a01", 1)]},
            "n1\tA": {"lines": []},
            "u1\tB": {"lines": [self.acc("d02", 2)]},
            "u2\tB": {"lines": [self.acc("a01", 1), self.acc("f04", 1)]},
            "n1\tB": {"lines": [self.amb(["d01", "d03"], 1)]},
        }
        s = summarize(truth, asr, res, "all")
        a, b = s["A"], s["B"]
        self.assertAlmostEqual(a["exact"], 1 / 2)
        self.assertAlmostEqual(a["precision"], 2 / 2)
        self.assertAlmostEqual(a["recall"], 2 / 3)
        self.assertEqual(a["noise_false_accept"], 0.0)
        self.assertAlmostEqual(b["exact"], 1 / 2)
        self.assertAlmostEqual(b["precision"], 2 / 3)
        self.assertAlmostEqual(b["wrong_accept"], 1 / 3)
        self.assertAlmostEqual(b["recall_item"], 2 / 3)
        self.assertEqual((b["noise_false_accept"], b["noise_false_any"]), (0.0, 1.0))
        only_dev = summarize(truth, asr, res, "dev")
        self.assertEqual(only_dev["A"]["n_noise"], 0)  # noise は test 側


class StepScoreTests(unittest.TestCase):
    """1品ずつ方式の採点。商品の段は decideItem の結果、数量の段は parseQuantity の結果を突き合わせる。"""

    def test_summarize_step_by_hand(self):
        truth = {"n1": {"id": "n1", "kind": "noise", "split": "test", "expected": []}}
        step = [
            {"id": "u1i1", "order": "u1", "line": 1, "kind": "item", "split": "dev", "itemId": "d01"},
            {"id": "u1q1", "order": "u1", "line": 1, "kind": "qty", "split": "dev", "qty": 2},
            {"id": "u2i1", "order": "u2", "line": 1, "kind": "item", "split": "dev", "itemId": "a01"},
            {"id": "u2q1", "order": "u2", "line": 1, "kind": "qty", "split": "dev", "qty": 1},
            {"id": "u2i2", "order": "u2", "line": 2, "kind": "item", "split": "dev", "itemId": "f04"},
            {"id": "u2q2", "order": "u2", "line": 2, "kind": "qty", "split": "dev", "qty": 3},
        ]
        I = "pw"  # 商品の段の条件
        Q = "nopw"  # 数量の段の条件（画面と同じく単語登録なし）
        asr = [{"utt": r["id"], "condition": I if r["kind"] == "item" else Q} for r in step]
        asr += [{"utt": "n1", "condition": I}]
        item = {
            f"u1i1	{I}": {"kind": "item", "itemId": "d01", "qty": 1},  # 正
            f"u2i1	{I}": {"kind": "choices", "itemIds": ["a02", "a01"]},  # 候補に正解 → 補える
            f"u2i2	{I}": {"kind": "item", "itemId": "f05", "qty": 1},  # 誤確定
            f"n1	{I}": {"kind": "choices", "itemIds": ["d01"]},
        }
        qty = {f"u1q1	{Q}": 2, f"u2q1	{Q}": None, f"u2q2	{Q}": 3}
        s = summarize_step(truth, step, asr, item, qty, "all", {I: Q})[I]
        self.assertEqual((s["n_orders"], s["n_lines"]), (2, 3))
        self.assertAlmostEqual(s["exact"], 1 / 2)  # u1 のみ
        self.assertAlmostEqual(s["item_acc"], 1 / 3)
        self.assertAlmostEqual(s["qty_acc"], 2 / 3)
        self.assertAlmostEqual(s["qty_none"], 1 / 3)
        # 自動で埋まった行 = 商品が1品に決まり、数も読めた行: u1-1（正）, u2-2（商品が誤り）
        self.assertAlmostEqual(s["precision"], 1 / 2)
        self.assertAlmostEqual(s["wrong_accept"], 1 / 2)
        self.assertAlmostEqual(s["recall"], 1 / 3)
        # 補える = u1-1 と u2-1（候補から選び、数はドロップダウン）。u2-2 は誤確定なので補えない
        self.assertAlmostEqual(s["assisted_recall"], 2 / 3)
        self.assertEqual((s["noise_false_accept"], s["noise_false_any"]), (0.0, 1.0))

    def test_order_with_missing_clip_is_skipped(self):
        step = [
            {"id": "u1i1", "order": "u1", "line": 1, "kind": "item", "split": "dev", "itemId": "d01"},
            {"id": "u1q1", "order": "u1", "line": 1, "kind": "qty", "split": "dev", "qty": 2},
        ]
        asr = [{"utt": "u1i1", "condition": "pw"}]  # 数の録音がまだ
        s = summarize_step({}, step, asr, {"u1i1	pw": {"kind": "item", "itemId": "d01", "qty": 1}}, {}, "all", {"pw": "nopw"})
        self.assertEqual((s["pw"]["n_orders"], s["pw"]["n_missing"]), (0, 1))

    def test_step_script_round_trips(self):
        """1品ずつ方式の読み上げ文そのものを、画面と同じ判定に通すと正解に戻ること。"""
        rows = build_step(build(50, 0, 20261209))
        self.assertEqual(len(rows), 196)
        items = [r for r in rows if r["kind"] == "item"]
        qtys = [r for r in rows if r["kind"] == "qty"]
        ri = run_cli([{"id": r["id"], "written": r["text"]} for r in items], "item")
        rq = run_cli([{"id": r["id"], "written": r["text"]} for r in qtys], "qty")
        bad = [(r["id"], r["text"], ri[r["id"]]["decision"]) for r in items
               if ri[r["id"]]["decision"] != {"kind": "item", "itemId": r["itemId"], "qty": 1}]
        bad += [(r["id"], r["text"], rq[r["id"]]["qty"]) for r in qtys if rq[r["id"]]["qty"] != r["qty"]]
        self.assertEqual(bad, [])


class ScriptTests(unittest.TestCase):
    def test_deterministic_and_covers_must_items(self):
        a = build(50, 100, 20261209)
        b = build(50, 100, 20261209)
        self.assertEqual(a, b)
        orders = [r for r in a if r["kind"] == "order"]
        self.assertEqual(len(orders), 50)
        self.assertEqual(sum(r["kind"] == "noise" for r in a), 100)
        used = {e["itemId"] for r in orders for e in r["expected"]}
        self.assertTrue(set(MUST) <= used, f"未使用: {set(MUST) - used}")
        self.assertEqual({r["split"] for r in orders}, {"dev", "test"})

    def test_clean_text_round_trips_through_interpreter(self):
        """読み上げ文そのもの（理想的な認識結果）を解釈ロジックに通すと、正解の注文に戻ること。"""
        orders = [r for r in build(50, 0, 20261209) if r["kind"] == "order"]
        res = run_interpreter([{"id": r["id"], "written": r["text"]} for r in orders])
        bad = []
        for r in orders:
            s = score_order(r["expected"], res[r["id"]]["lines"])
            if not s["exact"]:
                bad.append((r["id"], r["text"], [(l["status"], l["itemId"], l["qty"]) for l in res[r["id"]]["lines"]]))
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
