// キーチェーンから秘密を読み、環境変数として子プロセスに渡して実行する。
// 値は引数にもファイルにも出さない。
//   node scripts/with-secrets.ts [--profile local] [--require KEY ...] -- <コマンド> [引数...]
import { spawn } from "node:child_process";
import { SECRET_KEYS, defaultProfile, findPlaintextSecrets, readSecrets } from "./lib/secrets.ts";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
  console.error("使い方: node scripts/with-secrets.ts [--profile 名前] [--require KEY ...] -- <コマンド> [引数...]");
  process.exit(2);
}
const own = argv.slice(0, sep);
const [command, ...args] = argv.slice(sep + 1) as [string, ...string[]];

let profile = defaultProfile();
const required: string[] = [];
for (let i = 0; i < own.length; i++) {
  if (own[i] === "--profile") profile = own[++i] ?? profile;
  else if (own[i] === "--require") required.push(own[++i]!);
}

const leaks = findPlaintextSecrets(process.cwd());
if (leaks.length) {
  console.error(`中止: 平文の秘密があります（${leaks.join(", ")}）。キーチェーンに移してファイルから削除してください。`);
  process.exit(1);
}

const unknown = required.filter((k) => !SECRET_KEYS.includes(k));
if (unknown.length) {
  console.error(`未定義のキー: ${unknown.join(", ")}`);
  process.exit(2);
}

const { values, missing } = await readSecrets(profile, SECRET_KEYS);
const lacking = required.filter((k) => missing.includes(k));
if (lacking.length) {
  console.error(`未登録: ${lacking.join(", ")}（npm run secrets -- set ${lacking[0]} で登録）`);
  process.exit(1);
}

// node はそのまま起動（引数の空白を壊さない）。それ以外は Windows で .cmd を解決するためシェル経由
const isNode = command === "node";
const child = spawn(isNode ? process.execPath : command, args, {
  stdio: "inherit",
  env: { ...process.env, ...values },
  shell: !isNode && process.platform === "win32",
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
