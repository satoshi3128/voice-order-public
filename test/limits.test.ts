import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PER_ADD, heavyLines, isHeavyOrder } from "../src/limits.ts";

test("多すぎる注文の決まり: 1回5つまで、1つの商品が人数より多ければ多め（合計の品数では見ない）", () => {
  assert.equal(MAX_PER_ADD, 5);
  // 3名で枝豆6つは多め。ほかの商品は人数以下なので出さない
  assert.deepEqual(heavyLines([{ itemId: "e", qty: 6 }, { itemId: "b", qty: 3 }], 3), [{ itemId: "e", qty: 6 }]);
  // 3名で3品ずつ5種類（合計15品）は多めではない
  assert.equal(isHeavyOrder(["a", "b", "c", "d", "e"].map((itemId) => ({ itemId, qty: 3 })), 3), false);
  // 人数と同じ数は多めではない
  assert.equal(isHeavyOrder([{ itemId: "e", qty: 2 }], 2), false);
  // 同じ商品が2行に分かれていても足して見る（2つ＋2つ＝4つ > 3名）
  assert.deepEqual(heavyLines([{ itemId: "e", qty: 2 }, { itemId: "e", qty: 2 }], 3), [{ itemId: "e", qty: 4 }]);
  // 人数が分からなければ判定しない
  assert.equal(isHeavyOrder([{ itemId: "e", qty: 6 }], undefined), false);
});
