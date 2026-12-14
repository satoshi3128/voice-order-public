import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleStore, emptyState, seatForKey, MAX_CODE_FAILS, type StoreState, type Ticket } from "../worker/store.ts";

const T0 = Date.parse("2026-12-11T18:00:00+09:00");
const KEYS = JSON.parse(readFileSync(new URL("../data/seat-keys.json", import.meta.url), "utf-8")) as Record<string, string>;

/** 状態を持ち回して呼ぶ（Durable Object の代わり） */
function harness(kitchenToken?: string) {
  let state: StoreState = emptyState();
  let now = T0;
  const s = {
    tick(ms: number) {
      now += ms;
    },
    async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const req = new Request(`https://x${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const r = await handleStore(req, state, { now, kitchenToken });
      state = r.state;
      return { status: r.response.status, json: (await r.response.json()) as any };
    },
    /** 席札の QR を読んで人数を選び、席の利用を始める */
    async sit(seat: string, guests = 2): Promise<{ sid: string; code: string }> {
      const r = await s.call("POST", "/api/session", { key: KEYS[seat], guests });
      assert.equal(r.status, 201, `sit ${seat}`);
      return r.json;
    },
    order: (sid: string, lines: { itemId: string; qty: number }[]) => s.call("POST", "/api/orders", { sid, lines }),
    get state() {
      return state;
    },
  };
  return s;
}

test("席札の鍵: すべての席に推測できない鍵があり、鍵から席が分かる（でたらめな鍵は席にならない）", () => {
  const seats = (JSON.parse(readFileSync(new URL("../data/store.json", import.meta.url), "utf-8")) as { seats: { id: string }[] }).seats;
  assert.deepEqual(Object.keys(KEYS).sort(), seats.map((x) => x.id).sort());
  assert.equal(new Set(Object.values(KEYS)).size, seats.length);
  for (const [seat, key] of Object.entries(KEYS)) {
    assert.ok(key.length >= 12 && !key.includes(seat), seat);
    assert.equal(seatForKey(key), seat);
  }
  for (const bad of ["C3", "", "x".repeat(12), undefined, 3]) assert.equal(seatForKey(bad), null, String(bad));
});

test("席の利用: 最初のスマホが人数を選んで始め、続きは sid で。2台目は4桁の番号で参加する", async () => {
  const s = harness();
  // 空いている席：人数を聞く
  let r = await s.call("POST", "/api/session", { key: KEYS.C3 });
  assert.deepEqual(r.json, { state: "free", seat: "C3" });
  const a = await s.sit("C3", 2);
  assert.match(a.code, /^\d{4}$/);
  // 同じスマホが開き直す
  r = await s.call("POST", "/api/session", { key: KEYS.C3, sid: a.sid });
  assert.equal(r.status, 200);
  assert.equal(r.json.guests, 2);
  // 人数を変える
  r = await s.call("POST", "/api/session", { key: KEYS.C3, sid: a.sid, guests: 3 });
  assert.equal(r.json.guests, 3);
  // 他のスマホ（番号なし・人数を選んでも）は入れない
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3 })).status, 409);
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3, guests: 2 })).status, 409);
  // 番号が違えば 403、合えば参加（同じ sid）
  const wrong = a.code === "0000" ? "0001" : "0000";
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3, code: wrong })).status, 403);
  r = await s.call("POST", "/api/session", { key: KEYS.C3, code: a.code });
  assert.equal(r.status, 200);
  assert.equal(r.json.sid, a.sid);
  // でたらめな鍵
  assert.equal((await s.call("POST", "/api/session", { key: "C3" })).status, 404);
});

test("席の利用: 番号を10回間違えたら参加できない（店が開け直すまで）。最初のスマホは使い続けられる", async () => {
  const s = harness();
  const a = await s.sit("T1");
  const wrong = a.code === "0000" ? "0001" : "0000";
  for (let i = 1; i < MAX_CODE_FAILS; i++) assert.equal((await s.call("POST", "/api/session", { key: KEYS.T1, code: wrong })).status, 403);
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.T1, code: wrong })).status, 429);
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.T1, code: a.code })).status, 429);
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.T1, sid: a.sid })).status, 200);
  assert.equal((await s.call("GET", "/api/kitchen")).json.seats[0].locked, true);
  // 開け直すと、次の人が始められる。前の sid では注文できない
  assert.equal((await s.call("POST", "/api/seats/T1/reset")).status, 200);
  assert.equal((await s.order(a.sid, [{ itemId: "a10", qty: 1 }])).status, 403);
  await s.sit("T1", 4);
});

test("注文: 席の利用が要る。席と人数はサーバーが知っている分を使い、同じ商品はまとめる", async () => {
  const s = harness();
  const { sid } = await s.sit("C3", 2);
  const r = await s.order(sid, [{ itemId: "a10", qty: 2 }, { itemId: "d04", qty: 3 }, { itemId: "a10", qty: 1 }]);
  assert.equal(r.status, 201);
  const t = r.json.ticket as Ticket;
  assert.equal(t.seat, "C3");
  assert.equal(t.guests, 2);
  assert.equal(t.session, sid);
  assert.equal(t.kind, "order");
  assert.equal(t.status, "open");
  assert.deepEqual(t.lines, [{ itemId: "a10", qty: 3 }, { itemId: "d04", qty: 3 }]);
  assert.equal(t.createdAt, T0);
  // 席番号だけ・でたらめな sid では注文できない
  assert.equal((await s.call("POST", "/api/orders", { seat: "C3", lines: [{ itemId: "a10", qty: 1 }] })).status, 403);
  assert.equal((await s.order("nope", [{ itemId: "a10", qty: 1 }])).status, 403);
  assert.equal(s.state.tickets.length, 1);
});

test("注文: 知らない商品・数の範囲外・空・多すぎは 400、状態は変えない", async () => {
  const s = harness();
  const { sid } = await s.sit("C1");
  const bad = [
    { sid, lines: [{ itemId: "zzz", qty: 1 }] },
    { sid, lines: [{ itemId: "a10", qty: 0 }] },
    { sid, lines: [{ itemId: "a10", qty: 100 }] },
    { sid, lines: [{ itemId: "a10", qty: 1.5 }] },
    { sid, lines: [] },
    { sid, lines: Array.from({ length: 31 }, () => ({ itemId: "a10", qty: 1 })) },
    { sid },
  ];
  for (const b of bad) assert.equal((await s.call("POST", "/api/orders", b)).status, 400, JSON.stringify(b));
  assert.equal((await s.call("POST", "/api/orders", "not json object")).status, 403);
  assert.equal(s.state.tickets.length, 0);
});

test("呼び出し: 店員を呼ぶ・お会計を受け付ける", async () => {
  const s = harness();
  const { sid } = await s.sit("T2");
  assert.equal((await s.call("POST", "/api/calls", { sid, kind: "call" })).status, 201);
  assert.equal((await s.call("POST", "/api/calls", { sid, kind: "check" })).status, 201);
  assert.equal((await s.call("POST", "/api/calls", { sid, kind: "beer" })).status, 400);
  assert.equal((await s.call("POST", "/api/calls", { seat: "T2", kind: "call" })).status, 403);
  assert.deepEqual(s.state.tickets.map((t) => t.kind), ["call", "check"]);
});

test("呼び出しの用件: 店員を呼ぶときだけ、60文字までの文字を伝票に付ける（制御文字は除く。お会計には付けない）", async () => {
  const s = harness();
  const { sid } = await s.sit("Z1");
  const note = async (n: unknown, kind = "call") => ((await s.call("POST", "/api/calls", { sid, kind, note: n })).json.ticket as Ticket).note;
  assert.equal(await note("  お水を3つお願いします  "), "お水を3つお願いします");
  assert.equal(await note("あ".repeat(80)), "あ".repeat(60));
  assert.equal(await note("🍺".repeat(61)), "🍺".repeat(60)); // 文字数で数える（UTF-16 の長さではない）
  assert.equal(await note("取り皿\n\u0007ください"), "取り皿ください");
  assert.equal(await note("   "), undefined);
  assert.equal(await note(123), undefined);
  assert.equal(await note("お水", "check"), undefined);
});

test("厨房: 未提供の伝票を古い順に返し、提供済みにすると一覧から外れる（直近の提供済みは別に返す）", async () => {
  const s = harness();
  const c1 = await s.sit("C1");
  const z1 = await s.sit("Z1", 4);
  const a = (await s.order(c1.sid, [{ itemId: "y01", qty: 2 }])).json.ticket as Ticket;
  s.tick(60_000);
  const b = (await s.order(z1.sid, [{ itemId: "d01", qty: 4 }])).json.ticket as Ticket;
  let k = await s.call("GET", "/api/kitchen");
  assert.deepEqual(k.json.open.map((t: Ticket) => t.id), [a.id, b.id]);
  assert.deepEqual(k.json.seats.map((x: { seat: string; guests: number }) => `${x.seat}:${x.guests}`), ["C1:2", "Z1:4"]);
  assert.equal((await s.call("POST", `/api/tickets/${a.id}/done`)).status, 200);
  k = await s.call("GET", "/api/kitchen");
  assert.deepEqual(k.json.open.map((t: Ticket) => t.id), [b.id]);
  assert.deepEqual(k.json.done.map((t: Ticket) => t.id), [a.id]);
  assert.equal(k.json.done[0].doneAt, T0 + 60_000);
  // 取り消し（提供済みを戻す）
  assert.equal((await s.call("POST", `/api/tickets/${a.id}/reopen`)).status, 200);
  assert.equal((await s.call("GET", "/api/kitchen")).json.open.length, 2);
  assert.equal((await s.call("POST", "/api/tickets/nope/done")).status, 404);
});

test("お客さん: 自分の席の利用の伝票だけを、状態つきで見られる", async () => {
  const s = harness();
  const c1 = await s.sit("C1");
  const c2 = await s.sit("C2");
  await s.order(c1.sid, [{ itemId: "y01", qty: 2 }]);
  await s.order(c2.sid, [{ itemId: "y02", qty: 1 }]);
  const r = await s.call("GET", `/api/session/${c1.sid}/tickets`);
  assert.equal(r.status, 200);
  assert.equal(r.json.closed, false);
  assert.deepEqual(r.json.tickets.map((t: Ticket) => t.seat), ["C1"]);
  assert.equal((await s.call("GET", "/api/session/nope/tickets")).status, 404);
});

test("会計済み: 席の利用が終わり、履歴は見えなくなる。次の人は新しく始める。戻すと元に戻る", async () => {
  const s = harness();
  const a = await s.sit("C3");
  await s.order(a.sid, [{ itemId: "a10", qty: 2 }]);
  const check = (await s.call("POST", "/api/calls", { sid: a.sid, kind: "check" })).json.ticket as Ticket;
  s.tick(60_000);
  await s.call("POST", `/api/tickets/${check.id}/done`);
  assert.deepEqual((await s.call("GET", `/api/session/${a.sid}/tickets`)).json, { closed: true, tickets: [] });
  assert.equal((await s.order(a.sid, [{ itemId: "a10", qty: 1 }])).status, 403);
  // 前のスマホが開き直すと「空いている席」
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3, sid: a.sid })).json.state, "free");
  // 間違えて会計済みにしたら「戻す」で元どおり
  await s.call("POST", `/api/tickets/${check.id}/reopen`);
  assert.equal((await s.call("GET", `/api/session/${a.sid}/tickets`)).json.tickets.length, 2);
  // もう一度会計済み → 次の人が始めた後は、戻しても前の人の利用は開かない
  await s.call("POST", `/api/tickets/${check.id}/done`);
  const b = await s.sit("C3", 3);
  await s.call("POST", `/api/tickets/${check.id}/reopen`);
  assert.equal((await s.call("GET", `/api/session/${a.sid}/tickets`)).json.closed, true);
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3, sid: b.sid })).json.guests, 3);
});

test("古い伝票（12時間超）は消え、件数にも上限がある", async () => {
  const s = harness();
  const { sid } = await s.sit("C1");
  await s.order(sid, [{ itemId: "y01", qty: 1 }]);
  s.tick(13 * 3600_000);
  await s.order(sid, [{ itemId: "y01", qty: 1 }]);
  assert.equal(s.state.tickets.length, 1);
  for (let i = 0; i < 520; i++) await s.call("POST", "/api/calls", { sid, kind: "call" });
  assert.equal(s.state.tickets.length, 500);
});

test("厨房の合言葉を設定したら、厨房の操作と席札の鍵は合言葉が要る（注文は要らない）", async () => {
  const s = harness("kitchen-secret-123");
  const { sid } = await s.sit("C1");
  assert.equal((await s.order(sid, [{ itemId: "y01", qty: 1 }])).status, 201);
  assert.equal((await s.call("GET", "/api/kitchen")).status, 401);
  assert.equal((await s.call("GET", "/api/kitchen", undefined, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await s.call("GET", "/api/kitchen", undefined, { authorization: "Bearer kitchen-secret-123" })).status, 200);
  assert.equal((await s.call("POST", `/api/tickets/${s.state.tickets[0]!.id}/done`)).status, 401);
  assert.equal((await s.call("POST", "/api/seats/C1/reset")).status, 401);
  assert.equal((await s.call("GET", "/api/seat-links")).status, 401);
  const links = await s.call("GET", "/api/seat-links", undefined, { authorization: "Bearer kitchen-secret-123" });
  assert.equal(links.json.keys.C1, KEYS.C1);
});

test("注文の人数: 伝票に残し、1つの商品が人数より多ければ「多め」に印を付ける。人数はでたらめな値だけ断る", async () => {
  const s = harness();
  const { sid } = await s.sit("T1", 2);
  // 2名で2つずつ3種類（合計6品）は多めではない。1つの商品が3つなら多め
  let r = await s.order(sid, [{ itemId: "d01", qty: 2 }, { itemId: "a01", qty: 2 }, { itemId: "a02", qty: 2 }]);
  assert.equal(r.json.ticket.guests, 2);
  assert.equal(r.json.ticket.heavy, false);
  r = await s.order(sid, [{ itemId: "d01", qty: 3 }, { itemId: "a01", qty: 1 }]);
  assert.equal(r.json.ticket.heavy, true);
  // 店としての上限は設けない（椅子・座布団を足す）。1〜99
  for (const guests of [0, 100, 1.5, "2"]) assert.equal((await s.call("POST", "/api/session", { key: KEYS.T2, guests })).status, 400, String(guests));
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.T2, guests: 12 })).status, 201);
});

test("以前の保存形式（席の利用なし）も読める", async () => {
  const r = await handleStore(new Request("https://x/api/kitchen"), { seq: 3, tickets: [] }, { now: T0 });
  assert.equal(r.response.status, 200);
  assert.deepEqual(((await r.response.json()) as { seats: unknown[] }).seats, []);
});

test("人数の変更: 古い sid（会計済み・開け直しの後）で人数を送っても、新しい利用は始まらない", async () => {
  const s = harness();
  const a = await s.sit("C3", 2);
  assert.equal((await s.call("POST", "/api/seats/C3/reset")).status, 200);
  const r = await s.call("POST", "/api/session", { key: KEYS.C3, sid: a.sid, guests: 3 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { state: "free", seat: "C3" });
  assert.deepEqual((await s.call("GET", "/api/kitchen")).json.seats, []);
  // sid なしで人数だけ送れば、これまでどおり新しく始まる
  assert.equal((await s.call("POST", "/api/session", { key: KEYS.C3, guests: 2 })).status, 201);
});

test("人数の変更: 番号で参加した端末が変えても同じ利用の人数が変わり、伝票の取り直しで分かる。多めの判定も新しい人数", async () => {
  const s = harness();
  const a = await s.sit("C3", 2);
  const j = await s.call("POST", "/api/session", { key: KEYS.C3, code: a.code });
  assert.equal(j.json.sid, a.sid);
  const c = await s.call("POST", "/api/session", { key: KEYS.C3, sid: j.json.sid, guests: 5 });
  assert.equal(c.status, 200);
  assert.equal(c.json.guests, 5);
  const t = await s.call("GET", `/api/session/${a.sid}/tickets`);
  assert.equal(t.json.closed, false);
  assert.equal(t.json.guests, 5);
  // 5名で5つは多めではない、6つは多め
  assert.equal((await s.order(a.sid, [{ itemId: "y01", qty: 5 }])).json.ticket.heavy, false);
  assert.equal((await s.order(a.sid, [{ itemId: "y01", qty: 6 }])).json.ticket.heavy, true);
  assert.equal((await s.call("GET", "/api/kitchen")).json.seats[0].guests, 5);
  // 閉じているときは今のまま
  await s.call("POST", "/api/seats/C3/reset");
  assert.deepEqual((await s.call("GET", `/api/session/${a.sid}/tickets`)).json, { closed: true, tickets: [] });
});
