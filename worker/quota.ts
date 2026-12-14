// 記事のデモ（APP_MODE=demo）で、作者の負担で渡す使い捨てキーの上限。純粋な処理（時刻と状態を受け取り、新しい状態を返す）。
// サーバーは音声を通さないので、話した長さは分からない。1回渡すごとに最長の録音（12秒）を使ったと見なして数える（安全側）。
//   1台（IPアドレスのハッシュ）ごと：1時間に PER_DEVICE_PER_HOUR 回
//   全体：5時間ごとに PER_5H 回
//   全体：月（日本時間）ごとの合計時間。月ごとの時間は DEMO_MONTHLY_HOURS（例 {"2026-12":5}）。書いていない月は 0 時間

/** 1回渡すごとに使ったと見なす秒数（web/vad.ts の maxMs と同じ） */
export const SECONDS_PER_ISSUE = 12;
export const PER_DEVICE_PER_HOUR = 20;
export const PER_5H = 100;
const HOUR = 3_600_000;
const FIVE_HOURS = 5 * HOUR;

export interface QuotaState {
  /** 月（日本時間、"2026-12"） */
  month: string;
  /** その月に渡した回数 */
  monthCount: number;
  /** 直近5時間に渡した時刻 */
  recent: number[];
  /** 1台ごとの、直近1時間に渡した時刻（キーは IP アドレスのハッシュ。IP そのものは持たない） */
  devices: Record<string, number[]>;
}

export type QuotaDenied = "month" | "window" | "device";

export function emptyQuota(): QuotaState {
  return { month: "", monthCount: 0, recent: [], devices: {} };
}

/** 日本時間の月（"2026-12"） */
export function jstMonth(now: number): string {
  return new Date(now + 9 * HOUR).toISOString().slice(0, 7);
}

/** DEMO_MONTHLY_HOURS（JSON）からその月の時間を読む。読めない・書いていない月は 0 */
export function monthlyHours(raw: string | undefined, month: string): number {
  try {
    const v = (JSON.parse(raw ?? "{}") as Record<string, unknown>)[month];
    return typeof v === "number" && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

/** その月に渡せる回数（時間 ÷ 12秒、切り捨て） */
export function monthLimit(hours: number): number {
  return Math.floor((hours * 3600) / SECONDS_PER_ISSUE);
}

/** 古い記録を捨て、月が変わっていれば数え直す */
function tidy(s: QuotaState, now: number): QuotaState {
  const month = jstMonth(now);
  const devices: Record<string, number[]> = {};
  for (const [k, ts] of Object.entries(s.devices)) {
    const keep = ts.filter((t) => now - t < HOUR);
    if (keep.length) devices[k] = keep;
  }
  return {
    month,
    monthCount: s.month === month ? s.monthCount : 0,
    recent: s.recent.filter((t) => now - t < FIVE_HOURS),
    devices,
  };
}

/** 今の残り（画面に出す・発行してよいかの判断に使う） */
export function quotaStatus(s: QuotaState, now: number, hoursRaw: string | undefined, device?: string) {
  const t = tidy(s, now);
  const limit = monthLimit(monthlyHours(hoursRaw, t.month));
  const denied: QuotaDenied | undefined =
    t.monthCount >= limit ? "month" : t.recent.length >= PER_5H ? "window" : device && (t.devices[device]?.length ?? 0) >= PER_DEVICE_PER_HOUR ? "device" : undefined;
  return { state: t, monthLeft: Math.max(limit - t.monthCount, 0), denied };
}

/** 1回分を数える。上限に当たっていれば数えずに理由を返す */
export function takeQuota(s: QuotaState, now: number, hoursRaw: string | undefined, device: string): { state: QuotaState; denied?: QuotaDenied } {
  const st = quotaStatus(s, now, hoursRaw, device);
  if (st.denied) return { state: st.state, denied: st.denied };
  const t = st.state;
  return {
    state: { ...t, monthCount: t.monthCount + 1, recent: [...t.recent, now], devices: { ...t.devices, [device]: [...(t.devices[device] ?? []), now] } },
  };
}
