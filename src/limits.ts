// 多すぎる注文を防ぐための決まり。お客さんの画面（web/main.ts）とサーバー（worker/store.ts）で同じものを使う。

/** 1回にカートへ入れられる数の上限。それ以上は2回以上に分けてもらう */
export const MAX_PER_ADD = 5;

/** 人数の上限（サーバーで受け付ける範囲。店としての上限は設けない。椅子や座布団を足して座ることがある） */
export const MAX_GUESTS = 99;

/** 注文の行を商品ごとにまとめる（同じ商品が2行に分かれていても1つに数える） */
function qtyByItem(lines: { itemId: string; qty: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.itemId, (m.get(l.itemId) ?? 0) + l.qty);
  return m;
}

/**
 * 人数より多い数を頼んだ商品（例：3名で枝豆6つ）。合計の品数では見ない（2026-12-12 利用者）。
 * 人数が分からなければ判定しない。人数と同じ数（3名で3つ）は多めではない。
 */
export function heavyLines(lines: { itemId: string; qty: number }[], guests: number | undefined): { itemId: string; qty: number }[] {
  if (!guests) return [];
  return [...qtyByItem(lines)].filter(([, qty]) => qty > guests).map(([itemId, qty]) => ({ itemId, qty }));
}

/** 人数より多い数を頼んだ商品があるか */
export function isHeavyOrder(lines: { itemId: string; qty: number }[], guests: number | undefined): boolean {
  return heavyLines(lines, guests).length > 0;
}
