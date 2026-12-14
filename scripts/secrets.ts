// 秘密情報の登録・確認。値は画面にもログにも出さない。
//   npm run secrets -- set AMIVOICE_APPKEY        # 伏せ字で入力（貼り付け可）
//   Get-Clipboard | npm run secrets -- set KEY    # 標準入力からも可
//   npm run secrets -- status                     # 登録の有無と文字数だけ表示
//   npm run secrets -- delete KEY
//   npm run secrets -- check                      # .env* 等に平文の秘密がないか（CI 用、見つかれば終了コード1）
//   --profile <名前> で別プロファイル（既定 local、環境変数 VOICE_ORDER_PROFILE でも可）
import {
  SECRETS,
  defaultProfile,
  deleteSecret,
  findPlaintextSecrets,
  getSecret,
  sanitizeInput,
  serviceName,
  setSecret,
  validateSecret,
} from "./lib/secrets.ts";

const argv = process.argv.slice(2);
let profile = defaultProfile();
const pi = argv.indexOf("--profile");
if (pi >= 0) {
  profile = argv[pi + 1] ?? profile;
  argv.splice(pi, 2);
}
const [cmd, key] = argv;

function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let buf = "";
      stdin.setEncoding("utf-8");
      stdin.on("data", (c) => (buf += c));
      stdin.on("end", () => resolve(buf));
    });
  }
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    let buf = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf-8");
    stdin.resume();
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n中断しました\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<number> {
  switch (cmd) {
    case "set": {
      if (!key) return usage();
      const value = sanitizeInput(await readHidden(`${key} を入力（表示されません）: `));
      const err = validateSecret(key, value);
      if (err) {
        console.error(`保存しませんでした: ${err}`);
        return 1;
      }
      await setSecret(profile, key, value);
      const back = await getSecret(profile, key);
      if (back !== value) {
        console.error("保存後の読み戻しが一致しません。キーチェーンを確認してください");
        return 1;
      }
      console.log(`保存しました: ${serviceName(profile)} / ${key}（${value.length}文字）`);
      return 0;
    }
    case "delete": {
      if (!key) return usage();
      console.log((await deleteSecret(profile, key)) ? `削除しました: ${key}` : `登録がありません: ${key}`);
      return 0;
    }
    case "status": {
      console.log(`プロファイル: ${profile}（キーチェーンのサービス名 ${serviceName(profile)}）`);
      for (const s of SECRETS) {
        const v = await getSecret(profile, s.key);
        console.log(`  ${v ? "登録済" : "未登録"}  ${s.key}${v ? `（${v.length}文字）` : ""}  … ${s.description}`);
      }
      return 0;
    }
    case "check": {
      const hits = findPlaintextSecrets(process.cwd());
      if (hits.length) {
        console.error(`平文の秘密が見つかりました（値は表示しません）: ${hits.join(", ")}`);
        console.error("キーチェーンに移して、ファイルから削除してください。");
        return 1;
      }
      console.log("平文の秘密は見つかりませんでした");
      return 0;
    }
    default:
      return usage();
  }
}

function usage(): number {
  console.error("使い方: npm run secrets -- <set KEY | delete KEY | status | check> [--profile 名前]");
  console.error(`定義済みのキー: ${SECRETS.map((s) => s.key).join(", ")}`);
  return 2;
}

process.exitCode = await main();
