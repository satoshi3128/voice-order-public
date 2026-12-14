// 印刷用ページ（print.html）の席札に QR を描く。行き先は「このページを開いた場所 + /?t=<席札の鍵>」。
// 鍵は推測できない文字列で、URL から席番号は分からない（いたずら対策。worker/store.ts）。
// 鍵は厨房の合言葉（KITCHEN_TOKEN）を設定していれば、それを知る人だけが取れる（/api/seat-links）。
// 別の場所に向けたいときは print.html?base=https://example.com で開く。
import qrcode from "qrcode-generator";
import { initModeBadge } from "./mode.ts";

const TOKEN_KEY = "voice-order.kitchen-token"; // 厨房の画面と同じ
const param = new URLSearchParams(location.search).get("base");
const base = (param && /^https?:\/\//.test(param) ? param : location.origin).replace(/\/+$/, "");
const baseEl = document.getElementById("qr-base");
if (baseEl) baseEl.textContent = `${base}/?t=…`;

function token(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function note(text: string): void {
  for (const el of document.querySelectorAll<HTMLElement>("[data-seat]")) {
    el.textContent = text;
    el.classList.add("qr-missing");
  }
}

async function draw(): Promise<void> {
  let keys: Record<string, string>;
  try {
    const t = token();
    const r = await fetch("/api/seat-links", { headers: t ? { authorization: `Bearer ${t}` } : {} });
    if (r.status === 401) {
      const entered = prompt("席札の QR を作るには、厨房の合言葉を入れてください");
      if (entered) {
        try {
          sessionStorage.setItem(TOKEN_KEY, entered.trim());
        } catch {
          /* 保存できなければ毎回聞く */
        }
        return draw();
      }
      return note("厨房の合言葉が要ります");
    }
    if (!r.ok) return note("このサーバーでは注文の受付が無効です");
    keys = ((await r.json()) as { keys: Record<string, string> }).keys;
  } catch {
    return note("QR を作れませんでした（サーバーにつながりません）");
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-seat]")) {
    const key = keys[el.dataset.seat!];
    if (!key) continue;
    const url = `${base}/?t=${encodeURIComponent(key)}`;
    const qr = qrcode(0, "M"); // 0 = 長さに合わせて自動。M = 15% 程度の汚れ・欠けに耐える
    qr.addData(url);
    qr.make();
    // 画面で見るときは札を押せばその席を開ける（デモ用。印刷には影響しない）
    const a = document.createElement("a");
    a.href = url;
    a.title = url;
    a.innerHTML = qr.createSvgTag({ margin: 2, scalable: true });
    el.replaceChildren(a);
  }
}

void draw();
void initModeBadge();
