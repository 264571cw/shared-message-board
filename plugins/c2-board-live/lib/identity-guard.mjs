// identity-guard.mjs —— 默认令牌的守门人（R2「闭嘴」，2026-11-18 作者批）
//
// 为什么需要它：
//   c2-board-live 里凡是"没指定令牌就上板"的地方，取的都是 cfg.token。而 cfg.token 来自
//   `resolveBoardToken(config.token)`：config 里是空串 → 去读环境变量 → 再读
//   `~/.dsh/c2-board-token`。**它是什么身份，取决于那个文件当前装着谁的钥匙。**
//
//   2026-11-18 之前，那个文件装的是乙席的钥匙（板#4381 实测逐字节相同）——所以那些
//   "取默认令牌"的路径会把成果署成乙席（#4232、#4357 就是这么来的）。当天根令牌轮换成
//   dsh-console「控制台」之后，同样的代码悄悄变成了安全行为。
//
//   **这就是问题所在：安全与否由一个人的文件操作决定，代码里没有一句话在保证它。**
//   本模块把这条变成代码断言：默认令牌必须是控制台那一端的钥匙，否则一律闭嘴。
//
// 契约（与 test/identity-guard.test.mjs 一一对应）：
//   tokenOwner(endpoints, token)            → 这个令牌属于哪一端（查不到返回空串）
//   consoleTokenOrEmpty(token, endpoints)   → 能用就返回令牌，不能用就返回空串

const CONSOLE_ENDPOINT = "dsh-console";

function normToken(v) {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object" && typeof v.token === "string") return v.token.trim();
  return "";
}

/**
 * 令牌归属：返回持有该令牌的端点键。
 * 空令牌不匹配任何端点——否则"两个都是空"会被当成"对上了"。
 */
export function tokenOwner(endpoints, token) {
  const want = String(token || "").trim();
  if (!want) return "";
  let table = endpoints;
  if (!table || typeof table !== "object") return "";
  // 允许直接传 tokens4.json 的整包（{ endpoints: {...} }）
  if (table.endpoints && typeof table.endpoints === "object") table = table.endpoints;
  for (const [key, value] of Object.entries(table)) {
    if (normToken(value) === want) return key;
  }
  return "";
}

/**
 * 默认令牌能不能发言：只在它确实是控制台那一端的钥匙时返回它，否则返回空串。
 * 返回空串的语义是**闭嘴**——调用方不许改用别的钥匙，只许不发。
 */
export function consoleTokenOrEmpty(token, endpoints, consoleKey = CONSOLE_ENDPOINT) {
  const want = String(token || "").trim();
  if (!want) return "";
  return tokenOwner(endpoints, want) === consoleKey ? want : "";
}
