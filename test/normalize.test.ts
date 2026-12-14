import { test } from "node:test";
import assert from "node:assert/strict";
import { kanjiNumeralsToDigits, levenshtein, normalize, similarity } from "../src/normalize.ts";

test("長音は直前の仮名の母音に展開される", () => {
  assert.equal(normalize("ビール"), "びいる");
  assert.equal(normalize("ハイボール"), "はいぼおる");
  assert.equal(normalize("ラーメン"), "らあめん");
  assert.equal(normalize("コーラ"), "こおら");
});

test("漢数字は算用数字へ（メニュー側・発話側で同じ変換）", () => {
  assert.equal(kanjiNumeralsToDigits("十四代"), "14代");
  assert.equal(kanjiNumeralsToDigits("二十五"), "25");
  assert.equal(kanjiNumeralsToDigits("百二十"), "120");
  assert.equal(kanjiNumeralsToDigits("三"), "3");
  assert.equal(kanjiNumeralsToDigits("二〇"), "20");
  assert.equal(normalize("十四代"), normalize("14代"));
});

test("全角・半角・空白・記号・片仮名の揺れを吸収する", () => {
  assert.equal(normalize("２杯"), "2杯");
  assert.equal(normalize("久保田 千寿"), "久保田千寿");
  assert.equal(normalize("ｶﾗｱｹﾞ"), "からあげ");
  assert.equal(normalize("だし巻き卵、"), "だし巻き卵");
});

test("レーベンシュタイン距離（教科書の例 kitten→sitting は 3）", () => {
  assert.equal(levenshtein("kitten", "sitting"), 3);
  assert.equal(levenshtein("", "abc"), 3);
  assert.equal(levenshtein("あいう", "あいう"), 0);
});

test("類似度は 1 - 距離/長い方の長さ", () => {
  // 距離1・長さ7 → 1 - 1/7
  assert.ok(Math.abs(similarity("ふらいどぽてと", "ふらいどぽてど") - (1 - 1 / 7)) < 1e-12);
  assert.equal(similarity("", ""), 1);
});
