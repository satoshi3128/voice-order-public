// AmiVoice 同期HTTP の疎通確認。APPKEY はキーチェーンから with-secrets.ts 経由で環境変数として受け取る。
//   npm run smoke -- rec/u001.webm rec/u003.wav [--engine -a-general] [--profile-words] [--log] [--out out/smoke]
//   npm run smoke:issue -- rec/u001.webm     # sid/spw で短命キーを発行し、そのキーで認識（Worker 構成の確認）
//   npm run cors                             # CORS の確認（キー不要）
//   npm run smoke -- mixed/ --profile-words  # フォルダを渡すと中の音声をすべて送る（評価の本番用）
// 出力: out/smoke/<ファイル名>.<条件>.json（応答そのまま）と out/smoke/asr.jsonl（score.py の入力形式）。
// mix_noise.py の出力（u001__snr10.wav）は utt=u001、条件の頭に snr10_ を付ける。
// asr.jsonl に同じ utt・条件が既にあれば送らない（途中で止まっても続きから。--force で送り直す）。
// APPKEY・短命キー・sid/spw は表示もファイル出力もしない。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { MenuItem } from "../src/types.ts";
import {
  ISSUE_URL,
  buildD,
  contentTypeFor,
  isHybrid,
  isTransient,
  profileWordsFromMenu,
  recognizeUrl,
  summarize,
  type AmiResponse,
} from "../src/amivoice.ts";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(n);
  if (i >= 0) argv.splice(i, 1);
  return i >= 0;
};
const opt = (n: string, d: string) => {
  const i = argv.indexOf(n);
  if (i < 0) return d;
  const v = argv[i + 1] ?? d;
  argv.splice(i, 2);
  return v;
};

const corsOnly = flag("--cors");
const issue = flag("--issue");
const useLog = flag("--log");
const withProfile = flag("--profile-words");
const force = flag("--force");
const engine = opt("--engine", "-a-general");
const outDir = opt("--out", "out/smoke");
const origin = opt("--origin", "http://localhost:8787");
const AUDIO_EXT = new Set([".wav", ".webm", ".ogg", ".opus", ".m4a", ".mp3", ".flac", ".mp4"]);
// フォルダは中の音声ファイルに展開する（コマンドラインの長さ制限を避けるため）
const files = argv
  .filter((a) => !a.startsWith("--"))
  .flatMap((a) =>
    statSync(a, { throwIfNoEntry: false })?.isDirectory()
      ? readdirSync(a).filter((f) => AUDIO_EXT.has(extname(f).toLowerCase())).sort().map((f) => join(a, f))
      : [a],
  );
const brief = files.length > 5;

/** ファイル名から utt と条件の頭を取る。mix_noise.py の出力は <utt>__<snr>.wav */
export function uttOf(path: string): { utt: string; prefix: string } {
  const stem = basename(path, extname(path));
  const i = stem.indexOf("__");
  return i < 0 ? { utt: stem, prefix: "" } : { utt: stem.slice(0, i), prefix: stem.slice(i + 2) + "_" };
}

async function checkCors(): Promise<void> {
  const url = recognizeUrl(!useLog);
  console.log(`CORS 確認: ${url}（Origin: ${origin}）`);
  const pre = await fetch(url, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
  });
  console.log(`  preflight OPTIONS → ${pre.status}`);
  for (const h of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
    console.log(`    ${h}: ${pre.headers.get(h) ?? "(なし)"}`);
  }
  // multipart/form-data の POST は単純リクエストなので、実際は本リクエストの allow-origin が効く。キーなしで投げて見出しだけ見る
  const fd = new FormData();
  fd.append("d", engine);
  const post = await fetch(url, { method: "POST", headers: { Origin: origin }, body: fd });
  console.log(`  POST（キーなし）→ ${post.status}  access-control-allow-origin: ${post.headers.get("access-control-allow-origin") ?? "(なし)"}`);
  console.log(`  応答本文: ${(await post.text()).slice(0, 200)}`);
}

async function issueKey(): Promise<string> {
  const issuer = process.env.AMIVOICE_ISSUER_KEY;
  const sid = process.env.AMIVOICE_SID;
  const spw = process.env.AMIVOICE_SPW;
  if (!issuer && (!sid || !spw)) throw new Error("AMIVOICE_ISSUER_KEY か AMIVOICE_SID / AMIVOICE_SPW が環境変数にありません（npm run smoke:issue で実行）");
  // 発行用の APIキーがあれば Bearer で（Worker と同じ優先順）。sid/spw はフォーム本文で送る（クエリに載せない）
  console.log(`発行の方法: ${issuer ? "発行用の APIキー（Bearer）" : "sid/spw"}`);
  const res = await fetch(ISSUE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(issuer ? { Authorization: `Bearer ${issuer}` } : {}) },
    body: new URLSearchParams(issuer ? { epi: "60000" } : { sid: sid!, spw: spw!, epi: "60000" }),
  });
  const body = (await res.text()).trim();
  if (!res.ok || !body || /\s/.test(body) || body.startsWith("{")) {
    // 失敗時の本文は秘密を含まないはずだが、念のため先頭だけ
    throw new Error(`短命キーの発行に失敗: HTTP ${res.status} ${body.slice(0, 120)}`);
  }
  console.log(`短命キー発行: HTTP ${res.status}、${body.length}文字、有効 60 秒（値は表示しません）`);
  return body;
}

function loadAudio(path: string): { data: Uint8Array<ArrayBuffer>; type: string; note: string } {
  const ext = extname(path);
  const type = contentTypeFor(ext);
  if (type) return { data: new Uint8Array(readFileSync(path)), type, note: "そのまま" };
  // m4a 等は ffmpeg で 16kHz モノラル WAV に変換して送る
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-ac", "1", "-ar", "16000", "-f", "wav", "-"], { maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`ffmpeg 変換に失敗: ${r.stderr?.toString().slice(0, 300)}`);
  return { data: new Uint8Array(r.stdout), type: "audio/wav", note: `${ext}→WAV 16kHz に変換` };
}

/** asr.jsonl に既にある (utt, 条件) */
function doneSet(): Set<string> {
  const p = join(outDir, "asr.jsonl");
  if (!existsSync(p)) return new Set();
  return new Set(
    readFileSync(p, "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { utt: string; condition: string })
      .map((r) => `${r.utt}\t${r.condition}`),
  );
}

async function recognize(key: string, path: string, d: string, baseCondition: string): Promise<boolean> {
  const { utt, prefix } = uttOf(path);
  const condition = prefix + baseCondition;
  const audio = loadAudio(path);
  const fd = new FormData();
  fd.append("u", key);
  fd.append("d", d);
  fd.append("a", new Blob([audio.data], { type: audio.type }), basename(path)); // a は最後
  const t0 = performance.now();
  let res: Response | undefined;
  let json: AmiResponse | undefined;
  // code "!"（認識サーバーにつながらない）は一時的なので 2 回まで送り直す
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
    // ブラウザからの呼び出しと同じく Origin を付け、キーありの応答でも allow-origin が返るかを見る
    res = await fetch(recognizeUrl(!useLog), { method: "POST", headers: { Origin: origin }, body: fd });
    const raw = await res.text();
    try {
      json = JSON.parse(raw) as AmiResponse;
    } catch {
      console.log(`× ${basename(path)}: HTTP ${res.status}、JSON でない応答: ${raw.slice(0, 200)}`);
      return false;
    }
    if (!isTransient(json.code ?? "")) break;
  }
  const ms = Math.round(performance.now() - t0);
  const s = summarize(json!);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${utt}.${condition}.json`), JSON.stringify(json, null, 2) + "\n", "utf-8");
  if (s.ok) {
    appendFileSync(
      join(outDir, "asr.jsonl"),
      JSON.stringify({ utt, condition, written: s.written, spoken: s.spoken, text: s.text }) + "\n",
      "utf-8",
    );
  }
  if (brief) {
    console.log(`${s.ok ? "○" : "×"} ${utt} ${condition} ${ms}ms ${s.ok ? `「${s.written}」/「${s.spoken}」` : `code=${s.code} ${s.message}`}`);
    return s.ok;
  }
  console.log(`${s.ok ? "○" : "×"} ${basename(path)}（${audio.note}、${(audio.data.length / 1024).toFixed(0)}KB）HTTP ${res!.status}、${ms}ms`);
  console.log(`   allow-origin: ${res!.headers.get("access-control-allow-origin") ?? "(なし)"}`);
  if (!s.ok) {
    console.log(`   code=${s.code} message=${s.message}`);
    return false;
  }
  console.log(`   text   : ${s.text}`);
  console.log(`   written: ${s.written}`);
  console.log(`   spoken : ${s.spoken}`);
  console.log(`   tokens : ${s.tokens.map((t) => `${t.written}/${t.spoken ?? ""}(${t.confidence ?? "-"})`).join(" ")}`);
  return true;
}

async function main(): Promise<number> {
  if (corsOnly) {
    await checkCors();
    return 0;
  }
  if (files.length === 0) {
    console.error("音声ファイルを指定してください（例: npm run smoke -- rec/u001.webm）");
    return 2;
  }
  const key = issue ? await issueKey() : process.env.AMIVOICE_APPKEY;
  if (!key) {
    console.error("AMIVOICE_APPKEY が環境変数にありません。npm run smoke（キーチェーン経由）で実行してください");
    return 1;
  }
  const params: Record<string, string> = {};
  if (withProfile) {
    if (!isHybrid(engine)) {
      console.error("E2E エンジンの profileWords 形式（表記 代替表記 強調度）は未対応です。--profile-words を外すか Hybrid を使ってください");
      return 2;
    }
    const menu = JSON.parse(readFileSync(new URL("../data/menu.json", import.meta.url), "utf-8")) as MenuItem[];
    params.profileWords = profileWordsFromMenu(menu);
    console.log(`profileWords: ${menu.length}品から ${params.profileWords.split("|").length}語`);
  }
  const d = buildD(engine, params);
  const condition = `${engine.replace(/^-/, "")}_${withProfile ? "pw" : "nopw"}_${useLog ? "log" : "nolog"}${issue ? "_issued" : ""}`;
  console.log(`エンドポイント: ${recognizeUrl(!useLog)}  条件: ${condition}`);
  console.log(`d: ${d.length > 160 ? d.slice(0, 160) + "…" : d}`);
  const done = force ? new Set<string>() : doneSet();
  const todo = files.filter((f) => {
    const { utt, prefix } = uttOf(f);
    return !done.has(`${utt}\t${prefix}${condition}`);
  });
  if (todo.length < files.length) console.log(`送信済み ${files.length - todo.length} 件は飛ばします（--force で送り直し）`);
  let ok = 0;
  let ng = 0;
  for (const f of todo) {
    try {
      if (await recognize(key, f, d, condition)) ok++;
      else ng++;
    } catch (e) {
      ng++;
      console.log(`× ${f}: ${(e as Error).message}`);
    }
  }
  console.log(`成功 ${ok} 件、失敗 ${ng} 件${ng ? "（もう一度同じコマンドを実行すると失敗分だけ送り直します）" : ""}`);
  return ng ? 1 : 0;
}

process.exitCode = await main();
