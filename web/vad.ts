// 話し終わりの検出（押して話す → 黙ったら自動で止める）。
// 音量（0〜1、Recorder.level()）を一定間隔で与えると、止めるべきかを返す。DOM に依存しないのでテストできる。

export interface VadOptions {
  /** これ以上の音量を「話している」とみなす */
  speechLevel: number;
  /** 話し始めとみなすのに必要な、連続した発話の長さ（ms）。咳・物音で誤って始まらないように */
  minSpeechMs: number;
  /** 話し始めた後、この長さ黙ったら終わり（ms） */
  silenceMs: number;
  /** 話し始めないまま、この長さ経ったら諦める（ms） */
  noSpeechMs: number;
  /** 最長の録音（ms） */
  maxMs: number;
}

export const DEFAULT_VAD: VadOptions = {
  speechLevel: 0.45, // Recorder.level() は -60 dB→0、0 dB→1。0.45 ≒ -33 dBFS
  minSpeechMs: 150,
  silenceMs: 900,
  noSpeechMs: 6000,
  maxMs: 12000,
};

export type VadState = "waiting" | "speaking" | "trailing";
export type VadResult = "continue" | "stop" | "no-speech" | "max";

export class SilenceDetector {
  private start = -1;
  private loudSince = -1;
  private quietSince = -1;
  private spoke = false;
  private readonly o: VadOptions;

  constructor(opts: Partial<VadOptions> = {}) {
    this.o = { ...DEFAULT_VAD, ...opts };
  }

  /** 話し始めたことがあるか */
  get heardSpeech(): boolean {
    return this.spoke;
  }

  get state(): VadState {
    if (!this.spoke) return "waiting";
    return this.quietSince >= 0 ? "trailing" : "speaking";
  }

  /** t は ms（単調増加）。level は 0〜1 */
  feed(level: number, t: number): VadResult {
    if (this.start < 0) this.start = t;
    const elapsed = t - this.start;
    const loud = level >= this.o.speechLevel;
    if (loud) {
      if (this.loudSince < 0) this.loudSince = t;
      if (t - this.loudSince >= this.o.minSpeechMs) this.spoke = true;
      this.quietSince = -1;
    } else {
      this.loudSince = -1;
      if (this.spoke && this.quietSince < 0) this.quietSince = t;
    }
    if (elapsed >= this.o.maxMs) return "max";
    if (this.spoke && this.quietSince >= 0 && t - this.quietSince >= this.o.silenceMs) return "stop";
    if (!this.spoke && elapsed >= this.o.noSpeechMs) return "no-speech";
    return "continue";
  }
}
