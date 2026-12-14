// 秘密情報は OS のキーチェーン（Windows: 資格情報マネージャー / macOS: Keychain / Linux: libsecret）に置く。
// .env は使わない。キー名の定義はこのファイル1か所に集める。
// 参考: https://zenn.dev/megrou/articles/torise-tech-secrets-keychain
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretDef {
  key: string;
  description: string;
  /** 値の形式チェック。問題があればメッセージを返す（値そのものはメッセージに含めない） */
  validate?: (value: string) => string | undefined;
}

const printableAscii = (min: number) => (v: string) => {
  if (v.length < min) return `短すぎます（${v.length}文字）`;
  if (!/^[\x21-\x7e]+$/.test(v)) return "英数字・記号以外の文字（全角や制御文字）が含まれています";
  return undefined;
};

export const SECRETS: SecretDef[] = [
  { key: "AMIVOICE_APPKEY", description: "AmiVoice の APPKEY（MyPage の接続情報）", validate: printableAscii(20) },
  { key: "AMIVOICE_SID", description: "AmiVoice のサービスID（短命キー発行用）", validate: printableAscii(3) },
  { key: "AMIVOICE_SPW", description: "AmiVoice のサービスパスワード（短命キー発行用）", validate: printableAscii(4) },
  { key: "AMIVOICE_ISSUER_KEY", description: "AmiVoice の「APIキー発行機能」つき APIキー（sid/spw が無いアカウント用。あれば優先）", validate: printableAscii(20) },
];

export const SECRET_KEYS = SECRETS.map((s) => s.key);

export function serviceName(profile: string): string {
  return `voice-order:${profile}`;
}

export function defaultProfile(): string {
  return process.env.VOICE_ORDER_PROFILE || "local";
}

/** 端末から貼り付けた値の掃除。ブラケットペーストの ESC[200~ / ESC[201~ などの制御シーケンスと前後の空白を除く */
export function sanitizeInput(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/^\s+|\s+$/g, "");
}

/** 保存前の検査。問題があればメッセージ（値は含めない）、なければ undefined */
export function validateSecret(key: string, value: string): string | undefined {
  const def = SECRETS.find((s) => s.key === key);
  if (!def) return `未定義のキーです: ${key}（scripts/lib/secrets.ts の SECRETS に追加してください）`;
  if (value === "") return "値が空です";
  if (/\s/.test(value)) return "値の途中に空白や改行が含まれています";
  if (/[<>]/.test(value)) return "プレースホルダー（<...>）のようです";
  return def.validate?.(value);
}

/** .env* / .dev.vars*（*.example を除く）に秘密キーの値が平文で書かれていないか。見つかった「ファイル:キー」を返す */
export function findPlaintextSecrets(dir: string, keys: string[] = SECRET_KEYS): string[] {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^(\.env|\.dev\.vars)/.test(name) || name.endsWith(".example")) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf-8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m && keys.includes(m[1]!) && m[2]!.replace(/^["']|["']$/g, "").trim() !== "") hits.push(`${name}:${m[1]}`);
    }
  }
  return hits;
}

// --- キーチェーン操作（ネイティブモジュールは使う時だけ読み込む。テストでは読まない） ---

async function entry(profile: string, key: string) {
  const { Entry } = await import("@napi-rs/keyring");
  return new Entry(serviceName(profile), key);
}

export async function getSecret(profile: string, key: string): Promise<string | null> {
  try {
    return (await entry(profile, key)).getPassword() ?? null;
  } catch {
    return null;
  }
}

export async function setSecret(profile: string, key: string, value: string): Promise<void> {
  (await entry(profile, key)).setPassword(value);
}

export async function deleteSecret(profile: string, key: string): Promise<boolean> {
  try {
    return (await entry(profile, key)).deletePassword();
  } catch {
    return false;
  }
}

export async function readSecrets(profile: string, keys: string[]): Promise<{ values: Record<string, string>; missing: string[] }> {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const k of keys) {
    const v = await getSecret(profile, k);
    if (v) values[k] = v;
    else missing.push(k);
  }
  return { values, missing };
}
