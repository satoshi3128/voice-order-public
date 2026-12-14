"""発話ファイルに雑音を SNR 指定で混ぜる。

  python eval/mix_noise.py mix --in-dir rec/ --out-dir mixed/ --snrs clean,20,10,5,0 [--noise noise.wav]
  python eval/mix_noise.py noise-clips --count 100 --seconds 4 --out-dir noise_only/

--noise を省けば合成バブル（babble.py）を使う。出力と同じ場所に manifest.jsonl を書き、
目標 SNR と 3 通りの実測 SNR（snr.py の A/B/C）を残す。
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from audio import SR, load_audio, read_wav_int16, save_wav
from babble import make_babble
from snr import mix_at_snr, snr_from_mixture, snr_spectral, snr_time

AUDIO_EXT = {".wav", ".webm", ".ogg", ".opus", ".m4a", ".mp3", ".flac", ".mp4"}


def parse_snrs(s: str) -> list[float | None]:
    return [None if t.strip().lower() == "clean" else float(t) for t in s.split(",")]


def label(snr: float | None) -> str:
    return "clean" if snr is None else f"snr{int(snr) if float(snr).is_integer() else snr}"


def cmd_mix(args: argparse.Namespace) -> None:
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    noise = load_audio(args.noise) if args.noise else make_babble(30, SR, talkers=args.talkers, seed=args.seed)
    files = sorted(p for p in Path(args.in_dir).iterdir() if p.suffix.lower() in AUDIO_EXT)
    manifest = []
    for i, p in enumerate(files):
        speech = load_audio(p)
        for snr in parse_snrs(args.snrs):
            rng = np.random.default_rng(args.seed * 100003 + i)  # 同じ発話は条件間で同じ雑音区間を使う
            r = mix_at_snr(speech, noise, snr, SR, rng=rng)
            out = out_dir / f"{p.stem}__{label(snr)}.wav"
            save_wav(out, r["mix"])
            row = {"utt": p.stem, "condition": label(snr), "target_snr": snr, "file": str(out), "scale": r["scale"]}
            if snr is not None:
                # 書き出し後に読み直した波形で検算（量子化・クリップの影響も含む）
                _, back = read_wav_int16(out)
                row["measured_A_time"] = snr_time(r["speech"], r["noise"], r["mask"])
                row["measured_B_spectral"] = snr_spectral(r["speech"], r["noise"], r["mask"])
                row["measured_C_from_file"] = snr_from_mixture(back, r["speech"], r["mask"])
            manifest.append(row)
    with open(out_dir / "manifest.jsonl", "w", encoding="utf-8") as f:
        for row in manifest:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(f"{len(manifest)} files -> {out_dir}")


def cmd_noise_clips(args: argparse.Namespace) -> None:
    out_dir = Path(args.out_dir)
    for i in range(args.count):
        x = make_babble(args.seconds, SR, talkers=args.talkers, seed=args.seed + i)
        save_wav(out_dir / f"noise{i + 1:03d}.wav", 0.3 * x / np.max(np.abs(x)))
    print(f"{args.count} clips -> {out_dir}")


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("mix")
    m.add_argument("--in-dir", required=True)
    m.add_argument("--out-dir", required=True)
    m.add_argument("--snrs", default="clean,20,10,5,0")
    m.add_argument("--noise", default=None)
    m.add_argument("--talkers", type=int, default=8)
    m.add_argument("--seed", type=int, default=0)
    m.set_defaults(func=cmd_mix)
    n = sub.add_parser("noise-clips")
    n.add_argument("--count", type=int, default=100)
    n.add_argument("--seconds", type=float, default=4.0)
    n.add_argument("--out-dir", required=True)
    n.add_argument("--talkers", type=int, default=8)
    n.add_argument("--seed", type=int, default=1000)
    n.set_defaults(func=cmd_noise_clips)
    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
