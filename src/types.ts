export interface MenuItem {
  id: string;
  name: string;
  reading: string;
  aliases: string[];
  /** 通称・略語（ホールから厨房への通し言葉のような言い方）。w=表記、r=読み（平仮名）。画面にも「通称」として出す */
  slang?: { w: string; r: string }[];
  category: string;
  price: number;
  photo: string;
}

/** 認識結果。spoken（読み）が取れる場合は併用する。 */
export interface Utterance {
  written: string;
  spoken?: string;
}

export type LineStatus = "accept" | "ambiguous";

export interface Candidate {
  itemId: string;
  score: number;
}

export interface ParsedLine {
  status: LineStatus;
  /** accept のときのみ確定。ambiguous のときは candidates から選ばせる */
  itemId?: string;
  candidates: Candidate[];
  qty: number;
  /** 数が言われた（聞き取れた）か。false なら数が無かったので 1 で埋めた（確認画面で数を聞き直す） */
  qtySaid: boolean;
  /** 一致に使った正規化後の文字列（デバッグ・表示用） */
  matched: string;
  via: "exact" | "fuzzy" | "substring";
}

export interface ParseResult {
  lines: ParsedLine[];
  /** 取り消し発話か（「やめる」「取り消し」等） */
  cancel: boolean;
  /** 注文として解釈しなかった断片（雑音・無関係発話の候補） */
  rejectedSpans: string[];
  /** どちらの文字列（表記／読み）の解釈を採用したか */
  source: "written" | "spoken";
}

export interface InterpretOptions {
  /** この値以上かつ margin を満たすと確定 */
  acceptScore: number;
  /** 1位と2位（別商品）のスコア差の下限 */
  margin: number;
  /** この値以上なら候補提示（曖昧）にする */
  ambiguousScore: number;
  /** あいまい照合の対象にする正規化キーの最小長 */
  minFuzzyKeyLen: number;
  /** 部分文字列による候補提示を行う断片の最小長 */
  minSubstringLen: number;
  /** 数量として受け付ける上限 */
  maxQty: number;
}

export const DEFAULT_OPTIONS: InterpretOptions = {
  acceptScore: 0.8,
  margin: 0.15,
  ambiguousScore: 0.6,
  minFuzzyKeyLen: 4,
  minSubstringLen: 3,
  maxQty: 20,
};
