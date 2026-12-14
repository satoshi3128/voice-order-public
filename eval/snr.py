"""SNR の定義・測定・混合。

定義：発話が鳴っている区間（フレーム RMS がピーク比 gate_db 以上）だけを対象に、
SNR = 10 log10( 発話の平均パワー / 同じ区間の雑音の平均パワー )。
雑音は間も鳴り続けるので、無音区間を含めて平均すると発話パワーが薄まり、
間の多い発話ほど見かけの SNR が低く出る（条件間で発話の間の量が違うと不公平になる）ため。

測定は独立した 3 通りで行い、互いに一致することを検算に使う。
  A: 時間領域の平均二乗
  B: FFT のエネルギー（パーセバルの等式）
  C: 混合後の波形から（mix - 元の発話）で雑音を逆算（書き出し・量子化の影響も含む）
"""
from __future__ import annotations

import numpy as np


def active_mask(x: np.ndarray, sr: int, frame_ms: float = 20.0, gate_db: float = -35.0) -> np.ndarray:
    n = max(1, int(sr * frame_ms / 1000))
    nf = len(x) // n
    mask = np.zeros(len(x), dtype=bool)
    if nf == 0:
        return np.ones(len(x), dtype=bool)
    rms = np.sqrt((x[: nf * n].reshape(nf, n) ** 2).mean(axis=1))
    ref = rms.max()
    if ref == 0:
        return mask
    mask[: nf * n] = np.repeat(rms > ref * 10 ** (gate_db / 20), n)
    return mask


def snr_time(speech: np.ndarray, noise: np.ndarray, mask: np.ndarray) -> float:
    return float(10 * np.log10(np.mean(speech[mask] ** 2) / np.mean(noise[mask] ** 2)))


def snr_spectral(speech: np.ndarray, noise: np.ndarray, mask: np.ndarray) -> float:
    s = np.fft.fft(speech[mask])
    n = np.fft.fft(noise[mask])
    return float(10 * np.log10(np.sum(np.abs(s) ** 2) / np.sum(np.abs(n) ** 2)))


def snr_from_mixture(mix: np.ndarray, speech_ref: np.ndarray, mask: np.ndarray) -> float:
    return snr_time(speech_ref, mix - speech_ref, mask)


def fit_noise(noise: np.ndarray, n: int, rng: np.random.Generator) -> np.ndarray:
    """雑音を発話長に合わせる（短ければ繰り返し、長ければランダム位置で切り出し）。"""
    if len(noise) < n:
        noise = np.tile(noise, int(np.ceil(n / len(noise))))
    start = int(rng.integers(0, len(noise) - n + 1))
    return noise[start : start + n]


def mix_at_snr(
    speech: np.ndarray,
    noise: np.ndarray,
    snr_db: float | None,
    sr: int,
    gate_db: float = -35.0,
    peak: float = 0.95,
    rng: np.random.Generator | None = None,
) -> dict:
    """snr_db=None は雑音なし（clean）。ピークが peak を超えたら発話・雑音を同じ比率で縮めて SNR を保つ。"""
    rng = rng or np.random.default_rng(0)
    mask = active_mask(speech, sr, gate_db=gate_db)
    if snr_db is None:
        noise_s = np.zeros_like(speech)
    else:
        nz = fit_noise(noise, len(speech), rng)
        ps = np.mean(speech[mask] ** 2)
        pn = np.mean(nz[mask] ** 2)
        gain = np.sqrt(ps / (pn * 10 ** (snr_db / 10)))
        noise_s = nz * gain
    mix = speech + noise_s
    top = np.max(np.abs(mix)) if len(mix) else 0.0
    scale = min(1.0, peak / top) if top > 0 else 1.0
    return {
        "mix": mix * scale,
        "speech": speech * scale,
        "noise": noise_s * scale,
        "mask": mask,
        "scale": float(scale),
    }
