// 読み上げ文を1件ずつ表示して、マイクから rec/<ID>.webm（Opus、ブラウザの MediaRecorder と同じ形式）に録音する。
//   npm run record -- u001 u003 u005      # ID を指定
//   npm run record -- --split dev --limit 5
//   npm run record -- --all               # 50件すべて（録音済みは確認してから）
//   --mic "マイク名" でマイクを固定（省略時は一覧から番号で選ぶ）
//   --script step で 1品ずつ方式の読み上げ（eval/data/read_script_step.md、u001i1 / u001q1 …）。
//     ID に注文の番号（u001）を渡すと、その注文の商品・数をまとめて録る
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";

interface Row {
  id: string;
  split: string;
  text: string;
}

const argv = process.argv.slice(2);
const opt = (n: string) => {
  const i = argv.indexOf(n);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const all = argv.includes("--all");
const split = opt("--split");
const scriptKind = opt("--script") ?? "batch";
if (!["batch", "step"].includes(scriptKind)) throw new Error(`--script は batch か step: ${scriptKind}`);
const SCRIPT = scriptKind === "step" ? "eval/data/read_script_step.md" : "eval/data/read_script.md";
const limit = Number(opt("--limit") ?? "0");
let mic = opt("--mic");
const ids = argv.filter((a) => /^u\d{3}(?:[iq]\d+)?$/.test(a));
const OUT = "rec";

function parseScript(md: string): Row[] {
  const rows: Row[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*(u\d{3}(?:[iq]\d+)?)\s*\|\s*(\w+)\s*\|\s*(.+?)\s*\|\s*$/.exec(line);
    if (m) rows.push({ id: m[1]!, split: m[2]!, text: m[3]! });
  }
  return rows;
}

function listMics(): string[] {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { encoding: "utf-8" });
  return [...(r.stderr ?? "").matchAll(/"([^"]+)" \(audio\)/g)].map((m) => m[1]!);
}

function duration(path: string): number {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], { encoding: "utf-8" });
  return Number(r.stdout.trim()) || 0;
}

/** 音量の最大値（dBFS）。0 に近いほど大きい */
function maxVolume(path: string): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-i", path, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf-8" });
  const m = /max_volume:\s*(-?[\d.]+) dB/.exec(r.stderr ?? "");
  return m ? Number(m[1]) : -99;
}

async function main(): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => rl.question(q).then((s) => s.trim().toLowerCase());

  const script = parseScript(readFileSync(SCRIPT, "utf-8"));
  // u001 を渡すと、1品ずつ方式では u001i1, u001q1, … がすべて対象になる
  let targets = ids.length ? script.filter((r) => ids.some((id) => r.id === id || r.id.startsWith(id))) : script;
  if (split) targets = targets.filter((r) => r.split === split);
  if (!ids.length && !all && !split) {
    console.log("録音する文を指定してください。例: npm run record -- u001 u003  /  --split dev --limit 5  /  --all");
    rl.close();
    return 2;
  }
  if (limit > 0) targets = targets.slice(0, limit);

  if (!mic) {
    const mics = listMics();
    if (mics.length === 0) {
      console.log("マイクが見つかりません。マイクを接続して、Windows の設定でマイクの使用が許可されているか確認してください。");
      rl.close();
      return 1;
    }
    console.log("\n使うマイクを番号で選んでください:");
    mics.forEach((m, i) => console.log(`  ${i + 1}. ${m}`));
    const n = Number(await ask("番号 > ")) || 1;
    mic = mics[Math.min(Math.max(n, 1), mics.length) - 1]!;
  }
  console.log(`\nマイク: ${mic}`);
  console.log("進め方: Enter で録音開始 → 1秒待ってから文を読む → 読み終えて1秒待って Enter で停止\n");
  mkdirSync(OUT, { recursive: true });

  for (let i = 0; i < targets.length; i++) {
    const r = targets[i]!;
    const path = `${OUT}/${r.id}.webm`;
    console.log("────────────────────────────────────────");
    console.log(`[${i + 1}/${targets.length}] ${r.id}（${r.split}）`);
    console.log(`  読む文: 「${r.text}」`);
    if (/i\d+$/.test(r.id)) console.log("  （商品名だけを言う。「をください」などは付けない）");
    if (/q\d+$/.test(r.id)) console.log("  （数だけを言う）");
    if (existsSync(path)) {
      const a = await ask(`  録音済みです。 [Enter]飛ばす  [r]録り直す  [q]終了 > `);
      if (a === "q") break;
      if (a !== "r") continue;
    }
    for (;;) {
      if ((await ask("  Enter で録音開始 > ")) === "q") {
        rl.close();
        return 0;
      }
      const ff = spawn(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-f", "dshow", "-i", `audio=${mic}`, "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "48k", path],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let err = "";
      ff.stderr.on("data", (c) => (err += c));
      const done = new Promise<number>((res) => ff.on("exit", (c) => res(c ?? 1)));
      // マイクを開くのに数秒かかる。実際に音が入り始めてから「録音中」を出す（読み始めが切れないように）
      console.log("  準備中…（まだ読まないでください）");
      const started = await new Promise<boolean>((res) => {
        const t = setTimeout(() => res(false), 15000);
        ff.stdout.on("data", (c: Buffer) => {
          const m = /out_time_us=(\d+)/.exec(c.toString());
          if (m && Number(m[1]) > 0) {
            clearTimeout(t);
            res(true);
          }
        });
        ff.on("exit", () => {
          clearTimeout(t);
          res(false);
        });
      });
      if (!started) console.log("  ⚠ マイクが開始されたか確認できませんでした（このまま読んでも構いません）");
      await ask("  ● 録音中… 1秒待ってから読み、読み終えて1秒待って Enter > ");
      ff.stdin.write("q");
      ff.stdin.end();
      const code = await done;
      if (code !== 0 || !existsSync(path) || statSync(path).size === 0) {
        console.log(`  × 録音に失敗しました: ${err.trim().slice(0, 300)}`);
        if ((await ask("  [Enter]もう一度  [q]終了 > ")) === "q") break;
        continue;
      }
      const sec = duration(path);
      const vol = maxVolume(path);
      console.log(`  保存: ${path}（${sec.toFixed(1)}秒、最大音量 ${vol.toFixed(1)} dB）`);
      if (vol < -30) console.log("  ⚠ 音がとても小さいです。マイクに近づくか、マイクの選択を確認してください。");
      else if (vol > -1) console.log("  ⚠ 音が大きすぎて割れているかもしれません。マイクから少し離れてください。");
      if (sec < 1) console.log("  ⚠ 短すぎます。読み終える前に止めていないか確認してください。");
      const a = await ask("  [Enter]次へ  [p]聞き直す  [r]録り直す  [q]終了 > ");
      if (a === "p") {
        spawnSync("ffplay", ["-hide_banner", "-loglevel", "error", "-nodisp", "-autoexit", path], { stdio: "ignore" });
        const b = await ask("  [Enter]次へ  [r]録り直す  [q]終了 > ");
        if (b === "r") continue;
        if (b === "q") {
          rl.close();
          return 0;
        }
        break;
      }
      if (a === "r") continue;
      if (a === "q") {
        rl.close();
        return 0;
      }
      break;
    }
  }
  console.log("\n終わりました。認識してみる: npm run smoke -- rec/u001.webm --profile-words（フォルダごとなら rec/）");
  rl.close();
  return 0;
}

process.exitCode = await main();
