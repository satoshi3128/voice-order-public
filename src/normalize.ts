const KANJI_DIGIT: Record<string, number> = {
  "〇": 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

/** 片仮名 → 平仮名（ー は対象外） */
export function kataToHira(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0x60),
  );
}

const VOWEL_ROWS: Array<[string, string]> = [
  ["あ", "ぁあかがさざただなはばぱまゃやらゎわ"],
  ["い", "ぃいきぎしじちぢにひびぴみり"],
  ["う", "ぅうくぐすずつづぬふぶぷむゅゆるゔ"],
  ["え", "ぇえけげせぜてでねへべぺめれ"],
  ["お", "ぉおこごそぞとどのほぼぽもょよろを"],
];

function vowelOf(ch: string): string | null {
  for (const [v, chars] of VOWEL_ROWS) if (chars.includes(ch)) return v;
  return null;
}

/** 「びーる」→「びいる」。直前が仮名でなければ ー を落とす */
export function expandLongVowels(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "ー") {
      const prev = out.length > 0 ? [...out].at(-1)! : "";
      const v = prev ? vowelOf(prev) : null;
      if (v) out += v;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseKanjiNumber(run: string): number | null {
  if (!/[十百]/.test(run)) {
    let n = 0;
    for (const ch of run) n = n * 10 + KANJI_DIGIT[ch]!;
    return n;
  }
  let total = 0;
  let cur = 0;
  let seenUnitLast = false;
  for (const ch of run) {
    if (ch in KANJI_DIGIT) {
      if (cur !== 0 && !seenUnitLast) return null; // 「二三十」など
      cur = KANJI_DIGIT[ch]!;
      seenUnitLast = false;
    } else if (ch === "十") {
      total += (cur === 0 ? 1 : cur) * 10;
      cur = 0;
      seenUnitLast = true;
    } else if (ch === "百") {
      total += (cur === 0 ? 1 : cur) * 100;
      cur = 0;
      seenUnitLast = true;
    }
  }
  return total + cur;
}

/** 漢数字の連なりを算用数字へ（「十四代」→「14代」）。メニュー側と発話側で同じ変換を通す */
export function kanjiNumeralsToDigits(s: string): string {
  return s.replace(/[〇一二三四五六七八九十百]+/g, (run) => {
    const v = parseKanjiNumber(run);
    return v === null ? run : String(v);
  });
}

/**
 * 照合用の正規化。
 * NFKC → 片仮名を平仮名へ → 長音を母音へ展開 → 漢数字を算用数字へ → 小文字化 → 空白・記号除去。
 */
export function normalize(s: string): string {
  let t = s.normalize("NFKC");
  t = kataToHira(t);
  t = expandLongVowels(t);
  t = kanjiNumeralsToDigits(t);
  t = t.toLowerCase();
  // _ は AmiVoice の spoken で句読点の位置に入る
  t = t.replace(/[\s、。，．,.!?！？・\-ー〜~「」『』（）()\[\]【】…_＿]/g, "");
  return t;
}

const KANA_ONLY = /^[ぁ-ゖ]+$/;

export function isKanaOnly(s: string): boolean {
  return KANA_ONLY.test(s);
}

/** コードポイント単位のレーベンシュタイン距離 */
export function levenshtein(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[y.length]!;
}

/** 類似度 = 1 - 距離 / 長い方の長さ（0..1） */
export function similarity(a: string, b: string): number {
  const n = Math.max([...a].length, [...b].length);
  if (n === 0) return 1;
  return 1 - levenshtein(a, b) / n;
}
