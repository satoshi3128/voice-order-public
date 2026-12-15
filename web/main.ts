// 画面の配線。ロジックは order.ts（状態）、speech.ts（録音・認識）、vad.ts（話し終わりの検出）、
// src/interpret.ts と src/steps.ts（解釈）。
// 話し方は2つ（設定で切り替え）：
//   1品ずつ（既定）… ①商品名 → ②数 の順に聞く。数の段は数の言い方だけを受け付ける
//   まとめて言う   … 「生ビール2つと枝豆」を一度に言い、確認画面で直す
import menuJson from "../data/menu.json" with { type: "json" };
import storeJson from "../data/store.json" with { type: "json" };
import type { Ticket } from "../worker/store.ts";
import { friendlyError, profileWordsFromMenu } from "../src/amivoice.ts";
import { createInterpreter } from "../src/interpret.ts";
import { MAX_GUESTS, MAX_PER_ADD, heavyLines } from "../src/limits.ts";
import { decideItem, isOrderWord } from "../src/steps.ts";
import { MSG, decideChange, decideConnect, decideJoin, decideStart, toCodeDigits, type Reply } from "./entry.ts";
import type { MenuItem, ParseResult } from "../src/types.ts";
import {
  activeCart,
  addToCart,
  cartTotal,
  chooseCandidate,
  removePendingLine,
  setCartQty,
  setPendingQty,
  toPending,
  unresolvedCount,
  yen,
  type CartLine,
  type Pending,
} from "./order.ts";
import { fetchHealth, showModeBadge, type AppMode, type Health } from "./mode.ts";
import { KeySource, RecognizeError, Recorder, recognize, type Heard } from "./speech.ts";
import { SilenceDetector } from "./vad.ts";

/** build-web.ts が web/photos/ にある写真のファイル名を埋め込む（無ければ空） */
declare const __PHOTOS__: string[];
const PHOTOS = new Set(typeof __PHOTOS__ === "undefined" ? [] : __PHOTOS__);

const menu = menuJson as MenuItem[];
const byId = new Map(menu.map((m) => [m.id, m]));
const byName = new Map(menu.map((m) => [m.name, m]));
const interpreter = createInterpreter(menu);
const PROFILE_WORDS = profileWordsFromMenu(menu);
const CATS = [...new Set(menu.map((m) => m.category))];

const CATEGORY_LOOK: Record<string, { icon: string; c1: string; c2: string }> = {
  焼き鳥: { icon: "🍢", c1: "#f6d2a8", c2: "#d98a4a" },
  海鮮: { icon: "🐟", c1: "#cfe3ec", c2: "#6fa3bd" },
  揚げ物: { icon: "🍤", c1: "#f8e1a6", c2: "#e0a43c" },
  一品: { icon: "🥗", c1: "#dcebc6", c2: "#8db466" },
  "〆": { icon: "🍙", c1: "#ece6da", c2: "#b9a88c" },
  ドリンク: { icon: "🍺", c1: "#fbe7a1", c2: "#e8b23a" },
};

// ---------------------------------------------------------------- 設定（localStorage は失敗しても動く）
interface Settings {
  mode: "byok" | "server";
  byokKey: string;
  remember: boolean;
  profileWords: boolean;
  input: "step" | "batch";
}
const SETTINGS_KEY = "voice-order.settings";
function loadSettings(): Settings {
  const d: Settings = { mode: "byok", byokKey: "", remember: false, profileWords: true, input: "batch" };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...d, ...(JSON.parse(raw) as Partial<Settings>) } : d;
  } catch {
    return d;
  }
}
function persistSettings(s: Settings): void {
  try {
    // 「保存しない」ときは秘密を端末に残さない（このタブを閉じるまでメモリにだけ持つ）
    const stored = s.remember ? s : { ...s, byokKey: "" };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(stored));
  } catch {
    /* 保存できない環境でもメモリ上の設定で動く */
  }
}
let settings = loadSettings();
/** サーバーのモード（/api/health）。store・local はサーバーが渡すキーだけ。demo は上限つきで渡すか、お客さん自身のキー */
let health: Health | undefined;
const appMode = (): AppMode => health?.mode ?? "demo";
/** 実際に使うキーの取り方 */
const keyMode = (): Settings["mode"] => (appMode() === "demo" ? settings.mode : "server");
const keys = new KeySource(() => ({ mode: keyMode(), byokKey: settings.byokKey, sid: sid || undefined, fresh: appMode() === "demo" }));
const hasKey = () => (keyMode() === "byok" ? !!settings.byokKey : !!health?.keyIssuing);
/** 設定を一度も保存していない端末か（そのときだけ、デモの初期値を決める） */
function settingsSaved(): boolean {
  try {
    return localStorage.getItem(SETTINGS_KEY) !== null;
  } catch {
    return false;
  }
}
/** モードを読み、帯を出す。デモは、作者の枠が残っていれば「サーバーで発行」、なければ「自分のキー」を初期値にする */
async function loadHealth(): Promise<void> {
  health = await fetchHealth();
  showModeBadge(health?.mode);
  if (appMode() === "demo" && !settingsSaved()) settings = { ...settings, mode: health?.keyIssuing ? "server" : "byok" };
  renderBanner();
}

// ---------------------------------------------------------------- DOM ヘルパー
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], "style">> & { class?: string; style?: string };
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<K> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, style, ...rest } = props;
  if (cls) el.className = cls;
  if (style) el.setAttribute("style", style);
  Object.assign(el, rest);
  el.append(...children);
  return el;
}
const hasKanji = (s: string) => /[一-鿿々〆]/.test(s);

/** 商品の絵（写真があれば写真、なければカテゴリの色と絵文字） */
function tile(item: MenuItem, size: "" | "lg" | "sm" = ""): HTMLElement {
  const look = CATEGORY_LOOK[item.category] ?? { icon: "🍽", c1: "#eee", c2: "#ccc" };
  const el = h("div", { class: `tile ${size}`.trim(), style: `--c1:${look.c1};--c2:${look.c2}`, ariaHidden: "true" }, look.icon);
  const file = item.photo.split("/").pop() ?? "";
  if (PHOTOS.has(file)) el.append(h("img", { src: `photos/${file}`, alt: "", loading: "lazy" }));
  return el;
}
function slangOf(item: MenuItem): string {
  return item.slang?.length ? `通称「${item.slang.map((x) => x.w).join("」「")}」` : "";
}
function nameBlock(item: MenuItem, opts: { yomi?: boolean; price?: string } = {}): HTMLElement {
  const s = slangOf(item);
  return h(
    "div",
    {},
    h("div", { class: "name" }, item.name),
    ...(opts.yomi && hasKanji(item.name) ? [h("div", { class: "yomi" }, item.reading.replace(/\s+/g, ""))] : []),
    ...(s ? [h("div", { class: "slang" }, s)] : []),
    h("div", { class: "price" }, opts.price ?? yen(item.price)),
  );
}
function qtyControl(qty: number, onChange: (q: number) => void, label: string): HTMLElement {
  return h(
    "div",
    { class: "qty" },
    h("button", { type: "button", ariaLabel: `${label}を1つ減らす`, onclick: () => onChange(qty - 1) }, "−"),
    h("output", {}, String(qty)),
    h("button", { type: "button", ariaLabel: `${label}を1つ増やす`, onclick: () => onChange(qty + 1) }, "+"),
  );
}
function setStatus(text: string, kind: "" | "error" | "busy" = ""): void {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("error", kind === "error");
  el.classList.toggle("busy", kind === "busy");
}
function showHeard(text: string): void {
  $("heard-text").textContent = `「${text || "…"}」`;
  $("you").hidden = false;
}
function hideHeard(): void {
  $("you").hidden = true;
}
let toastTimer = 0;
function toast(text: string, action?: { label: string; run: () => void }): void {
  const el = $("toast");
  el.replaceChildren(h("span", {}, text));
  if (action)
    el.append(
      h("button", {
        type: "button",
        onclick: () => {
          action.run();
          el.hidden = true;
        },
      }, action.label),
    );
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), 4000);
}
function openSheet(id: string): void {
  // カートの画面を開くときも、前に 0 にした行は消しておく（閉じたときに消し損ねても残らないように）
  if (id === "cart-sheet" && cart.some((c) => c.qty === 0)) {
    cart = activeCart(cart);
    renderCart();
  }
  const d = $(id) as HTMLDialogElement;
  if (!d.open) d.showModal();
}
function closeSheet(id: string): void {
  const d = $(id) as HTMLDialogElement;
  if (d.open) d.close();
}

// ---------------------------------------------------------------- 状態
let pending: Pending | null = null; // まとめて言う の確認画面
let cart: CartLine[] = [];
let serverTickets: Ticket[] = [];
/** 注文を送っている間は true。送信中にカートを触っても［注文する］を押せるように戻さない（二重注文の防止） */
let ordering = false;
/** 呼び出しを送っている間は true（［呼ぶ］の連打で2回呼ばない） */
let calling = false;

// ---------------------------------------------------------------- 席（席札の QR の ?t=<鍵>。席番号は URL に出さない）
// いたずら対策（worker/store.ts）：会計済みの席で最初に QR を読んだスマホが人数を選んで「席の利用」を始める。
// 同じ席のほかのスマホは、最初のスマホに出る4桁の番号で参加する。会計済みになったら、この端末も最初からやり直す。
interface Seat {
  id: string;
  label: string;
  area: string;
}
const seatById = new Map((storeJson as { seats: Seat[] }).seats.map((x) => [x.id, x]));
const SESSION_KEY = "voice-order.session";
interface Saved {
  key: string;
  sid: string;
}
function readSaved(): Saved | null {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as Saved | null;
  } catch {
    return null;
  }
}
function writeSaved(v: Saved | null): void {
  try {
    if (v) localStorage.setItem(SESSION_KEY, JSON.stringify(v));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    /* 保存できなくても、開いている間は使える */
  }
}
const urlKey = new URLSearchParams(location.search).get("t");
// QR から開いていなければ、前に読んだ QR の続きだけ認める（家から開いて空いた席を取る、を防ぐ）
const seatKey: string | null = urlKey ?? readSaved()?.key ?? null;
let seat: Seat | null = null;
let sid: string | null = null;
let code = "";
let guests: number | undefined;

interface EnterResult {
  state?: "member" | "free" | "locked";
  seat?: string;
  sid?: string;
  code?: string;
  guests?: number;
  error?: string;
}
/** POST /api/session。通信できなかった・15秒たっても返らなかったときは reply が "network" */
async function enter(body: Record<string, unknown>): Promise<{ reply: Reply; j: EnterResult }> {
  try {
    const r = await postJson("/api/session", { key: seatKey, ...body }, AbortSignal.timeout(15_000));
    const j = (await r.json().catch(() => ({}))) as EnterResult;
    return { reply: { status: r.status, state: j.state }, j };
  } catch {
    return { reply: "network", j: {} };
  }
}

// ---- 画面の切り替え。入口の画面（席に入るまで）と注文画面は、どれか1つだけ見せる
type View = "loading" | "guests" | "join" | "noseat" | "order";
const ENTRY_SCREENS = { loading: "loading-screen", guests: "guests-screen", join: "join-screen", noseat: "noseat-screen" } as const;
const ENTRY_HEADINGS: Partial<Record<View, string>> = { guests: "guests-q", join: "join-q", noseat: "noseat-q" };
let view: View = "loading"; // index.html の初期状態と同じ
/** 入口の画面・注文画面の hidden は、ここ以外で触らない */
function showView(v: View): void {
  view = v;
  for (const [k, id] of Object.entries(ENTRY_SCREENS)) $(id).hidden = k !== v;
  const order = v === "order";
  for (const id of ["order-bar", "stage", "dock"]) $(id).hidden = !order;
  if (!order) {
    closeAllSheets(); // 注文画面のシート（カート・呼び出し・お席など）は閉じる
    $("toast").hidden = true;
    window.scrollTo(0, 0);
    const head = ENTRY_HEADINGS[v];
    if (head) $(head).focus({ preventScroll: true }); // 読み上げのため。枠は出さない（CSS）
  }
}

function closeAllSheets(): void {
  for (const d of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) closeSheet(d.id);
}
/** この端末の席の状態を忘れる（会計済み・開け直し）。画面は切り替えない（呼んだ側が決める） */
function resetLocal(): void {
  sid = null;
  code = "";
  guests = undefined;
  cart = [];
  serverTickets = [];
  pending = null;
  renderPending();
  hideHeard();
  renderCart();
  renderOrders();
  renderSeat();
  goItem("");
  closeAllSheets();
}
function showNoSeat(text: string, retry: boolean): void {
  $("noseat-text").textContent = text;
  $("noseat-retry").hidden = !retry;
  showView("noseat");
}
function becomeMember(j: EnterResult): void {
  seat = seatById.get(j.seat ?? "") ?? null;
  sid = j.sid!;
  code = j.code ?? "";
  guests = j.guests;
  writeSaved({ key: seatKey!, sid });
  renderSeat();
  showView("order");
  if (step === "qty") renderQty();
  void refreshTickets();
}
/** 席に入る：続き → 注文画面。空いている → 人数を聞く。ほかのスマホが使用中 → 番号を聞く。同時に2回は走らせない */
let connecting: Promise<void> | null = null;
function connect(): Promise<void> {
  return (connecting ??= doConnect().finally(() => (connecting = null)));
}
async function doConnect(): Promise<void> {
  if (!seatKey) return showNoSeat(MSG.noQr, false);
  showView("loading");
  const saved = readSaved();
  const { reply, j } = await enter(saved?.key === seatKey ? { sid: saved.sid } : {});
  const d = decideConnect(reply, !!urlKey);
  if (d.go === "order") return becomeMember(j);
  if (d.go === "guests" || d.go === "join") {
    resetLocal();
    seat = seatById.get(j.seat ?? "") ?? null;
    return d.go === "guests" ? openGuestsScreen() : openJoinScreen();
  }
  // 保存した利用がもう使えないとき（鍵が無効・空き・使用中）は忘れる。通信失敗・不調では何も忘れない（「もう一度つなぐ」で続きに戻れる）
  if (!d.retry) {
    writeSaved(null);
    resetLocal();
  }
  showNoSeat(d.text, d.retry);
}

function renderSeat(): void {
  $("seat-label").hidden = !seat;
  $("seat-label").textContent = seat ? `${seat.label}${guests ? `・${guests}名` : ""}` : "";
}

// ---- 入口の人数の画面と、席に入った後の人数の変更（お席のモーダル）
/** 人数の部品。上限は設けない（椅子や座布団を足して座ることがある）。1〜8名はボタン、9名以上は＋−で */
const GUEST_BUTTONS = 8;
/** 1〜8名のボタンと「9名以上」。9名以上を押すと＋−の段に替わる。current の人数のボタンを押された状態で描く */
function renderGuestPicker(grid: HTMLElement, current: number | undefined, onPick: (n: number) => void): void {
  const showStepper = () => {
    let n = current && current > GUEST_BUTTONS ? current : GUEST_BUTTONS + 1;
    const out = h("output", { class: "guest-n" }, `${n}名`);
    const change = (d: number) => {
      n = Math.min(Math.max(n + d, 1), MAX_GUESTS);
      out.textContent = `${n}名`;
    };
    grid.replaceChildren(
      h(
        "div",
        { class: "guest-stepper" },
        h("button", { type: "button", class: "guest-btn", ariaLabel: "1人減らす", onclick: () => change(-1) }, "−"),
        out,
        h("button", { type: "button", class: "guest-btn", ariaLabel: "1人増やす", onclick: () => change(1) }, "＋"),
      ),
      h("button", { type: "button", class: "primary guest-ok", onclick: () => onPick(n) }, "この人数で決める"),
      h("button", { type: "button", class: "link guest-back", onclick: () => renderGuestPicker(grid, current, onPick) }, "← 1〜8名に戻る"),
    );
  };
  grid.replaceChildren(
    ...Array.from({ length: GUEST_BUTTONS }, (_, i) =>
      h("button", { type: "button", class: "guest-btn", ariaPressed: String(current === i + 1), onclick: () => onPick(i + 1) }, `${i + 1}名`),
    ),
    h("button", { type: "button", class: "guest-btn more", ariaPressed: String(!!current && current > GUEST_BUTTONS), onclick: showStepper }, `${GUEST_BUTTONS + 1}名以上`),
  );
}
function showError(id: string, text: string): void {
  const el = $(id);
  el.textContent = text;
  el.hidden = !text;
}
function openGuestsScreen(): void {
  $("guests-seat").textContent = seat?.label ?? "";
  showError("guests-error", "");
  renderGuestPicker($("guests-grid"), undefined, (n) => void startWithGuests(n));
  showView("guests");
}
function openJoinScreen(): void {
  $("join-seat").textContent = seat?.label ?? "";
  $("join-error").textContent = "";
  ($("join-code") as HTMLInputElement).value = "";
  showView("join");
}
/** 送信中の二度押しを無視する（入口の人数・番号・お席の人数変更で共用） */
let entryBusy = false;
async function startWithGuests(n: number): Promise<void> {
  if (entryBusy) return;
  entryBusy = true;
  try {
    const { reply, j } = await enter({ guests: n }); // sid は付けない（新しく始める道）
    const d = decideStart(reply);
    if ("stay" in d) return showError("guests-error", d.stay);
    if (d.go === "order") return becomeMember(j);
    if (d.go === "join") {
      resetLocal();
      return openJoinScreen();
    }
    if (d.go === "noseat") {
      writeSaved(null);
      showNoSeat(d.text, d.retry);
    }
  } finally {
    entryBusy = false;
  }
}
async function joinWithCode(value: string): Promise<void> {
  if (entryBusy) return;
  const c = toCodeDigits(value);
  $("join-error").textContent = "";
  if (c.length !== 4) {
    $("join-error").textContent = MSG.codeDigits;
    return;
  }
  entryBusy = true;
  try {
    const { reply, j } = await enter({ code: c });
    const d = decideJoin(reply);
    if ("stay" in d) {
      $("join-error").textContent = d.stay;
      return;
    }
    if (d.go === "order") return becomeMember(j);
    if (d.go === "guests") return openGuestsScreen(); // その間に会計済みになった
    if (d.go === "noseat") {
      writeSaved(null);
      showNoSeat(d.text, d.retry);
    }
  } finally {
    entryBusy = false;
  }
}
/** 見出しの席名を押すと開く：同じ席のほかのスマホの番号と、人数の変更 */
function openSeatSheet(): void {
  if (!sid || !seat) return void connect();
  $("seat-title").textContent = seat.label;
  $("seat-code").textContent = code;
  $("seat-guests-now").textContent = String(guests ?? "");
  showError("seat-error", "");
  renderGuestPicker($("seat-guests-grid"), guests, (n) => void changeGuests(n));
  openSheet("seat-sheet");
}
async function changeGuests(n: number): Promise<void> {
  if (entryBusy) return;
  if (!sid) return void connect();
  if (n === guests) return closeSheet("seat-sheet");
  entryBusy = true;
  try {
    const { reply, j } = await enter({ sid, guests: n });
    const d = decideChange(reply);
    if (typeof d === "object") return showError("seat-error", d.stay);
    if (d === "ended") {
      // この席の利用は終わっていた（会計済み・開け直し）。最初の画面へ
      writeSaved(null);
      resetLocal();
      void connect();
      return;
    }
    guests = j.guests;
    renderSeat();
    if (step === "qty") renderQty();
    closeSheet("seat-sheet");
    toast(`人数を ${guests}名にしました`);
  } finally {
    entryBusy = false;
  }
}

let step: "item" | "qty" = "item";
let picked: MenuItem | null = null;
let qty = 1;

// ---------------------------------------------------------------- 問いかけと例
const EXAMPLES = {
  item: ["皮ポン", "生ビール", "つくね", "やきとり"],
  batch: ["生ビール2つと枝豆", "ハイボ3杯、皮ポン2丁"],
};

/** 店員の吹き出しを描く。line を渡すと、問いかけの代わりにその返事を出す（直前の発話への応答） */
function renderStep(line = ""): void {
  const isStep = settings.input === "step";
  $("step-dots").hidden = !isStep && step === "item";
  $("dot-item").classList.toggle("on", step === "item");
  $("dot-qty").classList.toggle("on", step === "qty");
  $("qty-controls").hidden = step !== "qty";
  // 数の段では下の欄を少し低くする（カートの中身は出したまま、行数だけ減らす）
  document.body.classList.toggle("qty-step", step === "qty");
  $("item-form").hidden = !isStep || step !== "item";
  $("text-form").hidden = isStep || step !== "item";
  const pickedEl = $("picked");
  let examples: string[];
  let hint: string;
  // 数の段は、問いかけ・商品・数のボタンを1枚のパネルにまとめ、会話の吹き出しは隠す（1画面に収め、迷わせない）
  $("staff").hidden = step === "qty";
  if (step === "qty") $("you").hidden = true;
  if (step === "qty" && picked) {
    $("qty-question").textContent = line || `${picked.name}ですね。おいくつにしますか？`;
    // 数は声では聞かない（test で「いっぽん」→「日本」、「さんばい」→「上海」。短い発話は文脈がなく誤りやすい）
    hint = "下のボタンで数を選んでください。";
    // 数の段は1画面に収めたいので、商品は小さめの1行（名前は問いかけにも出ている）
    const sl = slangOf(picked);
    pickedEl.replaceChildren(
      tile(picked, "sm"),
      h("div", {}, h("div", { class: "name" }, picked.name), h("div", { class: "price" }, `${yen(picked.price)}${sl ? `・${sl}` : ""}`)),
    );
    examples = [];
    renderQty();
  } else if (isStep) {
    $("question").textContent = line || "ご注文の商品名をどうぞ";
    hint = "商品名だけを言ってください。「やきとり」など種類でも探せます。";
    examples = EXAMPLES.item;
  } else {
    $("question").textContent = line || "ご注文をまとめてどうぞ";
    // AmiVoice は前後の言葉から聞き取るので、単語だけより文で言ってもらうほうが正確（test：単語だけの「獺祭」→「ください」）
    hint = "店員さんに頼むように、商品と数を続けて言ってください。";
    examples = EXAMPLES.batch;
  }
  // 返事のときは説明を畳んで、画面を短くする（1画面に収めたい）。例はキーなしで試す人のために残す
  const replying = !!line;
  $("hint").textContent = replying ? "" : hint;
  $("hint").hidden = replying;
  $("examples").replaceChildren(
    ...examples.map((t) => h("button", { type: "button", class: "chip-btn", onclick: () => handleText(t) }, `「${t}」`)),
  );
  $("examples").setAttribute("aria-label", "例（タップで試せます）");
}

/** 数のボタン：0〜5。0 は取消（「やめる」と同じ。商品の段に戻る）。5 より多くは選べない（多すぎる注文を防ぐ。欲しければ分けて頼んでもらう） */
function renderQty(): void {
  $("qty-chips").replaceChildren(
    h("button", { type: "button", class: "qty-chip cancel", ariaLabel: "0（取消）", onclick: cancelQty }, h("span", {}, "0"), h("small", {}, "取消")),
    ...Array.from({ length: MAX_PER_ADD }, (_, i) =>
      h("button", {
        type: "button",
        class: "qty-chip",
        ariaPressed: String(qty === i + 1),
        ariaLabel: `${i + 1}つ`,
        onclick: () => setQty(i + 1),
      }, String(i + 1)),
    ),
  );
  if (picked) {
    const btn = $("qty-add");
    btn.replaceChildren(h("span", {}, `カートに入れる（${qty}つ）`), h("b", {}, yen(picked.price * qty)));
  }
  // 人数より多い数を選んだら、その場で知らせる（止めはしない。多すぎる注文の防止）
  const over = !!guests && qty > guests;
  $("qty-warn").hidden = !over;
  $("qty-note").hidden = over;
  if (over) $("qty-warn").textContent = `⚠ ${guests}名様より多い数です`;
}
function setQty(q: number): void {
  qty = Math.min(Math.max(Math.round(q), 1), MAX_PER_ADD);
  renderQty();
  if (guests && qty > guests) navigator.vibrate?.(60);
}
function cancelQty(): void {
  const name = picked?.name;
  hideHeard();
  goItem(name ? `${name}はやめました。ほかにご注文は？` : "");
}

function showChoices(title: string, items: MenuItem[]): void {
  $("choices-title").textContent = title;
  $("choices-title").hidden = !title;
  $("choices").replaceChildren(
    ...items.map((c) => h("button", { type: "button", class: "cand", onclick: () => goQty(c, 1) }, tile(c, "sm"), nameBlock(c))),
  );
  $("choices-box").hidden = items.length === 0;
}
function hideChoices(): void {
  $("choices-box").hidden = true;
  $("choices").replaceChildren();
}

function goQty(item: MenuItem, q: number): void {
  picked = item;
  step = "qty";
  hideChoices();
  setQty(q || 1);
  renderStep(
    q > MAX_PER_ADD
      ? `${item.name}は1回に ${MAX_PER_ADD} つまでです。残りは分けてどうぞ。`
      : q > 1
        ? `${item.name}を ${q} ですね。よろしければ赤いボタンを。`
        : "",
  );
  setStatus("");
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function goItem(line = ""): void {
  picked = null;
  step = "item";
  ($("item-input") as HTMLInputElement).value = "";
  hideChoices();
  renderStep(line);
  setStatus("");
}

// ---------------------------------------------------------------- 発話（または文字）の処理
/** 1品ずつの商品の段 */
function handleItemUtterance(written: string, spoken = ""): void {
  hideChoices();
  const d = decideItem(interpreter.interpret({ written, spoken }), written, spoken, menu);
  switch (d.kind) {
    case "multi":
      // 2品以上を一度に言われたら、まとめて言う の確認画面で受ける
      showBatchConfirm(written, d.result);
      setStatus("2品以上聞き取れたので、まとめて確認します。");
      return;
    case "item":
      goQty(byId.get(d.itemId)!, d.qty);
      return;
    case "category":
      renderStep(`${d.category}ですね。どれにしますか？`);
      showChoices("", menu.filter((m) => m.category === d.category));
      return;
    case "choices":
      renderStep("どちらでしょう？ 下から選ぶか、もう一度どうぞ。");
      showChoices("", d.itemIds.map((id) => byId.get(id)!).filter(Boolean));
      return;
    case "none":
      renderStep("すみません、メニューに見つかりませんでした。もう一度お願いします。");
  }
}

function handleUtterance(shown: string, written: string, spoken = ""): void {
  // 数の段はボタンだけ（マイクを隠している）。録音中に数の段へ移った場合の声は捨てる
  if (step === "qty") return;
  showHeard(shown);
  // 「オーダー」でカートを開く（厨房に通すときの言い方。画面では説明しない）。声だけでは送らず、注文ボタンを押してもらう
  if (isOrderWord(written, spoken)) {
    setStatus("");
    if (!activeCart(cart).length) renderStep("カートがまだ空です。先に商品をどうぞ。");
    else openSheet("cart-sheet");
    return;
  }
  if (settings.input === "batch") {
    setStatus("");
    const r = interpreter.interpret({ written, spoken });
    // 「やきとり」「のみもの」など種類の名前だけなら、まとめて言う方式でもその一覧から選ばせる（1品ずつと同じ判定）
    const d = decideItem(r, written, spoken, menu);
    if (d.kind === "category") {
      renderStep(`${d.category}ですね。どれにしますか？`);
      showChoices("", menu.filter((m) => m.category === d.category));
      return;
    }
    showBatchConfirm(shown, r);
  } else {
    setStatus("");
    handleItemUtterance(written, spoken);
  }
}

/** 例のタップや文字入力。音声と同じ道を通す */
function handleText(t: string): void {
  const exact = step === "item" ? byName.get(t) : undefined;
  if (exact) {
    showHeard(t);
    goQty(exact, 1);
  } else handleUtterance(t, t);
}

function addPicked(): void {
  if (!picked) return;
  const before = cart;
  const item = picked;
  cart = addToCart(cart, [{ itemId: item.id, qty }]);
  renderCart(true);
  toast(`${item.name} ×${qty} をカートに入れました`, { label: "取り消す", run: () => ((cart = before), renderCart()) });
  hideHeard();
  goItem(`${item.name} ×${qty}、カートに入れました。ほかにご注文は？`);
}

// ---------------------------------------------------------------- まとめて言う（確認画面）
function showBatchConfirm(heard: string, r: ParseResult): void {
  pending = toPending(heard, r);
  // まとめて言う方式でも 1品あたり 5 つまで（1品ずつの方式と同じ決まり）
  if (pending.lines.some((l) => l.qty > MAX_PER_ADD)) {
    pending = { ...pending, lines: pending.lines.map((l) => ({ ...l, qty: Math.min(l.qty, MAX_PER_ADD) })) };
    toast(`1回に ${MAX_PER_ADD} つまでです。残りは分けてどうぞ。`);
  }
  renderPending();
  $("confirm").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderPending(): void {
  const sec = $("confirm");
  if (!pending) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  const list = $("pending");
  list.replaceChildren();
  for (const l of pending.lines) {
    if (l.itemId) {
      const item = byId.get(l.itemId)!;
      list.append(
        h(
          "li",
          { class: "line" },
          tile(item, "sm"),
          h("div", {}, h("div", { class: "name" }, item.name), h("div", { class: "price" }, yen(item.price)), h("button", { type: "button", class: "link", onclick: () => update(removePendingLine(pending!, l.key)) }, "取り消す")),
          l.qtySaid ? qtyControl(l.qty, (q) => update(setPendingQty(pending!, l.key, Math.min(q, MAX_PER_ADD))), item.name) : h("span", { class: "qty-what" }, "数は？"),
          // 数が聞き取れなかった（言われなかった）行は、数だけをボタンで聞き直す。初期値は 1 なので合っていれば触らなくてよい
          l.qtySaid ? "" : askQty(l.key, l.qty, item.name),
        ),
      );
    } else {
      const cands = l.candidates.map((id) => byId.get(id)!).filter(Boolean);
      list.append(
        h(
          "li",
          { class: "line ambiguous" },
          h("div", { class: "ask" }, l.qtySaid ? `どれですか？（${l.qty}つ）` : "どれですか？"),
          h("div", { class: "cands" }, ...cands.map((c) => h("button", { type: "button", class: "cand", onclick: () => update(chooseCandidate(pending!, l.key, c.id)) }, tile(c, "sm"), nameBlock(c)))),
          h("button", { type: "button", class: "link", onclick: () => update(removePendingLine(pending!, l.key)) }, "どれでもない"),
        ),
      );
    }
  }
  const note = $("pending-note");
  const unresolved = unresolvedCount(pending);
  if (pending.cancel && pending.lines.length === 0) note.textContent = "取り消しと聞き取りました。何も追加しません。";
  else if (pending.lines.length === 0) note.textContent = "メニューの商品が見つかりませんでした。言い直してください。";
  else if (unresolved) note.textContent = `候補から選んでください（残り${unresolved}件）。`;
  else note.textContent = "";
  const unsaid = pending.lines.filter((l) => !l.qtySaid).length;
  if (unsaid) note.textContent += `${note.textContent ? " " : ""}数を言わなかった商品は 1 です。違えば押してください。`;
  // 商品にしなかった断片を見せる（数量の付け間違いに気づけるように）
  const FILLER = /^(それから|それと|あとは?|と|を|で|お?願いします|おねがいします|ください|下さい)+$/;
  const skipped = pending.rejected.map((s) => s.replace(/[_、。\s]/g, "")).filter((s) => s.length >= 2 && !FILLER.test(s));
  if (skipped.length) note.textContent += `${note.textContent ? " " : ""}商品にしなかった部分: ${skipped.map((s) => `「${s}」`).join("")}`;
  note.classList.toggle("warn", unresolved > 0 || pending.lines.length === 0 || skipped.length > 0);
  ($("add") as HTMLButtonElement).disabled = pending.lines.length === 0 || unresolved > 0;
  // 商品が1つも見つからなかったときは、確かめるものが無いので「これでよろしいですか？」と「カートに入れる」を出さない
  $("confirm-title").hidden = pending.lines.length === 0;
  $("add").hidden = pending.lines.length === 0;

  function update(p: Pending) {
    pending = p;
    renderPending();
  }
  /** 数のボタン 0〜5（0 は取消＝その行を消す）。数の段と同じ並び */
  function askQty(key: number, qty: number, name: string): HTMLElement {
    return h(
      "div",
      { class: "qty-chips ask-qty", role: "group", ariaLabel: `${name}の数` },
      h("button", { type: "button", class: "qty-chip cancel", ariaLabel: "0（取消）", onclick: () => update(setPendingQty(pending!, key, 0)) }, h("span", {}, "0"), h("small", {}, "取消")),
      ...Array.from({ length: MAX_PER_ADD }, (_, i) =>
        h("button", { type: "button", class: "qty-chip", ariaPressed: String(qty === i + 1), ariaLabel: `${i + 1}つ`, onclick: () => update(setPendingQty(pending!, key, i + 1)) }, String(i + 1)),
      ),
    );
  }
}

// ---------------------------------------------------------------- 「よろこんでー！！！」
/** build-web.ts が web/sounds/ にある音声のファイル名を埋め込む（無ければ空） */
declare const __SOUNDS__: string[];
const SOUNDS = new Set(typeof __SOUNDS__ === "undefined" ? [] : __SOUNDS__);
/** 注文が通ったら店員の掛け声。web/sounds/yorokonde.mp3 があればそれを、無ければブラウザの読み上げで */
function cheer(): void {
  try {
    if (SOUNDS.has("yorokonde.mp3")) {
      void new Audio("sounds/yorokonde.mp3").play().catch(() => {});
      return;
    }
    const u = new SpeechSynthesisUtterance("よろこんでー！");
    u.lang = "ja-JP";
    u.rate = 1.1;
    u.pitch = 1.2;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch {
    /* 声が出せなくても注文は通っている */
  }
}

// ---------------------------------------------------------------- カート・注文
function renderCart(bump = false): void {
  const list = $("cart");
  list.replaceChildren(
    ...cart.map((c) => {
      const item = byId.get(c.itemId)!;
      return h(
        "li",
        // 0 にした行は残して薄く出す（＋で戻せる。カートの画面を閉じると消える）
        { class: c.qty === 0 ? "line zero" : "line" },
        tile(item, "sm"),
        nameBlock(item, { price: c.qty === 0 ? "注文しません（＋で戻せます）" : `${yen(item.price)} × ${c.qty} = ${yen(item.price * c.qty)}` }),
        qtyControl(c.qty, (q) => {
          // カートの「＋」でも 5 を超えて増やせない（分けて入れた結果 5 を超えている分は、減らすことだけできる）
          cart = setCartQty(cart, c.itemId, Math.min(q, Math.max(MAX_PER_ADD, c.qty)));
          renderCart();
        }, item.name),
      );
    }),
  );
  const active = activeCart(cart);
  const total = cartTotal(active, byId);
  const count = active.reduce((s, c) => s + c.qty, 0);
  $("cart-empty").hidden = cart.length > 0;
  $("total").textContent = yen(total);
  $("cart-total").textContent = yen(total);
  $("cart-count").textContent = `${count}点`;
  ($("order") as HTMLButtonElement).disabled = ordering || active.length === 0;
  ($("cart-bar") as HTMLButtonElement).disabled = active.length === 0;
  // 下の欄にカートの中身をいつも並べる。新しく入れたものが最後に来るので、そこまで送る
  const mini = $("cart-mini");
  mini.replaceChildren(
    ...(active.length
      ? active.map((c) => {
          const item = byId.get(c.itemId)!;
          return h(
            "li",
            { onclick: () => openSheet("cart-sheet") },
            h("span", { class: "cd-name" }, item.name),
            h("span", { class: "cd-qty" }, `×${c.qty}`),
            h("span", { class: "cd-price" }, yen(item.price * c.qty)),
          );
        })
      : [h("li", { class: "cd-empty" }, "まだ何も入っていません")]),
  );
  mini.scrollTop = mini.scrollHeight;
  const dock = $("cart-dock");
  if (bump) {
    dock.classList.remove("bump");
    void dock.offsetWidth; // アニメーションをやり直す
    dock.classList.add("bump");
  }
}


async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
}

async function placeOrder(confirmedHeavy = false): Promise<void> {
  if (ordering) return;
  const active = activeCart(cart);
  if (!active.length) return;
  if (!sid || !guests) {
    closeSheet("cart-sheet");
    void connect();
    return;
  }
  const total = cartTotal(active, byId);
  const lines = active.map(({ itemId, qty }) => ({ itemId, qty }));
  // 1つの商品を人数より多く頼んでいたら、一度確かめる（押し間違い・いたずらの防止。厨房の伝票にも印が出る）
  const heavy = heavyLines(lines, guests);
  if (!confirmedHeavy && heavy.length) {
    const what = heavy.map((l) => `${byId.get(l.itemId)?.name ?? l.itemId} ${l.qty}つ`).join("、");
    $("heavy-text").textContent = `${guests}名様で ${what} のご注文です。人数より多い数ですが、このまま注文しますか？`;
    closeSheet("cart-sheet");
    openSheet("heavy-sheet");
    return;
  }
  const btn = $("order") as HTMLButtonElement;
  ordering = true;
  btn.disabled = true;
  btn.textContent = "送信しています…";
  try {
    const r = await postJson("/api/orders", { sid, lines });
    if (r.status === 403) {
      // 会計済み・開け直しで席の利用が終わっていた
      ordering = false;
      btn.disabled = false;
      btn.textContent = "この内容で注文する";
      void refreshTickets();
      return;
    }
    if (r.status !== 201) throw new Error(`HTTP ${r.status}`);
  } catch {
    ordering = false;
    btn.disabled = false;
    btn.textContent = "この内容で注文する";
    toast("送信できませんでした。電波を確かめて、もう一度押してください。");
    return;
  }
  ordering = false;
  btn.textContent = "この内容で注文する";
  cheer();
  $("done-lines").replaceChildren(
    ...active.map((l) => {
      const item = byId.get(l.itemId)!;
      return h("li", {}, h("span", {}, `${item.name} ×${l.qty}`), h("span", {}, yen(item.price * l.qty)));
    }),
    h("li", { class: "sum" }, h("span", {}, "合計（税込）"), h("span", {}, yen(total))),
  );
  cart = [];
  renderCart();
  void refreshTickets();
  closeSheet("cart-sheet");
  openSheet("done-sheet");
  hideHeard();
  goItem("");
}

/** 自分の席の伝票を取り直す。会計済み・開け直しで席の利用が終わっていたら、最初からやり直す */
async function refreshTickets(): Promise<void> {
  if (sid) {
    try {
      const r = await fetch(`/api/session/${encodeURIComponent(sid)}/tickets`);
      const j = r.ok ? ((await r.json()) as { closed: boolean; guests?: number; tickets: Ticket[] }) : null;
      if (r.status === 404 || j?.closed) {
        writeSaved(null);
        resetLocal();
        void connect();
        return;
      }
      if (j) {
        serverTickets = j.tickets;
        // ほかの端末が人数を変えていたら取り込む（お席のシートが開いていても、＋−の段は描き直さない）
        if (j.guests !== undefined && j.guests !== guests) {
          guests = j.guests;
          renderSeat();
          if (step === "qty") renderQty();
          if (($("seat-sheet") as HTMLDialogElement).open) $("seat-guests-now").textContent = String(guests);
        }
      }
    } catch {
      /* 取れなければ前の表示のまま */
    }
  }
  renderOrders();
}

const STATUS_TEXT: Record<Ticket["kind"], [string, string]> = {
  order: ["準備中", "お出ししました"],
  call: ["お呼びしています", "対応しました"],
  check: ["お会計をお知らせ済み", "対応しました"],
};

function renderOrders(): void {
  const list = serverTickets;
  const orderTickets = list.filter((t) => t.kind === "order");
  const sumOf = (t: Ticket) => t.lines.reduce((s, l) => s + (byId.get(l.itemId)?.price ?? 0) * l.qty, 0);
  $("orders").replaceChildren(
    ...list
      .slice()
      .reverse()
      .map((t) =>
        h(
          "li",
          { class: `ticket ${t.status}` },
          h(
            "div",
            { class: "ticket-head" },
            h("time", {}, new Date(t.createdAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })),
            h("span", { class: `badge ${t.status}` }, STATUS_TEXT[t.kind][t.status === "open" ? 0 : 1]),
          ),
          t.kind === "order"
            ? h("div", {}, `${t.lines.map((l) => `${byId.get(l.itemId)?.name ?? l.itemId} ×${l.qty}`).join("、")}（${yen(sumOf(t))}）`)
            : h("div", {}, t.kind === "call" ? "店員の呼び出し" : "お会計"),
        ),
      ),
  );
  $("orders-empty").hidden = list.length > 0;
  const ordered = yen(orderTickets.reduce((s, t) => s + sumOf(t), 0));
  $("orders-total").textContent = ordered;
  // 見出しの「履歴」ボタンに、これまでの注文の合計をいつも出す
  $("hist-total").textContent = ordered;
}

/** 店員を呼ぶ・お会計。押し間違いで呼ばないよう、一度だけ確かめる */
let callKind: "call" | "check" = "call";
function askCall(kind: "call" | "check"): void {
  if (!sid) return void connect();
  callKind = kind;
  $("call-title").textContent = kind === "call" ? "🔔 店員を呼ぶ" : "💴 お会計";
  $("call-text").textContent = kind === "call" ? "店員を呼びますか？" : "お会計をお願いしますか？";
  $("call-ok").textContent = kind === "call" ? "呼ぶ" : "お願いする";
  // 店員を呼ぶときだけ用件を付けられる（2階の座敷など、呼んでも何の用か伝わりにくい席のため）
  $("call-note-box").hidden = kind !== "call";
  $("call-note-demo").hidden = appMode() !== "demo";
  ($("call-note") as HTMLInputElement).value = "";
  $("call-status").textContent = "";
  noteFailed = false;
  $("call-presets").replaceChildren(
    ...CALL_PRESETS.map((p) => h("button", { type: "button", onclick: () => addNote(p) }, p)),
  );
  openSheet("call-sheet");
}
/** よくある用件（短い言葉は声より確実。評価で、単語だけの発話は誤りやすかった） */
const CALL_PRESETS = ["お水", "取り皿", "おしぼり", "お箸", "お皿を下げて", "注文の相談"];
function addNote(text: string): void {
  const el = $("call-note") as HTMLInputElement;
  const cur = el.value.trim();
  if (cur.split("、").includes(text)) return;
  el.value = (cur ? `${cur}、${text}` : text).slice(0, 60);
}
async function callStaff(kind: "call" | "check"): Promise<void> {
  if (calling) return;
  calling = true;
  try {
    await callStaffOnce(kind);
  } finally {
    calling = false;
  }
}
async function callStaffOnce(kind: "call" | "check"): Promise<void> {
  // 話し終えて自動で止まった直後は、まだ AmiVoice の返事を待っている。用件が欄に入るまで待ってから送る
  const ok = $("call-ok") as HTMLButtonElement;
  ok.disabled = true;
  try {
    if (recorder.recording) await stopRecording("manual");
    if (recognizing) {
      ok.textContent = "聞き取り中…";
      await recognizing;
    }
  } finally {
    ok.disabled = false;
    ok.textContent = kind === "call" ? "呼ぶ" : "お願いする";
  }
  // 話した用件が聞き取れなかったのに、用件なしで呼んでしまわない（理由はシートに出ている）
  // もう一度［呼ぶ］を押せば、用件なしで呼べる
  if (kind === "call" && noteFailed && !($("call-note") as HTMLInputElement).value.trim()) {
    noteFailed = false;
    $("call-status").textContent = "用件が聞き取れませんでした。もう一度 🎤 か、このまま［呼ぶ］。";
    return;
  }
  const note = kind === "call" ? ($("call-note") as HTMLInputElement).value.trim() : "";
  try {
    const r = await postJson("/api/calls", { sid, kind, ...(note ? { note } : {}) });
    if (r.status === 403) {
      closeSheet("call-sheet");
      void refreshTickets();
      return;
    }
    if (r.status !== 201) throw new Error(`HTTP ${r.status}`);
  } catch {
    toast("送信できませんでした。もう一度押してください。");
    return;
  }
  closeSheet("call-sheet");
  void refreshTickets();
  toast(kind === "call" ? "お呼びしました。少々お待ちください。" : "お会計をお知らせしました。少々お待ちください。");
}

// ---------------------------------------------------------------- メニュー（カテゴリのタブつき）
function renderMenu(): void {
  const body = $("menu");
  body.replaceChildren(
    ...CATS.flatMap((cat, i) => [
      h("h3", { class: "menu-cat", id: `cat-${i}` }, `${CATEGORY_LOOK[cat]?.icon ?? ""} ${cat}`),
      ...menu
        .filter((m) => m.category === cat)
        .map((m) =>
          h(
            "button",
            {
              type: "button",
              class: "menu-item",
              onclick: () => {
                closeSheet("menu-sheet");
                hideHeard();
                goQty(m, 1);
              },
            },
            tile(m, "sm"),
            h("div", {}, h("div", { class: "name" }, m.name), ...(hasKanji(m.name) ? [h("div", { class: "yomi" }, m.reading.replace(/\s+/g, ""))] : []), ...(m.slang?.length ? [h("div", { class: "slang" }, slangOf(m))] : [])),
            h("span", { class: "price" }, yen(m.price)),
          ),
        ),
    ]),
  );
  const tabs = $("cat-tabs");
  tabs.replaceChildren(
    ...CATS.map((cat, i) =>
      h("button", {
        type: "button",
        onclick: () => {
          const target = $(`cat-${i}`);
          body.scrollTo({ top: target.offsetTop - body.offsetTop, behavior: "smooth" });
        },
      }, cat),
    ),
  );
  // 見えているカテゴリのタブを強調する
  body.addEventListener("scroll", () => {
    let cur = 0;
    CATS.forEach((_, i) => {
      if ($(`cat-${i}`).offsetTop - body.offsetTop - 40 <= body.scrollTop) cur = i;
    });
    [...tabs.children].forEach((b, i) => b.setAttribute("aria-current", String(i === cur)));
  });
  tabs.firstElementChild?.setAttribute("aria-current", "true");
  $("menu-options").replaceChildren(...menu.map((m) => h("option", { value: m.name, label: `${m.category}・${yen(m.price)}` })));
}

// ---------------------------------------------------------------- 認識
async function recognizeAndShow(audio: Blob): Promise<void> {
  const target = micTarget;
  const setStatus = micStatus;
  setStatus("聞き取っています…", "busy");
  const mic = micEl();
  mic.classList.add("busy");
  micLabel("聞き取り中");
  try {
    const key = await keys.key();
    // 用件はメニューの注文ではないので、商品名の単語登録は送らない
    const usePw = settings.profileWords && target === "order";
    const heard: Heard = await recognize(audio, key, { profileWords: usePw ? PROFILE_WORDS : undefined });
    const shown = heard.text || heard.written;
    if (!shown.replace(/[\s、。_]/g, "")) {
      setStatus("聞き取れませんでした。もう一度どうぞ。", "error");
      return;
    }
    if (target === "note") {
      // 送る前にお客さんが確かめて直せるよう、欄に入れるだけ（すぐには送らない）
      ($("call-note") as HTMLInputElement).value = [...shown.replace(/[。_]+$/g, "")].slice(0, 60).join("");
      setStatus("よければ［呼ぶ］。違えば直すか、もう一度 🎤。");
      return;
    }
    handleUtterance(shown, heard.written, heard.spoken);
  } catch (e) {
    if (e instanceof RecognizeError && e.code === "limit") {
      // デモの上限に当たった。自分のキーに切り替えてもらう
      setStatus(e.message, "error");
      settings = { ...settings, mode: "byok" };
      if (health) health = { ...health, keyIssuing: false };
      renderBanner();
      openSettings();
    } else if (e instanceof RecognizeError && e.code === "nosession") {
      setStatus(e.message, "error");
      void connect();
    } else if (e instanceof RecognizeError && /authorization/i.test(e.message)) {
      keys.reset();
      setStatus("APIキーが無効です。設定を確認してください。", "error");
    } else if (e instanceof RecognizeError && !APP_ERROR_CODES.has(e.code)) {
      // AmiVoice の失敗（英語の文）はお客さんに見せず、日本語にする。元の文は開発者向けにコンソールへ
      console.warn("AmiVoice:", e.code, e.message);
      setStatus(friendlyError(e.message), "error");
    } else if (e instanceof RecognizeError) setStatus(e.message, "error");
    else {
      // 通信の失敗・時間切れ（英語の文）はお客さんに見せない
      console.warn("recognize:", e);
      setStatus("通信できませんでした。もう一度どうぞ。", "error");
    }
  } finally {
    mic.classList.remove("busy");
    micLabel("押して話す");
  }
}

// ---------------------------------------------------------------- 録音（押して話す。黙ったら自動で止まる。もう一度押しても止まる）
const recorder = new Recorder();
let vadTimer = 0;
/** AmiVoice の返事を待っている間の処理（店員を呼ぶの［呼ぶ］は、これが終わってから送る） */
let recognizing: Promise<void> | null = null;
/** このアプリ自身が付けた失敗の種類（日本語の文をそのまま見せてよい）。それ以外は AmiVoice の失敗 */
const APP_ERROR_CODES = new Set(["nokey", "limit", "nosession", "disabled", "issue"]);
/** 録音の行き先：注文（下のマイク）か、店員を呼ぶときの用件（呼び出しのシートのマイク） */
type MicTarget = "order" | "note";
let micTarget: MicTarget = "order";
const micEl = (): HTMLElement => $(micTarget === "note" ? "call-mic" : "mic");
/** 用件の聞き取りが失敗したまま（欄が空）か。［呼ぶ］で用件なしに送ってしまわないように */
let noteFailed = false;
function micStatus(text: string, kind?: Parameters<typeof setStatus>[1]): void {
  if (micTarget === "note") {
    $("call-status").textContent = text;
    if (kind === "error") noteFailed = true;
    else if (kind !== "busy") noteFailed = false;
  }
  else setStatus(text, kind);
}
function micLabel(text: string): void {
  if (micTarget === "order") $("mic-label").textContent = text;
}
let audioCtx: AudioContext | null = null;

/** 開始・終了の合図音と振動（音声アシスタントのように、いつ話せばよいか分かるように） */
function cue(kind: "start" | "stop"): void {
  try {
    navigator.vibrate?.(kind === "start" ? 30 : [20, 40, 20]);
    audioCtx ??= new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = kind === "start" ? 880 : 660;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.08, audioCtx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.15);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.16);
  } catch {
    /* 合図が出せなくても録音はできる */
  }
}

async function toggleRecording(target: MicTarget = "order"): Promise<void> {
  if (micEl().classList.contains("busy")) return;
  if (recorder.recording) {
    await stopRecording("manual");
    return;
  }
  micTarget = target;
  const mic = micEl();
  const setStatus = micStatus;
  if (!hasKey()) {
    setStatus("声で注文するには APIキーの設定が必要です。", "error");
    openSettings();
    return;
  }
  if (!Recorder.supported()) {
    setStatus("このブラウザは録音に対応していません。文字かメニューから選んでください。", "error");
    return;
  }
  if (!window.isSecureContext) {
    setStatus("録音には HTTPS が必要です。", "error");
    return;
  }
  try {
    mic.classList.add("busy");
    setStatus("マイクを準備中…", "busy");
    await recorder.start();
  } catch (e) {
    mic.classList.remove("busy");
    recorder.release();
    setStatus(e instanceof DOMException && e.name === "NotAllowedError" ? "マイクの使用が許可されていません。ブラウザの設定で許可してください。" : "マイクを開けませんでした。", "error");
    return;
  }
  mic.classList.remove("busy");
  mic.classList.add("recording");
  cue("start");
  micLabel("どうぞ（話し終えると自動で止まります）");
  setStatus("");
  const vad = new SilenceDetector();
  const t0 = performance.now();
  vadTimer = window.setInterval(() => {
    const lv = recorder.level();
    mic.style.setProperty("--lv", lv.toFixed(2));
    const r = vad.feed(lv, performance.now() - t0);
    if (r === "stop" || r === "max") void stopRecording("auto");
    else if (r === "no-speech") void stopRecording("silent");
  }, 50);
}

/** 録音を止めて認識する。止め始めた時点から認識が終わるまでを recognizing として見せる（［呼ぶ］がこれを待つ） */
async function stopRecording(why: "manual" | "auto" | "silent"): Promise<void> {
  const p = stopAndRecognize(why);
  recognizing = p;
  try {
    await p;
  } finally {
    if (recognizing === p) recognizing = null;
  }
}
async function stopAndRecognize(why: "manual" | "auto" | "silent"): Promise<void> {
  window.clearInterval(vadTimer);
  const mic = micEl();
  const setStatus = micStatus;
  mic.classList.remove("recording");
  mic.style.setProperty("--lv", "0");
  micLabel("押して話す");
  if (!recorder.recording) return;
  const blob = await recorder.stop();
  cue("stop");
  if (why === "silent") {
    setStatus("声が聞こえませんでした。マイクに近づいて、もう一度どうぞ。", "error");
    return;
  }
  if (blob.size < 1000) {
    setStatus("録音が短すぎました。もう一度どうぞ。", "error");
    return;
  }
  await recognizeAndShow(blob);
}

// ---------------------------------------------------------------- 設定
/** 設定画面の「APIキー」の欄。モードで出し分ける */
async function refreshServerState(): Promise<void> {
  health = (await fetchHealth()) ?? health;
  const m = appMode();
  $("key-section").hidden = m === "store";
  $("key-choice").hidden = m !== "demo";
  $("local-note").hidden = m !== "local";
  const left = health?.demoLeft ?? 0;
  $("server-state").textContent = health?.keyIssuing
    ? `作者の負担で試せます（今月の残り 約${left}回）。回数を超えたら、ご自分の APIキーを入れてください。`
    : "いまはデモの枠を使えません。ご自分の APIキーを入れてください。";
  syncModeFields();
}
const checkedValue = (name: string) => (document.querySelector(`input[name="${name}"]:checked`) as HTMLInputElement).value;
function syncModeFields(): void {
  const demo = appMode() === "demo";
  const mode = checkedValue("mode");
  $("byok-fields").hidden = !demo || mode !== "byok";
  $("server-fields").hidden = !demo || mode !== "server";
}
function openSettings(): void {
  (document.querySelector(`input[name="mode"][value="${settings.mode}"]`) as HTMLInputElement).checked = true;
  (document.querySelector(`input[name="input"][value="${settings.input}"]`) as HTMLInputElement).checked = true;
  ($("byok-key") as HTMLInputElement).value = settings.byokKey;
  ($("remember") as HTMLInputElement).checked = settings.remember;
  ($("profile-words") as HTMLInputElement).checked = settings.profileWords;
  syncModeFields();
  void refreshServerState();
  openSheet("settings");
}
function saveSettings(): void {
  const input = checkedValue("input") as Settings["input"];
  const inputChanged = input !== settings.input;
  settings = {
    ...settings,
    mode: checkedValue("mode") as Settings["mode"],
    byokKey: ($("byok-key") as HTMLInputElement).value.trim(),
    remember: ($("remember") as HTMLInputElement).checked,
    profileWords: ($("profile-words") as HTMLInputElement).checked,
    input,
  };
  keys.reset();
  persistSettings(settings);
  renderBanner();
  if (inputChanged) {
    pending = null;
    renderPending();
    hideHeard();
    goItem("");
  }
  setStatus("設定を保存しました。");
}
let bannerClosed = false;
function renderBanner(): void {
  // store・local はキーの準備をお客さんに求めない（サーバー側の問題なので帯は出さない）
  $("setup-banner").hidden = hasKey() || bannerClosed || appMode() !== "demo";
}

// ---------------------------------------------------------------- 配線
$("mic").addEventListener("click", () => void toggleRecording("order"));
$("call-mic").addEventListener("click", () => void toggleRecording("note"));
// 注文の文字入力欄にいる間は body.typing（下の欄を隠す）。キーボードで縮んだ画面でも入力欄が見えるように
for (const id of ["text-input", "item-input"]) {
  const el = $(id);
  el.addEventListener("focus", () => {
    document.body.classList.add("typing");
    window.setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 300);
  });
  el.addEventListener("blur", () => document.body.classList.remove("typing"));
}
$("toggle-text").addEventListener("click", () => {
  const panel = $("text-panel");
  panel.hidden = !panel.hidden;
  $("toggle-text").setAttribute("aria-pressed", String(!panel.hidden));
  if (!panel.hidden) (settings.input === "step" ? $("item-input") : $("text-input")).focus();
});
$("open-menu").addEventListener("click", () => openSheet("menu-sheet"));
$("cart-bar").addEventListener("click", () => openSheet("cart-sheet"));
// カートの画面を閉じたら、0 にした行を消す（開いている間は ＋ で戻せる）
$("cart-sheet").addEventListener("close", () => {
  if (cart.some((c) => c.qty === 0)) {
    cart = activeCart(cart);
    renderCart();
  }
});
$("open-history").addEventListener("click", () => {
  void refreshTickets();
  openSheet("history-sheet");
});
$("call-staff").addEventListener("click", () => askCall("call"));
$("call-check").addEventListener("click", () => askCall("check"));
$("call-ok").addEventListener("click", () => void callStaff(callKind));
$("seat-label").addEventListener("click", openSeatSheet);
$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void joinWithCode(($("join-code") as HTMLInputElement).value);
});
$("noseat-retry").addEventListener("click", () => void connect());
$("heavy-back").addEventListener("click", () => {
  closeSheet("heavy-sheet");
  openSheet("cart-sheet");
});
$("heavy-ok").addEventListener("click", () => {
  closeSheet("heavy-sheet");
  void placeOrder(true);
});
$("open-settings").addEventListener("click", openSettings);
$("banner-settings").addEventListener("click", openSettings);
$("banner-close").addEventListener("click", () => {
  bannerClosed = true;
  renderBanner();
});
$("item-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = ($("item-input") as HTMLInputElement).value.trim();
  if (t) handleText(t);
});
// 候補一覧（datalist）から選んだら、決定を押さなくても進む
$("item-input").addEventListener("change", () => {
  const exact = byName.get(($("item-input") as HTMLInputElement).value.trim());
  if (exact) handleText(exact.name);
});
$("text-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = ($("text-input") as HTMLInputElement).value.trim();
  if (t) handleUtterance(t, t);
});
$("qty-add").addEventListener("click", addPicked);
$("file-input").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  closeSheet("settings");
  if (f) void recognizeAndShow(f);
  (e.target as HTMLInputElement).value = "";
});
$("retry").addEventListener("click", () => {
  pending = null;
  renderPending();
  hideHeard();
  void toggleRecording();
});
$("add").addEventListener("click", () => {
  if (!pending || unresolvedCount(pending)) return;
  const before = cart;
  const n = pending.lines.length;
  cart = addToCart(cart, pending.lines);
  pending = null;
  renderPending();
  renderCart(true);
  hideHeard();
  toast(`${n}品をカートに入れました`, { label: "取り消す", run: () => ((cart = before), renderCart()) });
  goItem("カートに入れました。ほかにご注文は？");
});
$("order").addEventListener("click", () => void placeOrder());
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => (b.closest("dialog") as HTMLDialogElement).close()));
// シートの外側（背景）をタップしたら閉じる
document.querySelectorAll("dialog.sheet").forEach((d) =>
  d.addEventListener("click", (e) => {
    if (e.target === d) (d as HTMLDialogElement).close();
  }),
);
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", syncModeFields));
$("settings-form").addEventListener("submit", (e) => {
  if ((e as SubmitEvent).submitter?.id === "save-settings") saveSettings();
});

// 下の操作欄の高さに合わせて、本文の下の余白を変える（操作欄に隠れないように）
new ResizeObserver(([e]) => document.documentElement.style.setProperty("--dock-h", `${Math.ceil(e!.target.getBoundingClientRect().height)}px`)).observe($("dock"));

renderMenu();
renderCart();
renderSeat();
renderOrders();
renderStep();
renderBanner();
// 提供済み・会計済みを画面に映すため、開いている間は 20 秒ごとに自分の席の伝票を取り直す
window.setInterval(() => {
  if (sid && document.visibilityState === "visible") void refreshTickets();
}, 20_000);
document.addEventListener("visibilitychange", () => {
  if (sid && document.visibilityState === "visible") void refreshTickets();
});
// 席札の QR から開いたら、席に入る（人数を聞く／番号を聞く／続き）
void connect();
void loadHealth();
