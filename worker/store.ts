// 店の伝票（注文・呼び出し）と席の利用（セッション）。保存先に依存しない純粋な処理で、Durable Object（worker/index.ts の StoreDO）から呼ぶ。
// 受け取るのは「席・商品ID・数」だけ。音声も認識した文字も受け取らない。
//
// いたずら対策（2026-12-10 利用者の要望）：
// - 席札の QR は席番号ではなく、推測できない鍵（data/seat-keys.json）を持つ。URL から席が分からず、書き換えて他の席にもなれない。
// - 会計済みの席で最初に QR を読んだスマホが、その席の利用を始める（セッション）。注文・呼び出しはセッションが要る。
// - 同じ席の2台目以降は、1台目の画面に出る4桁の番号を入れて参加する。番号を10回間違えたら、店の人が開け直すまで参加できない。
// - 厨房で「お会計」を会計済みにすると、その席の利用が終わる（履歴も合計も次の人には見えない）。「戻す」で元に戻る。
//   番号を忘れた・スマホの電池が切れた等は、厨房の「開け直す」で席を空ける。
//
//   POST /api/session                {key, sid?, code?, guests?}   席に入る（新しく始める／続ける／番号で参加）。人数の変更も
//   GET  /api/session/:sid/tickets                                  自分の席の伝票（{closed, guests?, tickets}）
//   POST /api/orders                 {sid, lines:[{itemId, qty}]}   注文
//   POST /api/calls                  {sid, kind: "call"|"check", note?}  店員を呼ぶ（用件は60文字まで）／お会計
//   GET  /api/kitchen                                               厨房：未提供・直近の提供済み・使用中の席
//   POST /api/tickets/:id/done | /reopen                            厨房：提供済み（お会計なら会計済み）にする／戻す
//   POST /api/seats/:seat/reset                                     厨房：席を開け直す
//   GET  /api/seat-links                                            厨房：席札の鍵（印刷用ページが QR を作る）
// 厨房の操作は、KITCHEN_TOKEN を設定したときだけ合言葉が要る（デモでは誰でも厨房の画面を見られる）。
import menuJson from "../data/menu.json" with { type: "json" };
import storeJson from "../data/store.json" with { type: "json" };
import seatKeysJson from "../data/seat-keys.json" with { type: "json" };
import { MAX_GUESTS, isHeavyOrder } from "../src/limits.ts";
import { safeEqual } from "./auth.ts";

export type TicketKind = "order" | "call" | "check";
export interface Ticket {
  id: string;
  seat: string;
  kind: TicketKind;
  lines: { itemId: string; qty: number }[];
  /** 人数（QR を読んだ後の画面で選ぶ） */
  guests?: number;
  /** 人数に対して多めの注文（src/limits.ts）。厨房の伝票に印を出す */
  heavy?: boolean;
  /** どの席の利用（セッション）の伝票か。お客さんの履歴はこれで絞る */
  session?: string;
  /** 店員を呼ぶときの用件（お客さんが確かめて送った文字。60文字まで）。厨房の呼び出しに出す */
  note?: string;
  status: "open" | "done";
  createdAt: number;
  doneAt?: number;
}
/** 席の利用。会計済み・開け直しで閉じる */
export interface Session {
  id: string;
  seat: string;
  /** 同じ席の2台目以降が参加するための4桁の番号 */
  code: string;
  guests: number;
  openedAt: number;
  /** 番号の間違いの回数 */
  fails: number;
  closedAt?: number;
  /** 閉じたきっかけのお会計の伝票（「戻す」で開け直すため） */
  closedBy?: string;
}
export interface StoreState {
  seq: number;
  tickets: Ticket[];
  sessions?: Session[];
}
export interface StoreOptions {
  now: number;
  kitchenToken?: string;
}

const ITEM_IDS = new Set((menuJson as { id: string }[]).map((m) => m.id));
const SEAT_IDS = new Set((storeJson as { seats: { id: string }[] }).seats.map((s) => s.id));
const SEAT_KEYS = seatKeysJson as Record<string, string>;
const MAX_LINES = 30;
const MAX_QTY = 99;
const MAX_TICKETS = 500;
const KEEP_MS = 12 * 3600_000;
const DONE_SHOWN_MS = 30 * 60_000;
export const MAX_CODE_FAILS = 10;

export const emptyState = (): StoreState => ({ seq: 0, tickets: [], sessions: [] });

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = (await req.json()) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 席札の鍵から席を引く。比べる時間で鍵が漏れないよう safeEqual で比べる */
export function seatForKey(key: unknown): string | null {
  if (typeof key !== "string" || key.length < 8 || key.length > 64) return null;
  for (const [seat, k] of Object.entries(SEAT_KEYS)) if (SEAT_IDS.has(seat) && safeEqual(key, k)) return seat;
  return null;
}

function randomHex(bytes: number): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomCode(): string {
  // 0000〜9999 を偏りなく：65536 を 10000 で割った余りは偏るので、60000 以上は引き直す
  for (;;) {
    const v = crypto.getRandomValues(new Uint16Array(1))[0]!;
    if (v < 60000) return String(v % 10000).padStart(4, "0");
  }
}

/** 注文の行を確かめ、同じ商品はまとめる。だめなら null */
export function normalizeLines(raw: unknown): Ticket["lines"] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINES) return null;
  const merged = new Map<string, number>();
  for (const l of raw) {
    const { itemId, qty } = (l ?? {}) as { itemId?: unknown; qty?: unknown };
    if (typeof itemId !== "string" || !ITEM_IDS.has(itemId)) return null;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return null;
    merged.set(itemId, (merged.get(itemId) ?? 0) + qty);
  }
  const lines = [...merged].map(([itemId, qty]) => ({ itemId, qty }));
  return lines.every((l) => l.qty <= MAX_QTY) ? lines : null;
}

const validGuests = (g: unknown): g is number => typeof g === "number" && Number.isInteger(g) && g >= 1 && g <= MAX_GUESTS;

function prune(s: StoreState, now: number): StoreState {
  const tickets = s.tickets.filter((t) => now - t.createdAt <= KEEP_MS);
  const sessions = (s.sessions ?? []).filter((x) => !x.closedAt || now - x.closedAt <= KEEP_MS);
  return { ...s, tickets: tickets.slice(Math.max(0, tickets.length - MAX_TICKETS)), sessions };
}

function add(s: StoreState, now: number, t: Omit<Ticket, "id" | "status" | "createdAt">): { state: StoreState; ticket: Ticket } {
  const seq = s.seq + 1;
  const ticket: Ticket = { id: `t${seq}`, status: "open", createdAt: now, ...t };
  return { state: prune({ ...s, seq, tickets: [...s.tickets, ticket] }, now), ticket };
}

/** 席の利用が今も続いているか（store モードで使い捨てキーを渡す条件） */
export function isActiveSession(state: StoreState, sid: unknown): boolean {
  return typeof sid === "string" && (state.sessions ?? []).some((x) => x.id === sid && !x.closedAt);
}
const activeFor = (s: StoreState, seat: string) => (s.sessions ?? []).find((x) => x.seat === seat && !x.closedAt);
const replaceSession = (s: StoreState, next: Session): StoreState => ({ ...s, sessions: (s.sessions ?? []).map((x) => (x.id === next.id ? next : x)) });
/** お客さんに返す席の利用。番号は参加している人にだけ見せる */
const view = (x: Session) => ({ state: "member", seat: x.seat, sid: x.id, code: x.code, guests: x.guests });

function kitchenAuthorized(req: Request, token?: string): boolean {
  if (!token) return true;
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") && safeEqual(auth.slice(7), token);
}

/** 呼び出しの用件：文字列だけ、制御文字を除き、前後の空白を落として60文字（コードポイント）まで。空なら付けない */
export const NOTE_MAX = 60;
function callNote(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = [...v.replace(/[\u0000-\u001f\u007f]/g, "").trim()].slice(0, NOTE_MAX).join("").trim();
  return t || undefined;
}

export async function handleStore(req: Request, input: StoreState, opts: StoreOptions): Promise<{ state: StoreState; response: Response }> {
  const { pathname } = new URL(req.url);
  const { now } = opts;
  const state: StoreState = input.sessions ? input : { ...input, sessions: [] }; // 以前の保存形式（sessions なし）も読む
  const same = (response: Response) => ({ state: input, response });

  // ---- 席に入る
  if (pathname === "/api/session") {
    if (req.method !== "POST") return same(json({ error: "method_not_allowed" }, 405));
    const body = await readJson(req);
    const seat = seatForKey(body?.key);
    if (!seat) return same(json({ error: "bad_key" }, 404));
    const { sid, code, guests } = body!;
    if (guests !== undefined && !validGuests(guests)) return same(json({ error: "bad_guests" }, 400));
    const active = activeFor(state, seat);
    if (!active) {
      // 古い sid（会計済み・開け直しの後）での人数の変更では、新しい利用を始めない
      if (guests === undefined || sid !== undefined) return same(json({ state: "free", seat }));
      const x: Session = { id: randomHex(16), seat, code: randomCode(), guests, openedAt: now, fails: 0 };
      return { state: prune({ ...state, sessions: [...state.sessions!, x] }, now), response: json(view(x), 201) };
    }
    if (typeof sid === "string" && safeEqual(sid, active.id)) {
      if (guests === undefined || guests === active.guests) return same(json(view(active)));
      const next = { ...active, guests };
      return { state: replaceSession(state, next), response: json(view(next)) };
    }
    if (code === undefined) return same(json({ state: "locked", seat }, 409));
    if (active.fails >= MAX_CODE_FAILS) return same(json({ error: "too_many", seat }, 429));
    if (typeof code === "string" && /^\d{4}$/.test(code) && safeEqual(code, active.code)) return same(json(view(active)));
    const next = { ...active, fails: active.fails + 1 };
    return { state: replaceSession(state, next), response: json({ error: next.fails >= MAX_CODE_FAILS ? "too_many" : "bad_code", seat }, next.fails >= MAX_CODE_FAILS ? 429 : 403) };
  }

  const ticketsMatch = /^\/api\/session\/([^/]+)\/tickets$/.exec(pathname);
  if (ticketsMatch && req.method === "GET") {
    const sid = decodeURIComponent(ticketsMatch[1]!);
    const x = state.sessions!.find((s) => s.id === sid);
    if (!x) return same(json({ error: "no_session" }, 404));
    if (x.closedAt) return same(json({ closed: true, tickets: [] }));
    return same(json({ closed: false, guests: x.guests, tickets: state.tickets.filter((t) => t.session === sid) }));
  }

  // ---- 注文・呼び出し（席の利用が要る）
  if (pathname === "/api/orders" || pathname === "/api/calls") {
    if (req.method !== "POST") return same(json({ error: "method_not_allowed" }, 405));
    const body = await readJson(req);
    const sid = body?.sid;
    const x = typeof sid === "string" ? state.sessions!.find((s) => s.id === sid && !s.closedAt) : undefined;
    if (!x) return same(json({ error: "no_session" }, 403));
    if (pathname === "/api/orders") {
      const lines = normalizeLines(body!.lines);
      if (!lines) return same(json({ error: "bad_lines" }, 400));
      const r = add(state, now, { seat: x.seat, kind: "order", lines, guests: x.guests, heavy: isHeavyOrder(lines, x.guests), session: x.id });
      return { state: r.state, response: json({ ticket: r.ticket }, 201) };
    }
    const kind = body!.kind;
    if (kind !== "call" && kind !== "check") return same(json({ error: "bad_kind" }, 400));
    const note = kind === "call" ? callNote(body!.note) : undefined;
    const r = add(state, now, { seat: x.seat, kind, lines: [], session: x.id, ...(note ? { note } : {}) });
    return { state: r.state, response: json({ ticket: r.ticket }, 201) };
  }

  // ---- 厨房
  const isKitchen = pathname === "/api/kitchen" || pathname === "/api/seat-links" || pathname.startsWith("/api/tickets/") || /^\/api\/seats\/[^/]+\/reset$/.test(pathname);
  if (isKitchen) {
    if (!kitchenAuthorized(req, opts.kitchenToken)) return same(json({ error: "unauthorized" }, 401));
    if (pathname === "/api/kitchen" && req.method === "GET") {
      const live = state.tickets.filter((t) => now - t.createdAt <= KEEP_MS);
      return same(
        json({
          now,
          open: live.filter((t) => t.status === "open"),
          done: live.filter((t) => t.status === "done" && now - (t.doneAt ?? 0) <= DONE_SHOWN_MS).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)),
          seats: state.sessions!.filter((x) => !x.closedAt).map((x) => ({ seat: x.seat, guests: x.guests, code: x.code, openedAt: x.openedAt, locked: x.fails >= MAX_CODE_FAILS })),
        }),
      );
    }
    if (pathname === "/api/seat-links" && req.method === "GET") return same(json({ keys: SEAT_KEYS }));
    const reset = /^\/api\/seats\/([^/]+)\/reset$/.exec(pathname);
    if (reset && req.method === "POST") {
      const seat = decodeURIComponent(reset[1]!);
      if (!SEAT_IDS.has(seat)) return same(json({ error: "bad_seat" }, 404));
      const x = activeFor(state, seat);
      if (!x) return same(json({ ok: true }));
      return { state: replaceSession(state, { ...x, closedAt: now }), response: json({ ok: true }) };
    }
    const m = /^\/api\/tickets\/([^/]+)\/(done|reopen)$/.exec(pathname);
    if (m && req.method === "POST") {
      const t = state.tickets.find((x) => x.id === m[1]);
      if (!t) return same(json({ error: "not_found" }, 404));
      const updated: Ticket = m[2] === "done" ? { ...t, status: "done", doneAt: now } : { ...t, status: "open", doneAt: undefined };
      let next: StoreState = { ...state, tickets: state.tickets.map((x) => (x.id === t.id ? updated : x)) };
      if (t.kind === "check" && t.session) {
        const x = next.sessions!.find((s) => s.id === t.session);
        if (x && m[2] === "done" && !x.closedAt) next = replaceSession(next, { ...x, closedAt: now, closedBy: t.id }); // 会計済み → 席が空く
        // 間違えて会計済みにした：まだ次の人が始めていなければ元に戻す
        if (x && m[2] === "reopen" && x.closedBy === t.id && !activeFor(next, x.seat)) next = replaceSession(next, { ...x, closedAt: undefined, closedBy: undefined });
      }
      return { state: next, response: json({ ticket: updated }) };
    }
  }
  return same(json({ error: "not_found" }, 404));
}
