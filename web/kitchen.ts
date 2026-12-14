// 厨房の画面。3 秒ごとに /api/kitchen を読み、未提供の伝票を古い順に大きく出す。
// 厨房と洗い場を 2 人で回す店を想定：離れて見ても分かる大きさ、濡れた手でも押せる大きなボタン、新しい注文は音で知らせる。
import menuJson from "../data/menu.json" with { type: "json" };
import storeJson from "../data/store.json" with { type: "json" };
import { heavyLines } from "../src/limits.ts";
import { initModeBadge } from "./mode.ts";
import type { MenuItem } from "../src/types.ts";
import type { Ticket } from "../worker/store.ts";

const menu = menuJson as MenuItem[];
const byId = new Map(menu.map((m) => [m.id, m]));
const CAT_ORDER = [...new Set(menu.map((m) => m.category))];
const seatLabel = new Map((storeJson as { seats: { id: string; label: string }[] }).seats.map((s) => [s.id, s.label]));
const CAT_ICON: Record<string, string> = { 焼き鳥: "🍢", 海鮮: "🐟", 揚げ物: "🍤", 一品: "🥗", "〆": "🍙", ドリンク: "🍺" };
const POLL_MS = 3000;
const TOKEN_KEY = "voice-order.kitchen-token";

const $ = (id: string) => document.getElementById(id)!;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  el.append(...children);
  return el;
}

let token = (() => {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
})();
let known = new Set<string>();
let first = true;
let skew = 0; // サーバー時刻 − 端末時刻
let sound = false;
let audio: AudioContext | null = null;

function authHeaders(): HeadersInit {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** 経過分。10 分で注意、20 分で警告の色 */
function age(t: Ticket): { text: string; level: "" | "warn" | "late" } {
  const min = Math.max(0, Math.floor((Date.now() + skew - t.createdAt) / 60000));
  return { text: min === 0 ? "今" : `${min}分前`, level: min >= 20 ? "late" : min >= 10 ? "warn" : "" };
}

function chime(): void {
  if (!sound) return;
  try {
    audio ??= new AudioContext();
    const t0 = audio.currentTime;
    for (const [i, f] of [880, 1175].entries()) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.35);
      o.connect(g).connect(audio.destination);
      o.start(t0 + i * 0.18);
      o.stop(t0 + i * 0.18 + 0.4);
    }
  } catch {
    /* 音が出せなくても画面は動く */
  }
}

async function act(id: string, what: "done" | "reopen"): Promise<void> {
  try {
    const r = await fetch(`/api/tickets/${encodeURIComponent(id)}/${what}`, { method: "POST", headers: authHeaders() });
    if (!r.ok) throw new Error(String(r.status));
  } catch {
    showError("更新できませんでした。もう一度押してください。");
  }
  await poll();
}

function showError(msg: string): void {
  const el = $("k-error");
  el.textContent = msg;
  el.hidden = !msg;
}

function lineRows(t: Ticket): HTMLElement {
  // 同じ伝票の中はメニューの並び（カテゴリ順）に揃える。焼き場・揚げ場・飲み物の担当が自分の分を探しやすいように
  const lines = [...t.lines].sort((a, b) => {
    const ca = CAT_ORDER.indexOf(byId.get(a.itemId)?.category ?? "");
    const cb = CAT_ORDER.indexOf(byId.get(b.itemId)?.category ?? "");
    return ca - cb;
  });
  return h(
    "ul",
    { class: "k-lines" },
    ...lines.map((l) => {
      const m = byId.get(l.itemId);
      const slang = m?.slang?.[0]?.w;
      return h(
        "li",
        {},
        h("span", { class: "k-qty" }, String(l.qty)),
        h("span", { class: "k-icon", ariaHidden: "true" }, CAT_ICON[m?.category ?? ""] ?? "🍽"),
        h("span", { class: "k-name" }, m?.name ?? l.itemId, ...(slang ? [h("small", {}, `（${slang}）`)] : [])),
      );
    }),
  );
}

interface SeatUse {
  seat: string;
  guests: number;
  code: string;
  openedAt: number;
  locked: boolean;
}

async function resetSeat(seat: string): Promise<void> {
  try {
    const r = await fetch(`/api/seats/${encodeURIComponent(seat)}/reset`, { method: "POST", headers: authHeaders() });
    if (!r.ok) throw new Error(String(r.status));
  } catch {
    showError("開け直せませんでした。もう一度押してください。");
  }
  await poll();
}

/** 押し間違い防止：1回目で「本当に？」に変わり、4秒以内にもう一度押すと実行 */
function twoStep(label: string, run: () => void): HTMLButtonElement {
  let armed = 0;
  const b = h("button", { type: "button", class: "k-btn k-small" }, label);
  b.onclick = () => {
    if (armed) {
      window.clearTimeout(armed);
      armed = 0;
      b.classList.remove("armed"); // 描き直しを止めないように
      b.disabled = true;
      run();
      return;
    }
    b.textContent = "もう一度押す";
    b.classList.add("armed");
    armed = window.setTimeout(() => {
      armed = 0;
      b.textContent = label;
      b.classList.remove("armed");
    }, 4000);
  };
  return b;
}

function renderSeats(seats: SeatUse[]): void {
  // 「もう一度押す」の途中で 3 秒ごとの描き直しに消されないよう、押しかけの席があれば描き直さない
  if (document.querySelector("#k-seats-list .armed")) return;
  $("k-seats-count").textContent = ` ${seats.length}席`;
  $("k-seats-list").replaceChildren(
    ...seats.map((x) =>
      h(
        "li",
        {},
        h("span", { class: "k-seat-sm" }, `${seatLabel.get(x.seat) ?? x.seat}・${x.guests}名`),
        h("span", { class: "k-done-what" }, `番号 ${x.code}${x.locked ? "（番号の間違いが多く、参加を止めています）" : ""}`),
        twoStep("開け直す", () => void resetSeat(x.seat)),
      ),
    ),
  );
}

function render(data: { now: number; open: Ticket[]; done: Ticket[]; seats?: SeatUse[] }): void {
  skew = data.now - Date.now();
  const calls = data.open.filter((t) => t.kind !== "order");
  const orders = data.open.filter((t) => t.kind === "order");
  const items = orders.reduce((s, t) => s + t.lines.reduce((a, l) => a + l.qty, 0), 0);
  $("k-summary").textContent = `未提供 ${orders.length}件（${items}品）${calls.length ? `・呼び出し ${calls.length}件` : ""}`;

  const fresh = data.open.filter((t) => !known.has(t.id));
  if (!first && fresh.length) chime();
  known = new Set([...data.open, ...data.done].map((t) => t.id));

  $("k-calls").replaceChildren(
    ...calls.map((t) =>
      h(
        "div",
        { class: `k-call ${fresh.includes(t) && !first ? "new" : ""}` },
        h("span", { class: "k-seat" }, seatLabel.get(t.seat) ?? t.seat),
        h("span", { class: "k-call-what" }, t.kind === "call" ? "🔔 店員の呼び出し" : "💴 お会計"),
        h("span", { class: "k-age" }, age(t).text),
        // お会計を「会計済み」にすると、その席のお客さんの履歴と合計が 0 から始まる（worker/store.ts の seatClosedAt）
        h("button", { type: "button", class: "k-btn k-ok", onclick: () => void act(t.id, "done") }, t.kind === "check" ? "会計済み" : "対応した"),
        // お客さんが付けた用件は、行の下に横いっぱいで（長くても読めるように）
        ...(t.note ? [h("div", { class: "k-call-note" }, `「${t.note}」`)] : []),
      ),
    ),
  );
  $("k-tickets").replaceChildren(
    ...orders.map((t) => {
      const a = age(t);
      return h(
        "article",
        { class: `k-ticket ${a.level} ${fresh.includes(t) && !first ? "new" : ""}` },
        h(
          "header",
          {},
          h("span", { class: "k-seat" }, seatLabel.get(t.seat) ?? t.seat, ...(t.guests ? [h("small", { class: "k-guests" }, `${t.guests}名`)] : [])),
          h("span", { class: `k-age ${a.level}` }, a.text),
        ),
        // 1つの商品を人数より多く頼んだ注文（src/limits.ts）。お客さんは確認したうえで送っているが、念のため目で確かめられるように
        ...(t.heavy ? [h("p", { class: "k-heavy" }, `⚠ 多め：${t.guests}名で ${heavyLines(t.lines, t.guests).map((l) => `${byId.get(l.itemId)?.name ?? l.itemId}×${l.qty}`).join("・")}`)] : []),
        lineRows(t),
        h("button", { type: "button", class: "k-btn k-ok", onclick: () => void act(t.id, "done") }, "提供済み"),
      );
    }),
  );
  $("k-empty").hidden = orders.length > 0 || calls.length > 0;
  $("k-done-count").textContent = ` ${data.done.length}件`;
  $("k-done-list").replaceChildren(
    ...data.done.map((t) =>
      h(
        "li",
        {},
        h("span", { class: "k-seat-sm" }, seatLabel.get(t.seat) ?? t.seat),
        h("span", { class: "k-done-what" }, t.kind === "order" ? t.lines.map((l) => `${byId.get(l.itemId)?.name ?? l.itemId}×${l.qty}`).join("、") : t.kind === "call" ? `呼び出し${t.note ? `「${t.note}」` : ""}` : "お会計（会計済み）"),
        h("button", { type: "button", class: "k-btn k-small", onclick: () => void act(t.id, "reopen") }, "戻す"),
      ),
    ),
  );
  renderSeats(data.seats ?? []);
  first = false;
}

let timer = 0;
async function poll(): Promise<void> {
  window.clearTimeout(timer);
  try {
    const r = await fetch("/api/kitchen", { headers: authHeaders() });
    if (r.status === 401) {
      $("k-lock").hidden = false;
      $("k-summary").textContent = "合言葉を入れてください";
      return;
    }
    if (r.status === 503) {
      showError("このサーバーでは注文の受付が無効です。");
      return;
    }
    if (!r.ok) throw new Error(String(r.status));
    $("k-lock").hidden = true;
    showError("");
    render((await r.json()) as { now: number; open: Ticket[]; done: Ticket[]; seats?: SeatUse[] });
  } catch {
    showError("サーバーにつながりません。電波を確かめてください（自動で再試行します）。");
  }
  timer = window.setTimeout(() => void poll(), POLL_MS);
}

function tickClock(): void {
  $("k-clock").textContent = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

$("k-sound").addEventListener("click", () => {
  sound = !sound;
  $("k-sound").setAttribute("aria-pressed", String(sound));
  $("k-sound").textContent = sound ? "🔔 音あり" : "🔕 音を鳴らす";
  if (sound) chime(); // ブラウザは操作の後でないと音を出せないので、ここで一度鳴らす
});
$("k-lock-form").addEventListener("submit", (e) => {
  e.preventDefault();
  token = ($("k-token") as HTMLInputElement).value.trim();
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* 保存できなくても、このページを開いている間は使える */
  }
  void poll();
});

tickClock();
window.setInterval(tickClock, 15000);
void poll();
void initModeBadge();
