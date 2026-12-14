import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterpreter } from "../src/interpret.ts";
import { decideItem, matchCategory, parseQuantity } from "../src/steps.ts";
import type { MenuItem } from "../src/types.ts";

const menu = JSON.parse(readFileSync(new URL("../data/menu.json", import.meta.url), "utf-8")) as MenuItem[];

test("数量: 算用数字・漢数字・ひらがな・助数詞つき", () => {
  const cases: Array<[string, string, number]> = [
    ["2個", "にこ", 2],
    ["ニコ", "にこ", 2], // written が崩れても spoken から
    ["", "にこ", 2],
    ["3杯", "さんばい", 3],
    ["一つ", "ひとつ", 1],
    ["四つでお願いします", "", 4],
    ["", "ふたつください", 2],
    ["", "よんほん", 4],
    ["", "じゅっこ", 10],
    ["10本", "", 10],
    ["", "に", 2],
    ["", "ご", 5],
    ["", "とお", 10],
  ];
  for (const [w, s, q] of cases) assert.equal(parseQuantity(w, s), q, `${w} / ${s}`);
});

test("数量: 読めない・範囲外は null", () => {
  assert.equal(parseQuantity("", ""), null);
  assert.equal(parseQuantity("こんにちは", "こんにちは"), null);
  assert.equal(parseQuantity("0", ""), null);
  assert.equal(parseQuantity("25個", ""), null);
  assert.equal(parseQuantity("", "にほんしゅ"), 2); // 「に＋ほん」と読める。数量の段では数として扱う
  assert.equal(parseQuantity("", "ごめん"), null); // 1文字の数は発話まるごとのときだけ
});

test("カテゴリ: 名前と別名、丁寧表現つき。商品名はカテゴリにしない", () => {
  assert.equal(matchCategory("やきとり", "", menu), "焼き鳥");
  assert.equal(matchCategory("焼き鳥", "やきとり", menu), "焼き鳥");
  assert.equal(matchCategory("飲み物ください", "", menu), "ドリンク");
  assert.equal(matchCategory("お刺身は何がありますか", "", menu), "海鮮");
  assert.equal(matchCategory("〆", "しめ", menu), "〆");
  assert.equal(matchCategory("生ビール", "なまびーる", menu), null);
  assert.equal(matchCategory("焼き鳥丼", "", menu), null);
});

test("カテゴリ: 席札のコツに載せた言い方はすべて通る（「の」「か」を含む語も）", () => {
  const words: Array<[string, string]> = [
    ["やきとり", "焼き鳥"], ["くしやき", "焼き鳥"], ["さしみ", "海鮮"], ["さかな", "海鮮"], ["あげもの", "揚げ物"],
    ["おつまみ", "一品"], ["しめ", "〆"], ["ごはんもの", "〆"], ["のみもの", "ドリンク"], ["おさけ", "ドリンク"],
  ];
  for (const [w, cat] of words) assert.equal(matchCategory(w, "", menu), cat, w);
  assert.equal(matchCategory("揚げ物ありますか", "", menu), "揚げ物");
  assert.equal(matchCategory("魚は何がありますか", "", menu), "海鮮");
});

test("数量: 〜丁 の数え方", () => {
  assert.equal(parseQuantity("", "いっちょう"), 1);
  assert.equal(parseQuantity("", "にちょう"), 2);
  assert.equal(parseQuantity("", "ふたちょう"), 2);
  assert.equal(parseQuantity("", "さんちょう"), 3);
  assert.equal(parseQuantity("3丁", ""), 3);
  assert.equal(parseQuantity("一丁", ""), 1);
});

test("商品の段の判定: 1品・2品以上・カテゴリ・候補・なし", () => {
  const it = createInterpreter(menu);
  const decide = (w: string, s = "") => decideItem(it.interpret({ written: w, spoken: s }), w, s, menu);
  assert.deepEqual(decide("皮ポン"), { kind: "item", itemId: "a10", qty: 1 });
  assert.deepEqual(decide("ハイボール2杯"), { kind: "item", itemId: "d04", qty: 2 });
  assert.equal(decide("ハイボールと枝豆").kind, "multi");
  assert.deepEqual(decide("やきとり"), { kind: "category", category: "焼き鳥" });
  assert.equal(decide("こんにちは").kind, "none");
});

test("数の段の「やめる」: やめる・取り消し・キャンセル・いらない は取りやめ、数の言い方は取りやめではない", async () => {
  const { isCancelWord } = await import("../src/steps.ts");
  for (const [w, s] of [["やめる", ""], ["やめます", "やめます"], ["取り消し", ""], ["", "きゃんせる"], ["キャンセルで", ""], ["やっぱりいらない", ""], ["なしで", "なしで"]]) {
    assert.equal(isCancelWord(w!, s!), true, `${w}/${s}`);
  }
  for (const [w, s] of [["2つ", "ふたつ"], ["3杯", "さんばい"], ["", "にちょう"], ["", ""]]) {
    assert.equal(isCancelWord(w!, s!), false, `${w}/${s}`);
  }
});

test("「オーダー」で注文を通す: オーダー・オーダー入ります・オーダー通して は通す、商品名や数は通さない", async () => {
  const { isOrderWord } = await import("../src/steps.ts");
  for (const [w, s] of [["オーダー", "おーだー"], ["オーダー入ります", ""], ["", "おーだーはいります"], ["オーダー通して", ""], ["オーダーお願いします", ""], ["オーダーで", ""], ["オーダー！", ""]]) {
    assert.equal(isOrderWord(w!, s!), true, `${w}/${s}`);
  }
  for (const [w, s] of [["生ビール", "なまびーる"], ["オーダーメイド", ""], ["2つ", "ふたつ"], ["", ""], ["オーダーを取り消し", ""]]) {
    assert.equal(isOrderWord(w!, s!), false, `${w}/${s}`);
  }
});
