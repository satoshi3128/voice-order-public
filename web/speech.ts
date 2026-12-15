// ブラウザでの録音と AmiVoice 呼び出し。音声と認識結果はこの端末から AmiVoice に直接送り、アプリのサーバーには送らない。
import { buildD, isTransient, recognizeUrl, summarize, type AmiResponse } from "../src/amivoice.ts";

export interface Heard {
  written: string;
  spoken: string;
  text: string;
}

export class RecognizeError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** 同期HTTP（ログ非保存）に送る。一時的な失敗（code "!"）は2回まで再送 */
export async function recognize(audio: Blob, key: string, opts: { engine?: string; profileWords?: string } = {}): Promise<Heard> {
  const d = buildD(opts.engine ?? "-a-general", opts.profileWords ? { profileWords: opts.profileWords } : {});
  const ext = audio.type.includes("mp4") ? "mp4" : audio.type.includes("ogg") ? "ogg" : audio.type.includes("wav") ? "wav" : "webm";
  for (let attempt = 0; ; attempt++) {
    const fd = new FormData();
    fd.append("u", key);
    fd.append("d", d);
    fd.append("a", audio, `voice.${ext}`); // a は最後
    // AmiVoice が返事をしないとき、マイクと［呼ぶ］が「聞き取り中」のまま止まらないよう時間を切る
    const res = await fetch(recognizeUrl(true), { method: "POST", body: fd, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new RecognizeError(`HTTP ${res.status}`, "http");
    const s = summarize((await res.json()) as AmiResponse);
    if (s.ok) return { written: s.written, spoken: s.spoken, text: s.text };
    if (isTransient(s.code) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      continue;
    }
    throw new RecognizeError(s.message || "認識に失敗しました", s.code);
  }
}

/** 録音。start() は実際に録音が始まってから resolve する（話し始めが切れないように） */
export class Recorder {
  private stream?: MediaStream;
  private rec?: MediaRecorder;
  private chunks: Blob[] = [];
  private ctx?: AudioContext;
  private analyser?: AnalyserNode;

  static supported(): boolean {
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
  }

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((t) => MediaRecorder.isTypeSupported(t));
    this.rec = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined);
    this.chunks = [];
    this.rec.ondataavailable = (e) => e.data.size > 0 && this.chunks.push(e.data);
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.ctx.createMediaStreamSource(this.stream).connect(this.analyser);
    await new Promise<void>((resolve) => {
      this.rec!.onstart = () => resolve();
      this.rec!.start();
    });
  }

  /** 0〜1 の音量（メーター表示用） */
  level(): number {
    if (!this.analyser) return 0;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    let s = 0;
    for (const v of buf) s += v * v;
    const rms = Math.sqrt(s / buf.length);
    return Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-9) + 60) / 60)); // -60 dB→0、0 dB→1
  }

  get recording(): boolean {
    return this.rec?.state === "recording";
  }

  async stop(): Promise<Blob> {
    const rec = this.rec;
    if (!rec) throw new Error("録音していません");
    const done = new Promise<void>((r) => (rec.onstop = () => r()));
    if (rec.state !== "inactive") rec.stop();
    await done;
    this.release();
    return new Blob(this.chunks, { type: rec.mimeType || "audio/webm" });
  }

  release(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => {});
    this.stream = undefined;
    this.ctx = undefined;
    this.analyser = undefined;
  }
}

/** APIキーの供給。BYOK はそのまま、サーバー発行は期限の5秒前まで使い回す */
/** キーの取り方。server：サーバーに渡してもらう（sid は store モードで席に着いている印。fresh は押すたびに取り直す＝デモの回数を数える） */
export interface KeyPlan {
  mode: "byok" | "server";
  byokKey: string;
  sid?: string;
  fresh?: boolean;
}

export class KeySource {
  private cached?: { key: string; until: number };

  private readonly get: () => KeyPlan;
  constructor(get: () => KeyPlan) {
    this.get = get;
  }

  async key(): Promise<string> {
    const s = this.get();
    if (s.mode === "byok") {
      if (!s.byokKey) throw new RecognizeError("設定で AmiVoice の APIキーを入力してください", "nokey");
      return s.byokKey;
    }
    if (!s.fresh && this.cached && Date.now() < this.cached.until) return this.cached.key;
    const res = await fetch("/api/key", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(s.sid ? { sid: s.sid } : {}), signal: AbortSignal.timeout(10_000) });
    if (res.status === 429) throw new RecognizeError("デモで使える回数を超えました。ご自分の AmiVoice APIキーを入れると続けられます", "limit");
    if (res.status === 403) throw new RecognizeError("席の情報を確かめています。もう一度お試しください", "nosession");
    if (res.status === 503) throw new RecognizeError("このサーバーではキー発行が無効です", "disabled");
    if (!res.ok) throw new RecognizeError(`キー発行に失敗しました（HTTP ${res.status}）`, "issue");
    const j = (await res.json()) as { key: string; expiresInMs: number };
    this.cached = s.fresh ? undefined : { key: j.key, until: Date.now() + j.expiresInMs - 5000 };
    return j.key;
  }

  reset(): void {
    this.cached = undefined;
  }
}
