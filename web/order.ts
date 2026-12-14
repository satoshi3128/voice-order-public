// 確認画面とカートの状態（DOM に依存しない。テスト対象）
import type { MenuItem, ParseResult } from "../src/types.ts";

export const MAX_QTY = 99;

export interface PendingLine {
  key: number;
  status: "accept" | "ambiguous";
  /** 確定済みの商品。ambiguous で未選択なら undefined */
  itemId?: string;
  candidates: string[];
  qty: number;
  /** 数が言われたか。false の行は確認画面で数のボタンを出して聞き直す。数を選べば true */
  qtySaid: boolean;
}

export interface Pending {
  heard: string;
  lines: PendingLine[];
  rejected: string[];
  cancel: boolean;
}

export interface CartLine {
  itemId: string;
  qty: number;
}

const clampQty = (q: number) => Math.min(Math.max(Math.round(q), 0), MAX_QTY);

export function toPending(heard: string, r: ParseResult): Pending {
  return {
    heard,
    cancel: r.cancel,
    rejected: r.rejectedSpans,
    lines: r.lines.map((l, i) => ({
      key: i,
      status: l.status,
      itemId: l.status === "accept" ? l.itemId : undefined,
      candidates: l.candidates.map((c) => c.itemId),
      qty: clampQty(l.qty || 1) || 1,
      qtySaid: l.qtySaid,
    })),
  };
}

export function chooseCandidate(p: Pending, key: number, itemId: string): Pending {
  return {
    ...p,
    lines: p.lines.map((l) => (l.key === key && l.candidates.includes(itemId) ? { ...l, itemId, status: "accept" } : l)),
  };
}

export function setPendingQty(p: Pending, key: number, qty: number): Pending {
  const q = clampQty(qty);
  return { ...p, lines: q === 0 ? p.lines.filter((l) => l.key !== key) : p.lines.map((l) => (l.key === key ? { ...l, qty: q, qtySaid: true } : l)) };
}

export function removePendingLine(p: Pending, key: number): Pending {
  return { ...p, lines: p.lines.filter((l) => l.key !== key) };
}

/** 未選択の候補行が残っていないか（残っていればカートに入れられない） */
export function unresolvedCount(p: Pending): number {
  return p.lines.filter((l) => !l.itemId).length;
}

/** 確定行をカートへ。同じ商品は数量を足す */
export function addToCart(cart: CartLine[], lines: { itemId?: string; qty: number }[]): CartLine[] {
  const out = cart.map((c) => ({ ...c }));
  for (const l of lines) {
    if (!l.itemId || l.qty <= 0) continue;
    const hit = out.find((c) => c.itemId === l.itemId);
    if (hit) hit.qty = clampQty(hit.qty + l.qty);
    else out.push({ itemId: l.itemId, qty: clampQty(l.qty) });
  }
  return out;
}

/** カートの数を変える。0 にしても行は消さない（カートの画面で ＋ で戻せる）。注文には activeCart を使う */
export function setCartQty(cart: CartLine[], itemId: string, qty: number): CartLine[] {
  const q = clampQty(qty);
  return cart.map((c) => (c.itemId === itemId ? { ...c, qty: q } : c));
}

/** 数が 1 以上の行だけ（注文・合計・件数・下の欄に使う） */
export function activeCart(cart: CartLine[]): CartLine[] {
  return cart.filter((c) => c.qty > 0);
}

export function cartTotal(cart: CartLine[], byId: Map<string, MenuItem>): number {
  return cart.reduce((s, c) => s + (byId.get(c.itemId)?.price ?? 0) * c.qty, 0);
}

export function yen(n: number): string {
  return `¥${n.toLocaleString("ja-JP")}`;
}
