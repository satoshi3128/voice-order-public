# 秘密情報の扱い

.env は使わない。ローカルの秘密は OS のキーチェーン（Windows は資格情報マネージャー）に置き、
実行時にラッパーが環境変数として子プロセスへ渡す。値は引数・ファイル・ログに出さない。
方式は https://zenn.dev/megrou/articles/torise-tech-secrets-keychain と同じ（`@napi-rs/keyring`）。

## キー（定義は `scripts/lib/secrets.ts` の1か所）
| キー | 用途 |
|---|---|
| AMIVOICE_APPKEY | 同期HTTP の `u`。疎通・検証で使う |
| AMIVOICE_SID / AMIVOICE_SPW | 短命キー発行（`issue_service_authorization`）。マイページの「接続情報」のサービス ID・サービスパスワード（ログインのパスワードとは別）。2025/06/30 以降に作ったアカウントには無い |
| AMIVOICE_ISSUER_KEY | 短命キー発行のもう1つの方法：「APIキー発行機能」つきの APIキーを Bearer で送る。sid/spw が無いアカウント用。あれば sid/spw より優先 |

注意：発行は、sid/spw が間違っていても成功する（キーが返る）。間違いは認識のときに `received illegal service authorization` として分かる。`npm run smoke:issue -- rec/u001.webm` で発行から認識まで確かめる。

キーチェーン上の名前は サービス `voice-order:<プロファイル>`、アカウント＝キー名。プロファイルの既定は `local`
（`--profile 名前` か環境変数 `VOICE_ORDER_PROFILE` で切り替え）。
本番（Cloudflare Worker）は `wrangler secret put` で Worker のシークレットに置く（Worker 作成時に追加）。

## 登録と確認
    npm run secrets -- set AMIVOICE_APPKEY      # 伏せ字入力。貼り付けて Enter
    Get-Clipboard | npm run secrets -- set AMIVOICE_APPKEY   # クリップボードから（PowerShell）
    npm run secrets -- status                   # 登録の有無と文字数だけ
    npm run secrets -- delete AMIVOICE_APPKEY
    npm run secrets -- check                    # .env* / .dev.vars* に平文の秘密がないか

保存前に、貼り付け時の制御シーケンス（ESC[200~ 等）と前後の空白を除き、途中の空白・プレースホルダー（<...>）・全角を弾く。
保存後に読み戻して一致を確かめる。エラーメッセージに値は含めない。
値をチャットや画面共有など見える場所に貼ってしまったら、漏えいとみなして MyPage で再発行する。

## 実行
    npm run smoke -- rec/u001.webm rec/u003.webm        # APPKEY で認識（ログ非保存エンドポイント）
    npm run smoke -- rec/u001.webm --profile-words      # メニュー69品を profileWords に入れる（Hybrid のみ）
    npm run smoke -- rec/u001.webm --engine -a2-ja-general
    npm run smoke:issue -- rec/u001.webm                # sid/spw で短命キー（60秒）を発行し、そのキーで認識
    npm run cors                                        # CORS の確認（キー不要）
    node scripts/with-secrets.ts --require AMIVOICE_APPKEY -- .venv/Scripts/python eval/xxx.py   # 他のコマンドに渡す

`with-secrets.ts` は起動前に `.env*` 等の平文の秘密を検査し、見つかれば中止する。
出力は `out/smoke/<ID>.<条件>.json`（応答そのまま）と `out/smoke/asr.jsonl`（`eval/score.py` の入力形式）。`out/` は git 管理外。

## 録音（疎通用）
- WAV / WebM / Ogg / FLAC / MP3 はそのまま送る。それ以外（Windows のサウンドレコーダーの .m4a 等）は ffmpeg で 16kHz モノラル WAV に変換して送る。
- ffmpeg でマイクから直接 WebM(Opus) を録る場合（ブラウザの MediaRecorder に近い形式）:

      ffmpeg -list_devices true -f dshow -i dummy            # マイク名を調べる
      ffmpeg -f dshow -i audio="マイク名" -c:a libopus -t 10 rec/u001.webm
