import { test } from "node:test";
import assert from "node:assert/strict";
import { PER_5H, PER_DEVICE_PER_HOUR, SECONDS_PER_ISSUE, emptyQuota, jstMonth, monthLimit, monthlyHours, quotaStatus, takeQuota, type QuotaState } from "../worker/quota.ts";

const H = 3_600_000;
const DEC = Date.UTC(2026, 11, 12, 3); // 2026-12-12 12:00 JST

test("デモの上限: 月は日本時間で区切り、書いていない月は 0 時間", () => {
  assert.equal(jstMonth(Date.UTC(2026, 11, 31, 14, 59)), "2026-12"); // 12/31 23:59 JST
  assert.equal(jstMonth(Date.UTC(2026, 11, 31, 15, 0)), "2027-01"); // 1/1 0:00 JST
  const raw = JSON.stringify({ "2026-12": 5 });
  assert.equal(monthlyHours(raw, "2026-12"), 5);
  assert.equal(monthlyHours(raw, "2027-01"), 0);
  assert.equal(monthlyHours("not json", "2026-12"), 0);
  assert.equal(monthlyHours(JSON.stringify({ "2026-12": -1 }), "2026-12"), 0);
  // 5時間 ÷ 12秒 = 1500回。検算：1500 × 12 = 18000秒 = 5時間
  assert.equal(SECONDS_PER_ISSUE, 12);
  assert.equal(monthLimit(5), 1500);
  assert.equal(monthLimit(5) * SECONDS_PER_ISSUE, 5 * 3600);
  assert.equal(monthLimit(0), 0);
});

test("デモの上限: 1台1時間20回、全体5時間100回、月の回数。上限なら数えない", () => {
  const raw = JSON.stringify({ "2026-12": 5 });
  let s: QuotaState = emptyQuota();
  for (let i = 0; i < PER_DEVICE_PER_HOUR; i++) {
    const r = takeQuota(s, DEC + i, raw, "a");
    assert.equal(r.denied, undefined);
    s = r.state;
  }
  const r = takeQuota(s, DEC + 100, raw, "a");
  assert.equal(r.denied, "device");
  assert.equal(r.state.monthCount, 20); // 断った分は数えない
  // 1時間たてば同じ端末も使える
  assert.equal(takeQuota(s, DEC + H, raw, "a").denied, undefined);
  // 全体の5時間の上限（端末を変えて100回）
  let w: QuotaState = emptyQuota();
  for (let i = 0; i < PER_5H; i++) w = takeQuota(w, DEC + i, raw, `d${i}`).state;
  assert.equal(takeQuota(w, DEC + 200, raw, "new").denied, "window");
  assert.equal(takeQuota(w, DEC + 5 * H, raw, "new").denied, undefined);
  // 月の上限
  const full: QuotaState = { month: "2026-12", monthCount: 1500, recent: [], devices: {} };
  assert.equal(takeQuota(full, DEC, raw, "x").denied, "month");
  assert.equal(quotaStatus(full, DEC, raw).monthLeft, 0);
  // 月が変われば数え直す（ただし1月は枠なし）
  assert.equal(takeQuota(full, Date.UTC(2027, 0, 1), raw, "x").denied, "month");
  assert.equal(takeQuota(full, Date.UTC(2027, 0, 1), JSON.stringify({ "2027-01": 1 }), "x").denied, undefined);
  // 古い端末の記録は1時間で消える（IP のハッシュを溜め込まない）
  assert.deepEqual(Object.keys(quotaStatus(s, DEC + H + 100, raw).state.devices), []);
});
