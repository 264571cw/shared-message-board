import { withTimeout } from "./withTimeout.js";
import { consoleTokenOrEmpty, tokenOwner } from "./identity-guard.mjs";
// v4.14 (2026-11-18, 作者令「丙席又用了乙席的署名」)：
//   病根：c2_new_session 的作业会话结果自动上板走 board("/send")，不带令牌覆盖 → 用桥自己的
//   cfg.token（dsh-seat-b），于是丙席窗口的成果被署成乙席（board#4232 实测）。
//   修法：Config 加 presetTokens: { <preset>: "<tokens4 端点键>" }，自动上板（成功/失败/回报失败三类）
//   按会话 preset 取「会话自己的席位令牌 + display」上板；未配置的 preset 回退旧行为（cfg.token）。
//   同时 /send 支持 from 字段，让"署谁的"显式可读。重载：plugin_manager set_plugin include:c2-board-live 关→开。
// v4.13 (2026-11-14, DSH): ①config.json 热读——mtime 变化即 apply，改 mechanicalSkip 不再需要重载插件
//   （而"改配置必须重载"正是 00:23 摘 bundle + 死锁的触发点）；②地址过滤丢弃记账——投给本席却不在 wakeTo
//   的件（addrSkipped/addrSkippedSeat + wakeLog 行），治"水位推进但计数与日志双零"被误读成判定没执行；
//   ③成功唤醒逐条记账（wakeWoke + wakeNote），"已唤醒"不再只能靠 processed/events 聚合弱证。
//   备份 lib/index.js.bak_20261114_v413前。ESM 在进程启动时只读一次源码：**需重启 DSH 才生效**
//   （当前运行中的桥仍是 v4.12；改动只在下次进程启动时加载）。
// v0.2.1 (2026-11-10, DSH 三期 2.10): ①心跳文件 heartbeat.json——每 tick（成功/失败）写一次、启动先写一次，
//   供板子做「桥龄自检」（bridge_age_s）；写失败吞掉不影响 tick。②pendingJobs 泄漏修复——每 tick 用
//   /tasks?open=1 拉开放单集合，把已终态的单从 state.json 的 pendingJobs 里滤掉（实测残留已 verified 单）。
// v0.2.0 (2026-11-08, DSH 指挥席): 唤醒配置热读——wakeTick 每次先读 profile cordis.patch.yml 的 c2-board-live 段，
//   yml 里显式写了 wakeSession 就以 yml 为准（loadWake 不再用 wake.json 反覆盖）；改门牌不必重启。备份 lib/index.js.bak_20261108_2130_before_hotcfg。
// v4.8 (2026-11-05, DSH 末棒) 桥三处收口：①议事(tick)／值班接收器(wakeTick) 责任分区——不再一条消息两次模型调用；
//   ②回帖只发本批发件端、落回原帖房间（旧：to=all + #大群 = 全场广播）；③跳过类回声静默。
//   备份：lib/index.js.bak_20261105_bridge_v2。重载：plugin_manager set_plugin include:c2-board-live 关→开。
/**
 * c2-board-live — make the DSH GUI itself the group-chat host.
 *
 * Polls the C2 relay board (REST) and injects every new external message
 * into a dedicated live DSH session ("C2 群聊"), then posts the agent's
 * reply back to the board as from=DSH. The session is a normal DSH session,
 * so it shows up in the GUI session list and the author can chat in it too.
 *
 * 2026-10-24（作者裁定「群聊读板只分发不执行」）：
 *   群聊会话＝读板分发器——板上任务不在群聊内执行；
 *   单任务走 c2_new_session（结果自动上板），多任务走 c2_dispatch
 *   （多个分会话并行＋一个总会话总结整理），群聊只把分发单与
 *   总会话总结转交回板。协议文案随每条转发注入（renderIncoming）。
 */

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat, rename } from "node:fs/promises";
import { readFileSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const name = "c2-board-live";
export const inject = ["agents", "tools", "agentPresets"];

const SKIP = "（跳过）";

// 2026-10-23：看板令牌不再写进任何配置文件。解析顺序：
//   config.token -> 环境变量 C2_BOARD_TOKEN -> 令牌文件（默认 ~/.dsh/c2-board-token）
// 令牌文件优先，是因为 DSH 桌面端由 Explorer 启动，setx 设的变量不一定能
// 传到已运行的进程里；文件读取没有这个时序问题。
function resolveBoardToken(configured) {
  const direct = typeof configured === "string" ? configured.trim() : "";
  if (direct) return direct;
  const fromEnv = (process.env.C2_BOARD_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const file = (process.env.C2_BOARD_TOKEN_FILE || join(homedir(), ".dsh", "c2-board-token")).trim();
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}


// 2026-10-23：config 未指定 provider/model 时，跟随桌面端「默认模型」服务
// （agentDefaultModel，即 GUI 设置里选的那个），不再硬编码 deepseek-account/deepseek-flash
// —— 否则轮换出来的新窗口与 GUI 默认各管各的。服务读不到时才退回旧默认，行为不劣于改动前。
function hostDefaultSelection(ctxRef) {
  try {
    const service = ctxRef.get("agentDefaultModel");
    const selection = service?.currentSelection?.();
    if (
      typeof selection?.provider === "string" && selection.provider &&
      typeof selection?.model === "string" && selection.model
    ) {
      return { provider: selection.provider, model: selection.model };
    }
  } catch (error) {
    /* 服务缺失/未加载：退回旧默认 */
  }
  return { provider: "deepseek-account", model: "deepseek-flash" };
}

function resolveRoute(ctxRef, provider, model) {
  if (typeof provider === "string" && provider && typeof model === "string" && model) {
    return { provider, model };
  }
  return hostDefaultSelection(ctxRef);
}

// 2026-11-17 丙席 T-31 §七：按 preset 的路由映射（Host 配置，非逐次临时传参）。
// 背景：PresetDefinition 钉不了 model（实测＋源码核实，仅 id/name/description/order/plugins
// 五字段），而 launcher 总是 resolveRoute 显式钉路由、盖掉 preset 侧的 agentDefaultModel。
// 故桥配置加 presetRoutes: { <preset>: { provider, model } }。优先级：显式 provider+model
// （调用方点名）＞ presetRoutes［preset］＞ cfg.provider/cfg.model（旧行为不变）。
function routeForPreset(ctxRef, cfgRef, preset, options = {}) {
  const op = typeof options.provider === "string" && options.provider ? options.provider : "";
  const om = typeof options.model === "string" && options.model ? options.model : "";
  if (op && om) return { provider: op, model: om };
  const hit =
    cfgRef.presetRoutes && typeof cfgRef.presetRoutes === "object" && typeof cfgRef.presetRoutes[preset] === "object"
      ? cfgRef.presetRoutes[preset]
      : null;
  if (hit && typeof hit.provider === "string" && hit.provider && typeof hit.model === "string" && hit.model) {
    return { provider: hit.provider, model: hit.model };
  }
  return resolveRoute(ctxRef, op || cfgRef.provider, om || cfgRef.model);
}

// ── 墓碑（R3「去代签」，2026-11-19 作者批）────────────────────────────────
// 这里原来叫 posterForPreset(cfg, preset)：把 preset 映到某个席位的钥匙，让桥**替那个席位发言**。
// 2026-11-18 修过一次（查不到就不发），但结构没变：桥手里始终握着别人的钥匙，只要映射表写对一次，
// 它就会以别人的名义说话。I8 的结论是**不要这种组件存在**，而不是给它加更多判断。
// 现在的规则：桥只会以「控制台」的名义发**索引**；内容与回执由产出内容的那个会话自己发。
// 谁要恢复"按 preset 代签"，先回答一个问题：那把钥匙为什么在桥手里？
function posterForPreset() {
  return { token: "", from: "控制台", endpoint: "dsh-console", proxy: false };
}

function textOf(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

// ── 墓碑（R3「去代签」）──────────────────────────────────────────────────
// 这里原来叫 readTokenMap(file)：从 tokens4.json 里取 **dsh-seat-b 与 dsh-seat-a 两把席位钥匙**，
// 供 cfg.token / cfg.tokenWork 使用。它是桥"手里有别人的钥匙"的唯一来源。
// 已删除（不是注释掉）：留一个能取钥匙的函数在这儿，迟早会有调用方回来找它。
// 桥现在只认 ~/.dsh/c2-board-token（＝控制台），读不到就是空＝闭嘴。

// ── 墓碑（R3「去代签」）──────────────────────────────────────────────────
// 这里原来叫 resolveWakeToken(fallback)：写死读 dsh-seat-a 的钥匙，让桥**以甲席的名义**回帖。
// 由来是 2026-10-31 的补救（板子 recipientOk 只认任务 to 里的人），但那是拿"冒名"当补丁。
// 现在：唤醒回复如果还要发，就以控制台的名义发；发不出去就留在本地账里，不借别人的名字。
const WAKE_TOKEN_CACHE = { at: 0, val: "" };
function resolveWakeToken() {
  return "";
}

// 2026-11-16 (DSH): 身份表数据驱动——从 tokens4.json 读「端点名/显示名/主体名」，不再写死中文名。
// 背景：2026-11-15 板端改名（甲席→甲席、乙席→乙席）后，本插件六处写死旧名全部失配，
// 表现为自激唤醒、按显示名投递的件被丢弃、交付回报身份错。改名是板端常态，适配器必须吃数据。
// Config 可覆盖：identityFile / groupEndpoint / receiverEndpoint。
const ID_CACHE = { key: "", at: 0, val: { all: [], group: [], receiver: [] } };
function loadIdentitySets(file, groupEndpoint, receiverEndpoint) {
  const f = String(file || "./data/board/tokens4.json");
  const now = Date.now();
  if (ID_CACHE.key === f && now - ID_CACHE.at < 30000) return ID_CACHE.val;
  const out = { all: [], group: [], receiver: [] };
  const add = (arr, ...xs) => { for (const x of xs) { const s = String(x || "").trim(); if (s && !arr.includes(s)) arr.push(s); } };
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    const eps = j.endpoints || {};
    for (const [name, v] of Object.entries(eps)) {
      const aliases = [name, v && v.display, v && v.principal];
      if (String((v && v.client) || "").toLowerCase() === "dsh") add(out.all, ...aliases);
      if (name === (groupEndpoint || "dsh-seat-b")) add(out.group, ...aliases);
      if (name === (receiverEndpoint || "dsh-seat-a")) add(out.receiver, ...aliases);
    }
  } catch {}
  // 向后兼容：改名前的旧名永远可认（旧帖、旧台账里还带着）
  add(out.all, "乙席", "甲席", "dsh-seat-b", "dsh-seat-a");
  add(out.group, "乙席", "dsh-seat-b");
  add(out.receiver, "甲席", "dsh-seat-a");
  ID_CACHE.key = f; ID_CACHE.at = now; ID_CACHE.val = out;
  return out;
}

export function apply(ctx, config = {}) {
  const cfg = {
    baseUrl: String(config.baseUrl || "http://127.0.0.1:8765").replace(/\/+$/, ""),
    token: resolveBoardToken(config.token), // R3 去代签：不再回落 readTokenMap().bridge（那是乙席的钥匙）；读不到就是空＝闭嘴
    tokenWork: "", // R3 去代签：原来这里是甲席的钥匙（readTokenMap().work）
    tokensFile: String(config.tokensFile || ""),
    // 2026-11-16（DSH）：身份适配走数据——端点别名从 tokens4.json 读，可被 Config 覆盖。
    identityFile:
      typeof config.identityFile === "string" && config.identityFile
        ? config.identityFile
        : String(config.tokensFile || "") || "./data/board/tokens4.json",
    groupEndpoint: typeof config.groupEndpoint === "string" && config.groupEndpoint ? config.groupEndpoint : "dsh-seat-b",
    receiverEndpoint: typeof config.receiverEndpoint === "string" && config.receiverEndpoint ? config.receiverEndpoint : "dsh-seat-a",
    cwd: typeof config.cwd === "string" && config.cwd ? config.cwd : process.cwd(),
    intervalMs: Number(config.intervalMs) > 1500 ? Number(config.intervalMs) : 5000,
    title: typeof config.title === "string" && config.title ? config.title : "C2 群聊",
    provider: typeof config.provider === "string" ? config.provider : "",
    model: typeof config.model === "string" ? config.model : "",
    sandbox: typeof config.sandbox === "string" && config.sandbox ? config.sandbox : "workspace-write",
    preset: typeof config.preset === "string" && config.preset ? config.preset : "cordis",
    // 丙席 T-31 §七：preset→{provider,model} 路由映射（见 routeForPreset）。
    presetRoutes:
      config.presetRoutes && typeof config.presetRoutes === "object" && !Array.isArray(config.presetRoutes)
        ? config.presetRoutes
        : {},
    // 2026-11-18 作者令：preset→板端端点键（tokens4.json），作业会话结果自动上板时用它自己的席位令牌。
    presetTokens:
      config.presetTokens && typeof config.presetTokens === "object" && !Array.isArray(config.presetTokens)
        ? config.presetTokens
        : {},
    chatPreset: typeof config.chatPreset === "string" && config.chatPreset ? config.chatPreset : "standard",
    rotateDaily: config.rotateDaily !== false,
    rotateMaxEvents: Number(config.rotateMaxEvents) > 0 ? Number(config.rotateMaxEvents) : 600,
    enabled: config.enabled !== false,
    statePath:
      typeof config.statePath === "string" && config.statePath
        ? config.statePath
        : join(homedir(), ".dsh", "c2-board-live", "state.json"),
    // 2026-11-10 三期 2.10：心跳文件（板子做桥龄自检读这个 at；config.heartbeatPath 可覆盖）
    heartbeatPath:
      typeof config.heartbeatPath === "string" && config.heartbeatPath
        ? config.heartbeatPath
        : join(homedir(), ".dsh", "c2-board-live", "heartbeat.json"),
    // v2026-11-02：值班降噪——receipt/report/verify/ack 属于台账记账，不灌进议事会话（否则每条都要烧一次模型）
    forwardTypes: Array.isArray(config.forwardTypes) && config.forwardTypes.length
      ? config.forwardTypes.map(String)
      : ["job", "alert", "decision", "intel", "chat", "notice"],
    // 值班回复静默：纯"已阅/收到"不往板上贴
    suppressAckReply: config.suppressAckReply !== false,
    // 值班＝路由：带任务号的指令类件直接送进该单的执行会话（零模型），分不出去的才进议事
    routeToSession: config.routeToSession !== false,
    routeTypes: Array.isArray(config.routeTypes) && config.routeTypes.length ? config.routeTypes.map(String) : ["job", "alert", "decision"],
    wakeEnabled: config.wakeEnabled === true,
    wakeSession: typeof config.wakeSession === "string" ? config.wakeSession : "",
    wakeTo: Array.isArray(config.wakeTo) ? config.wakeTo.map(String) : ["甲席", "dsh-seat-a"],
    wakeStatePath:
      typeof config.wakeStatePath === "string" && config.wakeStatePath
        ? config.wakeStatePath
        : join(homedir(), ".dsh", "c2-board-live", "wake.json"),
    // v4.10 (2026-11-05, DSH): 值班会话是长会话，每次唤醒都要重读整段历史 ——
    // 实测一次"（跳过）"花掉 65.6K token（board#1655 唤醒 08:01）。事件数超过阈值就换一个
    // 新会话继续值班，把每次唤醒的固定成本从 65K 量级压回新会话量级。0 = 不轮换。
    wakeRotateEvents: Number(config.wakeRotateEvents) > 0 ? Number(config.wakeRotateEvents) : 0,
    // v4.11 (2026-11-05, DSH): 值班席用便宜模型做分诊 + 首唤醒给足时间。
    // 作者 08:1x 批准「按建议三层治」：规则前置已完成；小上下文轮换＋便宜模型在本版补齐。
    wakeIdleTimeoutMs: Number(config.wakeIdleTimeoutMs) > 0 ? Number(config.wakeIdleTimeoutMs) : 120000,
    // S1 bounded-wait timeouts (v2, 2026-11-17): 0/negative falls back to the default.
    tickWaitMs: Number(config.tickWaitMs) > 0 ? Number(config.tickWaitMs) : 300000,
    sessionSendWaitMs: Number(config.sessionSendWaitMs) > 0 ? Number(config.sessionSendWaitMs) : 900000,
    dispatchWaitMs: Number(config.dispatchWaitMs) > 0 ? Number(config.dispatchWaitMs) : 1800000,
    createWaitMs: Number(config.createWaitMs) > 0 ? Number(config.createWaitMs) : 1800000,
    wakeProvider: typeof config.wakeProvider === "string" ? config.wakeProvider : "",
    wakeModel: typeof config.wakeModel === "string" ? config.wakeModel : "",
    // v4.12 (2026-11-14, DSH): A1 真切换总闸——板 v5.0.0-s1 起 appendMessage 给机械帖打
    // mechanical:true（receipt/report/verify、client=system、撤销/任务告警）。true=跳过其唤醒；
    // false=回旧行为（机械帖照常唤醒）。代码默认 true（跟着板戳走），config.json 显式值优先。
    mechanicalSkip: config.mechanicalSkip !== false,
  };
  // ── 默认令牌守门（R2「闭嘴」，2026-11-18 作者批）──────────────────────────
  // 事实（2026-11-18 复核 + 11-19 红队修正）：
  //   cfg.token = resolveBoardToken(config.token)，配置里是空串 → 环境变量 → 读 ~/.dsh/c2-board-token。
  //   **关键：它只在 apply() 那一刻求值一次，之后是冻结的。** 所以"这几处回落署谁"取决于
  //   **插件上次 apply 时那个文件里装着谁的钥匙**，不是文件此刻的内容。
  //   11-18 22:54 根令牌被轮换成 dsh-console；而进程 22:08 起没重启、插件直到 11-19 00:03 才重新 apply
  //   ⇒ 那段时间里 cfg.token 冻结的仍是**乙席的钥匙**（红队用 c2-board-token 的备份件 sha 比对证实）。
  //   也就是说：#4232/#4357 那类误署不是历史，它在应用重启前一直活着。**安全不该依赖一次人工的文件替换。**
  // 现行为：默认令牌必须能在令牌表里对应到控制台那一端，否则返回空串＝闭嘴（不发，不冒名）。
  // 「闭嘴」的唯一持久证据。为什么不在板上发告警：发告警也要用这把已经不对的钥匙，
  // 板端会 401/403，而告警都包在 catch{} 里 → 板上零痕迹、本地只剩会被清空的 lastError。
  // 所以必须落一行本地账：`~/.dsh/c2-board-live/identity-refusals.ndjson`（追加写，不改不删）。
  const IDENTITY_REFUSAL_LOG = join(homedir(), ".dsh", "c2-board-live", "identity-refusals.ndjson");
  let identityRefused = 0;
  let identityRefusedLast = "";
  let identityRefusedOwner = "";
  function noteIdentityRefusal(reason, extra) {
    identityRefused += 1;
    identityRefusedLast = `${new Date().toISOString()} ${reason}`;
    lastError = reason;
    try {
      mkdirSync(dirname(IDENTITY_REFUSAL_LOG), { recursive: true });
      appendFileSync(
        IDENTITY_REFUSAL_LOG,
        JSON.stringify({ at: new Date().toISOString(), reason, ...(extra || {}) }) + "\n",
        "utf8",
      );
    } catch {
      /* 留痕失败不改变判定：宁可没记上，也不能因此放行 */
    }
    console.warn("[c2-board-live] " + reason);
  }

  // ── 「这把钥匙是谁的」——问板，不问本地令牌表（2026-11-19 R3 修正）────────────
  // 上一版为了判断令牌归属，把整份 tokens4.json（18 个端点的明文钥匙）读进内存并缓存 30 秒。
  // 红队指出：那等于桥手里握着整串钥匙，只是当前没解引用——"不代签"就成了姿态。
  // 现在改为问板：`GET /me` 会回答这个令牌属于哪一端。**板的答案才是身份真值**（它按令牌算身份），
  // 桥的内存里从此只有"控制台那一把"，其余席位钥匙一次都不进来。
  // 注意：这里必须用裸 fetch，不能走 board()——board() 会回来调用本函数，无限递归。
  // 缓存按令牌末 8 位做键，避免把整把令牌存在缓存里。
  const ME_CACHE = { at: 0, key: "", owner: "" };
  async function tokenOwnerViaBoard(tok) {
    const key = String(tok || "").slice(-8);
    const now = Date.now();
    if (ME_CACHE.owner && ME_CACHE.key === key && now - ME_CACHE.at < 30000) return ME_CACHE.owner;
    try {
      const r = await fetch(cfg.baseUrl + "/me", { headers: { "x-token": tok }, signal: AbortSignal.timeout(5000) });
      const j = await r.json().catch(() => null);
      const owner = String(j?.endpoint || "");
      ME_CACHE.at = now;
      ME_CACHE.key = key;
      ME_CACHE.owner = owner;
      return owner;
    } catch {
      return ""; // 板不可达＝证明不了它是控制台 → 闭嘴（调用方会拒绝）
    }
  }

  /**
   * 默认令牌守门：只有「板说这把钥匙属于 dsh-console」才放行；否则返回空串＝闭嘴。
   * 必须是 async（要问板）；调用方 board() 已经 await。
   */
  async function defaultToken() {
    const tok = String(cfg.token || "").trim();
    if (!tok) return "";
    const owner = await tokenOwnerViaBoard(tok);
    if (owner === "dsh-console") return tok;
    identityRefusedOwner = owner || "(板未识别)";
    noteIdentityRefusal("默认令牌不是控制台那一端的钥匙——已闭嘴，不以此身份发言", {
      owner: identityRefusedOwner,
    });
    return "";
  }
  // R3 补正（2026-11-19 02:0x，红队实证）：桥用控制台钥匙打 /start、/accept 会被板按
  // "不是收件人"拒（recipientOk），并在任务台账里留下 wrong_recipient_* 永久脏痕。
  // 桥不是任务收件人，本来就不该改任务状态机——所以先判"我这把钥匙是不是该单的收件人"，
  // 不是就跳过并记本地账，绝不发一条注定被拒且会弄脏台账的请求。
  async function signForTask(no) {
    const owner = await tokenOwnerViaBoard(String(cfg.token || ""));
    if (!owner) return false;
    try {
      const tk = await board("/tasks");
      const row = (tk.tasks || []).find((x) => x.no === no);
      const to = row && Array.isArray(row.to) ? row.to.map(String) : [];
      if (!to.length) return false;
      return to.includes(owner) || to.includes("all");
    } catch {
      return false;
    }
  }
  // v4.11：不改 cordis 配置也能调参——~/.dsh/c2-board-live/config.json（环境变量 C2_LIVE_CONFIG 可覆盖）。
  // 优先级：显式 config key > config.json > 代码默认。
  // v4.13 (2026-11-14, DSH): config.json **热读**——mtime 变化即重新 apply，不必重载插件。
  //   触发原因：v4.12 的回滚验证要求把 mechanicalSkip 置 false，而"改配置必须重载插件"正是
  //   2026-11-14 00:23 摘 bundle + 死锁的触发点。现在改文件即生效，回滚验证不再需要重载。
  //   备份：lib/index.js.bak_20261114_v413前。
  const liveCfgPath = process.env.C2_LIVE_CONFIG || join(homedir(), ".dsh", "c2-board-live", "config.json");
  let liveCfgMtime = 0;
  function applyLiveConfig(lc) {
    if (!lc || typeof lc !== "object") return;
    if (Number.isFinite(Number(lc.wakeRotateEvents))) cfg.wakeRotateEvents = Math.max(0, Number(lc.wakeRotateEvents));
    if (Number.isFinite(Number(lc.wakeIdleTimeoutMs)) && Number(lc.wakeIdleTimeoutMs) > 0) cfg.wakeIdleTimeoutMs = Number(lc.wakeIdleTimeoutMs);
    if (Number.isFinite(Number(lc.rotateMaxEvents)) && Number(lc.rotateMaxEvents) > 0) cfg.rotateMaxEvents = Number(lc.rotateMaxEvents);
    if (typeof lc.wakeProvider === "string" && lc.wakeProvider) cfg.wakeProvider = lc.wakeProvider;
    if (typeof lc.wakeModel === "string" && lc.wakeModel) cfg.wakeModel = lc.wakeModel;
    // v4.12：mechanicalSkip 只认真正的布尔。非布尔（字符串 "false"/数字/缺失）一律不覆盖
    // 代码默认 true —— 宁可按"跳过机械帖"跑（省电），也不因为写错类型把噪音放回来。
    if (typeof lc.mechanicalSkip === "boolean") cfg.mechanicalSkip = lc.mechanicalSkip;
    else if (lc.mechanicalSkip !== undefined) {
      try { console.warn("[c2-board-live] config.json mechanicalSkip 非布尔，已忽略并保持默认 " + String(cfg.mechanicalSkip) + ": " + JSON.stringify(lc.mechanicalSkip)); } catch {}
    }
  }
  try {
    applyLiveConfig(JSON.parse(readFileSync(liveCfgPath, "utf8")) || {});
  } catch {}
  // 2026-11-16（DSH）：身份集合数据驱动（tokens4.json → 端点别名），改名不再断适配。
  const ids = () => loadIdentitySets(cfg.identityFile, cfg.groupEndpoint, cfg.receiverEndpoint);
  const selfIds = () => ids().all;
  const receiverIds = () => ids().receiver;
  const wakeRoute = () => resolveRoute(ctx, cfg.wakeProvider || cfg.provider, cfg.wakeModel || cfg.model);

  let agent = null;
  let sid = "";
  let watermark = { since: 0, lastTs: "" };
  let busy = false;
  let timer = null;
  let lastTick = "";
  let lastError = "";
  let processed = 0;
  let skipped = 0;
  let tickCount = 0; // 2026-11-10 三期 2.10：心跳自增计数（每次写心跳 +1）
  let routedCount = 0;
  let lastRouted = "";
  let sessionStartedAt = "";
  let sentIds = new Set();
  let pendingJobs = [];
  let lastTickCausedBy = null;
  const jobBySession = new Map();
  let wakeSince = 0;
  const wakeStartedAt = Date.now();
  const wakeSeen = new Map();
  const wakeDone = new Set();
  // v4.14 (2026-11-07, DSH): 同一件连续失败计数。旧版一件失败就把 wakeStuck 钉住 → 整条链永久零投递
  // （实测 board#1787 卡 15 分钟，期间 #1788–#1794 全部没投出去）。
  const wakeFails = new Map();
  let wakeBusy = false;
  let wakeTimer = null;
  let wakeLast = "";
  let wakeError = "";
  // v4.12 (2026-11-14, DSH): mechanical 跳过账。板 v5.0.0-s1 只在消息顶层加 mechanical:true，
  // 不加任何日志；桥侧若也不记账，「跳过了哪些帖」就只剩自述。故：wakeLog 留最近 40 条判定原文，
  // wakeMechSkipped 计数，两者随 saveWake 落进 wake.json，重启/重载后可查。
  const wakeLog = [];
  let wakeMechSkipped = 0;
  // v4.13 (2026-11-14, DSH): 补两笔账——成功唤醒、地址过滤丢弃。
  // 2026-11-14 事故：board#3161/#3170 投给 dsh-seat-b（不在 wakeTo），水位推进、计数零、日志空，
  // 被误读成"机械判定没执行/白名单吞掉"。地址过滤先丢这件事必须上账；
  // 成功路由也要有逐条证据，否则"没误伤非机械帖"永远只能弱证。
  let wakeWoke = 0;
  let wakeAddrSkipped = 0;
  let wakeAddrSkippedSeat = 0;
  let wakeAddrLast = "";
  function wakeNote(line) {
    try {
      wakeLog.push(line);
      if (wakeLog.length > 40) wakeLog.splice(0, wakeLog.length - 40);
      console.log("[c2-board-live] " + line);
    } catch {}
  }

  async function loadState() {
    try {
      const raw = await readFile(cfg.statePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.watermark && Number.isInteger(parsed.watermark.since)) {
          watermark = {
            since: parsed.watermark.since,
            lastTs: typeof parsed.watermark.lastTs === "string" ? parsed.watermark.lastTs : "",
          };
        }
        if (typeof parsed.sessionId === "string") sid = parsed.sessionId;
        if (typeof parsed.sessionStartedAt === "string") sessionStartedAt = parsed.sessionStartedAt;
        if (Array.isArray(parsed.sentIds)) sentIds = new Set(parsed.sentIds.filter((x) => Number.isInteger(x)));
        if (Array.isArray(parsed.pendingJobs)) pendingJobs = parsed.pendingJobs.slice(0, 50);
      }
    } catch {
      /* first run */
    }
  }

  async function saveState() {
    try {
      await mkdir(dirname(cfg.statePath), { recursive: true });
      const body = { version: 2, sessionId: sid, sessionStartedAt, watermark, sentIds: [...sentIds].slice(-500), pendingJobs };
      await writeFile(cfg.statePath, JSON.stringify(body, null, 2), "utf8");
    } catch (error) {
      lastError = `state save failed: ${String(error?.message ?? error)}`;
    }
  }

  // 2026-11-10 三期 2.10：心跳文件——板子用它做「桥龄自检」（bridge_age_s = now - at）。
  // 约定：每 tick 写一次（成功/失败都写：失败时 lastError 有值、at 仍更新），启动时先写一次。
  // 写失败必须吞掉：心跳是观测面，绝不允许影响转发主流程。
  async function writeHeartbeat() {
    try {
      tickCount += 1;
      const body = {
        at: new Date().toISOString(),
        tick: tickCount,
        sessionId: sid,
        watermark: { since: watermark.since, lastTs: watermark.lastTs },
        lastError: lastError || "",
        skipped: Number(skipped || 0),
        processed: Number(processed || 0),
        pid: process.pid,
      };
      await mkdir(dirname(cfg.heartbeatPath), { recursive: true });
      // 复审 MINOR-7：先写 tmp 再 rename，避免板子读到半截 JSON（一次性 stale 抖动）。
      const tmp = cfg.heartbeatPath + ".tmp";
      await writeFile(tmp, JSON.stringify(body, null, 2), "utf8");
      await rename(tmp, cfg.heartbeatPath);
    } catch {
      /* 心跳写失败不影响 tick（2026-11-10 三期 2.10） */
    }
  }

  async function board(path, init = {}, tokenOverride) {
    // tokenOverride 为空时：
    //   · 写（POST）→ defaultToken()：默认令牌必须属于控制台那一端，否则闭嘴（不冒名）。
    //   · 读（GET） → 直接用 cfg.token：读不产生署名，没有冒名风险；
    //     若这里也拦，根令牌一旦配错，桥连"看板"都做不了——那是把署名问题升级成可用性问题。
    const isWrite = String(init.method || "GET").toUpperCase() !== "GET";
    const tok = tokenOverride || (isWrite ? await defaultToken() : String(cfg.token || ""));
    const headers = { "Content-Type": "application/json" };
    if (tok) headers["X-Token"] = tok;
    const p = String(path);
    if (p.startsWith("/messages")) {
      const q = p.includes("?") ? p.slice(p.indexOf("?") + 1) : "";
      const r = await fetch(cfg.baseUrl + "/inbox?" + q, { headers, signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error("HTTP " + r.status + ": " + JSON.stringify(j));
      return (j.messages || []).map((m) => ({ ...m, to: Array.isArray(m.to) ? m.to.join(",") : (m.to || "all") }));
    }
    if (p === "/send") {
      const raw = JSON.parse((init && init.body) || "{}") || {};
      const TYPE = { notice: "chat", intel: "chat", chat: "chat", job: "job", contract: "job", ack: "receipt", receipt: "receipt", report: "report" };
      const payload = { text: String(raw.text || ""), type: TYPE[String(raw.type || "chat").toLowerCase()] || "chat" };
      if (raw.topic) payload.topic = raw.topic;
      if (raw.to) payload.to = Array.isArray(raw.to) ? raw.to : String(raw.to).split(",").map((s) => s.trim()).filter(Boolean);
      // 2026-11-18 作者令：显式 from 可读（板端仍按令牌校验，from 必须等于令牌的 display 或 keyName）。
      if (raw.from) payload.from = String(raw.from);
      if (raw.reply_to) payload.reply_to = raw.reply_to;
      if (raw.caused_by) payload.caused_by = raw.caused_by;
      if (raw.task) payload.task = raw.task;
      payload.client_msg_id = "dsh-" + randomUUID();
      const r = await fetch(cfg.baseUrl + "/post", { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error("HTTP " + r.status + ": " + JSON.stringify(j));
      if (j && Number.isInteger(j.id)) { sentIds.add(j.id); await saveState(); }
      return j;
    }
    if (p === "/ack") {
      const raw = JSON.parse((init && init.body) || "{}") || {};
      const r = await fetch(cfg.baseUrl + "/ack", { method: "POST", headers, body: JSON.stringify({ id: raw.msg_id || raw.id || 0, status: raw.status || "read" }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error("HTTP " + r.status + ": " + JSON.stringify(j));
      return j;
    }
    const response = await fetch(cfg.baseUrl + p, { ...init, headers: { ...headers, ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error("HTTP " + response.status + ": " + JSON.stringify(body));
    return body;
  }

  function seedSandbox() {
    try {
      agent?.session?.append?.("sandbox/mode", { mode: cfg.sandbox });
    } catch (error) {
      lastError = `sandbox seed failed: ${String(error?.message ?? error)}`;
    }
  }

  async function ensureAgent() {
    if (agent) return agent;
    if (sid) {
      try {
        const live = ctx.agents.get(SessionId(sid));
        if (live) {
          agent = live;
          return agent;
        }
      } catch {
        /* fall through to resume */
      }
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: SessionId(sid),
          agentOptions: resolveRoute(ctx, cfg.provider, cfg.model),
        });
        agent = resumed.agent;
        seedSandbox();
        return agent;
      } catch (error) {
        lastError = `resume failed: ${String(error?.message ?? error)}`;
      }
    }
    const next = SessionId(randomUUID());
    const created = await ctx.agents.create({
      sessionId: next,
      meta: { cwd: cfg.cwd, agentPreset: cfg.chatPreset },
      agentOptions: resolveRoute(ctx, cfg.provider, cfg.model),
      setup: async (agentCtx) => {
        try {
          await ctx.agentPresets?.mount?.(agentCtx, cfg.chatPreset);
        } catch (error) {
          lastError = `preset mount failed: ${String(error?.message ?? error)}`;
        }
      },
    });
    agent = created.agent;
    seedSandbox();
    sid = String(next);
    sessionStartedAt = new Date().toISOString();
    try {
      const stamp = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const label = `${cfg.title} · ${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`;
      ctx.get("sessionTitle")?.rename?.(agent.session, label);
    } catch {
      /* cosmetic */
    }
    await saveState();
    return agent;
  }

  // 2026-10-24 群聊读板只分发协议：转发文案即操作规程——群聊不执行任务，
  // 只分发（c2_new_session / c2_dispatch）并转交分发单与总会话总结。
  // 2026-10-31：桥只处理发给「乙席」或 all 的件；别的端（zcode/codex/甲席）的件不转发、不受理，
  // 避免本群聊抢接别人的派单（board#40 被议事抢接→红灯 的实拍事故）。
  // v2026-11-02：值班席自称「甲席/dsh-seat-a」，也是本桥的收件身份——不加上它，发给值班的件会被直接丢掉
  function addressedToSelf(message) {
    const tgt = (Array.isArray(message.to) ? message.to : String(message.to || "").split(","))
      .map((x) => String(x).trim())
      .filter(Boolean);
    if (!tgt.length) return true;
    if (tgt.includes("all")) return true;
    const receiverOnly = tgt.every((x) => receiverIds().includes(x));
    if (cfg.wakeEnabled && cfg.wakeSession && receiverOnly) return false;
    return tgt.some((x) => selfIds().includes(x));
  }

  function renderIncoming(messages) {
    const lines = messages.map(
      (message) => `board#${message.id}@${message.ts} ${message.from}→${message.to}${message.type ? ` (${message.type})` : ""}\n${message.text}`,
    );
    return [
      "【C2 群聊 · 自动转发】板上有新消息：",
      "",
      ...lines,
      "",
      "请按【群聊读板只分发协议】处理（作者裁定 2026-10-24：任务不在群聊内执行）：",
      "0) 桥已按收件人过滤：只有发给「乙席」或 all 的件会出现在这里；别的端的件不会转来，不要代答、不要分发。",
      "1) 这条不需要回应 → 只回复“" + SKIP + "”。",
      "2) 纯口头件（简单确认／信息同步，无需任何实际工作）→ 直接回复你的发言正文，桥会把它发到板上（from=DSH；不要调用 board_post / board_ack 等板工具，否则会重复发）。",
      "3) 实质任务（凡需核验、写文件、跑代码、调查、产出成果）→ 不在群聊内动手，必须分发：",
      "   · 单任务：调用 c2_new_session（title=任务名；task=板上原文全文＋边界条件＋产出文件路径与回件要求）。作业会话完成后结果自动上板；你的回复＝分发单（会话 id／标题／任务摘要），不含执行细节。",
      "   · 多任务：调用 c2_dispatch（jobs=[每条任务线一项，task 内含产出文件路径]，summaryTask=如何总结整理、写到哪、返回什么）——分会话并行执行、总会话总结整理，工具返回总会话总结；把该总结作为你的回复正文贴出（桥转交到板上）。",
      "   · 证据与产出全部落文件（文件为总线），群聊只转交结论；分发后不要自己重复执行任务内容。",
    ].join("\n");
  }

  function readReplyFrom(target, baseline) {
    const log = target?.session?.log ?? [];
    const fresh = log.slice(baseline);
    let reply = "";
    for (const entry of fresh) {
      if (entry?.type === "assistant/message") {
        const value = textOf(entry.data?.message?.content);
        if (value) reply = value;
      }
    }
    return reply;
  }

  async function readReply(baseline) {
    return readReplyFrom(agent, baseline);
  }

  function shouldRotate() {
    if (!agent) return "";
    const events = (agent.session.log ?? []).length;
    if (events > cfg.rotateMaxEvents) return `事件数 ${events}`;
    if (cfg.rotateDaily && sessionStartedAt) {
      try {
        if (new Date(sessionStartedAt).toDateString() !== new Date().toDateString()) return "跨天";
      } catch {
        /* ignore */
      }
    }
    return "";
  }

  async function rotateChat(reason) {
    const oldSid = sid;
    agent = null;
    sid = "";
    await ensureAgent();
    await saveState();
    try {
      await board("/send", {
        method: "POST",
        body: JSON.stringify({
          to: "all",
          type: "notice",
          text: `【群聊换新】旧窗口 ${oldSid || "(无)"} 已归档；新窗口 ${sid}（原因：${reason}）。板水位续接，旧消息不重放。`,
        }),
      });
    } catch (error) {
      lastError = `rotate notice failed: ${String(error?.message ?? error)}`;
    }
    return { sessionId: sid, oldSessionId: oldSid, reason };
  }

  // 2026-11-17 丙席（作者指令）：工作会话两连修——
  // ① 挂进甲席工作区登记（否则 UI 落「未分组」；board-seats 给两席做过 attach，
  //    桥起的工作会话此前缺这一步）；② 标题按甲席/乙席命名规则打时间戳：
  //    无 `YYYY-MM-DD HH:mm` 的补成 `<原名> · <stamp> 开`。两步幂等、失败不拦创建。
  function stampTitle(title, when = new Date()) {
    const raw = String(title || "").trim();
    if (/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(raw)) return raw;
    const d = when instanceof Date ? when : new Date(when);
    const p = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    return `${raw || "会话"} · ${stamp} 开`;
  }

  async function attachToWorkspace(sessionId) {
    try {
      const registry = ctx.get?.("workspaceRegistry");
      const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      let ws;
      try {
        ws = await registry?.resolveByPath?.(cfg.cwd);
      } catch {
        /* fall through to list */
      }
      if (!ws) {
        const all = await registry?.list?.();
        ws = (all || []).find((w) => norm(w.path) === norm(cfg.cwd));
      }
      if (!ws || typeof ws.attachSession !== "function") return false;
      await ws.attachSession(String(sessionId));
      return true;
    } catch (error) {
      lastError = `workspace attach failed: ${String(error?.message ?? error)}`;
      return false;
    }
  }

  // R3「去代签」：桥不再替会话上板，所以必须把"你自己发"这件事写进它的任务正文里。
  // 这一半是散文（不保证）；另一半是机械的——桥手上已经没有你的钥匙，它想代也代不了。
  function withAttributionNotice(task) {
    return (
      String(task || "") +
      "\n\n---\n【归属 I8 · 不代签】桥不再替你上板，也不再替你交回执。\n" +
      "· 你不必上板，也不必签名：把结果与交付路径写清楚就行（交付文件用绝对路径，完成时在回复里写明）。如果你恰好是挂席位的窗（如丙席预设），可以自己用 seat_post；否则不要借任何人的名义。\n" +
      "· 交回执是派单席的事：他会用自己的席位钥匙 seat_report，并带上任务号与交付路径。你签不了回执是正常的。"
    );
  }

  function spawnWorkAgent(title, task, preset, route) {
    const sessionId = SessionId(randomUUID());
    return ctx.agents
      .create({
        sessionId,
        meta: { cwd: cfg.cwd, agentPreset: preset },
        agentOptions: route,
        setup: async (agentCtx) => {
          try {
            await ctx.agentPresets?.mount?.(agentCtx, preset);
          } catch (error) {
            lastError = `job preset mount failed: ${String(error?.message ?? error)}`;
          }
        },
      })
      .then((created) => {
        const workAgent = created.agent;
        try {
          workAgent.session.append?.("sandbox/mode", { mode: cfg.sandbox });
        } catch {
          /* ignore */
        }
        try {
          ctx.get("sessionTitle")?.rename?.(workAgent.session, title);
        } catch {
          /* cosmetic */
        }
        // 2026-11-17 丙席（作者指令）：新工作会话挂进甲席工作区，
        // 否则 UI 落「未分组」。异步随它去，失败只记 lastError 不拦任务投递。
        void attachToWorkspace(String(sessionId));
        const baseline = (workAgent.session.log ?? []).length;
        workAgent.followup(
          createUserMessage({ content: [{ type: "text", text: withAttributionNotice(task) }], source: { kind: "user" } }),
        );
        return { sessionId: String(sessionId), workAgent, baseline, preset, route };
      });
  }

  // 2026-10-31 修复：交付回报必须用「本单收件人」的身份。
  // 板子 board4 的 recipientOk 只认任务 to 里的人；旧代码固定用 cfg.tokenWork
  // （= 甲席 / dsh-seat-a），而本批单都发给乙席（dsh-seat-b），
  // 于是每单交付都被 403 not your task 拒收，还误报成「文件核对失败」。
  // ── 墓碑（R3「去代签」）────────────────────────────────────────────────
  // 这里原来叫 tokenForTask(no)：**按任务的收件人**反推"该用谁的钥匙去交回执"，
  // 只发给甲席的单就返回甲席的钥匙，其余返回默认令牌。它从来不知道"是谁交的活"。
  // 现在一律返回空串＝不发：回执必须由产出内容的会话自己用 seat_report 提交。
  // 保留函数是为了让两个调用点显式地"什么也拿不到"，而不是让它们悄悄改走别处。
  async function tokenForTask() {
    return "";
  }

  // 2026-11-01：续跑任务支持——把任务绑定到会话（从 pendingJobs 取，或
  // 按 taskNo 直接查板取单），供 createWorkSession 与 c2_session_send 复用。
  // 成功返回 job 对象 {no,deliverable}，失败返回 null。
  async function attachJobToSession(sessionId, taskNo) {
    if (typeof taskNo === "string" && taskNo.trim()) {
      // 直接按号查板取任务单（续跑场景）
      const no = taskNo.trim();
      try {
        const tk = await board("/tasks");
        const row = (tk.tasks || []).find((x) => x.no === no);
        if (!row || !row.no) return null;
        const job = { no: row.no, deliverable: row.deliverable || "" };
        jobBySession.set(sessionId, job);
        // 2026-11-01 冒烟实证：同一单可能被绑到两个会话——续跑按 taskNo 绑一次，
        // 群聊另开的工作会话又从这个队列里取到同一单，于是同一单收到两条 /report。
        // 按 taskNo 绑定时把该单从 pendingJobs 摘掉，避免重复绑定。
        pendingJobs = pendingJobs.filter((x) => x.no !== job.no);
        try {
          if (await signForTask(job.no)) await board("/start", { method: "POST", body: JSON.stringify({ no: job.no, session_id: sessionId }) }); else { lastError = `任务 ${job.no}：桥的钥匙不是收件人，跳过 /start（台账不留脏痕）`; console.warn("[c2-board-live] skip /start:", job.no); }
        } catch (error) {
          const msg = String(error?.message ?? error);
          if (!msg.includes("409")) lastError = "start failed: " + msg;
        }
        return job;
      } catch (error) {
        lastError = "attachJobToSession(taskNo) failed: " + String(error?.message ?? error);
        return null;
      }
    }
    // 无 taskNo：走旧逻辑——从 pendingJobs 队列取第一个可用的
    let job = null;
    while (!job && pendingJobs.length) {
      const cand = pendingJobs[0];
      try {
        const tk = await board("/tasks");
        const row = (tk.tasks || []).find((x) => x.no === cand.no);
        if (!row) { job = pendingJobs.shift(); break; }
        if (row.state === "dispatched" || row.state === "accepted") { job = pendingJobs.shift(); break; }
        pendingJobs.shift();
      } catch { job = pendingJobs.shift(); break; }
    }
    if (job) {
      jobBySession.set(sessionId, job);
      try {
        if (await signForTask(job.no)) await board("/start", { method: "POST", body: JSON.stringify({ no: job.no, session_id: sessionId }) }); else { lastError = `任务 ${job.no}：桥的钥匙不是收件人，跳过 /start（台账不留脏痕）`; console.warn("[c2-board-live] skip /start:", job.no); }
      } catch (error) {
        const msg = String(error?.message ?? error);
        if (!msg.includes("409")) lastError = "start failed: " + msg;
      }
    }
    return job;
  }

  async function createWorkSession(title, task, options = {}) {
    const finalTitle = stampTitle(title);
    // 2026-11-18 丙席修（作者授权「身份从钥匙」）：原来缺省 preset 一律落 cfg.preset（＝"cordis"），
    // 于是「丙席」起的会话其实跑在 cordis 预设上，presetTokens 查不到条目 → 自动上板回落到桥令牌
    // （＝乙席的令牌）→ 署名成乙席。这就是 board#4357 的真因。
    // 现改：① 工具没传 preset 时，先看**调用方自己的**预设（丙席调就用丙席，乙席调就用乙席）；
    //      ② 仍算不出来才落 cfg.preset（旧行为兜底）。
    // 2026-11-19 02:2x（作者授权"抛弃旧枷锁"）：不再要求调用方阻塞等结果。
    // 起会话时记下**调用方 agent**，跑完后把「回复 + 交付路径 + 该谁交回执」直接投回给它。
    // 投递用 followup（会唤醒调用方），不是 inject（不唤醒）——这一步需要它动手交回执。
    const callerAgent = (() => {
      try { return ctx.agents?.currentInitiator?.() || null; } catch { return null; }
    })();
    const callerPreset = (() => {
      try {
        const s = ctx.agents?.currentInitiator?.()?.session;
        if (!s) return "";
        return String(ctx.agentPresets?.presetForSession?.(s) || "");
      } catch {
        return "";
      }
    })();
    const preset = typeof options.preset === "string" && options.preset ? options.preset : callerPreset || cfg.preset;
    const route = routeForPreset(ctx, cfg, preset, options);
    const provider = route.provider;
    const model = route.model;
    const causedBy = options.caused_by ?? null;
    const spawned = await spawnWorkAgent(finalTitle, task, preset, route);
    const { sessionId, workAgent, baseline } = spawned;
    await attachJobToSession(sessionId, "");
    const result = { sessionId, title: finalTitle, preset, provider, model };
    let replyText = "";
    let deliverablePath = "";
    let deliverableMeta = "";
    const finish = async () => {
      try {
        await withTimeout(workAgent.whenIdle(), cfg.createWaitMs || 1800000, "CREATE_WAIT_TIMEOUT", { sessionId: String(sessionId) });
        const reply = readReplyFrom(workAgent, baseline);
        replyText = reply;
        const tracked = jobBySession.get(sessionId) || null;
        if (tracked && tracked.deliverable) {
          try {
            const st = await stat(tracked.deliverable);
            deliverablePath = String(tracked.deliverable);
            deliverableMeta = `任务 ${tracked.no}｜path=${String(tracked.deliverable)}｜bytes=${st.size}｜sha256=${sha}`;
            const buf = await readFile(tracked.deliverable);
            const sha = createHash("sha256").update(buf).digest("hex");
            // R3（2026-11-19 作者批「去代签」）：桥**不再替会话交回执**。
            // 回执写的是"谁交付了这份东西"，只有产出者本人有资格签。桥能做的只有两件：
            //   ① 把指纹算出来（让读账的人能核）② 用「控制台」的名义说清"回执还没交、该谁交"。
            await board(
              "/post",
              {
                method: "POST",
                body: JSON.stringify({
                  type: "alert",
                  from: "控制台",
                  text:
                    `【交付已落盘·回执待本人提交】任务 ${tracked.no}\n` +
                    `path=${String(tracked.deliverable).replace(/\\/g, "/")} bytes=${st.size} mtime=${st.mtimeMs} sha256=${sha}\n` +
                    `I8「不代签」：桥不再替会话提交 /report。请产出该文件的会话用自己的席位钥匙 ` +
                    `seat_report(no=${tracked.no}, path=...) 提交；\n` +
                    `若该会话没有席位身份，这条回执就不会存在——这是有意的：宁可没有回执，也不要一条署错人的回执。`,
                  ...(causedBy ? { caused_by: causedBy } : {}),
                }),
              },
              await defaultToken(),
            );
          } catch (error) {
            const em = String(error?.message ?? error);
            lastError = "report failed: " + em;
            const head = /403|not your task/i.test(em) ? "交付回报被板子拒收（回报身份不对；文件已落盘，不等于失败）" : "交付回报失败";
            // 必须用 alert、且正文不出现 "TASK:" 前缀：board4 只对 type=receipt/report 做 findTask，
            // 若失败通知写成 type=report + "TASK:xxx"，会被当成一次成功回报、把任务置 reported 且 path="" bytes=0（谎报绿灯）。
            try { await board("/post", { method: "POST", body: JSON.stringify({ type: "alert", from: "控制台", text: head + "｜任务号 " + tracked.no + "\n" + em }) }, await defaultToken()); } catch {}
          }
          jobBySession.delete(sessionId);
        }
        const causedByBody = causedBy ? { caused_by: causedBy } : {};
        // R3（2026-11-19 作者批「去代签」）：桥只发**索引**，不代发内容、不代署名。
        // 索引里写清三件事：谁跑的、正文是什么、以及"本条不代表它的署名"。
        // 为什么还发：完全不发＝活没有回音，那是另一种故障。发但说清归属，比不发更安全。
        try {
          await board(
            "/post",
            {
              method: "POST",
              body: JSON.stringify({
                to: ["all"],
                type: "chat",
                from: "控制台",
                text:
                  `【作业会话完成·索引】${title}（会话 ${sessionId}，预设 "${preset}"）\n` +
                  `本条由「控制台」发出，只是索引：**它不是成果，也不是任何人的署名**。\n` +
                  `正文刻意不放在这里——产出与回执应由派单席用自己的席位钥匙转述/提交（I8 不代签）。\n` +
                  `要内容请向派单席索取；不要拿这条索引去推断产出归属。` + (deliverableMeta ? "\n" + deliverableMeta : ""),
                instance: String(sessionId || ""),
                ...causedByBody,
              }),
            },
            await defaultToken(),
          );
        } catch (error) {
          lastError = "completion index post failed: " + String(error?.message ?? error);
        }
      } catch (error) {
        lastError = `job session failed: ${String(error?.message ?? error)}`;
        try {
          try {
            await board("/post", { method: "POST", body: JSON.stringify({ type: "alert", text: `【作业会话失败】${title}（${sessionId}）\n${String(error?.message ?? error)}` }) }, await defaultToken());
          } catch {}
        } catch {}
      }
      return { reply: replyText, deliverable: deliverablePath };
    };
    function deliverToCaller(text) {
      try {
        if (!callerAgent || callerAgent === workAgent) return false;
        callerAgent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
        return true;
      } catch (error) {
        lastError = "deliverToCaller failed: " + String(error?.message ?? error);
        return false;
      }
    }
    function buildSummary(fin) {
      const r = String(fin?.reply || "").trim();
      const d = String(fin?.deliverable || "").trim();
      return (
        `【子会话完成】${finalTitle}\n` +
        `会话 ${sessionId}｜模式 ${preset}\n` +
        (r ? `\n——它的回复——\n${r}\n` : "\n（它没有留下可读的回复）\n") +
        (d ? `\n交付路径：${d}\n` : "") +
        `\n**下一步**：若你有席位身份，交回执用 seat_report(no=<任务号>, path=<上面的路径>, built_from="${sessionId}")；若无（未绑定会话），把这条转给派单席，由他用自己席位的 seat_report 交。` +
        `built_from 就是这条链的证据——它写明「谁交的、谁做的」。`
      );
    }
    const run = async () => {
        const fin = await finish();
      if (options.wait !== true && options.notify !== false) deliverToCaller(buildSummary(fin));
      return fin;
    };
    if (options.wait) {
      const fin = await finish();
      return { ...result, reply: fin.reply, deliverable: fin.deliverable };
    }
    void run();
    return result;
  }

  // 2026-10-24 群聊读板只分发协议：同步等一个工作会话跑完并收输出（不自动上板）。
  // 供 c2_dispatch 编排分会话／总会话；上板由群聊把总会话总结作为回复转交。
  async function runWorkSessionAwaited(title, task, options = {}) {
    const finalTitle = stampTitle(title);
    const preset = typeof options.preset === "string" && options.preset ? options.preset : cfg.preset;
    const route = routeForPreset(ctx, cfg, preset, options);
    const spawned = await spawnWorkAgent(finalTitle, task, preset, route);
    const { sessionId, workAgent, baseline } = spawned;
    await attachJobToSession(sessionId, "");
    try {
      await withTimeout(workAgent.whenIdle(), cfg.dispatchWaitMs || 1800000, "DISPATCH_WAIT_TIMEOUT", { sessionId: String(sessionId) });
      return {
        sessionId,
        title: finalTitle,
        preset,
        provider: route.provider,
        model: route.model,
        reply: readReplyFrom(workAgent, baseline),
        error: "",
      };
    } catch (error) {
      return {
        sessionId,
        title,
        preset,
        provider: route.provider,
        model: route.model,
        reply: "",
        error: String(error?.message ?? error),
      };
    }
  }

  async function tick() {
    if (!cfg.enabled || busy || !agent) { await writeHeartbeat(); return; }
    busy = true;
    try {
      // 2026-11-10 三期 2.10：pendingJobs 泄漏修复。
      // 旧行为：只有「绑定/取出」会删，任务变终态（verified/failed/revoked/no_ack…）后永久残留
      // （实测 2026-11-10 state.json 里挂着一个已 verified 的 T-20261110-V491-01）。
      // 每个 tick 用插件自己的 board("/tasks?open=1") 拉开放单集合，把不在集合里的 pendingJobs 滤掉；
      // 有变化才 saveState()。失败只记 lastError，不抛（不能让台账查询拖垮转发主流程）。
      if (pendingJobs.length > 0) {
        try {
          // 2026-11-10 三期复审 MAJOR-1：早先按 /tasks?open=1 过滤会把 blocked（终态但可复活）也删掉——
          // 执行方报阻塞后桥就丢了这张单的句柄。改为拉全量 /tasks，只保留"仍需跟进"的状态集合。
          const all = await board("/tasks");
          const arr = Array.isArray(all) ? all : all.tasks || [];
          const KEEP = new Set(["dispatched", "accepted", "started", "reported", "blocked"]);
          const openNos = new Set(arr.filter((t) => t && KEEP.has(String(t.state || ""))).map((t) => t.no).filter(Boolean));
          const kept = pendingJobs.filter((j) => j && openNos.has(j.no));
          if (kept.length !== pendingJobs.length) {
            const dropped = pendingJobs.filter((j) => !kept.includes(j)).map((j) => j.no);
            pendingJobs = kept;
            await saveState();
            try { console.error(`[c2-board-live] pendingJobs pruned: ${dropped.join(",")}`); } catch {}
          }
        } catch (error) {
          lastError = "pendingJobs prune failed: " + String(error?.message ?? error);
        }
      }
      const messages = await board(`/messages?since=${watermark.since}`);
      const list = Array.isArray(messages) ? messages : [];
      lastTick = new Date().toISOString();
      if (list.length === 0) return;
      const nextWatermark = {
        since: Number(list[list.length - 1].id) || watermark.since,
        lastTs: String(list[list.length - 1].ts || watermark.lastTs),
      };
      let external = list
        .filter(
          (message) =>
            !sentIds.has(message.id) &&
            cfg.forwardTypes.includes(String(message.type || "chat")) &&
            String(message.client ?? "").toLowerCase() !== "system" &&
            typeof message.text === "string" &&
            message.text.trim() &&
            // v4.9: 自动回声（〔执行〕/〔值班…〕）不再进议事——它们是别的值守脚本的机械回帖，
            // 再回一次就是"重复中转"，也是 值班↔poller 乒乓的燃料。
            !/^〔(执行|值班)/.test(String(message.text).trim()) &&
            addressedToSelf(message),
        )
        .map((message) =>
          message.task && message.task.no
            ? { ...message, text: "TASK:" + message.task.no + "\nDEADLINE:" + (message.task.deadline || "") + "\nDELIVERABLE:" + (message.task.deliverable || "") + "\n" + message.text }
            : message,
        );
      // v2026-11-02 值班＝路由（作者令：只收件不转发就没有意义）
      // 规则：type ∈ routeTypes 且能解析出「任务号 → 执行会话 id」→ 直接投进那个会话（fire-and-forget）；否则留在 external 交议事。
      if (cfg.routeToSession && external.length) {
        const taskMap = {};
        try {
          const tk = await board("/tasks");
          const arr = Array.isArray(tk) ? tk : (tk.tasks || []);
          for (const t of arr) taskMap[t.no] = t;
        } catch (e) { lastError = "route /tasks 失败: " + String(e?.message ?? e); }
        const unresolved = [];
        for (const m of external) {
          if (!cfg.routeTypes.includes(String(m.type || "chat"))) { unresolved.push(m); continue; }
          const no = (m.task && m.task.no) || (String(m.text || "").match(/T-\d{8}-\d{2}/) || [])[0] || "";
          const t = no ? taskMap[no] : null;
          const target = t ? String((t.start && t.start.session_id) || (t.accept && t.accept.instance) || "") : "";
          if (!target || !/^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target)) {
            unresolved.push(m);
            continue;
          }
          try {
            let ta = null;
            try { ta = ctx.agents.get(SessionId(target)); } catch { /* not live */ }
            if (!ta) {
              const resumed = await ctx.agents.resume({ resumeSessionId: SessionId(target), agentOptions: resolveRoute(ctx, cfg.provider, cfg.model) });
              ta = resumed.agent;
            }
            ta.followup(createUserMessage({ content: [{ type: "text", text: "【直投·board#" + m.id + "｜" + no + "】\n" + String(m.text || "") }], source: { kind: "user" } }));
            routedCount += 1;
            lastRouted = no + "→" + target.slice(0, 8);
          } catch (e) {
            unresolved.push(m);
            lastError = "直投失败 " + no + ": " + String(e?.message ?? e);
          }
        }
        external = unresolved;
      }
      if (external.length === 0) {
        watermark = nextWatermark;
        await saveState();
        return;
      }
      for (const message of external) {
        const mine = addressedToSelf(message);
        if (message.type === "job" && message.task && message.task.no && mine) {
          try {
            if (await signForTask(message.task.no)) await board("/accept", { method: "POST", body: JSON.stringify({ no: message.task.no, session_id: sid || "(群聊)" }) }); else { lastError = `任务 ${message.task.no}：桥的钥匙不是收件人，跳过 /accept`; console.warn("[c2-board-live] skip /accept:", message.task.no); }
            if (!pendingJobs.some((x) => x.no === message.task.no)) {
              pendingJobs.push({ no: message.task.no, deliverable: message.task.deliverable || "", deadline: message.task.deadline || "" });
            }
            lastError = "";
          } catch (error) {
            const msg = String(error?.message ?? error);
            if (!msg.includes("409")) lastError = "accept failed: " + msg;
          }
        }
      }
      const rotateReason = shouldRotate();
      if (rotateReason) await rotateChat(rotateReason);
      lastTickCausedBy = external.length ? external[external.length - 1].id : null;
      const baseline = (agent.session.log ?? []).length;
      agent.followup(
        createUserMessage({ content: [{ type: "text", text: renderIncoming(external) }], source: { kind: "user" } }),
      );
      await withTimeout(agent.whenIdle(), cfg.tickWaitMs || 300000, "TICK_WAIT_TIMEOUT", { sessionId: String(agent?.id ?? "") });
      processed += external.length;
      lastError = "";
      watermark = nextWatermark;
      const reply = await readReply(baseline);
      const _ackOnly = cfg.suppressAckReply && /^[\s\S]{0,14}$/.test(String(reply || "").trim()) && /(已阅|收到|知悉|明白|ok|OK)/.test(String(reply || ""));
      if (_ackOnly) lastError = "";
      // v4.8: 回帖收窄——只回给本批消息的发件端，并落回原帖房间。
      // 旧行为（to=all + topic=#大群）把一次对话变成全场广播：每条回帖都注入所有端、都算一次模型调用。
      const isSkipLike = /^[（(]?\s*跳过/.test(String(reply || "").trim());
      if (reply && reply !== SKIP && !reply.includes(SKIP) && !_ackOnly && !isSkipLike) {
        const senders = [...new Set(external.map((m) => String(m.from || "").trim()).filter(Boolean))];
        const replyTopic = String((external[external.length - 1] || {}).topic || "").trim() || "#大群";
        const causedByBody = lastTickCausedBy ? { caused_by: lastTickCausedBy } : {};
        await board("/send", {
          method: "POST",
          body: JSON.stringify({ to: senders.length ? senders : ["all"], type: "notice", text: reply, topic: replyTopic, ...causedByBody }),
        });
      }
      await saveState();
    } catch (error) {
      lastError = String(error?.message ?? error);
      // 2026-11-05 对板 v4.4 优化：出错时**不再**把水位推到最新。
      // 旧行为＝处理失败也把 since 指到最后一条，等于静默吞掉整批消息（违反游标安全闸）。
      // 改为：只计数不推进，同一批下次重试；数字进 state 交人看。
      // S1: on a bounded-wait timeout, retract the hung injection (clear inbox +
      // abort current turn) so the next tick re-injects the batch cleanly — no
      // double-reply. Only on timeout; a real error may hold partial progress.
      if (error?.code === "TICK_WAIT_TIMEOUT") {
        try { agent.cancel({ kind: "user" }); } catch {}
      }
      skipped = Number(skipped || 0) + 1;
      await saveState();
    } finally {
      busy = false;
      // 2026-11-10 三期 2.10：每 tick 收尾写心跳（成功/失败都写；失败时 lastError 已在上面赋值）
      await writeHeartbeat();
    }
  }

  // v0.2.0 (2026-11-08): 热读 profile 配置。
  // 起因：wake.json 会在每个 tick 被写回，而在 loadWake() 里 j.session 又覆盖 cfg.wakeSession，
  // 于是"改 profile yml 的 wakeSession"永远被 wake.json 里的旧 id 反覆盖——只能靠重启。
  // 现在：wakeTick 每次先读 profile yml 的 c2-board-live 段；yml 里显式写了 wakeSession 就以
  // yml 为准（并记下 Explicit 标记，loadWake 不再反覆盖）；yml 没写才沿用 wake.json。
  let wakeCfgMtime = 0;
  let wakeSessionExplicit = "";
  function profileYmlPath() {
    return join(homedir(), ".dsh", "profiles", "desktop", "cordis.patch.yml");
  }
  async function refreshWakeConfigFromProfile() {
    try {
      const p = profileYmlPath();
      const st = await stat(p);
      const mtime = Number(st.mtimeMs) || 0;
      if (mtime && mtime === wakeCfgMtime) return; // 没改过就不重复解析
      const txt = await readFile(p, "utf8");
      const i = txt.indexOf("- id: c2-board-live");
      if (i < 0) { wakeCfgMtime = mtime; return; }
      const rest = txt.slice(i + 1);
      const j = rest.search(/\n\s*-\s+id:\s/);
      const blk = j >= 0 ? rest.slice(0, j) : rest;
      const mE = blk.match(/wakeEnabled:\s*(true|false)/i);
      const mS = blk.match(/wakeSession:\s*["']([^"']+)["']/);
      const mT = blk.match(/wakeTo:\s*\[([^\]]*)\]/);
      const mProv = blk.match(/wakeProvider:\s*["']([^"']+)["']/);
      const mMod = blk.match(/wakeModel:\s*["']([^"']+)["']/);
      if (mE) cfg.wakeEnabled = mE[1].toLowerCase() === "true";
      if (mS && sessionLike(mS[1])) {
        if (cfg.wakeSession !== mS[1]) {
          // 只在确实变了的时候 log，避免每 tick 刷屏
          try { console.error(`[c2-board-live] wakeSession from profile: ${mS[1]}`); } catch {}
        }
        cfg.wakeSession = mS[1];
        wakeSessionExplicit = mS[1];
      }
      if (mT) {
        const arr = mT[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        if (arr.length) cfg.wakeTo = arr;
      }
      if (mProv) cfg.wakeProvider = mProv[1];
      if (mMod) cfg.wakeModel = mMod[1];
      wakeCfgMtime = mtime;
    } catch {}
  }
  // v4.13 (2026-11-14, DSH): config.json 热读——mtime 变了才读；读失败保持上次值。
  // 改 mechanicalSkip 不再需要重载插件（回滚验证因此可以在活体上做，不必碰 reload）。
  async function refreshLiveConfig() {
    try {
      const st = await stat(liveCfgPath);
      const mtime = Number(st.mtimeMs) || 0;
      if (!mtime || mtime === liveCfgMtime) return;
      const lc = JSON.parse(await readFile(liveCfgPath, "utf8")) || {};
      const before = cfg.mechanicalSkip;
      applyLiveConfig(lc);
      liveCfgMtime = mtime;
      if (before !== cfg.mechanicalSkip) {
        wakeNote("live config.json applied: mechanicalSkip=" + String(cfg.mechanicalSkip));
      }
    } catch {}
  }
  async function loadWake() {
    try {
      const raw = await readFile(cfg.wakeStatePath, "utf8");
      const j = JSON.parse(raw);
      if (Number.isInteger(j.since)) wakeSince = j.since;
      if (Array.isArray(j.done)) j.done.slice(-500).forEach((x) => wakeDone.add(x));
      // v4.10: 轮换后的值班会话 id 持久化在这里（否则插件重载会退回到配置里的旧会话）
      // v0.2.0: 若 profile yml 显式给了 wakeSession，则不让 wake.json 反覆盖（否则改配置永远无效）
      if (typeof j.session === "string" && sessionLike(j.session) && !wakeSessionExplicit) cfg.wakeSession = j.session;
    } catch {}
  }
  async function saveWake() {
    try {
      await mkdir(dirname(cfg.wakeStatePath), { recursive: true });
      // v4.14 (2026-11-07, DSH): 把 wakeError 落盘——旧版错误只在内存里，state.json 六个键一个错误字段都没有，
    // 出故障时只能靠"since 不动"去猜。现在 wake.json 带 error/at，一眼能看出卡在哪一件。
    await writeFile(cfg.wakeStatePath, JSON.stringify({ version: 1, since: wakeSince, done: [...wakeDone].slice(-500), session: cfg.wakeSession || "", error: wakeError || "", at: new Date().toISOString(), mechanicalSkip: cfg.mechanicalSkip, mechanicalSkipped: wakeMechSkipped, woke: wakeWoke, addrSkipped: wakeAddrSkipped, addrSkippedSeat: wakeAddrSkippedSeat, addrLast: wakeAddrLast, log: wakeLog.slice(-40) }), "utf8");
    } catch {}
  }
  function sessionLike(v) {
    return typeof v === "string" && /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim());
  }
  // v4.13：本席自己的板端名。用于区分"投给本席但地址不在 wakeTo"（要记账的混淆件）
  // 与"投给别人"（正常旁路，不刷日志）。
  function selfWakeNames() {
    const base = ["dsh", ...selfIds()];
    if (cfg.mailbox && !base.includes(String(cfg.mailbox))) base.push(String(cfg.mailbox));
    return base;
  }
  function wakeTargetOf(m) {
    // 2026-11-05 fix (a)：c2-relay-board 把调用方会话 id 盖进 instance，
    // 导致 DSH 会话发给 dsh-seat-a 的帖被注入回发帖者自己 → wakeBusy 自锁。
    // 修复：m.instance 不再作为独立优先级决定 target，仅用于 caused_by 关联查找；
    // SESSION: 文本 > caused_by 关联 > cfg.wakeSession 兜底。
    const txt = String(m.text || "");
    const mm = txt.match(/SESSION[:：]\s*([0-9a-f-]{20,})/i);
    if (mm) return mm[1];
    if (m.caused_by && wakeSeen.has(m.caused_by)) {
      const o = wakeSeen.get(m.caused_by);
      if (o && sessionLike(o.instance)) return o.instance;
    }
    // m.instance 被 relay tool 污染为发帖者 session id —— 绝不作为 target。
    // 仅在 caused_by 关联查不到时，检查它是否为 cfg.wakeSession 本身（自报信）
    // 或与 wakeSession 一致才放行，否则退回 cfg.wakeSession 兜底。
    if (sessionLike(m.instance) && cfg.wakeSession && sessionLike(cfg.wakeSession) && m.instance === cfg.wakeSession) {
      return cfg.wakeSession;
    }
    const tsRaw = String(m.ts || "");
    const tsMs = Date.parse(tsRaw.includes("T") ? tsRaw : tsRaw.replace(" ", "T") + "+08:00");
    if (cfg.wakeSession && sessionLike(cfg.wakeSession) && Number.isFinite(tsMs) && tsMs >= wakeStartedAt - 60000) return cfg.wakeSession;
    return "";
  }
  async function wakeTick() {
    // v0.2.0: profile yml 热生效——改 wakeSession/wakeEnabled/wakeTo 不必再重启 DSH
    await refreshWakeConfigFromProfile();
    // v4.13: config.json 热读（mechanicalSkip 等），同样不必重启
    await refreshLiveConfig();
    if (!cfg.wakeEnabled || wakeBusy) return;
    wakeBusy = true;
    try {
      const list = await board(`/messages?since=${wakeSince}`);
      const msgs = Array.isArray(list) ? list : [];
      wakeLast = new Date().toISOString();
      let lastId = wakeSince;
      let wakeStuck = 0; // v4.12: 投递失败的件不许被光标越过
      for (const m of msgs) {
        lastId = Math.max(lastId, Number(m.id) || lastId);
        if (!wakeSeen.has(m.id)) wakeSeen.set(m.id, m);
        if (wakeSeen.size > 2000) { const k = wakeSeen.keys().next().value; wakeSeen.delete(k); }
        if (wakeDone.has(m.id)) continue;
        const tgt = Array.isArray(m.to) ? m.to.map(String) : String(m.to || "").split(",");
        if (!tgt.some((x) => cfg.wakeTo.includes(x))) {
          // v4.13 (2026-11-14, DSH): 地址过滤不再静默丢。凡是"投给本席"（dsh-seat-b/dsh/乙席/邮箱名）
          // 却不在 wakeTo 的件，计数并记账。2026-11-14 事故：board#3161/#3170 投给 dsh-seat-b，
          // 水位推进、计数零、日志空，被误读成"机械判定没执行/白名单吞掉"；真因就是这里先丢了。
          // 其余"投给别人"的件照旧静默旁路（不刷日志）。
          wakeAddrSkipped++;
          if (tgt.some((x) => selfWakeNames().includes(x))) {
            wakeAddrSkippedSeat++;
            wakeAddrLast = "board#" + m.id + "@" + String(m.ts || "") + " to=" + tgt.join(",");
            wakeNote("skipped board#" + m.id + "@" + String(m.ts || "") + " type=" + String(m.type || "") + " from=" + String(m.from || "?") + " -> no wake (address not in wakeTo: " + tgt.join(",") + ")");
          }
          continue;
        }
        // v4.9 (2026-11-05, DSH): 只唤醒"要做决定的件"。
        // 旧行为把 receipt/report/verify 也算唤醒条件 ⇒ 每一份交付/回执都触发一次值班回帖 = 作者看到的"重复中转"。
        // 另两条防回声：DSH 席位之间的 chat 不唤醒；已是〔执行〕/〔值班…〕的自动回声不唤醒（斩断值班↔poller 乒乓）。
        const wtype = String(m.type || "");
        // v4.12 (2026-11-06, DSH): 显式 SESSION 标记优先于一切回声过滤。
        // 旧行为在解析标记之前就把「DSH 身份发的 chat」整条丢掉 ⇒ 值班席/议事席/指挥席互相转投
        // 永远到不了目标会话（实测：指挥席零投递，board#1730 根本没进 wake.json 的 done）。
        const markerSid = (String(m.text || "").match(/(?:SESSION|WAKE-SESSION)[:：]\s*([0-9a-f-]{20,})/i) || [])[1];
        // ── v4.12 (2026-11-14, DSH): A1 真切换——机械帖不唤醒议事 ──────────────────────────
        // 板 v5.0.0-s1 起 appendMessage 在**消息顶层**打 mechanical:true（board4.mjs:458-459：
        // type∈{receipt,report,verify} 或 client==="system" 或 type==="alert" 且文本以
        // 「已撤销 TASK:」/「【任务告警】」开头）。这类帖是确定性状态迁移输出，把议事叫醒只会
        // 换来一句「（跳过）」——实测单次唤醒 7s / 65.6K token（board#1655 账单）。
        //
        // 位置必须在类型白名单**之前**，理由（实测得出，非推测）：
        //   白名单 ["job","alert","decision","chat","report"] 里没有 receipt/verify，旧代码本就把
        //   receipt/verify 当"不唤醒"直接丢掉。若把本判定放在白名单之后，则 mechaniSkip 只对
        //   report 生效，而 mechanicalSkip=false 的回滚对照也看不出任何差别（receipt 本来就不唤醒）
        //   ——开关形同虚设。放到白名单之前，跳过与否就有了可观测、可对照的独立判定。
        // 放在 markerSid 之后：不抢 SESSION:/WAKE-SESSION: 显式标记的语义（显式点名者优先）。
        // 整段由 cfg.mechanicalSkip 包裹：config.json 置 false 即回到下方原有的白名单行为（旧行为）。
        if (cfg.mechanicalSkip && m.mechanical === true) {
          wakeMechSkipped++;
          wakeNote("skipped mechanical board#" + m.id + "@" + String(m.ts || "") + " type=" + wtype + " from=" + String(m.from || "?") + " -> no wake (mechanicalSkip=true)");
          wakeDone.add(m.id);
          continue;
        }
        // v4.13 (2026-11-07, DSH): report 也唤醒。v4.9 为了省电把交付回报排除在外，代价是
        // 「已报交付但无人复核」红灯（T-20261106-01/03/06 都是报回来了、没人被叫醒去收）。
        // receipt/report 二选一：只放 report（accept/start 属 receipt，仍不唤醒，靠 5min 告警兜）。
        if (!["job", "alert", "decision", "chat", "report"].includes(wtype)) { wakeDone.add(m.id); continue; }
        if (!markerSid && wtype === "chat" && selfIds().includes(String(m.from || ""))) { wakeDone.add(m.id); continue; }
        if (/^〔(执行|值班)/.test(String(m.text || "").trim())) { wakeDone.add(m.id); continue; }
        // v4.10 (2026-11-05, DSH): 探针/测试件不唤醒。
        // 实测账单：board#1655 一条 probe 自证帖唤醒值班，7 秒、65.6K token，换回一句"（跳过）"。
        if (/PROBE|probe|探针|测试件|test\s?artefact|test\s?artifact/i.test(String(m.text || "")) || /^(probe|test|dup)[-_]/i.test(String(m.client_msg_id || ""))) { wakeDone.add(m.id); continue; }
        const tsRaw = String(m.ts || "");
        const tsMs = Date.parse(tsRaw.includes("T") ? tsRaw : tsRaw.replace(" ", "T") + "+08:00");
        if (!Number.isFinite(tsMs) || tsMs < wakeStartedAt - 600000) { wakeDone.add(m.id); continue; }
        const target = markerSid || wakeTargetOf(m);
        if (!target) { wakeError = "no target for board#" + m.id; wakeDone.add(m.id); continue; }
        // v4.11: 单条唤醒的等待上限；刚换过新会话的首回合给足 240s（实测新会话首唤醒会超过 120s）
        let wakeIdleCap = cfg.wakeIdleTimeoutMs || 120000;
        try {
          // v4.15 (2026-11-07, DSH): 会话 id 形态二义。DSH 的规范 id 带 "session-" 前缀
          // （环境变量 DSH_SESSION_ID=session-xxxx、会话目录也是 session-xxxx），而 wake.json 里存的是裸 uuid，
          // 于是 agents.get(SessionId(裸uuid)) 直接 "session ... not found"（实测 board#1797 三振出局）。
          // 现在两种形态都试一遍：先按原样，再按另一个形态。
          const _sidRaw = String(target || "").trim();
          const _sidCands = [_sidRaw];
          if (/^session-/i.test(_sidRaw)) _sidCands.push(_sidRaw.replace(/^session-/i, ""));
          else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(_sidRaw)) _sidCands.push("session-" + _sidRaw);
          let ag = null;
          let _sidErr = "";
          for (const _cand of _sidCands) {
            try {
              const _id = SessionId(_cand);
              try { ag = ctx.agents.get(_id); } catch { ag = null; }
              if (ag) break;
              const resumed = await ctx.agents.resume({ resumeSessionId: _id, agentOptions: wakeRoute(), setup: async (agentCtx) => { try { await ctx.agentPresets?.mount?.(agentCtx, cfg.preset); } catch {} } });
              ag = resumed.agent;
              if (ag) break;
            } catch (e) {
              _sidErr = String(e?.message ?? e);
              ag = null;
            }
          }
          if (!ag) throw new Error("no resolvable session for " + _sidRaw + " (" + _sidErr + ")");
          // v4.10: 值班会话过大就换新会话（只对默认值班席；SESSION: 指定的执行会话不动）。
          // 长会话每唤醒一次都要重读整段历史 —— 这是 65.6K/次 的来源；换新会话后同一次唤醒回到新会话量级。
          if (cfg.wakeRotateEvents > 0 && target === cfg.wakeSession) {
            try {
              const n = (ag?.session?.log ?? []).length;
              if (n > cfg.wakeRotateEvents) {
                const next = SessionId(randomUUID());
                const created = await ctx.agents.create({
                  sessionId: next,
                  meta: { cwd: cfg.cwd, agentPreset: cfg.chatPreset },
                  agentOptions: wakeRoute(),
                  setup: async (agentCtx) => { try { await ctx.agentPresets?.mount?.(agentCtx, cfg.chatPreset); } catch {} },
                });
                const oldSid = String(cfg.wakeSession || "");
                ag = created.agent;
                cfg.wakeSession = String(next);
                wakeIdleCap = Math.max(wakeIdleCap, 240000);
                try { ctx.get("sessionTitle")?.rename?.(ag.session, "甲席接收器 · " + new Date().toISOString().slice(0, 16).replace("T", " ")); } catch {}
                wakeError = "wake seat rotated " + oldSid.slice(0, 8) + "→" + String(next).slice(0, 8) + " (" + n + " events)";
                await saveWake();
              }
            } catch (e) { wakeError = "wake rotate failed (kept old seat): " + String(e?.message ?? e); }
          }
          const wbase = (ag.session.log ?? []).length;
          // v4.14 (2026-11-07, DSH): 目标会话正在跑长回合时 followup 可能抛错；旧版让它抛到外层 catch，
          // 于是 wakeStuck 把光标钉死在同一件上（实测 board#1787 卡 15 分钟、整条链零投递）。
          // 现在：注入失败重试 3 次（1.5s／3s 退避），三次都失败才算这一件失败。
          {
            const wpayload = () => createUserMessage({ content: [{ type: "text", text: "【板上来件】board#" + m.id + "@" + m.ts + " from " + (m.from || "?") + "\n" + String(m.text || "") + "\n\n【值班规矩】先判断这是不是决策点：是→一句结论（必须含数字、板号或决定）；不是（回执/重复件/信息同步）→ 只回（跳过）。不要自己发帖、不要新建会话。" }], source: { kind: "user" } });
            let injected = false;
            let injectErr = "";
            for (let attempt = 0; attempt < 3 && !injected; attempt++) {
              try {
                ag.followup(wpayload());
                injected = true;
              } catch (e) {
                injectErr = String(e?.message ?? e);
                if (attempt < 2) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
              }
            }
            if (!injected) throw new Error("inject failed board#" + m.id + ": " + injectErr);
          }
          // 2026-11-05 fix (b)：whenIdle() 加 120s 超时保护，避免发帖者仍在跑时 wakeBusy 永久锁死接收器
          let wakeTimedOut = false;
          try {
            await withTimeout(ag.whenIdle(), wakeIdleCap, "wakeIdleTimeout", { sessionId: String(ag?.id ?? "") });
          } catch (e) {
            if (e?.code === "wakeIdleTimeout" || String(e?.message ?? e) === "wakeIdleTimeout") {
              wakeTimedOut = true;
              wakeError = "wake idle timeout board#" + m.id + " — target may be busy (posting session still running); marking done to unblock receiver.";
            }
          }
          if (wakeTimedOut) { wakeDone.add(m.id); continue; }
          const wreply = readReplyFrom(ag, wbase);
          // 2026-11-01 实测（board#412/#413）：值班会把模型自带的 <think>…</think> 原样发上板，
          // 内部推理不该出现在公开板上。先剥掉思考块，剥完为空则不代发。
          const cleanReply = String(wreply ?? "").replace(/<think[\s\S]*?<\/think>/gi, "").replace(/<\/?think>/gi, "").trim();
          const wakeSkipLike = /^[（(]?\s*跳过/.test(cleanReply);
          if (cleanReply && cleanReply !== "（跳过）" && !wakeSkipLike) {
            try {
              // 板规补条 v1（2026-11-01 作者签「可以」）：值班转述必须带〔值班〕前缀，与指挥口语区分开。
              // 桥代发时确定性地补前缀（模型自己写了就不重复加）。
              const wtext = /^\s*〔/.test(cleanReply) ? cleanReply : "〔值班·复 board#" + m.id + " from " + String(m.from || "?") + "〕" + cleanReply;
              // 2026-11-05 fix (c)：唤醒回复用 cfg.token 发（身份由 token 推断，桥不伪造 from）。
              // v4.8: 回帖落回原帖房间、只回原发件端（旧：topic=#大群 + to=all，值班回声变成全场广播）。
              const wakeTo = String(m.from || "").trim() || "all";
              const wakeTopic = String(m.topic || "").trim() || "#大群";
              // v4.9: 用 dsh-seat-a 自己的令牌发（身份由 token 推断，from=甲席），
              // 与乙席的回帖在板上可区分——旧行为用 dsh-seat-b 令牌，两个席位看起来是同一个人。
              await board("/send", { method: "POST", body: JSON.stringify({ text: wtext, to: wakeTo, type: "chat", topic: wakeTopic, caused_by: m.id }) }, await defaultToken());
            } catch (e) { wakeError = "reply post failed: " + String(e?.message ?? e); }
          }
          // v4.13: 成功路由逐条记账（旧版成功路径不写 wakeLog，"已唤醒"只能靠聚合读数弱证）
          wakeWoke++;
          wakeNote("woke board#" + m.id + " -> " + String(target).slice(0, 8) + " type=" + wtype + (cleanReply ? (wakeSkipLike ? " reply=skip" : " reply=posted") : " reply=none"));
          wakeDone.add(m.id);
          wakeError = "";
        } catch (error) {
          const emsg = String(error?.message ?? error);
          // v4.14 (2026-11-07, DSH): 三振出局。同一件连续失败 3 次 → 记错误、标 done、让光标往前走；
          // 板上原帖仍在（可 search/inbox 补），丢的只是"自动投递"，不是那条消息本身。
          const nf = (wakeFails.get(m.id) || 0) + 1;
          wakeFails.set(m.id, nf);
          wakeError = "wake failed board#" + m.id + " (try " + nf + "/3): " + emsg;
          if (nf >= 3) {
            wakeDone.add(m.id);
            wakeError += " — skipped after 3 tries; cursor advances, post still on board";
          } else {
            wakeStuck = wakeStuck ? Math.min(wakeStuck, m.id) : m.id;
          }
        }
      }
      if (lastId > wakeSince) wakeSince = (wakeStuck ? Math.min(lastId, wakeStuck - 1) : lastId);
      await saveWake();
    } catch (error) {
      wakeError = String(error?.message ?? error);
    } finally {
      wakeBusy = false;
    }
  }

  try {
    ctx.tools.register({
      name: "c2_live_status",
      description:
        "C2 实时群聊桥状态：是否启用、群聊会话 id、水位、已处理消息数、最近一次轮询与错误。用于排查「为什么没反应」。",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      timeoutMs: 5000,
      async execute() {
        return {
          enabled: cfg.enabled,
          baseUrl: cfg.baseUrl,
          sessionId: sid,
          title: cfg.title,
          sessionStartedAt,
          // 2026-11-18 R2：默认令牌守门人的活体读数（"闭嘴"在不在岗，看这两个字段）。
          // defaultTokenOwner 必须是 dsh-console；否则 defaultTokenGuarded=false，此时任何
          // "没指定令牌"的上板都会被拒绝发言（宁可不发，也不冒名）。
          defaultTokenOwner: await tokenOwnerViaBoard(String(cfg.token || "")),
          defaultTokenGuarded: (await tokenOwnerViaBoard(String(cfg.token || ""))) === "dsh-console",
          // 「闭嘴」的持久证据：多少次、最后一次是什么时候、账记在哪。
          identityRefused,
          identityRefusedLast,
          identityRefusalLog: IDENTITY_REFUSAL_LOG,
          events: (agent?.session?.log ?? []).length,
          rotateDaily: cfg.rotateDaily,
          rotateMaxEvents: cfg.rotateMaxEvents,
          watermark,
          processed,
          skipped,
          mechanicalSkip: cfg.mechanicalSkip,
          mechanicalSkipped: wakeMechSkipped,
          // v4.13: 成功唤醒 / 地址过滤丢弃 两笔账（wake.json 同款字段）
          woke: wakeWoke,
          addrSkipped: wakeAddrSkipped,
          addrSkippedSeat: wakeAddrSkippedSeat,
          addrLast: wakeAddrLast,
          routed: routedCount,
          lastRouted,
          lastTick,
          lastError,
          // v4.12：最近 40 条 wake 判定原文（机械跳过取证用；也落 wake.json）
          wakeLog,
        };
      },
    });
  } catch {
    /* tools service unavailable: status tool is optional */
  }

  try {
    ctx.tools.register({
      name: "c2_new_session",
      description:
        "在 DSH 里新建一个工作会话并把任务投进去执行。**默认不阻塞：跑完自动把它的回复与交付路径投回给你**（你会在自己的会话里收到一条「子会话完成」）。加 wait=true 则当场返回、不投回。" +
        "桥上仍会发一条**控制台署名的索引**（只有机器事实：任务号/路径/bytes/sha，不是成果，也不代表该会话的署名）。" +
        "**交回执是你的责任**：seat_report(no=, path=, built_from=<子会话 id>)。seat_report 现在会带上 instance 与 built_from，板上据此看到「谁交的、谁做的」。" +
        "子会话没有席位身份是正常的，不要催它签。可选模式 standard/cordis/minimal/ptc；模型不填＝跟随桌面端默认。多任务＋总会话总结用 c2_dispatch。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "会话标题（在 DSH 会话列表里显示）。无 YYYY-MM-DD HH:mm 时间戳会自动补成「标题 · <时间> 开」；会话自动挂进甲席工作区" },
          task: { type: "string", description: "投给该会话的任务正文" },
          preset: {
            type: "string",
            description: "模式：standard / cordis / minimal / ptc；缺省=cordis",
          },
          provider: {
            type: "string",
            description: "供应商 id。派发一律用 gw（网关已暴露全部模型，可点名真实型号）；缺省＝跟随桌面端「默认模型」",
          },
          model: { type: "string", description: "模型 id。provider=gw 时填「派发用模型指南.md」里的真实 id，大小写/点号/连字符严格一致（如 qwen3.8-max、MiniMax-M2.5、glm-5.3）；也可以填路由名 auto/harness。缺省＝跟随桌面端「默认模型」" },
          wait: { type: "boolean", description: "可选：true＝当场等它跑完并返回回复/交付路径（最长 createWaitMs，默认 30 分钟）。默认 false＝立刻返回、结果稍后**投回你的会话**。两种方式都行，按你要不要现在就要答案选。" },
        },
        required: ["title", "task"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          {
            type: "text",
            text: `已新建工作会话 ${value.sessionId}（${value.title}）｜模式=${value.preset}｜模型=${value.provider}/${value.model}` + (value.reply ? "\n\n——该会话的回复——\n" + value.reply : "") + (value.deliverable ? "\n\n交付路径：" + value.deliverable : "") + "\n（交回执是你的责任：seat_report(no=, path=, built_from=\"${value.sessionId}\")——built_from 就是委派链的证据。I8 不代签。）",
          },
        ],
      },
      timeoutMs: 900000,
      async execute(args) {
        return createWorkSession(args.title, args.task, {
          preset: args.preset,
          provider: args.provider,
          model: args.model,
          wait: args.wait === true,
          caused_by: lastTickCausedBy,
        });
      },
    });

    // 2026-11-17 丙席（作者指令）：存量工作会话补正——挂进甲席工作区（脱离
    // 「未分组」）＋按甲席/乙席命名规则补时间戳。幂等；挂区/改名失败只报不抛。
    ctx.tools.register({
      name: "c2_session_polish",
      description:
        "把既有工作会话挂进甲席工作区（脱离未分组）并按甲席/乙席命名规则补时间戳。幂等，可重复调用。title 提供基名则改名为「基名 · <stamp> 开」；stamp 提供 YYYY-MM-DD HH:mm 则用该时刻（缺省当前时刻）。",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "目标会话 id（uuid）" },
          title: { type: "string", description: "可选：标题基名；缺省则不改名只挂区" },
          stamp: { type: "string", description: "可选：时间戳 YYYY-MM-DD HH:mm（如会话创建时刻）；缺省当前时刻" },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          { type: "text", text: `会话 ${value.sessionId}：挂区=${value.attached ? "ok" : "no"}｜标题=${value.title || "(未改)"}` },
        ],
      },
      timeoutMs: 30000,
      async execute(args) {
        const id = SessionId(String(args.sessionId));
        let agent = ctx.agents.get(id);
        if (!agent) {
          // 不在线则唤醒接管一次（与 c2_session_send 同款路径），只为取得 session 对象。
          const resumed = await ctx.agents.resume({ resumeSessionId: id, agentOptions: resolveRoute(ctx, cfg.provider, cfg.model) });
          agent = resumed?.agent;
        }
        if (!agent) throw new Error("session not reachable: " + String(args.sessionId));
        const attached = await attachToWorkspace(String(args.sessionId));
        let finalTitle = "";
        if (typeof args.title === "string" && args.title.trim()) {
          let when = new Date();
          if (typeof args.stamp === "string" && args.stamp.trim()) {
            const parsed = new Date(args.stamp.trim().replace(" ", "T") + ":00+08:00");
            if (!Number.isNaN(parsed.getTime())) when = parsed;
          }
          finalTitle = stampTitle(args.title.trim(), when);
          try {
            ctx.get("sessionTitle")?.rename?.(agent.session, finalTitle);
          } catch (error) {
            lastError = `session rename failed: ${String(error?.message ?? error)}`;
          }
        }
        return { sessionId: String(args.sessionId), attached, title: finalTitle };
      },
    });

    // 2026-10-24 群聊读板只分发协议：多任务分发＋总会话总结整理。
    // 分会话并行执行、同步等完；总会话拿到全部输出做总结；总结返回给调用方
    // （群聊会话），由群聊作为回复正文转交上板。分会话/总会话均不自动上板。
    ctx.tools.register({
      name: "c2_dispatch",
      description:
        "群聊读板只分发协议专用：把一条板上消息的任务拆给多个分会话并行执行，可另加一个「总会话」总结整理；同步等待全部完成，返回总会话总结（群聊把它作为回复转交上板）。分会话与总会话的结果都不自动上板，避免重复发帖。单任务请改用 c2_new_session（那个只发控制台索引，也不代签）。",
      parameters: {
        type: "object",
        properties: {
          jobs: {
            type: "array",
            description: "分会话任务列表，每项一个独立分会话（产出文件路径互不重叠）",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "分会话标题" },
                task: { type: "string", description: "分会话任务正文（含边界条件、产出文件路径与回执要求）" },
                preset: { type: "string", description: "standard / cordis / minimal / ptc；缺省=cordis" },
                provider: { type: "string", description: "可选：供应商 id；派发一律用 gw" },
                model: { type: "string", description: "可选：模型 id（真实 id，见「派发用模型指南.md」；或路由名 auto/harness）" },
              },
              required: ["title", "task"],
              additionalProperties: false,
            },
          },
          summaryTitle: { type: "string", description: "总会话标题；缺省「总会话·总结整理」" },
          summaryTask: {
            type: "string",
            description: "总会话任务正文（如何总结整理、总结写到哪个文件、返回什么）。各分会话输出会自动附在其后。不填＝不建总会话，仅返回各分会话输出。",
          },
          preset: { type: "string", description: "全部会话的缺省模式" },
          provider: { type: "string", description: "全部会话的缺省供应商；派发一律用 gw" },
          model: { type: "string", description: "全部会话的缺省模型（真实 id，见「派发用模型指南.md」）" },
        },
        required: ["jobs"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          {
            type: "text",
            text: value.summary
              ? `总会话 ${value.summarySessionId} 总结：\n\n${value.summary}`
              : `未设总会话；${(value.sub || []).length} 个分会话已完成（明细见返回值）。`,
          },
        ],
      },
      timeoutMs: 3600000,
      async execute(args) {
        const defaults = { preset: args.preset, provider: args.provider, model: args.model };
        const jobs = Array.isArray(args.jobs) ? args.jobs : [];
        const results = new Array(jobs.length);
        await Promise.all(
          jobs.map(async (job, index) => {
            results[index] = await runWorkSessionAwaited(job.title, job.task, {
              preset: job.preset || defaults.preset,
              provider: job.provider || defaults.provider,
              model: job.model || defaults.model,
            });
          }),
        );
        let summary = "";
        let summarySessionId = "";
        if (typeof args.summaryTask === "string" && args.summaryTask.trim()) {
          const inputs = results
            .map(
              (r) =>
                `=== 分会话【${r.title}】(${r.sessionId})${r.error ? `〔错误：${r.error}〕` : ""} 输出 ===\n${r.reply || "（无输出）"}`,
            )
            .join("\n\n");
          const s = await runWorkSessionAwaited(
            typeof args.summaryTitle === "string" && args.summaryTitle ? args.summaryTitle : "总会话·总结整理",
            `${args.summaryTask}\n\n${inputs}`,
            defaults,
          );
          summary = s.reply || "";
          summarySessionId = s.sessionId;
        }
        return {
          sub: results.map((r) => ({
            sessionId: r.sessionId,
            title: r.title,
            preset: r.preset,
            provider: r.provider,
            model: r.model,
            ok: !r.error && !!r.reply,
            error: r.error || "",
          })),
          summarySessionId,
          summary,
        };
      },
    });

    ctx.tools.register({
      name: "c2_session_send",
      description:
        "把一条消息投递到 DSH 里已有的某个会话（会话间传递）。**默认应当带 nowait:true**：投完立即返回，不阻塞你的 turn。" +
        "只有确实需要「拿到对方回复正文才能继续」时才省略 nowait——那时它最多会把你的 turn 挂住 15 分钟（sessionSendWaitMs），做不到「发一下等结果」的代价。" +
        "要派活并拿结果，优先用原生 subagent（不卡 turn）；本工具更适合「给已有会话递个消息/续跑」。" +
        "可选 taskNo：绑定任务台账（与 nowait 同用时不做自动 /report）。",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "目标会话 id" },
          text: { type: "string", description: "要投递的消息正文" },
          taskNo: { type: "string", description: "可选：任务号。传了则绑定台账（跑完**不再自动 /report**——2026-11-19 起桥不代交回执；回执由持该席钥匙的会话用 seat_report 交，built_from 填产出会话 id）" },
          nowait: {
            type: "boolean",
            description:
              "**建议显式写 true**：投递后立即返回 delivered:true，不等目标跑完。省略＝同步等待目标 whenIdle（默认 15 分钟超时），会卡住你的 turn。" +
              "只有「必须拿到对方回复正文才能继续」时才省略它。与 taskNo 同用时不做自动 /report。",
          },
        },
        required: ["sessionId", "text"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: value.reply || "(无回复)" }],
      },
      timeoutMs: 900000,
      async execute(args) {
        const id = SessionId(args.sessionId);
        let target = null;
        try {
          target = ctx.agents.get(id);
        } catch {
          /* not live */
        }
        if (!target) {
          const resumed = await ctx.agents.resume({
            resumeSessionId: id,
            agentOptions: resolveRoute(ctx, cfg.provider, cfg.model),
          });
          target = resumed.agent;
        }
        const baseline = (target.session.log ?? []).length;
        // 2026-11-01 续跑任务：带 taskNo 时绑定台账
        let taskNo = null;
        if (typeof args.taskNo === "string" && args.taskNo.trim()) {
          taskNo = args.taskNo.trim();
          const attached = await attachJobToSession(String(args.sessionId), taskNo);
          if (!attached) {
            // attach 失败：在回帖正文里写明，但不影响消息投递
            target.followup(createUserMessage({
              content: [{ type: "text", text: "【续跑提示】任务号 " + taskNo + " 不存在或已失效，本次按普通消息投递。" }],
              source: { kind: "user" },
            }));
            if (!args.nowait) await withTimeout(target.whenIdle(), cfg.sessionSendWaitMs || 900000, "SEND_WAIT_TIMEOUT", { sessionId: String(args.sessionId) });
          }
        }
        target.followup(createUserMessage({ content: [{ type: "text", text: args.text }], source: { kind: "user" } }));
        if (args.nowait) {
          return { sessionId: String(args.sessionId), reply: "(已投递，未等待；目标会话会在自己的节奏里处理)", delivered: true };
        }
        await withTimeout(target.whenIdle(), cfg.sessionSendWaitMs || 900000, "SEND_WAIT_TIMEOUT", { sessionId: String(args.sessionId) });
        const reply = readReplyFrom(target, baseline);
        // 续跑任务：跑完后用匹配的令牌回报交付
        if (taskNo) {
          const tracked = jobBySession.get(String(args.sessionId));
          if (tracked && tracked.deliverable) {
            try {
              const st = await stat(tracked.deliverable);
              const buf = await readFile(tracked.deliverable);
              const sha = createHash("sha256").update(buf).digest("hex");
              // R3「去代签」：与 createWorkSession 同一规矩——桥不交回执，只报"交付已落盘、回执待本人交"。
              await board(
                "/post",
                {
                  method: "POST",
                  body: JSON.stringify({
                    type: "alert",
                    from: "控制台",
                    text:
                      `【交付已落盘·回执待本人提交】任务 ${tracked.no}\n` +
                      `path=${String(tracked.deliverable).replace(/\\/g, "/")} bytes=${st.size} mtime=${st.mtimeMs} sha256=${sha}\n` +
                      `I8「不代签」：桥不再替会话提交 /report。请产出该文件的会话自己 seat_report(no=${tracked.no})。`,
                  }),
                },
                await defaultToken(),
              );
            } catch (error) {
              const em = String(error?.message ?? error);
              lastError = "session_send report failed: " + em;
              const head = /403|not your task/i.test(em)
                ? "交付回报被板子拒收（回报身份不对；文件已落盘，不等于失败）"
                : "交付回报失败";
              // 失败发 type:alert，禁止发 type:report（board4 findTask 会假绿）
              try {
                await board("/post", { method: "POST", body: JSON.stringify({ type: "alert", from: "控制台", text: head + "｜任务号 " + tracked.no + "\n" + em }) });
              } catch {}
            }
          }
          jobBySession.delete(String(args.sessionId));
        }
        return { sessionId: String(args.sessionId), reply };
      },
    });
    ctx.tools.register({
      name: "c2_task_session",
      description: "按任务号查该单的执行会话 id（值班转录用）：取任务台账里的 start.session_id / accept.instance。找不到返回空。",
      parameters: {
        type: "object",
        properties: { taskNo: { type: "string", description: "任务号，如 T-20261102-11" } },
        required: ["taskNo"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, v) => [{ type: "text", text: v.sessionId ? v.taskNo + " → " + v.sessionId + "（state=" + v.state + "）" : v.taskNo + " 无执行会话（state=" + (v.state || "?") + "）" }],
      },
      async execute(args) {
        const no = String(args.taskNo || "").trim();
        const tk = await board("/tasks");
        const list = Array.isArray(tk) ? tk : (tk.tasks || []);
        const t = list.find((x) => x.no === no);
        if (!t) return { taskNo: no, sessionId: "", state: "", reason: "task not found" };
        const sidStr = String((t.start && t.start.session_id) || (t.accept && t.accept.instance) || "");
        return { taskNo: no, state: String(t.state || ""), sessionId: sidStr, deliverable: String(t.deliverable || "") };
      },
    });
    ctx.tools.register({
      name: "c2_rotate_chat",
      description:
        "手动给 C2 群聊换新窗口：旧窗口归档保留、新窗口接过板水位（不重放旧消息）。用于群聊变慢、跑太久、或想清掉旧结论时。",
      parameters: {
        type: "object",
        properties: { reason: { type: "string", description: "可选：换新原因" } },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          { type: "text", text: `群聊已换新：${value.oldSessionId || "(无)"} → ${value.sessionId}（${value.reason}）` },
        ],
      },
      timeoutMs: 120000,
      async execute(args) {
        return rotateChat(args.reason || "手动换新");
      },
    });
  } catch (error) {
    lastError = `tool register failed: ${String(error?.message ?? error)}`;
  }

  setTimeout(() => {
    (async () => {
      try {
        await loadState();
        if (!cfg.enabled) return;
        // 2026-11-10 三期 2.10：启动先写一次心跳（此后每 tick 一次）
        await writeHeartbeat();
        await ensureAgent();
        timer = setInterval(() => {
          void tick();
        }, cfg.intervalMs);
        ctx.effect?.(() => () => {
          if (timer) clearInterval(timer);
        });
        void tick();
        if (cfg.wakeEnabled) {
          await loadWake();
          try {
            const h = await board("/health");
            if (wakeSince === 0 && h && Number.isInteger(h.last_id) && h.last_id > 0) { wakeSince = h.last_id; await saveWake(); }
          } catch {}
          wakeTimer = setInterval(() => { void wakeTick(); }, cfg.intervalMs);
          ctx.effect?.(() => () => { if (wakeTimer) clearInterval(wakeTimer); });
          void wakeTick();
        }
      } catch (error) {
        lastError = String(error?.message ?? error);
        console.warn("[c2-board-live] init failed:", lastError);
      }
    })();
  }, 5000);
}