import { test } from "node:test";
import assert from "node:assert/strict";
import { MSG, decideConnect, decideJoin, decideStart, decideChange, toCodeDigits, type Reply } from "../web/entry.ts";

const r = (status: number, state?: string): Reply => ({ status, ...(state ? { state } : {}) });
const noseat = (text: string, retry: boolean) => ({ go: "noseat", text, retry });

test("入口: 席に入るときの判定（鍵なし・通信失敗・でたらめな鍵・続き・空き・使用中・QR なし・不調）", () => {
  // 鍵がない
  assert.deepEqual(decideConnect(null, false), noseat(MSG.noQr, false));
  assert.deepEqual(decideConnect(null, true), noseat(MSG.noQr, false));
  // 通信できなかった
  assert.deepEqual(decideConnect("network", true), noseat(MSG.offline, true));
  assert.deepEqual(decideConnect("network", false), noseat(MSG.offline, true));
  // でたらめな鍵
  assert.deepEqual(decideConnect(r(404), true), noseat(MSG.badKey, false));
  assert.deepEqual(decideConnect(r(404), false), noseat(MSG.badKey, false));
  // 続き：QR の有無によらず注文画面
  assert.deepEqual(decideConnect(r(200, "member"), true), { go: "order" });
  assert.deepEqual(decideConnect(r(200, "member"), false), { go: "order" });
  // 空き・使用中は QR から開いたときだけ
  assert.deepEqual(decideConnect(r(200, "free"), true), { go: "guests" });
  assert.deepEqual(decideConnect(r(409, "locked"), true), { go: "join" });
  assert.deepEqual(decideConnect(r(200, "free"), false), noseat(MSG.noQr, false));
  assert.deepEqual(decideConnect(r(409, "locked"), false), noseat(MSG.noQr, false));
  // それ以外は不調（もう一度つなぐ あり）
  for (const x of [r(400), r(500), r(503), r(429), r(200), r(200, "locked"), r(409, "free"), r(201, "member")]) {
    for (const fromQr of [true, false]) assert.deepEqual(decideConnect(x, fromQr), noseat(MSG.unavailable, true), JSON.stringify(x));
  }
});

test("入口: 番号で参加するときの判定（参加・空いた・ちがう・止められた・つながらない・鍵が無効・そのほか）", () => {
  assert.deepEqual(decideJoin(r(200, "member")), { go: "order" });
  assert.deepEqual(decideJoin(r(200, "free")), { go: "guests" });
  assert.deepEqual(decideJoin(r(403)), { stay: MSG.codeWrong });
  assert.deepEqual(decideJoin(r(429)), { stay: MSG.codeLocked });
  assert.deepEqual(decideJoin("network"), { stay: MSG.pressAgainOffline });
  assert.deepEqual(decideJoin(r(404)), noseat(MSG.badKey, false));
  for (const x of [r(400), r(500), r(409, "locked"), r(200), r(201, "member")]) assert.deepEqual(decideJoin(x), { stay: MSG.retry }, JSON.stringify(x));
});

test("入口: 人数を選んで始めるときの判定（始まった・先を越された・つながらない・鍵が無効・そのほか）", () => {
  assert.deepEqual(decideStart(r(201, "member")), { go: "order" });
  assert.deepEqual(decideStart(r(200, "member")), { go: "order" });
  assert.deepEqual(decideStart(r(409, "locked")), { go: "join" });
  assert.deepEqual(decideStart("network"), { stay: MSG.pressAgainOffline });
  assert.deepEqual(decideStart(r(404)), noseat(MSG.badKey, false));
  for (const x of [r(400), r(500), r(200, "free"), r(200), r(403)]) assert.deepEqual(decideStart(x), { stay: MSG.retry }, JSON.stringify(x));
});

test("お席: 途中の人数変更の判定（変わった・利用が終わっていた・つながらない・そのほか）", () => {
  assert.equal(decideChange(r(200, "member")), "ok");
  assert.equal(decideChange(r(200, "free")), "ended");
  assert.equal(decideChange(r(409, "locked")), "ended");
  assert.deepEqual(decideChange("network"), { stay: MSG.pressAgainOffline });
  // 201（新しい利用が始まってしまった）は、変更として扱わない
  assert.deepEqual(decideChange(r(201, "member")), { stay: MSG.retry });
  for (const x of [r(400), r(404), r(500), r(200)]) assert.deepEqual(decideChange(x), { stay: MSG.retry }, JSON.stringify(x));
});

test("入口: 番号の全角数字を半角にし、数字以外を除く", () => {
  assert.equal(toCodeDigits("０４２１"), "0421");
  assert.equal(toCodeDigits("04 21"), "0421");
  assert.equal(toCodeDigits("12"), "12");
  assert.equal(toCodeDigits("０4２1"), "0421");
  assert.equal(toCodeDigits("abcd"), "");
});
