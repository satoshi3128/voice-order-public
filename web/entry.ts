// 席に入るまでの判定（DOM に依存しない。test/entry.test.ts で確かめる）。
// main.ts はこの結果に従って画面を切り替えるだけ。
export const MSG = {
  noQr: "席に置いてある札の QR コードから開くと、ご注文いただけます。",
  offline: "お店につながりませんでした。電波を確かめてください。",
  badKey: "この QR コードは使えません。お店の人に声をかけてください。",
  unavailable: "ただいまご注文を受け付けられません。お店の人に声をかけてください。",
  codeDigits: "4けたの数字を入れてください。",
  pressAgainOffline: "お店につながりませんでした。もう一度押してください。",
  codeWrong: "番号がちがいます。もう一度お確かめください。",
  codeLocked: "番号を何度もまちがえたため、参加できません。お店の人に声をかけてください。",
  retry: "うまくいきませんでした。もう一度押してください。",
} as const;

/** POST /api/session の結果。通信できなかった（例外・時間切れ）は "network" */
export type Reply = { status: number; state?: string } | "network";
/** 次に出す画面 */
export type Go = { go: "order" } | { go: "guests" } | { go: "join" } | { go: "noseat"; text: string; retry: boolean };
/** 今の画面のまま、この文をエラー行に出す */
export type Stay = { stay: string };

const noseat = (text: string, retry: boolean): Go => ({ go: "noseat", text, retry });

/** 席に入る。r=null は鍵なし。fromQr は URL に ?t= があるか */
export function decideConnect(r: Reply | null, fromQr: boolean): Go {
  if (r === null) return noseat(MSG.noQr, false);
  if (r === "network") return noseat(MSG.offline, true);
  if (r.status === 404) return noseat(MSG.badKey, false);
  if (r.status === 200 && r.state === "member") return { go: "order" };
  if (r.status === 200 && r.state === "free") return fromQr ? { go: "guests" } : noseat(MSG.noQr, false);
  if (r.status === 409 && r.state === "locked") return fromQr ? { go: "join" } : noseat(MSG.noQr, false);
  return noseat(MSG.unavailable, true);
}

/** 番号を送った */
export function decideJoin(r: Reply): Go | Stay {
  if (r === "network") return { stay: MSG.pressAgainOffline };
  if (r.status === 200 && r.state === "member") return { go: "order" };
  if (r.status === 200 && r.state === "free") return { go: "guests" }; // その間に会計済み・開け直しで空いた
  if (r.status === 403) return { stay: MSG.codeWrong };
  if (r.status === 429) return { stay: MSG.codeLocked };
  if (r.status === 404) return noseat(MSG.badKey, false);
  return { stay: MSG.retry };
}

/** 入口の人数の画面で人数を押した（sid なしで {guests} を送った） */
export function decideStart(r: Reply): Go | Stay {
  if (r === "network") return { stay: MSG.pressAgainOffline };
  if ((r.status === 200 || r.status === 201) && r.state === "member") return { go: "order" };
  if (r.status === 409) return { go: "join" }; // ほんの少し先に同じ席のほかのスマホが始めた
  if (r.status === 404) return noseat(MSG.badKey, false);
  return { stay: MSG.retry };
}

/** お席のモーダルで人数を変えた（{sid, guests} を送った） */
export function decideChange(r: Reply): "ok" | "ended" | Stay {
  if (r === "network") return { stay: MSG.pressAgainOffline };
  if (r.status === 200 && r.state === "member") return "ok";
  if ((r.status === 200 && r.state === "free") || r.status === 409) return "ended"; // この席の利用は終わっていた
  return { stay: MSG.retry };
}

/** 全角数字を半角に直し、数字以外を除く（「０４２１」→「0421」） */
export function toCodeDigits(value: string): string {
  return value.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/\D/g, "");
}
