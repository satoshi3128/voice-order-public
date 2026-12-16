// テーブルに置く A4 ラミネートメニュー（表：お品書き、裏：声で注文するコツ）と、席ごとの QR の札（席札）を作る。
// scripts/build-web.ts が public/print.html に書き出す。ブラウザで開いて A4 で印刷する。
// QR は開いたページの場所（デプロイ先）と席札の鍵（/api/seat-links。厨房の合言葉が要る）から、ページ上で作る（web/print-qr.ts）。?base=https://… で変えられる。
import type { MenuItem } from "../src/types.ts";

export interface SeatInfo {
  id: string;
  label: string;
}
const CARDS_PER_SHEET = 8;

/** 既存の別名のうち、通称として裏面に載せる短い言い方 */
const SHORT_ALIASES = ["生中", "角ハイ", "カシオレ", "ポテサラ", "刺盛り", "ノンアル"];

/** 裏面に載せるカテゴリの呼び方（src/steps.ts の CATEGORY_ALIASES のうち言いやすいもの） */
const CATEGORY_WORDS: Array<[string, string]> = [
  ["焼き鳥", "「やきとり」「くしやき」"],
  ["海鮮", "「さしみ」「さかな」"],
  ["揚げ物", "「あげもの」"],
  ["一品", "「おつまみ」"],
  ["〆", "「しめ」「ごはんもの」"],
  ["ドリンク", "「のみもの」「おさけ」"],
];

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const hasKanji = (s: string) => /[一-鿿々〆]/.test(s);

/** 通称の一覧（通称 → 正式名）。カテゴリの並びはメニューの順 */
export function slangEntries(menu: MenuItem[]): Array<{ word: string; name: string; category: string }> {
  const out: Array<{ word: string; name: string; category: string }> = [];
  for (const m of menu) {
    const words = [...(m.slang ?? []).map((s) => s.w), ...m.aliases.filter((a) => SHORT_ALIASES.includes(a))];
    for (const w of words) out.push({ word: w, name: m.name, category: m.category });
  }
  return out;
}

function itemRow(m: MenuItem): string {
  // 漢字を含む名前には読みを添える（声に出して頼むので、読めないと頼めない）
  const reading = hasKanji(m.name) ? `<span class="yomi">${esc(m.reading.replace(/\s+/g, ""))}</span>` : "";
  return `<li><span class="nm">${esc(m.name)}${reading}</span><span class="dots"></span><span class="pr">${yen(m.price)}</span></li>`;
}

function seatCards(seats: SeatInfo[], shop: string): string {
  const sheets: string[] = [];
  for (let i = 0; i < seats.length; i += CARDS_PER_SHEET) {
    const cards = seats
      .slice(i, i + CARDS_PER_SHEET)
      .map(
        (x) => `<div class="card">
  <div class="card-shop">${esc(shop)}</div>
  <div class="card-seat">${esc(x.label)}</div>
  <div class="card-body">
    <div class="qr-box" data-seat="${esc(x.id)}" role="img" aria-label="${esc(x.label)}の注文ページの QR コード"></div>
    <div class="card-how"><b>スマホのカメラで<br>読み取ってください</b><span>声でご注文いただけます。<br>やり方はメニューの裏に。</span></div>
  </div>
</div>`,
      )
      .join("");
    sheets.push(`<div class="sheet cards">${cards}</div>`);
  }
  return sheets.join("\n");
}

export function renderPrintPage(menu: MenuItem[], seats: SeatInfo[] = [], shop = "炉端 しずく"): string {
  const cats = [...new Set(menu.map((m) => m.category))];
  const front = cats
    .map(
      (c) =>
        `<section class="cat"><h2>${esc(c)}</h2><ul>${menu
          .filter((m) => m.category === c)
          .map(itemRow)
          .join("")}</ul></section>`,
    )
    .join("");

  const slang = slangEntries(menu);
  const slangHtml = cats
    .filter((c) => slang.some((s) => s.category === c))
    .map(
      (c) =>
        `<div class="sg"><h4>${esc(c)}</h4><dl>${slang
          .filter((s) => s.category === c)
          .map((s) => `<div class="pair"><dt>${esc(s.word)}</dt><dd>${esc(s.name)}</dd></div>`)
          .join("")}</dl></div>`,
    )
    .join("");

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(shop)} お品書き（印刷用）</title>
<link rel="icon" href="favicon.ico" sizes="any">
<link rel="icon" href="icon-32.png" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<style>
  @page { size: A4; margin: 0; }
  :root { --ink: #2a2522; --muted: #6f655c; --line: #d9cfc2; --accent: #b3261e; --paper: #fffdf8; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #e9e4dc; color: var(--ink);
    font: 10pt/1.35 "Hiragino Sans", "Noto Sans JP", "Yu Gothic", "Meiryo", sans-serif; }
  .sheet { width: 210mm; height: 297mm; margin: 10mm auto; padding: 10mm 12mm; background: var(--paper);
    box-shadow: 0 2px 12px rgb(0 0 0 / .15); overflow: hidden; display: flex; flex-direction: column; }
  @media print {
    body { background: none; }
    .sheet { margin: 0; box-shadow: none; break-after: page; }
    .sheet:last-child { break-after: auto; }
    .noprint { display: none; }
  }
  .noprint { max-width: 210mm; margin: 10mm auto 0; font-size: 10pt; color: var(--muted); }
  header { display: flex; align-items: flex-end; justify-content: space-between; border-bottom: 2px solid var(--accent); padding-bottom: 3mm; margin-bottom: 4mm; }
  .shop { font-family: "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif; font-size: 22pt; font-weight: 700; letter-spacing: .12em; }
  .shop small { font-size: 10pt; letter-spacing: 0; color: var(--muted); font-weight: 400; margin-left: 3mm; }
  .tag { font-size: 9.5pt; color: var(--accent); font-weight: 700; text-align: right; }
  .menu { columns: 2; column-gap: 9mm; flex: 1; }
  .cat { break-inside: avoid; margin-bottom: 2.2mm; }
  .cat h2 { font-family: "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif; font-size: 12.5pt; margin: 0 0 1mm;
    padding: .4mm 2.5mm; background: var(--accent); color: #fff; display: inline-block; border-radius: 1mm; letter-spacing: .1em; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: baseline; gap: 1.5mm; padding: .25mm 0; border-bottom: .2mm dotted var(--line); }
  .nm { font-weight: 700; }
  .yomi { font-weight: 400; font-size: 7.5pt; color: var(--muted); margin-left: 1.5mm; }
  .dots { flex: 1; }
  .pr { font-variant-numeric: tabular-nums; }
  footer { font-size: 8pt; color: var(--muted); border-top: .3mm solid var(--line); padding-top: 2mm; margin-top: 2mm; display: flex; justify-content: space-between; }

  /* 裏面 */
  h3 { font-size: 12pt; margin: 0 0 1.5mm; display: flex; align-items: center; gap: 2mm; }
  h3 .n { display: inline-grid; place-items: center; width: 6mm; height: 6mm; border-radius: 50%; background: var(--accent); color: #fff; font-size: 9.5pt; }
  .tips { display: grid; gap: 2.5mm; flex: 1; align-content: start; }
  .box { border: .3mm solid var(--line); border-radius: 2.5mm; padding: 2mm 3.5mm; }
  .how { display: grid; grid-template-columns: 30mm 1fr; gap: 4mm; align-items: center; }
  .qr { width: 30mm; height: 30mm; border: .5mm solid var(--line); border-radius: 3mm; display: grid; place-items: center; text-align: center; font-size: 8pt; color: var(--muted); padding: 2mm; }
  .qr b { display: block; font-size: 22pt; line-height: 1.1; }

  /* 席札（1枚に 8 席、切り離して席に置く） */
  .sheet.cards { display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: repeat(4, 1fr); gap: 0; padding: 8mm; }
  .card { border: .3mm dashed #bbb; padding: 4mm 5mm; display: flex; flex-direction: column; gap: 1.5mm; }
  .card-shop { font-family: "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif; font-size: 10pt; color: var(--muted); letter-spacing: .1em; }
  .card-seat { font-size: 20pt; font-weight: 900; color: var(--accent); line-height: 1.1; }
  .card-body { display: flex; gap: 4mm; align-items: center; flex: 1; }
  .qr-box { width: 36mm; height: 36mm; flex: none; }
  .qr-box svg { width: 100%; height: 100%; display: block; }
  .qr-box a { display: block; width: 100%; height: 100%; }
  .qr-missing { display: grid; place-items: center; text-align: center; font-size: 9pt; color: var(--muted); border: .3mm dashed var(--line); }
  .card-how { display: grid; gap: 2mm; font-size: 9.5pt; }
  .card-how b { font-size: 12pt; }
  ol.flow { margin: 0; padding-left: 5mm; }
  ol.flow li { display: list-item; border: none; padding: .4mm 0; }
  .talk { display: grid; grid-template-columns: auto 1fr; gap: 1mm 3mm; margin-top: 1.5mm; }
  .talk .q { color: var(--muted); }
  .talk .a { font-weight: 700; }
  .say { font-weight: 700; color: var(--accent); }
  table { border-collapse: collapse; width: 100%; font-size: 9.5pt; }
  th, td { border: .2mm solid var(--line); padding: .6mm 2mm; text-align: left; }
  th { background: #f4ede2; font-weight: 700; width: 30mm; }
  .slang { columns: 3; column-gap: 5mm; }
  .sg { margin-bottom: 1.5mm; }
  .sg h4 { margin: 0 0 .3mm; font-size: 8pt; color: var(--muted); break-after: avoid; }
  dl { margin: 0; font-size: 8.5pt; }
  .pair { display: flex; gap: 1.5mm; break-inside: avoid; }
  dt { font-weight: 700; color: var(--accent); white-space: nowrap; }
  dd { margin: 0; }
  .lead { margin: 0 0 1mm; }
  .cats { display: grid; grid-template-columns: repeat(3, 1fr); gap: .5mm 4mm; font-size: 9.5pt; }
  .cats b { color: var(--accent); }
  .note { font-size: 9pt; color: var(--muted); margin: 1.5mm 0 0; }
</style>
</head>
<body>
<p class="noprint">印刷のしかた：A4・倍率100%・「背景のグラフィック」をオン。1〜2枚目はメニュー（両面・長辺とじ。表がお品書き、裏が声で注文するコツ）、3枚目からは席札（片面。点線で切って各席に置く）。<br>席札の QR の行き先：<b id="qr-base"></b>（デプロイ先でこのページを開けば、そのアドレスになります）</p>

<div class="sheet">
  <header>
    <div class="shop">${esc(shop)}<small>お品書き</small></div>
    <div class="tag">スマホに話しかけて注文できます<br>やり方と「通の言い方」は裏面へ →</div>
  </header>
  <div class="menu">${front}</div>
  <footer><span>価格はすべて税込です。</span><span>架空の店です（AmiVoice API を使った音声注文のデモ）</span></footer>
</div>

<div class="sheet">
  <header>
    <div class="shop">声で注文するコツ</div>
    <div class="tag">${esc(shop)}</div>
  </header>
  <div class="tips">
    <div class="box how">
      <div class="qr"><b>📱</b>席の札の<br>QR コードを<br>読み取る</div>
      <div>
        <h3><span class="n">1</span>商品と数を、続けて言う</h3>
        <ol class="flow">
          <li>席の札の QR コードを読み、🎤 を押して話します（話し終えると自動で止まります）。</li>
          <li>「生ビール2つと皮ポン」のように、<span class="say">商品と数を続けて</span>言います。</li>
          <li>店員さんに頼むときと同じ<span class="say">ひと続きの文</span>で。前後の言葉から聞き取るので、単語だけより正確です。</li>
          <li>画面の写真と数を確かめます。数が聞き取れなかった商品は 1 になっているので、違えば<span class="say">数のボタン</span>（0〜5。0 は取消）で選びます。</li>
          <li>「カートに入れる」。最後に「注文する」。</li>
        </ol>
        <div class="talk">
          <span class="q">ご注文は？</span><span class="a">「皮ポン2丁と、生ビールをふたつ」</span>
        </div>
      </div>
    </div>

    <div class="box">
      <h3><span class="n">2</span>数の言い方</h3>
      <table>
        <tr><th>ふつうの言い方</th><td>「ひとつ」「ふたつ」「みっつ」／「1杯」「2本」「3皿」</td></tr>
        <tr><th>お店の言い方</th><td>「いっちょう」「にちょう（ふたちょう）」「さんちょう」── 厨房への通し言葉のように</td></tr>
      </table>
      <p class="note">数を言わなければ 1 つです。⚙ の設定で「1品ずつ」を選ぶと、商品名だけを言い、数はボタンで選べます。</p>
    </div>

    <div class="box">
      <h3><span class="n">3</span>通称でも頼めます</h3>
      <div class="slang">${slangHtml}</div>
      <p class="note">正式な商品名でももちろん頼めます。通称はこの店で決めたものです。</p>
    </div>

    <div class="box">
      <h3><span class="n">4</span>迷ったら、種類の名前を</h3>
      <p class="lead">種類の名前を言うと、その一覧から選べます。</p>
      <div class="cats">
        ${CATEGORY_WORDS.filter(([c]) => cats.includes(c))
          .map(([c, w]) => `<div><b>${esc(c)}</b> ${esc(w)}</div>`)
          .join("")}
      </div>
    </div>

    <div class="box">
      <h3><span class="n">5</span>うまく聞き取れないときは</h3>
      <ol class="flow">
        <li>スマホを口に近づけ、ひと呼吸おいてから話してください。</li>
        <li>単語だけで言い直すより、「〜を2つください」のように文で言い直すほうが聞き取れます。</li>
        <li>候補が出たら、正しいものをタップします。</li>
        <li>文字で入力したり、メニュー一覧から選んだりもできます。</li>
      </ol>
    </div>
  </div>
  <footer><span>音声は AmiVoice（ログを残さない窓口）で文字にします。お店のサーバーには送りません。</span><span>架空の店です</span></footer>
</div>
${seatCards(seats, shop)}
<script type="module" src="print-qr.js"></script>
</body>
</html>
`;
}
