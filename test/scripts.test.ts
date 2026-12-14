import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPlaintextSecrets, sanitizeInput, validateSecret } from "../scripts/lib/secrets.ts";
import { buildD, contentTypeFor, friendlyError, isHybrid, profileWordsFromMenu, recognizeUrl, summarize } from "../src/amivoice.ts";
import type { MenuItem } from "../src/types.ts";

const FAKE = "0123456789abcdef0123456789abcdef"; // ダミー値

test("貼り付け時の制御シーケンスと前後の空白を除く", () => {
  assert.equal(sanitizeInput(`\x1b[200~${FAKE}\x1b[201~\r\n`), FAKE);
  assert.equal(sanitizeInput(`  ${FAKE}\t`), FAKE);
});

test("保存前の検査: 空白・プレースホルダー・短すぎ・全角・未定義キーを弾く", () => {
  assert.equal(validateSecret("AMIVOICE_APPKEY", FAKE), undefined);
  assert.match(validateSecret("AMIVOICE_APPKEY", "abc def0123456789abcdef")!, /空白/);
  assert.match(validateSecret("AMIVOICE_APPKEY", "<APPKEY>")!, /プレースホルダー/);
  assert.match(validateSecret("AMIVOICE_APPKEY", "short")!, /短すぎ/);
  assert.match(validateSecret("AMIVOICE_APPKEY", "０１２３４５６７８９０１２３４５６７８９")!, /全角/);
  assert.match(validateSecret("UNKNOWN", FAKE)!, /未定義/);
  assert.match(validateSecret("AMIVOICE_SPW", "")!, /空/);
});

test("検査メッセージに値そのものを含めない", () => {
  const v = "<secret-value-xyz>";
  assert.ok(!validateSecret("AMIVOICE_APPKEY", v)!.includes("secret-value-xyz"));
});

test(".env* の平文の秘密を検出する（*.example と空値と無関係キーは除く）", () => {
  const dir = mkdtempSync(join(tmpdir(), "vo-"));
  writeFileSync(join(dir, ".env"), `AMIVOICE_APPKEY=${FAKE}\nOTHER=1\nAMIVOICE_SID=\n`);
  writeFileSync(join(dir, ".dev.vars"), `export AMIVOICE_SPW="x123"\n`);
  writeFileSync(join(dir, ".env.example"), `AMIVOICE_APPKEY=${FAKE}\n`);
  writeFileSync(join(dir, "notes.txt"), `AMIVOICE_APPKEY=${FAKE}\n`);
  assert.deepEqual(findPlaintextSecrets(dir).sort(), [".dev.vars:AMIVOICE_SPW", ".env:AMIVOICE_APPKEY"]);
});

test("エンドポイント: 既定はログ非保存", () => {
  assert.equal(recognizeUrl(true), "https://acp-api.amivoice.com/v1/nolog/recognize");
  assert.equal(recognizeUrl(false), "https://acp-api.amivoice.com/v1/recognize");
});

test("d パラメータ: 追加なしはエンジン名のみ、profileWords は URL エンコード", () => {
  assert.equal(buildD("-a-general"), "-a-general");
  assert.equal(buildD("-a-general", { profileWords: "" }), "-a-general");
  const d = buildD("-a-general", { profileWords: "獺祭 だっさい|十四代 じゅうよんだい" });
  assert.equal(d, "grammarFileNames=-a-general profileWords=" + encodeURIComponent("獺祭 だっさい|十四代 じゅうよんだい"));
  assert.ok(!d.split(" ")[1]!.includes("|"));
  assert.equal(decodeURIComponent(d.split(" ")[1]!.slice("profileWords=".length)), "獺祭 だっさい|十四代 じゅうよんだい");
});

test("Hybrid と E2E の判別", () => {
  assert.equal(isHybrid("-a-general"), true);
  assert.equal(isHybrid("-a2-ja-general"), false);
});

test("profileWords: 表記の空白を詰め、重複を除く", () => {
  const m = (name: string, reading: string) => ({ id: name, name, reading, aliases: [], category: "", price: 0, photo: "" }) as MenuItem;
  assert.equal(profileWordsFromMenu([m("久保田 千寿", "くぼたせんじゅ"), m("獺祭", "だっさい"), m("獺祭", "だっさい")]), "久保田千寿 くぼたせんじゅ|獺祭 だっさい");
});

test("拡張子: 送れる形式は Content-Type、それ以外は変換対象", () => {
  assert.equal(contentTypeFor(".webm"), "audio/webm");
  assert.equal(contentTypeFor(".WAV"), "audio/wav");
  assert.equal(contentTypeFor(".m4a"), undefined);
});

test("応答の要約: トークンを連結、code があれば失敗", () => {
  const s = summarize({
    results: [{ tokens: [{ written: "生ビール", spoken: "なまびーる", confidence: 0.9 }, { written: "2杯", spoken: "にはい" }] }],
    text: "生ビール2杯",
    code: "",
  });
  assert.equal(s.ok, true);
  assert.equal(s.written, "生ビール2杯");
  assert.equal(s.spoken, "なまびーるにはい");
  assert.equal(summarize({ code: "-", message: "received illegal service authorization" }).ok, false);
  assert.equal(summarize({}).written, "");
});

test("profileWords: 略語も「表記 読み」で入る", () => {
  const m = { id: "a10", name: "鶏皮ポン酢", reading: "とりかわぽんず", aliases: [], category: "", price: 0, photo: "", slang: [{ w: "皮ポン", r: "かわぽん" }] } as MenuItem;
  assert.equal(profileWordsFromMenu([m]), "鶏皮ポン酢 とりかわぽんず|皮ポン かわぽん");
});

test("AmiVoice の失敗を、お客さんに見せる日本語にする（英語の文をそのまま出さない）", () => {
  // 実機で出た：信頼度が低くて棄却された
  assert.equal(friendlyError("recognition result is rejected because confidence is below the threshold"), "うまく聞き取れませんでした。スマホを口に近づけて、もう一度どうぞ。");
  // 知らない文も英語のままにしない（理由は開発者向けにコンソールへ）
  assert.equal(friendlyError("something unexpected"), "音声を文字にできませんでした。もう一度どうぞ。");
  assert.equal(friendlyError(""), "音声を文字にできませんでした。もう一度どうぞ。");
});
