# voice-order：居酒屋の QR オーダーを声で

店の大判メニューを見ながら、スマホに「生ビール2つと枝豆」と一言で言えば、確認画面で確かめて、そのまま厨房に届く Web アプリです。メニューや写真は紙で見てもらい、スマホの画面は大きな字とボタンだけの単純なものにして、手で探して入力する手間を声で省きます。音声認識は [AmiVoice API](https://acp.amivoice.com/) を使います。

- 記事（Zenn）：[「生ビール2つと枝豆」を一言で ── AmiVoiceで考える音声入力の使いどころ、使わないところ](https://zenn.dev/megrou/articles/voice-order-amivoice)
- デモ：https://voice-order.satoshi-sync-biz.workers.dev/print （席札の一覧。厨房の画面は `/kitchen`）

> 店「炉端 しずく」とメニューは**架空**です。実際の店では試していません。
> デモの厨房の画面は誰でも開けます。「店員を呼ぶ」の用件に名前や連絡先など個人の情報は書かないでください。

- 声で注文：商品と数を続けて言う（「ハイボ3杯、皮ポン2丁」）。種類の名前（「やきとり」）なら一覧を出す。
- 確認画面：数が聞き取れなかった行だけ 0〜5 のボタンで聞き直す。自信がない商品は候補から選んでもらう。
- 席の利用：席札の QR（推測できない鍵）→ 人数 → 注文 → 会計済みで次のお客さんへ。2台目のスマホは4桁の番号で参加。
- 厨房の画面：伝票、店員の呼び出し（用件つき）、会計済み、席の開け直し。
- ブラウザが AmiVoice を直接呼ぶ。サーバー（Cloudflare Workers）は使い捨てキーを渡し、注文（席・商品ID・数）を受け取るだけ。注文の音声も認識した文字も受け取らない。

## 評価（録音での結果）
読み上げた50注文を開発用（dev）とテスト用（test）に分け、閾値と別名は dev で決めて test では動かしていません。話者1人・静かな部屋・会話_汎用エンジン。test 25注文（54行）の結果：

| 方式・条件 | 注文が全部合う | 誤った確定 |
|---|---|---|
| まとめて言う・単語登録あり | 96%（24/25） | 0 |
| まとめて言う・単語登録なし | 72%（18/25） | 0 |
| 1品ずつ（商品名だけ・数だけを声で）・単語登録あり | 88%（22/25） | 0 |

分けて言わせると、数だけの短い発話（「いっぽん」→「日本」）を取り違えて下がりました。AmiVoice は前後の言葉を手がかりにするので、文のまま言ってもらうほうが正確です。件数が少ないので傾向として読んでください。

## 構成
| 場所 | 中身 |
|---|---|
| `data/` | メニュー 69品（`menu.json`）、店の席（`store.json`）、席札の鍵（`seat-keys.json`、デモ用。実際に使うなら公開しない） |
| `src/` | 認識結果をメニューの商品と数に結びつける処理（正規化・最長一致・あいまい照合・確定／候補／棄却）、AmiVoice の呼び方 |
| `web/` | 画面（お客さん・厨房・席札の印刷）。録音と自動停止（`vad.ts`）、認識（`speech.ts`） |
| `worker/` | Cloudflare Worker：使い捨てキーの発行と上限（`quota.ts`）、席の利用・注文・呼び出し（`store.ts`、Durable Object） |
| `scripts/` | 画面の組み立て、録音、AmiVoice の疎通、秘密の管理（OS のキーチェーン） |
| `eval/` | 評価（Python）：読み上げ文と正解、雑音の混合、採点 |
| `test/` | テスト（Node の組み込みテスト） |

## 動かす
必要なもの：Node 22.18 以上、（評価をするなら）Python 3.10 以上・numpy・scipy・ffmpeg、AmiVoice のアカウント。

    npm ci
    npm test                                   # TS のテスト
    npx tsc --noEmit
    python3 -m unittest discover -s eval -v    # 評価まわりのテスト

APIキーは `.env` に置かず、OS のキーチェーンに置きます（`docs/secrets.md`）。

    npm run secrets -- set AMIVOICE_APPKEY     # 伏せ字で入力
    npm run dev                                # http://localhost:8787 。席札は /print.html、厨房は /kitchen.html

スマホから試すには HTTPS が要ります（マイクのため）。同じネットワークなら `npm run dev -- --ip 0.0.0.0 --local-protocol https`（自己署名の証明書）。Cloudflare への公開は `docs/deploy.md`。

## 評価を再現する
1. 読み上げ文：`eval/data/read_script.md`（まとめて言う）、`eval/data/read_script_step.md`（1品ずつ）。
2. 録音：`npm run record -- --split test`（`docs/recording.md`）。`rec/` に保存され、リポジトリには入らない。
3. 認識：`npm run smoke -- rec/ --profile-words` と `npm run smoke -- rec/`（単語登録あり・なし）。結果は `out/smoke/asr.jsonl`。
4. 採点：
   ```
   python3 eval/score.py --truth eval/data/truth.jsonl --asr out/smoke/asr.jsonl --split test
   python3 eval/score.py --mode step --truth eval/data/truth.jsonl --truth-step eval/data/truth_step.jsonl --asr out/smoke/asr.jsonl --split test
   ```

## 照合の決まり
- 確定：類似度 0.80 以上、かつ2位（別の商品）と 0.15 以上離れている。完全一致は常に確定。
- 候補：類似度 0.60 以上。最大3件を出して選んでもらう。
- それ未満の断片は注文にせず、画面に「商品にしなかった部分」として見せる。
- 数は直前の商品に付く。商品にならなかった断片をまたいでは付けない。言わなければ 1（確認画面で聞き直す）。
- 表記（written）と読み（spoken）の両方を解釈し、よいほうを使う。

## 限界
- 実際の店の雑音の中では測っていない。
- 注文を通したあとの取り消しには未対応（店員を呼ぶで伝える）。
- 通称（皮ポン、ハイボなど）は作者が用意した案で、業界の用語として裏付けたものではない。

不具合や気づいた点は Issues へお願いします。

## ライセンス
MIT（`LICENSE`）。AmiVoice API の利用には、AmiVoice の利用規約が別に適用されます。
