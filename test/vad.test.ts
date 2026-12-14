import { test } from "node:test";
import assert from "node:assert/strict";
import { SilenceDetector } from "../web/vad.ts";

/** [音量, 続く ms] の列を 50ms 刻みで与え、最初に continue 以外を返した時刻と結果 */
function run(seq: Array<[number, number]>, opts = {}): [string, number] {
  const d = new SilenceDetector(opts);
  let t = 0;
  for (const [lv, ms] of seq) {
    for (let i = 0; i < ms; i += 50, t += 50) {
      const r = d.feed(lv, t);
      if (r !== "continue") return [r, t];
    }
  }
  return ["continue", t];
}

test("話して黙ったら、黙ってから 900ms で止まる", () => {
  assert.deepEqual(run([[0.1, 500], [0.7, 1000], [0.1, 2000]]), ["stop", 1500 + 900]);
});

test("言葉の間の短い間（500ms）では止まらない", () => {
  const [r, t] = run([[0.7, 600], [0.1, 500], [0.7, 600], [0.1, 2000]]);
  assert.equal(r, "stop");
  assert.equal(t, 1700 + 900);
});

test("短い物音（100ms）は話し始めとみなさない", () => {
  assert.deepEqual(run([[0.1, 300], [0.9, 100], [0.1, 7000]]), ["no-speech", 6000]);
});

test("話し始めないまま 6 秒で諦める、話し続けても 12 秒で止める", () => {
  assert.deepEqual(run([[0.1, 7000]]), ["no-speech", 6000]);
  assert.deepEqual(run([[0.8, 13000]]), ["max", 12000]);
});
