// 「1品ずつ」入力用：数量だけの発話の読み取りと、カテゴリ名の判定。
// 数量の段は語彙が閉じている（数の言い方だけ）ので、まとめて言う方式より広い言い方を受け付けられる（「にこ」など）。
import { normalize } from "./normalize.ts";
import type { MenuItem, ParseResult } from "./types.ts";

const FIXED: Record<string, number> = {
  ひとつ: 1, ふたつ: 2, みっつ: 3, よっつ: 4, いつつ: 5, むっつ: 6, ななつ: 7, やっつ: 8, ここのつ: 9, とお: 10, ふたちょう: 2,
};
const NUM: Record<string, number> = {
  いち: 1, いっ: 1, に: 2, さん: 3, よん: 4, ご: 5, ろく: 6, ろっ: 6, なな: 7, しち: 7,
  はち: 8, はっ: 8, きゅう: 9, じゅう: 10, じゅっ: 10, じっ: 10,
};
const COUNTERS = ["ちょう", "丁", "つ", "こ", "ほん", "ぽん", "ぼん", "はい", "ぱい", "ばい", "まい", "さら", "くし", "びん", "にんまえ", "人前", "個", "杯", "本", "皿", "枚", "串", "瓶", "品"];

const KANA_WORDS: Array<[string, number]> = (() => {
  const m = new Map<string, number>(Object.entries(FIXED));
  for (const [n, v] of Object.entries(NUM)) {
    m.set(n, v);
    for (const c of COUNTERS) if (!m.has(n + c)) m.set(n + c, v);
  }
  return [...m.entries()].sort((a, b) => b[0].length - a[0].length);
})();

const QTY_FILLER = /(お?ねがいします|お願いします|ください|下さい|です|でおねがい|で|を|ずつ|ずつで|えっと|ええと|あの)/g;

function parseOne(raw: string, max: number): number | null {
  const t = normalize(raw).replace(QTY_FILLER, "");
  if (!t) return null;
  const d = /(\d{1,3})/.exec(t);
  if (d) {
    const v = Number(d[1]);
    return v >= 1 && v <= max ? v : null;
  }
  for (const [w, v] of KANA_WORDS) {
    const i = t.indexOf(w);
    if (i < 0) continue;
    // 1文字の数（に、ご）は、発話まるごとのときだけ認める（他の語の一部と紛れやすい）
    if (w.length === 1 && t !== w) continue;
    return v <= max ? v : null;
  }
  return null;
}

/** 数量だけの発話から数を読む。written を優先し、だめなら spoken。読めなければ null */
export function parseQuantity(written: string, spoken = "", max = 20): number | null {
  return parseOne(written, max) ?? (spoken ? parseOne(spoken, max) : null);
}

/** カテゴリの呼び方。メニューのカテゴリ名そのものに加えて、言いそうな別名 */
const CATEGORY_ALIASES: Record<string, string[]> = {
  焼き鳥: ["焼き鳥", "やきとり", "焼鳥", "串焼き", "くしやき"],
  海鮮: ["海鮮", "かいせん", "刺身", "さしみ", "お刺身", "おさしみ", "魚", "さかな"],
  揚げ物: ["揚げ物", "あげもの", "フライ", "ふらい"],
  一品: ["一品", "いっぴん", "一品料理", "おつまみ", "つまみ"],
  "〆": ["〆", "しめ", "締め", "ごはんもの", "ご飯もの", "麺", "めん"],
  ドリンク: ["ドリンク", "どりんく", "飲み物", "のみもの", "お酒", "おさけ", "酒"],
};

/** 発話がカテゴリ名だけ（「やきとり」「飲み物ください」）なら、そのカテゴリ名を返す */
export function matchCategory(written: string, spoken: string, menu: MenuItem[]): string | null {
  const cats = new Set(menu.map((m) => m.category));
  // 「は」「ありますか」などを除く。語の中の「の」「か」も消える（あげもの→あげも）ので、別名の側も同じように除いて比べる
  const strip = (s: string) => normalize(s).replace(QTY_FILLER, "").replace(/(の|は|が|に|ある|あります|なに|何|みせて|見せて|いちらん|一覧|めにゅう|メニュー|ありますか|か)/g, "");
  for (const raw of [written, spoken]) {
    const t = strip(raw);
    if (!t) continue;
    for (const cat of cats) {
      const names = (CATEGORY_ALIASES[cat] ?? [cat]).map(strip);
      if (names.includes(t)) return cat;
    }
  }
  return null;
}

/** 「1品ずつ」の商品の段で、1回の発話をどう扱うか。画面（web/main.ts）と評価（src/cli.ts）で同じ判定を使う */
export type ItemDecision =
  | { kind: "item"; itemId: string; qty: number } // 1品に確定 → 数量の段へ（qty は数量の初期値。発話に数がなければ 1）
  | { kind: "multi"; result: ParseResult } // 2品以上 → まとめて確認に回す
  | { kind: "category"; category: string } // カテゴリ名 → その一覧から選ばせる
  | { kind: "choices"; itemIds: string[] } // 曖昧 → 候補から選ばせる
  | { kind: "none" };

export function decideItem(r: ParseResult, written: string, spoken: string, menu: MenuItem[]): ItemDecision {
  const accepted = r.lines.filter((l) => l.status === "accept");
  if (accepted.length >= 2) return { kind: "multi", result: r };
  if (accepted.length === 1) return { kind: "item", itemId: accepted[0]!.itemId!, qty: accepted[0]!.qty };
  const cat = matchCategory(written, spoken, menu);
  if (cat) return { kind: "category", category: cat };
  const amb = r.lines.find((l) => l.status === "ambiguous");
  if (amb) return { kind: "choices", itemIds: amb.candidates.map((c) => c.itemId) };
  return { kind: "none" };
}

const CANCEL_RE = /^(やっぱり|やっぱ|じゃあ)?(やめる|やめます|やめ|やめて|とりけし|とりけす|取り消し|取消|取り消す|きゃんせる|いらない|いりません|なし)(で|です|ください|します)?$/;

/** 数の段で「やめる」と言われたか（商品を選ぶ段に戻す） */
export function isCancelWord(written: string, spoken = ""): boolean {
  return [written, spoken].some((raw) => {
    const t = normalize(raw);
    return t.length > 0 && CANCEL_RE.test(t);
  });
}

// 「オーダー」：ホールから厨房に通すときの言い方。言うとカートの注文を通す（画面では説明しない裏技）
const ORDER_RE = /^(おおだあ|おだあ)(はいります|はいりまあす|はいる|とおして|とおします|とおす|おねがいします|おねがい|で|です|します)?$/;

/** 「オーダー」と言われたか（カートの注文を通す） */
export function isOrderWord(written: string, spoken = ""): boolean {
  return [written, spoken].some((raw) => {
    const t = normalize(raw).replace(/(入ります|入る|通して|通します|通す|お願いします|お願い)$/, (m) =>
      ({ 入ります: "はいります", 入る: "はいる", 通して: "とおして", 通します: "とおします", 通す: "とおす", お願いします: "おねがいします", お願い: "おねがい" })[m]!,
    );
    return t.length > 0 && ORDER_RE.test(t);
  });
}
