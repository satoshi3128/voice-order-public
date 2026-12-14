// AmiVoice 同期HTTP API まわりの純粋関数（ネットワークに出ない部分。テスト対象）。
import type { MenuItem } from "./types.ts";

export const API_BASE = "https://acp-api.amivoice.com";

export function recognizeUrl(nolog: boolean): string {
  return `${API_BASE}/v1/${nolog ? "nolog/" : ""}recognize`;
}

export const ISSUE_URL = `${API_BASE}/issue_service_authorization`;

/** Hybrid（-a-general 等）か。E2E は -a2- で始まる */
export function isHybrid(engine: string): boolean {
  return !engine.startsWith("-a2-");
}

/**
 * d パラメータを組み立てる。追加パラメータがなければエンジン名だけ。
 * あれば「grammarFileNames=<エンジン> key=<URLエンコードした値> ...」（空白区切り）。
 * ※ profileWords の置き方は、実際の録音で効くことを確かめた（単語登録ありで test 25注文の96%が正解）。
 */
export function buildD(engine: string, params: Record<string, string> = {}): string {
  const entries = Object.entries(params).filter(([, v]) => v !== "");
  if (entries.length === 0) return engine;
  return [`grammarFileNames=${engine}`, ...entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`)].join(" ");
}

/** Hybrid 用 profileWords「表記 読み|表記 読み」。正式名と通称（slang）。表記の空白は詰める。読みは平仮名のまま（長音記号も可とされる） */
export function profileWordsFromMenu(menu: MenuItem[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of menu) {
    for (const [w0, r0] of [[m.name, m.reading], ...(m.slang ?? []).map((x) => [x.w, x.r])] as const) {
      const w = w0.replace(/\s+/g, "");
      const r = r0.replace(/\s+/g, "");
      const pair = `${w} ${r}`;
      if (!w || !r || seen.has(pair)) continue;
      seen.add(pair);
      out.push(pair);
    }
  }
  return out.join("|");
}

const CONTENT_TYPES: Record<string, string> = {
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
};

/** そのまま送る拡張子なら Content-Type、ffmpeg で WAV に変換すべきなら undefined */
export function contentTypeFor(ext: string): string | undefined {
  return CONTENT_TYPES[ext.toLowerCase()];
}

export interface AmiToken {
  written: string;
  spoken?: string;
  confidence?: number;
  starttime?: number;
  endtime?: number;
}

export interface AmiResponse {
  results?: { tokens?: AmiToken[]; confidence?: number; text?: string }[];
  utteranceid?: string;
  text?: string;
  code?: string;
  message?: string;
}

/** 応答を採点用の形に。written/spoken はトークンの連結（score.py の asr.jsonl の形） */
export function summarize(res: AmiResponse): { ok: boolean; code: string; message: string; text: string; written: string; spoken: string; tokens: AmiToken[] } {
  const tokens = (res.results ?? []).flatMap((r) => r.tokens ?? []);
  return {
    ok: !res.code,
    code: res.code ?? "",
    message: res.message ?? "",
    text: res.text ?? "",
    written: tokens.map((t) => t.written).join(""),
    spoken: tokens.map((t) => t.spoken ?? "").join(""),
    tokens,
  };
}

/** 再送で直ることがある失敗か（疎通で「failed to connect to recognizer server」= code "!" が一時的に出た） */
export function isTransient(code: string): boolean {
  return code === "!";
}

/** AmiVoice の失敗（英語の message）を、お客さんに見せる日本語にする。知らない文も英語のままにしない */
export function friendlyError(message: string): string {
  if (/confidence|rejected/i.test(message)) return "うまく聞き取れませんでした。スマホを口に近づけて、もう一度どうぞ。";
  return "音声を文字にできませんでした。もう一度どうぞ。";
}
