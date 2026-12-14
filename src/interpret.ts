import { isKanaOnly, normalize, similarity } from "./normalize.ts";
import {
  DEFAULT_OPTIONS,
  type Candidate,
  type InterpretOptions,
  type MenuItem,
  type ParseResult,
  type ParsedLine,
  type Utterance,
} from "./types.ts";

// ---------------------------------------------------------------- index

interface ScanKey {
  key: string;
  itemIds: string[];
}

export interface MenuIndex {
  items: Map<string, MenuItem>;
  /** 正規化キー → 商品ID（短いキーも含む全キー） */
  exactMap: Map<string, string[]>;
  /** 発話中の部分一致走査に使うキー（長い順） */
  scanKeys: ScanKey[];
  /** あいまい照合に使う (キー, 商品) の一覧 */
  fuzzyKeys: Array<{ key: string; itemId: string }>;
}

export function buildIndex(menu: MenuItem[]): MenuIndex {
  const items = new Map(menu.map((m) => [m.id, m] as const));
  const exactMap = new Map<string, string[]>();
  const fuzzyKeys: Array<{ key: string; itemId: string }> = [];
  for (const m of menu) {
    const keys = new Set<string>();
    for (const raw of [m.name, m.reading, ...m.aliases, ...(m.slang ?? []).flatMap((x) => [x.w, x.r])]) {
      const k = normalize(raw);
      if (k.length >= 2) keys.add(k);
    }
    for (const k of keys) {
      const arr = exactMap.get(k) ?? [];
      arr.push(m.id);
      exactMap.set(k, arr);
      fuzzyKeys.push({ key: k, itemId: m.id });
    }
  }
  // 平仮名2文字以下のキーは走査に使わない（雑音中の偶然一致を避ける）。単独発話のときだけ一致を認める。
  const scanKeys = [...exactMap.entries()]
    .filter(([k]) => k.length >= 3 || !isKanaOnly(k))
    .map(([key, itemIds]) => ({ key, itemIds }))
    .sort((a, b) => b.key.length - a.key.length);
  return { items, exactMap, scanKeys, fuzzyKeys };
}

// ---------------------------------------------------------------- quantity / fillers

// ひらがなの数量。「ひとつ」型の固有の言い方と、「数＋助数詞」の組み合わせ（よんぼん、じゅっぽん…）を作る
const KANA_QTY_FIXED: Record<string, number> = {
  ひとつ: 1, ふたつ: 2, みっつ: 3, よっつ: 4, いつつ: 5, むっつ: 6, ななつ: 7, やっつ: 8, ここのつ: 9,
  ひとさら: 1, ふたさら: 2, ひとくし: 1, ふたくし: 2, ふたちょう: 2,
};
const KANA_NUM: Record<string, number> = {
  いっ: 1, いち: 1, に: 2, さん: 3, よん: 4, ご: 5, ろく: 6, ろっ: 6, なな: 7, しち: 7,
  はち: 8, はっ: 8, きゅう: 9, じゅう: 10, じゅっ: 10, じっ: 10,
};
const KANA_COUNTERS = ["ちょう", "ほん", "ぽん", "ぼん", "はい", "ぱい", "ばい", "こ", "まい", "さら", "くし", "びん", "にんまえ"];

export const KANA_QTY: Record<string, number> = (() => {
  const out: Record<string, number> = { ...KANA_QTY_FIXED };
  for (const [n, v] of Object.entries(KANA_NUM)) {
    for (const c of KANA_COUNTERS) {
      if (c === "こ" && n.length === 1) continue; // 「にこ」「ごこ」は語の一部と紛れやすい
      out[n + c] ??= v;
    }
  }
  return out;
})();

const COUNTERS = [
  "にんまえ", "人前", "さら", "まい", "ほん", "ぽん", "ぼん", "くし", "びん", "ひん",
  "はい", "ぱい", "ばい", "ちょう", "つ", "こ", "個", "杯", "本", "皿", "枚", "串", "瓶", "品", "丁",
];

const QTY_RE = new RegExp(
  `(${Object.keys(KANA_QTY).sort((a, b) => b.length - a.length).join("|")})|(\\d{1,2})(${COUNTERS.join("|")})`,
  "g",
);

const FILLERS = [
  "おねがいします", "お願いします", "おねがいしまあす", "おねがい", "お願い", "ください", "下さい", "ちょうだい",
  "すみません", "すいません", "とりあえず", "ええと", "えっと", "あのう", "あのお", "あとは", "それと", "じゃあ",
  "えと", "あの", "あと", "では", "まず", "注文", "ちゅうもん",
  "それから", "それで", "ううん", "んん",
];
const FILLER_RE = new RegExp(FILLERS.join("|"), "g");

const CANCEL_RE =
  /とりけし|取り消|取消|きゃんせる|やめる|やめて|やめま|やめと|いらない|なしで|削除|さくじょ/g;

const LEADING_PARTICLE = /^[とをもでにはがの]/;
const TRAILING_PARTICLE = /[とをもでにはがの]$/;

const mask = (m: string): string => "|".repeat(m.length);

// ---------------------------------------------------------------- events

type Ev =
  | { kind: "qty"; pos: number; value: number }
  | { kind: "item"; pos: number; line: ParsedLine }
  /** 商品にしなかった断片。数量の割り当てを区切る */
  | { kind: "reject"; pos: number };

function line(
  status: ParsedLine["status"],
  candidates: Candidate[],
  matched: string,
  via: ParsedLine["via"],
): ParsedLine {
  return {
    status,
    itemId: status === "accept" ? candidates[0]!.itemId : undefined,
    candidates,
    qty: 0, // 後で確定
    qtySaid: false,
    matched,
    via,
  };
}

function decide(
  scored: Candidate[],
  matched: string,
  via: ParsedLine["via"],
  opts: InterpretOptions,
): ParsedLine | null {
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const top = sorted[0];
  if (!top || top.score < opts.ambiguousScore) return null;
  const second = sorted[1];
  if (top.score >= opts.acceptScore && (!second || top.score - second.score >= opts.margin)) {
    return line("accept", [top], matched, via);
  }
  const cands = sorted.filter((c) => c.score >= opts.ambiguousScore).slice(0, 3);
  return line("ambiguous", cands, matched, via);
}

// ---------------------------------------------------------------- gap handling

interface FuzzyTuple {
  itemId: string;
  s: number;
  e: number;
  score: number;
}

function fuzzyHits(chunk: string, idx: MenuIndex, opts: InterpretOptions): Array<{ pos: number; line: ParsedLine }> {
  const tuples: FuzzyTuple[] = [];
  for (const fk of idx.fuzzyKeys) {
    const m = fk.key.length;
    if (m < opts.minFuzzyKeyLen) continue;
    const minL = Math.max(2, Math.floor(m * 0.75));
    const maxL = Math.ceil(m * 1.25);
    for (let L = minL; L <= maxL; L++) {
      for (let s = 0; s + L <= chunk.length; s++) {
        const score = similarity(chunk.slice(s, s + L), fk.key);
        if (score >= opts.ambiguousScore) tuples.push({ itemId: fk.itemId, s, e: s + L, score });
      }
    }
  }
  const out: Array<{ pos: number; line: ParsedLine }> = [];
  const taken: Array<[number, number]> = [];
  const overlaps = (s: number, e: number, ranges: Array<[number, number]>) =>
    ranges.some(([a, b]) => s < b && a < e);
  for (let iter = 0; iter < 5; iter++) {
    let best: FuzzyTuple | null = null;
    for (const t of tuples) {
      if (overlaps(t.s, t.e, taken)) continue;
      if (
        !best ||
        t.score > best.score ||
        (t.score === best.score && t.e - t.s > best.e - best.s)
      ) {
        best = t;
      }
    }
    if (!best) break;
    const region: [number, number] = [best.s, best.e];
    const perItem = new Map<string, number>();
    for (const t of tuples) {
      if (overlaps(t.s, t.e, taken)) continue;
      if (!(t.s < region[1] && region[0] < t.e)) continue;
      perItem.set(t.itemId, Math.max(perItem.get(t.itemId) ?? 0, t.score));
    }
    const scored = [...perItem.entries()].map(([itemId, score]) => ({ itemId, score }));
    const l = decide(scored, chunk.slice(region[0], region[1]), "fuzzy", opts);
    taken.push(region);
    if (l) out.push({ pos: region[0], line: l });
  }
  return out;
}

function chunkVariants(chunk: string): string[] {
  const v = new Set<string>([chunk]);
  const noLead = chunk.replace(LEADING_PARTICLE, "");
  const noTrail = chunk.replace(TRAILING_PARTICLE, "");
  v.add(noLead);
  v.add(noTrail);
  v.add(noLead.replace(TRAILING_PARTICLE, ""));
  return [...v].filter((x) => x.length >= 2);
}

function substringCandidates(chunk: string, idx: MenuIndex, opts: InterpretOptions): ParsedLine | null {
  for (const v of chunkVariants(chunk)) {
    if (v.length < opts.minSubstringLen) continue;
    const perItem = new Map<string, number>();
    for (const [key, ids] of idx.exactMap) {
      if (!key.includes(v)) continue;
      const cov = v.length / key.length;
      for (const id of ids) perItem.set(id, Math.max(perItem.get(id) ?? 0, cov));
    }
    if (perItem.size > 0) {
      const cands = [...perItem.entries()]
        .map(([itemId, score]) => ({ itemId, score }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 4);
      return line("ambiguous", cands, v, "substring");
    }
  }
  return null;
}

function processGap(
  gap: string,
  offset: number,
  idx: MenuIndex,
  opts: InterpretOptions,
  events: Ev[],
  rejected: string[],
): void {
  let work = gap;
  const wholeDigits = /^\d{1,2}$/.exec(work);
  if (wholeDigits) {
    const v = Number(work);
    if (v >= 1 && v <= opts.maxQty) events.push({ kind: "qty", pos: offset, value: v });
    return;
  }
  work = work.replace(QTY_RE, (m: string, kana: string | undefined, digits: string | undefined, _c: string, at: number) => {
    const v = kana ? KANA_QTY[kana]! : Number(digits);
    if (v >= 1 && v <= opts.maxQty) events.push({ kind: "qty", pos: offset + at, value: v });
    return mask(m);
  });
  work = work.replace(CANCEL_RE, mask).replace(FILLER_RE, mask);

  for (const m of work.matchAll(/[^|]+/g)) {
    const chunk = m[0];
    const base = offset + (m.index ?? 0);
    if (chunk.length < 2) continue;

    // 短い平仮名キーは「断片まるごと一致」のときだけ認める
    let whole: ParsedLine | null = null;
    for (const v of chunkVariants(chunk)) {
      const ids = idx.exactMap.get(v);
      if (ids) {
        const cands = ids.map((itemId) => ({ itemId, score: 1 }));
        whole = line(ids.length === 1 ? "accept" : "ambiguous", cands, v, "exact");
        break;
      }
    }
    if (whole) {
      events.push({ kind: "item", pos: base, line: whole });
      continue;
    }

    const hits = fuzzyHits(chunk, idx, opts);
    if (hits.length > 0) {
      for (const h of hits) events.push({ kind: "item", pos: base + h.pos, line: h.line });
      continue;
    }
    const sub = substringCandidates(chunk, idx, opts);
    if (sub) {
      events.push({ kind: "item", pos: base, line: sub });
      continue;
    }
    rejected.push(chunk);
    events.push({ kind: "reject", pos: base });
  }
}

// ---------------------------------------------------------------- one text

function parseText(raw: string, idx: MenuIndex, opts: InterpretOptions): Omit<ParseResult, "source"> {
  const text = normalize(raw);
  const events: Ev[] = [];
  const rejected: string[] = [];
  if (text.length === 0) return { lines: [], cancel: false, rejectedSpans: [] };

  // 1) 商品名の最長一致走査（まず一致位置を集める）
  const hits: Array<{ start: number; end: number; hit: ScanKey }> = [];
  for (let i = 0; i < text.length; ) {
    let found: ScanKey | null = null;
    for (const k of idx.scanKeys) {
      if (text.startsWith(k.key, i)) {
        found = k;
        break;
      }
    }
    if (found) {
      hits.push({ start: i, end: i + found.key.length, hit: found });
      i += found.key.length;
    } else {
      i++;
    }
  }

  let gapStart = 0;
  hits.forEach((h, n) => {
    if (h.start > gapStart) processGap(text.slice(gapStart, h.start), gapStart, idx, opts, events, rejected);
    const cands: Candidate[] = h.hit.itemIds.map((itemId) => ({ itemId, score: 1 }));
    let forceAmbiguous = h.hit.itemIds.length > 1;

    // 直後の隙間が「より長い別商品名の途中まで」なら（例：生ビール＋「だ」←生ビール大の取りこぼし）確定させず候補に残す
    const nextStart = n + 1 < hits.length ? hits[n + 1]!.start : text.length;
    const after = text.slice(h.end, nextStart);
    if (after.length > 0) {
      for (const [key, ids] of idx.exactMap) {
        if (key.length <= h.hit.key.length || !key.startsWith(h.hit.key)) continue;
        const rem = key.slice(h.hit.key.length);
        if (after.length < rem.length && rem.startsWith(after)) {
          for (const id of ids) {
            if (!cands.some((c) => c.itemId === id)) {
              cands.push({ itemId: id, score: (h.hit.key.length + after.length) / key.length });
            }
          }
          forceAmbiguous = true;
        }
      }
    }
    events.push({
      kind: "item",
      pos: h.start,
      line: line(forceAmbiguous ? "ambiguous" : "accept", cands, h.hit.key, "exact"),
    });
    gapStart = h.end;
  });
  if (gapStart < text.length) processGap(text.slice(gapStart), gapStart, idx, opts, events, rejected);

  // 2) 取り消し判定（語そのものは processGap 側で除去済み）
  const cancel = new RegExp(CANCEL_RE.source).test(text);

  // 3) 数量の割り当て：直前の商品を優先、なければ次の商品へ。
  //    商品にしなかった断片があれば、そこで区切る：その後ろの数量はその断片のもの（前の商品にも次の商品にも付けない）、
  //    その前の繰り越し中の数量も捨てる。誤った数量で確定するより、1 にして確認画面で直してもらう方が安全。
  events.sort((a, b) => a.pos - b.pos);
  const lines: ParsedLine[] = [];
  let last: ParsedLine | null = null;
  let pending: number | null = null;
  let afterReject = false;
  for (const ev of events) {
    if (ev.kind === "item") {
      ev.line.qty = pending ?? 0;
      pending = null;
      lines.push(ev.line);
      last = ev.line;
      afterReject = false;
    } else if (ev.kind === "reject") {
      last = null;
      pending = null;
      afterReject = true;
    } else if (last && last.qty === 0) {
      last.qty = ev.value;
    } else if (!afterReject) {
      pending = ev.value;
    }
  }
  for (const l of lines) {
    l.qtySaid = l.qty !== 0;
    if (l.qty === 0) l.qty = 1;
  }
  return { lines, cancel, rejectedSpans: rejected };
}

function rank(r: Omit<ParseResult, "source">): number {
  let s = 0;
  for (const l of r.lines) s += l.status === "accept" ? 3 : 1;
  return s - 0.25 * r.rejectedSpans.length;
}

// ---------------------------------------------------------------- public API

export function interpret(
  idx: MenuIndex,
  utt: Utterance,
  options: Partial<InterpretOptions> = {},
): ParseResult {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const w = parseText(utt.written, idx, opts);
  if (!utt.spoken) return { ...w, source: "written" };
  const s = parseText(utt.spoken, idx, opts);
  return rank(s) > rank(w) ? { ...s, source: "spoken" } : { ...w, source: "written" };
}

export function createInterpreter(menu: MenuItem[], options: Partial<InterpretOptions> = {}) {
  const idx = buildIndex(menu);
  return {
    index: idx,
    interpret: (utt: Utterance, o: Partial<InterpretOptions> = {}) =>
      interpret(idx, utt, { ...options, ...o }),
  };
}
