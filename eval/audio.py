"""音声の入出力。ffmpeg 経由なので MediaRecorder の WebM(Opus) や m4a も読める。"""
from __future__ import annotations

import subprocess
from pathlib import Path

import numpy as np
from scipy.io import wavfile

SR = 16000


def load_audio(path: str | Path, sr: int = SR) -> np.ndarray:
    """任意形式 → モノラル float32（-1..1）、サンプルレート sr。"""
    cmd = ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    out = subprocess.run(cmd, check=True, capture_output=True).stdout
    return np.frombuffer(out, dtype="<f4").astype(np.float64)


def to_int16(x: np.ndarray) -> np.ndarray:
    return np.clip(np.round(x * 32767.0), -32768, 32767).astype(np.int16)


def save_wav(path: str | Path, x: np.ndarray, sr: int = SR) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(str(path), sr, to_int16(x))


def read_wav_int16(path: str | Path) -> tuple[int, np.ndarray]:
    sr, data = wavfile.read(str(path))
    return sr, data.astype(np.float64) / 32767.0
