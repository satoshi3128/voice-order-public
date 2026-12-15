# 公開のしかた

`npm run build` で `public/` を作り、`wrangler deploy` で Worker（`worker/index.ts`）と画面のファイルを Cloudflare に公開する。
注文は Durable Object（SQLite 版）に入る。公開のしかたは2通り。

| しかた | Worker 名 | 向いている用途 |
|---|---|---|
| Cloudflare Workers Builds（リポジトリをつないで push で公開） | `voice-order`（`wrangler.jsonc` の `name`） | 本番（記事のデモ）。今はこちらで公開している |
| GitHub Actions（`.github/workflows/deploy.yml`） | `voice-order` | Cloudflare の API トークンで公開したいとき |

## GitHub Actions（本番）
1. リポジトリの Settings → Secrets and variables → Actions：
   - Secrets：`CLOUDFLARE_API_TOKEN`（Cloudflare の「Edit Cloudflare Workers」テンプレートで作る）、`CLOUDFLARE_ACCOUNT_ID`
   - Variables：`DEPLOY_PRODUCTION` = `true`
2. main に push するか、Actions の画面から手動で実行する。テストが通れば `voice-order` に公開される。
3. 公開されたら、表示される `https://voice-order.<アカウント>.workers.dev` を開く。
   - 席札（QR）の印刷用：`/print.html`、厨房：`/kitchen.html`、お客さんの画面は席札の QR から開く。

`DEPLOY_PRODUCTION` を設定していないリポジトリ（フォークなど）では、Actions はテストだけを行う。

## Cloudflare Workers Builds（本番）
1. Cloudflare のダッシュボード → Workers & Pages → アプリケーションを作成する → Git リポジトリから → GitHub で続行。
2. GitHub と連携し、このリポジトリを選ぶ。
3. 設定：Worker 名 `voice-order`（`wrangler.jsonc` の `name` と同じにする。違うとビルドが失敗する）、ビルドコマンド `npm run build`、デプロイコマンド `npx wrangler deploy --env=""`、ブランチ `main`。
4. フォークして自分で動かすときは、`wrangler.jsonc` の `name` と Worker 名をそろえて変える。

## キーをどう渡すか（モード）
- モードは `wrangler.jsonc` の `vars.APP_MODE`：
  - `demo`（既定。記事のデモ）：上限つきで、運営者の負担で読者に使い捨てキーを渡す。超えたら読者自身の APIキーを入れてもらう。
  - `store`（お店に導入）：席に着いているお客さんにだけ使い捨てキーを渡す。お客さんは何も入れない。
  - `local`（`npm run dev`）：上限なし。
- デモの上限は `vars.DEMO_MONTHLY_HOURS`（日本時間の月ごとの時間。例 `{"2026-12": 5}`。書いていない月は 0）。1回渡すごとに12秒（最長の録音）使ったと見なして数える。ほかに 1台1時間20回・全体5時間100回で止まる（`worker/quota.ts`）。
- 使い捨てキーを作るには、Worker の設定 → 変数とシークレット に「シークレット」として次のどちらかを登録する（GitHub には置かない）：
  - `AMIVOICE_ISSUER_KEY`：AmiVoice のマイページ「接続情報」で「APIキー発行：可」にして作った APIキー（2025/06/30 以降に作ったアカウントはこちら）
  - `AMIVOICE_SID` と `AMIVOICE_SPW`：マイページに表示されるサービス ID とサービスパスワード（ログインのパスワードとは別）
  - コマンドなら `npx wrangler secret put AMIVOICE_ISSUER_KEY --name voice-order`
- どちらも登録しなければ、キーは渡さない。読者は自分の APIキーを入れるか、例のタップ・文字入力で試す。
- `AMIVOICE_APPKEY` は `local` でしか使わないので、本番には登録しない。
- 厨房の画面を合言葉で守るなら `KITCHEN_TOKEN` も登録する。

## 注意
- `wrangler.jsonc` の `secrets.required` は `env.local`（`npm run dev`）にだけ書いてある。トップレベルに書くと、秘密が未登録の新しい Worker への deploy を wrangler が止めるため。
- デモの上限は渡した回数で数えた見積もりで、費用の上限の保証ではない。12秒で止めているのはブラウザの録音だけで、渡したキーを直接使えば長い音声も送れる。公開中のデモは発行用のキーを登録していない（読者は自分の APIキーで声を試す）。
- 使い捨てキーの発行は、sid/spw や発行用のキーが間違っていても成功する（キーが返る）。間違いは認識のときに `received illegal service authorization` として分かる。`npm run smoke:issue -- rec/u001.webm` で発行から認識まで確かめる（`docs/secrets.md`）。
