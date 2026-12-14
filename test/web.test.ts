import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { MenuItem, ParseResult } from "../src/types.ts";
import { activeCart, addToCart, cartTotal, chooseCandidate, removePendingLine, setCartQty, setPendingQty, toPending, unresolvedCount, yen } from "../web/order.ts";
import { StoreDO, appMode, handleApi, safeEqual, type Env } from "../worker/index.ts";
import { jstMonth } from "../worker/quota.ts";

const item = (id: string, price: number) => ({ id, name: id, reading: id, aliases: [], category: "", price, photo: "" }) as MenuItem;
const byId = new Map([item("a", 500), item("b", 300), item("c", 120)].map((m) => [m.id, m]));
const parsed: ParseResult = {
  lines: [
    { status: "accept", itemId: "a", candidates: [{ itemId: "a", score: 1 }], qty: 2, qtySaid: true, matched: "a", via: "exact" },
    { status: "ambiguous", candidates: [{ itemId: "b", score: 0.7 }, { itemId: "c", score: 0.65 }], qty: 1, qtySaid: false, matched: "x", via: "fuzzy" },
  ],
  cancel: false,
  rejectedSpans: [],
  source: "written",
};

test("確認画面: 曖昧行は候補を選ぶまで未解決、選べば確定", () => {
  let p = toPending("聞き取り", parsed);
  assert.equal(unresolvedCount(p), 1);
  p = chooseCandidate(p, 1, "zzz"); // 候補にない商品は選べない
  assert.equal(unresolvedCount(p), 1);
  p = chooseCandidate(p, 1, "c");
  assert.equal(unresolvedCount(p), 0);
  assert.deepEqual(p.lines.map((l) => [l.itemId, l.qty]), [["a", 2], ["c", 1]]);
});

test("確認画面: 数量0で行を消す、上限99、取り消し", () => {
  let p = toPending("", parsed);
  p = setPendingQty(p, 0, 150);
  assert.equal(p.lines[0]!.qty, 99);
  p = setPendingQty(p, 0, 0);
  assert.deepEqual(p.lines.map((l) => l.key), [1]);
  p = removePendingLine(p, 1);
  assert.equal(p.lines.length, 0);
});

test("確認画面: 数が言われなかった行は qtySaid=false。数を選べば true", () => {
  let p = toPending("", parsed);
  assert.deepEqual(p.lines.map((l) => l.qtySaid), [true, false]);
  p = setPendingQty(p, 1, 3);
  assert.deepEqual(p.lines.map((l) => [l.qty, l.qtySaid]), [[2, true], [3, true]]);
});

test("カート: 同じ商品は数量を足し、未確定行は入れない。合計を検算", () => {
  let cart = addToCart([], [{ itemId: "a", qty: 2 }, { itemId: undefined, qty: 1 }, { itemId: "b", qty: 1 }]);
  cart = addToCart(cart, [{ itemId: "a", qty: 1 }]);
  assert.deepEqual(cart, [{ itemId: "a", qty: 3 }, { itemId: "b", qty: 1 }]);
  assert.equal(cartTotal(cart, byId), 500 * 3 + 300 * 1); // 1800
  assert.equal(cartTotal(cart, byId), 1800);
  // 0 にしても行は残り（カートの画面で ＋ で戻せる）、注文・合計・件数には入らない
  cart = setCartQty(cart, "b", 0);
  assert.deepEqual(cart, [{ itemId: "a", qty: 3 }, { itemId: "b", qty: 0 }]);
  assert.deepEqual(activeCart(cart), [{ itemId: "a", qty: 3 }]);
  assert.equal(cartTotal(cart, byId), 1500);
  cart = setCartQty(cart, "b", 2);
  assert.deepEqual(activeCart(cart), [{ itemId: "a", qty: 3 }, { itemId: "b", qty: 2 }]);
  // 0 の行に同じ商品を足すと、その行が増える
  cart = addToCart(setCartQty(cart, "b", 0), [{ itemId: "b", qty: 1 }]);
  assert.deepEqual(cart, [{ itemId: "a", qty: 3 }, { itemId: "b", qty: 1 }]);
  assert.equal(yen(12345), "¥12,345");
});

// ---- Worker
const env = (over: Partial<Env> = {}): Env => ({ ASSETS: { fetch: async () => new Response("asset") }, AMIVOICE_SID: "sid1", AMIVOICE_SPW: "spw1", ...over });
/** 本物の StoreDO を、メモリ上の保存先で動かす */
function realStore(over: Partial<Env> = {}): Env["STORE"] {
  const data = new Map<string, unknown>();
  const storage = { get: async <T>(k: string) => data.get(k) as T | undefined, put: async <T>(k: string, v: T) => void data.set(k, v) };
  const doObj = new StoreDO({ storage }, env(over));
  return { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => doObj.fetch(r) }) };
}
const keyReq = (body: unknown = {}, ip = "203.0.113.1") =>
  new Request("https://x/api/key", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
const okFetch = (counter: { n: number }) =>
  (async () => {
    counter.n++;
    return new Response("ISSUED" + counter.n);
  }) as unknown as typeof fetch;

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

test("Worker: モードは APP_MODE で決まり、書いていない・知らない値は demo", () => {
  assert.equal(appMode(env()), "demo");
  assert.equal(appMode(env({ APP_MODE: "Store" })), "demo");
  assert.equal(appMode(env({ APP_MODE: "store" })), "store");
  assert.equal(appMode(env({ APP_MODE: "local" })), "local");
});

test("Worker: health は秘密を返さず、モードと発行可否だけ返す", async () => {
  const r = await handleApi(new Request("https://x/api/health"), env({ APP_MODE: "store" }));
  const body = await r.text();
  assert.deepEqual(JSON.parse(body), { mode: "store", keyIssuing: true, ordering: false, kitchenLocked: false });
  assert.ok(!body.includes("sid1") && !body.includes("spw1"));
  const r2 = await handleApi(new Request("https://x/api/health"), env({ APP_MODE: "store", AMIVOICE_SID: undefined }));
  assert.equal(((await r2.json()) as { keyIssuing: boolean }).keyIssuing, false);
  // demo は今月の残りも返す
  const e = env({ DEMO_MONTHLY_HOURS: JSON.stringify({ [jstMonth(Date.now())]: 1 }) });
  const h = (await (await handleApi(new Request("https://x/api/health"), { ...e, STORE: realStore(e) })).json()) as { mode: string; keyIssuing: boolean; demoLeft: number };
  assert.deepEqual([h.mode, h.keyIssuing, h.demoLeft], ["demo", true, 300]); // 1時間 ÷ 12秒
  // 今月の枠がなければ発行しない（お客さん自身のキーだけ）
  const h0 = (await (await handleApi(new Request("https://x/api/health"), { ...env(), STORE: realStore() })).json()) as { keyIssuing: boolean; demoLeft: number };
  assert.deepEqual([h0.keyIssuing, h0.demoLeft], [false, 0]);
});

test("Worker: store は席に着いているお客さんにだけ渡す", async () => {
  const c = { n: 0 };
  const e = env({ APP_MODE: "store" });
  const STORE = realStore(e);
  const E = { ...e, STORE };
  assert.equal((await handleApi(keyReq(), E, okFetch(c))).status, 403);
  assert.equal((await handleApi(keyReq({ sid: "nope" }), E, okFetch(c))).status, 403);
  assert.equal(c.n, 0);
  const keys = JSON.parse(readFileSync(new URL("../data/seat-keys.json", import.meta.url), "utf-8")) as Record<string, string>;
  const sit = await handleApi(new Request("https://x/api/session", { method: "POST", body: JSON.stringify({ key: keys.T1, guests: 2 }) }), E);
  const { sid } = (await sit.json()) as { sid: string };
  const r = await handleApi(keyReq({ sid }), E, okFetch(c));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { key: "ISSUED1", expiresInMs: 60000 });
  // 外から内部の道筋は呼べない
  assert.equal((await handleApi(new Request("https://x/internal/session-ok", { method: "POST", body: "{}" }), E)).status, 404);
  assert.equal((await handleApi(new Request("https://x/api/key"), E)).status, 405);
});

test("Worker: demo は上限つきで渡す（1台1時間20回、5時間100回、月の時間）。キーは10秒", async () => {
  const c = { n: 0 };
  const e = env({ DEMO_MONTHLY_HOURS: JSON.stringify({ [jstMonth(Date.now())]: 5 }) });
  const E = { ...e, STORE: realStore(e) };
  for (let i = 0; i < 20; i++) assert.equal((await handleApi(keyReq({}, "198.51.100.7"), E, okFetch(c))).status, 200, String(i));
  const over = await handleApi(keyReq({}, "198.51.100.7"), E, okFetch(c));
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: "limit", reason: "device" });
  // 別の端末はまだ使える
  const r = await handleApi(keyReq({}, "198.51.100.8"), E, okFetch(c));
  assert.deepEqual(await r.json(), { key: "ISSUED21", expiresInMs: 10000 });
  assert.equal(c.n, 21);
  // 今月の枠がなければ 429（理由は month）
  const E0 = { ...env(), STORE: realStore() };
  assert.deepEqual(await (await handleApi(keyReq(), E0, okFetch(c))).json(), { error: "limit", reason: "month" });
  // サービスID/パスワードがなければ 503
  assert.equal((await handleApi(keyReq(), { ...E, AMIVOICE_SID: undefined }, okFetch(c))).status, 503);
});

test("Worker: local は条件なしで渡す。サービスID/パスワードがなければ APPKEY", async () => {
  const c = { n: 0 };
  assert.equal((await handleApi(keyReq(), env({ APP_MODE: "local" }), okFetch(c))).status, 200);
  assert.equal(c.n, 1);
  const r = await handleApi(keyReq(), env({ APP_MODE: "local", AMIVOICE_SID: undefined, AMIVOICE_APPKEY: "APPKEY-local" }), okFetch(c));
  assert.deepEqual(await r.json(), { key: "APPKEY-local", expiresInMs: 600000 });
  assert.equal(c.n, 1);
  // APPKEY をそのまま渡すのは local だけ
  assert.equal((await handleApi(keyReq(), env({ APP_MODE: "store", AMIVOICE_SID: undefined, AMIVOICE_APPKEY: "APPKEY-local" }), okFetch(c))).status, 503);
  assert.equal((await handleApi(keyReq(), env({ APP_MODE: "local", AMIVOICE_SID: undefined }), okFetch(c))).status, 503);
});

test("Worker: 発行機能つきの APIキー（AMIVOICE_ISSUER_KEY）があれば、sid/spw の代わりに Bearer で発行する", async () => {
  let seen: { auth: string; body: string } | undefined;
  const f = (async (_url: string, init: RequestInit) => {
    seen = { auth: new Headers(init.headers).get("authorization") ?? "", body: String(init.body) };
    return new Response("ISSUEDBYKEY");
  }) as unknown as typeof fetch;
  // sid/spw が無くても、発行用のキーだけで demo・local は発行できる
  const e = env({ APP_MODE: "local", AMIVOICE_SID: undefined, AMIVOICE_SPW: undefined, AMIVOICE_ISSUER_KEY: "ISSUER-1", KEY_TTL_MS: "30000" });
  const r = await handleApi(keyReq(), e, f);
  assert.deepEqual(await r.json(), { key: "ISSUEDBYKEY", expiresInMs: 30000 });
  assert.equal(seen!.auth, "Bearer ISSUER-1");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(seen!.body)), { epi: "30000" });
  // 両方あれば発行用のキーを使う（sid/spw は送らない）
  await handleApi(keyReq(), env({ APP_MODE: "local", AMIVOICE_ISSUER_KEY: "ISSUER-1" }), f);
  assert.equal(seen!.auth, "Bearer ISSUER-1");
  assert.ok(!seen!.body.includes("sid1"));
  // health も発行できると言う
  const h = await (await handleApi(new Request("https://x/api/health"), env({ APP_MODE: "local", AMIVOICE_SID: undefined, AMIVOICE_ISSUER_KEY: "ISSUER-1" }), f)).json();
  assert.equal((h as { keyIssuing: boolean }).keyIssuing, true);
});

test("Worker: 使い捨てキーは sid/spw を本文で送り URL に載せない。失敗の中身は返さない", async () => {
  let seen: { url: string; body: string; ct: string } | undefined;
  const f = (async (url: string, init: RequestInit) => {
    seen = { url: String(url), body: String(init.body), ct: new Headers(init.headers).get("content-type") ?? "" };
    return new Response("ISSUEDKEY123\n");
  }) as unknown as typeof fetch;
  const r = await handleApi(keyReq(), env({ APP_MODE: "local", KEY_TTL_MS: "30000" }), f);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), { key: "ISSUEDKEY123", expiresInMs: 30000 });
  assert.equal(seen!.url, "https://acp-api.amivoice.com/issue_service_authorization");
  assert.ok(!seen!.url.includes("sid1"));
  assert.equal(seen!.ct, "application/x-www-form-urlencoded");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(seen!.body)), { sid: "sid1", spw: "spw1", epi: "30000" });
  const bad = (async () => new Response("{\"error\":\"bad sid1\"}", { status: 200 })) as unknown as typeof fetch;
  const r2 = await handleApi(keyReq(), env({ APP_MODE: "local" }), bad);
  assert.equal(r2.status, 502);
  assert.ok(!(await r2.text()).includes("sid1"));
});

test("Worker: /api 以外は静的アセットへ", async () => {
  const worker = (await import("../worker/index.ts")).default;
  const r = await worker.fetch(new Request("https://x/index.html"), env());
  assert.equal(await r.text(), "asset");
});

test("印刷用メニュー: 全商品・全通称が載り、HTML がエスケープされる", async () => {
  const { renderPrintPage, slangEntries } = await import("../web/print.ts");
  const menu = JSON.parse(readFileSync(new URL("../data/menu.json", import.meta.url), "utf-8")) as MenuItem[];
  const html = renderPrintPage(menu);
  for (const m of menu) assert.ok(html.includes(m.name), m.name);
  const slang = slangEntries(menu);
  assert.equal(slang.length, 29 + 6); // menu.json の slang 29語 + 既存の別名の略語 6語
  for (const s of slang) assert.ok(html.includes(`<dt>${s.word}</dt><dd>${s.name}</dd>`), s.word);
  assert.ok(html.includes("そばがき")); // 漢字の名前には読みを添える
  // 席札：全席ぶんの QR の枠があり、8 席ずつで A4 に分かれる
  const seats = (JSON.parse(readFileSync(new URL("../data/store.json", import.meta.url), "utf-8")) as { seats: { id: string; label: string }[] }).seats;
  const withSeats = renderPrintPage(menu, seats);
  for (const x of seats) assert.ok(withSeats.includes(`data-seat="${x.id}"`), x.id);
  assert.equal((withSeats.match(/class="sheet cards"/g) ?? []).length, Math.ceil(seats.length / 8));
  const evil = renderPrintPage([{ ...menu[0]!, name: "<b>x</b>" }], [], "A&B");
  assert.ok(!evil.includes("<b>x</b>") && evil.includes("&lt;b&gt;x&lt;/b&gt;") && evil.includes("A&amp;B"));
});

test("Worker: 注文の道筋は Durable Object に渡し、無ければ 503", async () => {
  const seen: string[] = [];
  const STORE = {
    idFromName: (n: string) => `id:${n}`,
    get: (id: unknown) => ({ fetch: async (r: Request) => (seen.push(`${id} ${new URL(r.url).pathname}`), new Response("{}", { status: 201 })) }),
  };
  const e = { ...env(), STORE };
  for (const p of ["/api/session", "/api/session/abc/tickets", "/api/orders", "/api/calls", "/api/kitchen", "/api/seat-links", "/api/seats/C1/reset", "/api/tickets/t1/done", "/api/tickets/t1/reopen"]) {
    assert.equal((await handleApi(new Request(`https://x${p}`, { method: "POST" }), e)).status, 201, p);
  }
  assert.deepEqual(seen.length, 9);
  assert.ok(seen.every((x) => x.startsWith("id:store /api/")));
  assert.equal((await handleApi(new Request("https://x/api/seats/C1/tickets"), e)).status, 404);
  assert.equal((await handleApi(new Request("https://x/api/tickets/t1/eat", { method: "POST" }), e)).status, 404);
  assert.equal((await handleApi(new Request("https://x/api/orders", { method: "POST" }), env())).status, 503);
  const h = (await (await handleApi(new Request("https://x/api/health"), e)).json()) as { ordering: boolean };
  assert.equal(h.ordering, true);
});
