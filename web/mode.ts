// サーバーのモード（APP_MODE）を読み、記事のデモ・ローカルテストのときだけ画面のいちばん上に帯を出す。
// お客さん・厨房・席札の画面で共通。印刷した席札には出さない。
export type AppMode = "store" | "demo" | "local";
export interface Health {
  mode: AppMode;
  keyIssuing: boolean;
  /** demo のとき、この月にデモで渡せる残りの回数 */
  demoLeft?: number;
  ordering: boolean;
  kitchenLocked: boolean;
}

export async function fetchHealth(): Promise<Health | undefined> {
  try {
    const r = await fetch("/api/health", { cache: "no-store" });
    return r.ok ? ((await r.json()) as Health) : undefined;
  } catch {
    return undefined;
  }
}

const LABEL: Record<AppMode, string> = {
  store: "",
  demo: "記事のデモ（架空の店です。注文しても料理は届きません）",
  local: "ローカルテスト",
};

/** 帯を出す（store では出さない）。何度呼んでも1つだけ */
export function showModeBadge(mode: AppMode | undefined): void {
  document.getElementById("mode-badge")?.remove();
  if (!mode || mode === "store") return;
  const el = document.createElement("div");
  el.id = "mode-badge";
  el.className = `mode-badge ${mode}`;
  el.setAttribute("role", "note");
  el.textContent = LABEL[mode];
  el.setAttribute(
    "style",
    "position:relative;z-index:50;padding:4px 12px;text-align:center;font:700 13px/1.4 system-ui,sans-serif;" +
      (mode === "local" ? "background:#1f4d8a;color:#fff" : "background:#f0c445;color:#2a1d00"),
  );
  if (!document.getElementById("mode-badge-print")) {
    const st = document.createElement("style");
    st.id = "mode-badge-print";
    st.textContent = "@media print{.mode-badge{display:none!important}}";
    document.head.append(st);
  }
  document.body.prepend(el);
}

/** 厨房・席札の画面用：読んで帯を出すだけ */
export async function initModeBadge(): Promise<Health | undefined> {
  const h = await fetchHealth();
  showModeBadge(h?.mode);
  return h;
}
