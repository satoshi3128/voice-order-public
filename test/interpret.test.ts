import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterpreter } from "../src/interpret.ts";
import type { MenuItem, ParseResult } from "../src/types.ts";

const menu = JSON.parse(
  readFileSync(new URL("../data/menu.json", import.meta.url), "utf-8"),
) as MenuItem[];
const it = createInterpreter(menu);

/** 確定した行だけを "id×数量" の配列にする */
const order = (r: ParseResult): string[] =>
  r.lines.filter((l) => l.status === "accept").map((l) => `${l.itemId}×${l.qty}`);

test("単純な注文と数量", () => {
  assert.deepEqual(order(it.interpret({ written: "生ビール2つ" })), ["d01×2"]);
  assert.deepEqual(order(it.interpret({ written: "枝豆" })), ["a01×1"]);
});

test("複数品目と丁寧表現", () => {
  const r = it.interpret({ written: "生ビールを2つと、だし巻き卵を1つお願いします" });
  assert.deepEqual(order(r), ["d01×2", "f04×1"]);
  assert.equal(r.rejectedSpans.length, 0);
});

test("最長一致：部分文字列に引きずられない", () => {
  assert.deepEqual(order(it.interpret({ written: "軟骨唐揚げ" })), ["f02×1"]);
  assert.deepEqual(order(it.interpret({ written: "軟骨から揚げ" })), ["f02×1"]);
  assert.deepEqual(order(it.interpret({ written: "唐揚げ" })), ["f01×1"]);
  assert.deepEqual(order(it.interpret({ written: "生ビール大" })), ["d02×1"]);
  assert.deepEqual(order(it.interpret({ written: "角ハイボール" })), ["d05×1"]);
  assert.deepEqual(order(it.interpret({ written: "ハイボール" })), ["d04×1"]);
  assert.deepEqual(order(it.interpret({ written: "鶏皮ポン酢" })), ["a10×1"]);
  assert.deepEqual(order(it.interpret({ written: "とりかわ串" })), ["y04×1"]);
  assert.deepEqual(order(it.interpret({ written: "ほっけ焼き" })), ["s06×1"]);
  assert.deepEqual(order(it.interpret({ written: "焼き鳥盛り合わせ" })), ["y11×1"]);
});

test("漢数字・全角数字・かな数詞の数量", () => {
  assert.deepEqual(order(it.interpret({ written: "生ビール二つ" })), ["d01×2"]);
  assert.deepEqual(order(it.interpret({ written: "ハイボール三杯" })), ["d04×3"]);
  assert.deepEqual(order(it.interpret({ written: "手羽先を３本" })), ["y08×3"]);
  assert.deepEqual(order(it.interpret({ written: "なまびーるふたつ" })), ["d01×2"]);
  assert.deepEqual(order(it.interpret({ written: "枝豆ひとつ" })), ["a01×1"]);
});

test("数量は直前の品目に付く。先頭の数量は次の品目に付く", () => {
  assert.deepEqual(order(it.interpret({ written: "枝豆2つ生ビール" })), ["a01×2", "d01×1"]);
  assert.deepEqual(order(it.interpret({ written: "枝豆生ビール2つ" })), ["a01×1", "d01×2"]);
  assert.deepEqual(order(it.interpret({ written: "2杯の生ビール" })), ["d01×2"]);
});

test("数字を含む商品名（十四代）は数量と混同しない", () => {
  assert.deepEqual(order(it.interpret({ written: "14代" })), ["d13×1"]);
  assert.deepEqual(order(it.interpret({ written: "十四代を2杯" })), ["d13×2"]);
  assert.deepEqual(order(it.interpret({ written: "x", spoken: "じゅうよんだい" })), ["d13×1"]);
});

test("表記が崩れても読みで拾う", () => {
  const r = it.interpret({ written: "獺際", spoken: "だっさい" });
  assert.deepEqual(order(r), ["d11×1"]);
  assert.equal(r.source, "spoken");
});

test("1文字程度の誤認識はあいまい照合で確定できる", () => {
  assert.deepEqual(order(it.interpret({ written: "ふらいどぽてど" })), ["f03×1"]);
  assert.deepEqual(order(it.interpret({ written: "いぶりがつこ" })), ["a04×1"]);
});

test("「ビール」だけでは確定せず候補を出す", () => {
  const r = it.interpret({ written: "ビール" });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0]!.status, "ambiguous");
  const ids = r.lines[0]!.candidates.map((c) => c.itemId);
  assert.ok(ids.includes("d01") && ids.includes("d03"), `候補: ${ids}`);
});

test("「生ビール」＋「大」の取りこぼしは確定せず候補に残す", () => {
  const r = it.interpret({ written: "なまびーるだ" });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0]!.status, "ambiguous");
  const ids = r.lines[0]!.candidates.map((c) => c.itemId);
  assert.ok(ids.includes("d01") && ids.includes("d02"), `候補: ${ids}`);
});

test("無関係な雑談は注文にならない", () => {
  const r = it.interpret({ written: "昨日の試合見た？すごかったよね" });
  assert.equal(r.lines.length, 0);
  assert.ok(r.rejectedSpans.length >= 1);
});

test("空文字・記号のみ", () => {
  assert.equal(it.interpret({ written: "" }).lines.length, 0);
  assert.equal(it.interpret({ written: "、。 " }).lines.length, 0);
});

test("取り消し", () => {
  const a = it.interpret({ written: "枝豆やめる" });
  assert.equal(a.cancel, true);
  assert.deepEqual(order(a), ["a01×1"]);
  const b = it.interpret({ written: "取り消しで" });
  assert.equal(b.cancel, true);
  assert.equal(b.lines.length, 0);
  assert.equal(it.interpret({ written: "枝豆2つ" }).cancel, false);
});

test("短い平仮名キー（ハツ）は断片まるごと一致のときだけ認める", () => {
  assert.deepEqual(order(it.interpret({ written: "ハツ" })), ["y10×1"]);
  assert.deepEqual(order(it.interpret({ written: "ハツ2本" })), ["y10×2"]);
});

test("メニュー自己整合：全ての名前・読み・別名が自分自身に解決される", () => {
  const failures: string[] = [];
  for (const m of menu) {
    for (const s of [m.name, m.reading, ...m.aliases, ...(m.slang ?? []).flatMap((x) => [x.w, x.r])]) {
      const r = it.interpret({ written: s });
      const got = r.lines.filter((l) => l.status === "accept").map((l) => l.itemId);
      if (got.length !== 1 || got[0] !== m.id) {
        failures.push(`${m.id} '${s}' -> ${JSON.stringify(r.lines.map((l) => [l.status, l.itemId, l.candidates.map((c) => c.itemId)]))}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("メニュー内で正規化キーが複数商品に衝突していない", () => {
  const conflicts = [...it.index.exactMap.entries()].filter(([, ids]) => ids.length > 1);
  assert.deepEqual(conflicts, []);
});

// ---- 実機の AmiVoice 出力（2026-12-10 疎通）から作ったテスト。文字列は応答そのまま

test("捨てた断片の後ろの数量は、前の商品に付けない（もげら＋3杯 → 枝豆×3 にしない）", () => {
  // 当初は「あとはいぼを3杯」で作ったが、略語「ハイボ」を足したため意味のない語に差し替えた（2026-12-10）
  const r = it.interpret({ written: "生ビール2つと枝豆、あともげらを3杯、皮串を4本" });
  assert.deepEqual(order(r), ["d01×2", "a01×1", "y04×4"]);
  assert.ok(r.rejectedSpans.length >= 1);
});

test("捨てた断片の数量を、後ろの商品に繰り越さない（E2E・spoken なし）", () => {
  // 皮串→乾く子、鶏ハツ→鶏発 と誤認識。以前は 4本・1本 が繰り越され 軟骨唐揚げ×1 になっていた
  const r = it.interpret({ written: "乾く子を4本、あと鶏発を1本、あと軟骨唐揚げを四つ。" });
  assert.deepEqual(order(r), ["f02×4"]);
});

test("spoken の区切り記号 _ と「よんぼん」を数量として読む（Hybrid・単語登録なし・合成音声）", () => {
  const r = it.interpret({
    written: "皮串を4本、あと鶏発を1本、あと軟骨唐揚げを四つ。",
    spoken: "かわくしをよんぼん_あとにわとりはつをいっぽん_あとなんこつからあげをよっつ_",
  });
  assert.deepEqual(order(r).filter((x) => !x.startsWith("y10")), ["y04×4", "f02×4"]);
  assert.ok(!r.rejectedSpans.some((s) => s.includes("よんぼん")));
});

test("ひらがなの数量は 数＋助数詞 の組み合わせで読む", () => {
  for (const [spoken, q] of [["かわくしをよんぼん", 4], ["かわくしをななほん", 7], ["かわくしをじゅっぽん", 10], ["かわくしをろっぽん", 6], ["かわくしをはっぽん", 8]] as const) {
    assert.deepEqual(order(it.interpret({ written: "", spoken })), [`y04×${q}`], spoken);
  }
});

test("回帰: 実声 dev u007（単語登録あり）は正解のまま", () => {
  const r = it.interpret({
    written: "皮串を4本、あと鶏ハツを1本後、軟骨唐揚げを四つ。",
    spoken: "かわくしをよんほん_あととりはつをいっぽんあと_なんこつからあげをよっつ_",
  });
  assert.deepEqual(order(r), ["y04×4", "y10×1", "f02×4"]);
});

test("言いよどみ（ううん）を挟んでも数量は直前の商品に付く", () => {
  assert.deepEqual(order(it.interpret({ written: "生ビール、うーん、2つ" })), ["d01×2"]);
});

// ---- 略語（通称）と「〜丁」の数え方

test("略語で注文できる（皮ポン、ハイボ、梅ロック、チー春）", () => {
  assert.deepEqual(order(it.interpret({ written: "皮ポン" })), ["a10×1"]);
  assert.deepEqual(order(it.interpret({ written: "ハイボを2杯" })), ["d04×2"]);
  assert.deepEqual(order(it.interpret({ written: "梅ロック、チー春" })), ["d09×1", "f06×1"]);
  assert.deepEqual(order(it.interpret({ written: "", spoken: "かわぽんにちょう" })), ["a10×2"]);
});

test("略語を足しても、正式名の最長一致は崩れない", () => {
  assert.deepEqual(order(it.interpret({ written: "ハイボール" })), ["d04×1"]);
  assert.deepEqual(order(it.interpret({ written: "フライドポテトとポテトサラダ" })), ["f03×1", "a07×1"]);
  assert.deepEqual(order(it.interpret({ written: "カシスオレンジとオレンジ" })), ["d20×1", "d17×1"]);
});

test("〜丁 の数え方（いっちょう、にちょう、ふたちょう、さんちょう、2丁、一丁）", () => {
  assert.deepEqual(order(it.interpret({ written: "", spoken: "なまちゅういっちょう" })), ["d01×1"]);
  assert.deepEqual(order(it.interpret({ written: "", spoken: "かわぽんふたちょう" })), ["a10×2"]);
  assert.deepEqual(order(it.interpret({ written: "", spoken: "うめろっくさんちょう" })), ["d09×3"]);
  assert.deepEqual(order(it.interpret({ written: "皮ポン2丁" })), ["a10×2"]);
  assert.deepEqual(order(it.interpret({ written: "鶏皮ポン酢一丁" })), ["a10×1"]);
});

test("数が言われたか（qtySaid）：言われなければ 1 で埋め、qtySaid は false", () => {
  const r = it.interpret({ written: "生ビールを2つと枝豆" });
  assert.deepEqual(r.lines.map((l) => [l.itemId, l.qty, l.qtySaid]), [["d01", 2, true], ["a01", 1, false]]);
  // 商品にしなかった断片の後ろの数は付けない（「4歩」のように読めない数）→ 言われなかった扱い
  const s = it.interpret({ written: "3つ枝豆" });
  assert.deepEqual(s.lines.map((l) => [l.qty, l.qtySaid]), [[3, true]]);
});
