"""合成バブルノイズ（人の話し声が重なった雑音の代用）。

実際の音声データを使わずに作る簡易版：声帯音源に似た倍音列 → 音節ごとに変わるフォルマント共鳴 →
音節の包絡と間 → 複数話者を足し合わせ。実店舗の雑音とは性質が違うので、
「SNR を変えたときの傾向を見る足場」であり、実環境の代わりにはならない。
実録音（店内ノイズ等）があれば mix_noise.py の --noise にファイルを渡すこと。
"""
from __future__ import annotations

import numpy as np
from scipy.signal import iirpeak, lfilter


def _talker(n: int, sr: int, rng: np.random.Generator) -> np.ndarray:
    out = np.zeros(n)
    pos = 0
    f0 = rng.uniform(100, 220)
    while pos < n:
        syl = int(rng.uniform(0.10, 0.25) * sr)
        if rng.random() < 0.25:  # 間
            pos += int(rng.uniform(0.05, 0.4) * sr)
            continue
        f0 = float(np.clip(f0 * rng.uniform(0.92, 1.08), 80, 260))
        t = np.arange(syl)
        phase = 2 * np.pi * f0 * t / sr
        hmax = int(min(40, (sr / 2 * 0.9) / f0))
        src = sum(np.sin(h * phase) / h for h in range(1, hmax + 1))
        sig = src
        for f, q in ((rng.uniform(300, 800), 8), (rng.uniform(900, 2300), 9), (rng.uniform(2300, 3200), 10)):
            b, a = iirpeak(f / (sr / 2), q)
            sig = lfilter(b, a, sig)
        sig = sig * np.hanning(syl) * rng.uniform(0.5, 1.0)
        end = min(n, pos + syl)
        out[pos:end] += sig[: end - pos]
        pos += int(syl * 0.7)  # 音節を少し重ねる
    return out


def make_babble(seconds: float, sr: int = 16000, talkers: int = 8, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    x = np.zeros(n)
    for _ in range(talkers):
        t = _talker(n, sr, rng)
        rms = np.sqrt(np.mean(t**2))
        if rms > 0:
            x += t / rms
    return x / np.sqrt(np.mean(x**2))
