// Cloudflare Worker。静的アセット（public/）を配り、/api/* だけを処理する。音声も認識した文字も受け取らない。
//   GET  /api/health  … モード、短命キー発行と注文受付が使えるか（秘密は返さない）
//   POST /api/key     … 使い捨てキー（短命キー）を渡す。条件はモード（APP_MODE）で変わる
//   注文・呼び出し・厨房（/api/orders など）… Durable Object（StoreDO）に渡す。中身は worker/store.ts
//
// モード（APP_MODE。アドレスでは判断しない。書いていなければ demo）
//   store … お店に導入する。席に着いている（席の利用 sid がある）お客さんにだけ渡す。お客さんは何も入れない
//   demo  … 記事のデモ。上限つきで作者の負担で渡す（worker/quota.ts）。超えたらお客さん自身の APIキー（BYOK）
//   local … npm run dev。上限なしで渡す。サービスID/パスワードが未登録なら APPKEY をそのまま渡す
import { ISSUE_URL } from "../src/amivoice.ts";
import { safeEqual } from "./auth.ts";
import { emptyQuota, quotaStatus, takeQuota, type QuotaState } from "./quota.ts";
import { emptyState, handleStore, isActiveSession, type StoreState } from "./store.ts";

export { safeEqual };

// Durable Object の最小限の型（@cloudflare/workers-types を入れずに済ませる）
interface DOStub {
  fetch(req: Request): Promise<Response>;
}
interface DONamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DOStub;
}
interface DOState {
  storage: { get<T>(key: string): Promise<T | undefined>; put<T>(key: string, value: T): Promise<void> };
}

export interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  AMIVOICE_SID?: string;
  AMIVOICE_SPW?: string;
  /** 「APIキー発行機能」つきの APIキー。sid/spw が無いアカウント（2025/06/30 以降に作成）はこちらで発行する。あれば sid/spw より優先 */
  AMIVOICE_ISSUER_KEY?: string;
  /** local のときだけ使う。サービスID/パスワードが未登録のとき、この APPKEY をそのまま渡す */
  AMIVOICE_APPKEY?: string;
  /** store / demo / local（wrangler.jsonc の vars） */
  APP_MODE?: string;
  /** demo の月ごとの上限（時間）。JSON。例 {"2026-12":5}。書いていない月は 0（BYOK だけ） */
  DEMO_MONTHLY_HOURS?: string;
  /** 短命キーの有効期間（ミリ秒）。既定 60000。demo は 10000 で固定 */
  KEY_TTL_MS?: string;
  /** 店の伝票（注文・呼び出し）を持つ Durable Object */
  STORE?: DONamespace;
  /** 設定したときだけ、厨房の画面と操作に合言葉が要る */
  KITCHEN_TOKEN?: string;
}

const STORE_PATHS = /^\/api\/(session|session\/[^/]+\/tickets|orders|calls|kitchen|seat-links|seats\/[^/]+\/reset|tickets\/[^/]+\/(done|reopen))$/;

/** 店は1軒なので Durable Object も1つ */
export class StoreDO {
  private cache?: StoreState;
  private readonly state: DOState;
  private readonly env: Env;
  constructor(state: DOState, env: Env) {
    this.state = state;
    this.env = env;
  }
  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/internal/")) return this.internal(req, path);
    const before = this.cache ?? (await this.state.storage.get<StoreState>("state")) ?? emptyState();
    const r = await handleStore(req, before, { now: Date.now(), kitchenToken: this.env.KITCHEN_TOKEN });
    if (r.state !== before) await this.state.storage.put("state", r.state);
    this.cache = r.state;
    return r.response;
  }

  /** Worker からだけ呼ぶ（外からの /api/* は STORE_PATHS に当たるものしか届かない） */
  private async internal(req: Request, path: string): Promise<Response> {
    const now = Date.now();
    if (path === "/internal/session-ok") {
      const { sid } = (await req.json()) as { sid?: unknown };
      const state = this.cache ?? (await this.state.storage.get<StoreState>("state")) ?? emptyState();
      return json({ ok: isActiveSession(state, sid) });
    }
    const q = (await this.state.storage.get<QuotaState>("quota")) ?? emptyQuota();
    if (path === "/internal/demo-status") {
      const st = quotaStatus(q, now, this.env.DEMO_MONTHLY_HOURS);
      return json({ monthLeft: st.monthLeft, denied: st.denied ?? null });
    }
    if (path === "/internal/demo-take") {
      const { device } = (await req.json()) as { device: string };
      const r = takeQuota(q, now, this.env.DEMO_MONTHLY_HOURS, device);
      await this.state.storage.put("quota", r.state);
      return json({ denied: r.denied ?? null });
    }
    return json({ error: "not_found" }, 404);
  }
}

/** demo で渡すキーの有効期間。キーは録音が終わってから取りに来るので短くてよい */
const DEMO_TTL_MS = 10_000;
const ttlOf = (env: Env) => Math.min(Math.max(Number(env.KEY_TTL_MS ?? "60000") || 60000, 10000), 300000);

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export type AppMode = "store" | "demo" | "local";
/** 書いていない・知らない値は demo（作者のキーを使い放題にしない方に倒す） */
export function appMode(env: Env): AppMode {
  return env.APP_MODE === "store" || env.APP_MODE === "local" ? env.APP_MODE : "demo";
}

/** サービスID/パスワードがあり、使い捨てキーを作れるか */
const canMint = (env: Env) => Boolean(env.AMIVOICE_ISSUER_KEY || (env.AMIVOICE_SID && env.AMIVOICE_SPW));
/** local で、使い捨てキーの代わりに APPKEY を渡すか */
const localAppkey = (env: Env) => appMode(env) === "local" && !canMint(env) && Boolean(env.AMIVOICE_APPKEY);

function storeStub(env: Env): DOStub | undefined {
  return env.STORE?.get(env.STORE.idFromName("store"));
}
async function internal<T>(env: Env, path: string, body?: unknown): Promise<T | undefined> {
  const stub = storeStub(env);
  if (!stub) return undefined;
  const r = await stub.fetch(new Request(`https://do${path}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) }));
  return (await r.json()) as T;
}

/** 1台を見分ける印。IP アドレスそのものは持たず、ハッシュの先頭だけ使う */
async function deviceId(req: Request): Promise<string> {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`voice-order:${ip}`)));
  return [...d.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** AmiVoice に使い捨てキーを作ってもらう。発行用の APIキーがあれば Bearer で、無ければ sid/spw をフォーム本文で送る（URL に載せない） */
async function mint(env: Env, ttl: number, fetchImpl: typeof fetch): Promise<Response> {
  const byKey = Boolean(env.AMIVOICE_ISSUER_KEY);
  const res = await fetchImpl(ISSUE_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(byKey ? { authorization: `Bearer ${env.AMIVOICE_ISSUER_KEY}` } : {}),
    },
    body: new URLSearchParams(byKey ? { epi: String(ttl) } : { sid: env.AMIVOICE_SID!, spw: env.AMIVOICE_SPW!, epi: String(ttl) }),
  });
  const body = (await res.text()).trim();
  if (!res.ok || !body || /\s/.test(body) || body.startsWith("{") || body.startsWith("<")) {
    // 失敗の詳細（AmiVoice の応答）はクライアントに返さない
    return json({ error: "issue_failed", status: res.status }, 502);
  }
  return json({ key: body, expiresInMs: ttl });
}

export async function handleApi(req: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const mode = appMode(env);
  if (url.pathname === "/api/health" && req.method === "GET") {
    let keyIssuing = canMint(env) || localAppkey(env);
    let demoLeft: number | undefined;
    if (mode === "demo") {
      const st = canMint(env) ? await internal<{ monthLeft: number; denied: string | null }>(env, "/internal/demo-status") : undefined;
      demoLeft = st?.monthLeft ?? 0;
      keyIssuing = !!st && !st.denied;
    }
    return json({ mode, keyIssuing, ...(mode === "demo" ? { demoLeft } : {}), ordering: Boolean(env.STORE), kitchenLocked: Boolean(env.KITCHEN_TOKEN) });
  }
  if (STORE_PATHS.test(url.pathname)) {
    const stub = storeStub(env);
    if (!stub) return json({ error: "ordering_disabled" }, 503);
    return stub.fetch(req);
  }
  if (url.pathname === "/api/key") {
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (mode === "local") {
      if (canMint(env)) return mint(env, ttlOf(env), fetchImpl);
      if (localAppkey(env)) return json({ key: env.AMIVOICE_APPKEY, expiresInMs: 600_000 });
      return json({ error: "disabled" }, 503);
    }
    if (!canMint(env) || !env.STORE) return json({ error: "disabled" }, 503);
    if (mode === "store") {
      // 席に着いているお客さんにだけ渡す（URL を知っただけの人に、お店の負担で使わせない）
      const { sid } = ((await req.json().catch(() => ({}))) ?? {}) as { sid?: unknown };
      const r = await internal<{ ok: boolean }>(env, "/internal/session-ok", { sid });
      if (!r?.ok) return json({ error: "no_session" }, 403);
      return mint(env, ttlOf(env), fetchImpl);
    }
    // demo：上限つき。1回押すごとに1つ渡す（使い回させないよう有効期間も短く）
    const r = await internal<{ denied: string | null }>(env, "/internal/demo-take", { device: await deviceId(req) });
    if (!r || r.denied) return json({ error: "limit", reason: r?.denied ?? "month" }, 429);
    return mint(env, DEMO_TTL_MS, fetchImpl);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return handleApi(req, env);
    return env.ASSETS.fetch(req);
  },
};
