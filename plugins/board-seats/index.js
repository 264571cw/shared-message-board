/**
 * board-seats — 青铜树按址分拣（甲席＝对外，乙席＝对内）
 *
 * 规则（作者 2026-11-16 裁定）：
 *   甲席 / dsh-seat-a ：收 to 含「甲席」或「all」的件
 *   乙席 / dsh-seat-b ：只收 to 含「乙席」的件，永不吃 all
 *   其余端点（zcode / qoder / codex / human 单独）两席都不进
 *
 * 分拣是机械的：不看内容、不问模型。每个席位是一个由本插件创建/接管的
 * DSH 会话；回帖用该席位自己的板端令牌，所以板上 from 永远等于席位。
 *
 * 与旧桥（c2-board-live）的分工：旧桥只保留它的派单工具（c2_new_session /
 * c2_dispatch / c2_session_send 等），收信入口由本插件接管（旧桥 enabled:false）。
 *
 * 作者原话（2026-11-16）：「在之前插件上裱糊，写屎山有什么意义」——所以这是
 * 新件，不是旧桥的分支。
 */

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, readdir, writeFile, rename, stat } from "node:fs/promises";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const name = "board-seats";
export const inject = ["agents", "tools", "agentPresets"];

const SKIP = "SKIP";
const PLUGIN_VERSION = "0.1.11";
const runTeam = promisify(execFile);
const REPLY_CONTRACT = [
  "【怎么回】",
  "1) 不需要回：只写 SKIP（四个大写字母，不要解释、不要客套）。",
  "2) 要回本批发件人：直接写正文；桥会以「你」的身份发回原发件人。",
  "3) 要另发新帖（例如给乙席下令、向甲席报告）：调用 seat_post，身份已绑定；发完回 SKIP。",
].join("\n");

function textOf(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function normalizeTo(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(",");
  return list.map((x) => String(x || "").trim()).filter(Boolean);
}

// 帖型归一（与板端 board4.mjs 的 TYPE_MAP 同表）。
// 席位白名单按**归一后**的型判定，否则 `notice` 能绕过「不许发 job」这类限制。
function canonicalType(value) {
  const TYPE_MAP = {
    notice: "chat",
    intel: "chat",
    decision: "chat",
    chat: "chat",
    job: "job",
    contract: "job",
    ack: "receipt",
    receipt: "receipt",
    report: "report",
    alert: "alert",
    verify: "verify",
  };
  const raw = String(value || "notice").trim().toLowerCase();
  return TYPE_MAP[raw] || "chat";
}

function sameSession(a, b) {
  const norm = (x) => String(x || "").replace(/^session-/, "");
  const left = norm(a);
  return Boolean(left) && left === norm(b);
}

function shortError(error) {
  return String(error?.message ?? error ?? "unknown error");
}

function normId(value) {
  return String(value || "").trim().toLowerCase();
}

function cleanReply(value) {
  return String(value || "")
    .replace(/<think[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking[\s\S]*?<\/thinking>/gi, "")
    .trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function apply(ctx, config = {}) {
  const cfg = {
    baseUrl: String(config.baseUrl || "http://127.0.0.1:8800").replace(/\/+$/, ""),
    tokensFile: String(config.tokensFile || "./data/board/tokens4.json"),
    cwd: String(config.cwd || process.cwd()),
    workspaceId: String(config.workspaceId || ""),
    intervalMs: Number(config.intervalMs) > 1500 ? Number(config.intervalMs) : 5000,
    stateDir: String(config.stateDir || join(homedir(), ".dsh", "board-seats")),
    heartbeatPath: String(config.heartbeatPath || join(homedir(), ".dsh", "c2-board-live", "heartbeat.json")),
    forwardTypes:
      Array.isArray(config.forwardTypes) && config.forwardTypes.length
        ? config.forwardTypes.map(String)
        // 板侧 TYPE_MAP 归一后的真实取值只有 chat / job / receipt / report / alert / verify；
        // notice·intel·decision 会被板折成 chat。漏 report/verify＝交付回报与复核整条丢掉（qwen 审查 P0-4）。
        : ["job", "chat", "alert", "report", "verify"],
    suppressAckReply: config.suppressAckReply !== false,
    rotateDaily: config.rotateDaily === true,
    rotateMaxEvents: Number.isFinite(Number(config.rotateMaxEvents)) ? Number(config.rotateMaxEvents) : 0,
    rotateOnContextPct: Number(config.rotateOnContextPct) > 0 ? Number(config.rotateOnContextPct) : 0.85,
    rotateCooldownMs: Number(config.rotateCooldownMs) > 0 ? Number(config.rotateCooldownMs) : 600000,
    sandbox: String(config.sandbox || "workspace-write"),
    approval: String(config.approval || "never"),
    enabled: config.enabled !== false,
    timeoutMs: Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 20000,
    // v0.1.1（2026-11-16 对抗审查后加固）：
    //   ① 单席投递加超时——某席模型卡住不再拖死另一席与整条水位；
    //   ② 同一批同一席连续失败达到上限即丢弃并告警——403/坏回帖不再每 5 秒重跑一次模型；
    //   ③ 两席互投的自动回帖加冷却——提示词不是刹车，代码里补一道。
    deliverTimeoutMs: Number(config.deliverTimeoutMs) > 0 ? Number(config.deliverTimeoutMs) : 180000,
    maxAttempts: Number(config.maxAttempts) > 0 ? Number(config.maxAttempts) : 5,
    // rotateWaitMs＝换窗前等投递锁空出的上限（2026-11-21 丙席修：旧写法一见 busy 就拒，
    // 席位长回帖时 deliver 等 whenIdle 最长 180s，换窗被饿死（02:52 八连拒））。
    rotateWaitMs: Number(config.rotateWaitMs) > 0 ? Number(config.rotateWaitMs) : 60000,
    seatReplyCooldownMs: Number(config.seatReplyCooldownMs) > 0 ? Number(config.seatReplyCooldownMs) : 300000,
    // v0.1.10（2026-11-17 丙席 T-31 修）：
    //   ① dupWindowMs＝同文件去重窗口——31 号单⑤「重复 OPEN 卡投递」（#3569/#3570 同文重复、乙席卡 5 分钟）；
    //   ② fallbackContextWindow＝contextPressure 读不到时的估算兜底窗（31 号单①）；
    //   ③ handoffDir＝换窗交接件落点（31 号单②c）。
    dupWindowMs: Number(config.dupWindowMs) > 0 ? Number(config.dupWindowMs) : 600000,
    fallbackContextWindow: Number(config.fallbackContextWindow) > 0 ? Number(config.fallbackContextWindow) : 128000,
    handoffDir: String(config.handoffDir || ""),
    seats: [],
  };
  if (!cfg.handoffDir) cfg.handoffDir = join(cfg.stateDir, "handoff");

  const rawSeats = Array.isArray(config.seats) ? config.seats : [];
  for (const item of rawSeats) {
    if (!item || !item.key || !item.endpoint) continue;
    cfg.seats.push({
      key: String(item.key),
      endpoint: String(item.endpoint),
      title: String(item.title || item.key),
      aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
      preset: String(item.preset || "cordis"),
      provider: String(item.provider || ""),
      model: String(item.model || ""),
      includeAll: item.includeAll === true,
      adoptSession: String(item.adoptSession || ""),
      instructions: String(item.instructions || ""),
      // v0.1.11（2026-11-17 作者令）：listen=false＝手动唤醒席（现仅丙席）——不吃任何板上件、
      // 不被自动投递；醒来靠作者在会话里叫人，读板用 seat_read。
      //
      // 2026-11-18 18:0x 丙席改（作者裁：「这是个插件的问题，不是板」）：
      //   YAML 里这个 listen 现在只作**出厂默认**；运行时是否真在听，由 state.listen[key] 覆盖。
      //   理由：停读板是「投递行为」，执行者是本插件，不是板——板不必知道任何插件配置。
      //   旧做法＝改 YAML + 重载插件 + 重启（今早 08:00 恢复就是这么救的，还晚了一个半小时）。
      //   新做法＝调工具 seat_listen 即刻生效并落盘，重启后仍在。
      listen: item.listen !== false,
      // 无期限停读板是否允许（默认不允许——今早的故障就是"停了没期限、没人管"）。
      allowIndefiniteMute: item.allowIndefiniteMute === true,
      // allowedTo＝本席发帖的收件人白名单（空＝不限制）。板端另有 allow_to 硬闸兜底。
      allowedTo: Array.isArray(item.allowedTo) ? item.allowedTo.map(String) : [],
      // v0.2.0（2026-11-18 身份治理）：allowedTypes＝本席可发的帖型白名单（空＝不限）。
      // 令/验/行分离靠它落到代码：只有甲席能发 job（令权）；verify 只属派单方（板端 /verify 同口径）。
      allowedTypes: Array.isArray(item.allowedTypes) ? item.allowedTypes.map(String) : [],
      // presets＝把「预设」绑到本席身份。丙席的临时窗（作者或乙席起的 seat-c 会话）不进
      // state.seats、没有窗口绑定，靠这张表也签得出正确的名字——而不是回落到根令牌。
      presets: Array.isArray(item.presets) ? item.presets.map(String) : [],
      agent: null,
      sid: "",
      presetApplied: "",
    });
  }

  if (!cfg.seats.length) {
    console.warn("[board-seats] no seats configured; plugin inactive");
    return;
  }
  // 预设 → 席位身份表（后写覆盖先写，配置顺序即优先级）。
  const presetSeat = new Map();
  for (const seat of cfg.seats) for (const p of seat.presets) presetSeat.set(p, seat);

  const statePath = join(cfg.stateDir, "state.json");
  const routingPath = join(cfg.stateDir, "routing.ndjson");

  let state = { version: 1, since: 0, lastTs: "", seats: {}, handled: {}, attempts: {}, readSince: {}, listen: {} };
  let ready = false;
  let busy = false;
  let timer = null;
  let lastTick = "";
  let lastError = "";
  let processed = 0;
  let skipped = 0;
  const lastAutoReplyAt = new Map();
  // 同文去重（31 号单⑤）：同文本 10 分钟内只投一次，重复件直接记 skip 并推进水位。
  const deliveredTextAt = new Map();

  // ── token map ───────────────────────────────────────────────────────────
  const tokenCache = { at: 0, key: "", map: {} };
  function tokens() {
    const now = Date.now();
    if (tokenCache.key === cfg.tokensFile && now - tokenCache.at < 30000) return tokenCache.map;
    try {
      const map = {};
      const parsed = JSON.parse(readFileSync(cfg.tokensFile, "utf8"));
      for (const [key, value] of Object.entries(parsed.endpoints || {})) {
        map[key] = {
          key,
          token: String(value?.token || ""),
          display: String(value?.display || key),
          principal: String(value?.principal || value?.display || key),
        };
      }
      tokenCache.key = cfg.tokensFile;
      tokenCache.at = now;
      tokenCache.map = map;
      return map;
    } catch (error) {
      lastError = `tokens read failed: ${shortError(error)}`;
      // 读失败不缓存空表：否则接下来 30 秒所有 /inbox 都 403，整 tick 静默失败。
      return tokenCache.key === cfg.tokensFile ? tokenCache.map : {};
    }
  }

  function tokenFor(seat) {
    const entry = tokens()[seat.endpoint];
    return entry ? entry.token : "";
  }

  // 席位发帖收件人白名单解析：配置写端点键（如 dsh-seat-a），同时认显示名/principal。
  function allowedRecipients(seat) {
    const set = new Set();
    for (const name of seat.allowedTo || []) {
      const key = String(name);
      set.add(key);
      const entry = tokens()[key];
      if (entry) {
        set.add(entry.key);
        set.add(entry.display);
        set.add(entry.principal);
      }
    }
    return set;
  }

  function aliasesOf(seat) {
    const set = new Set([seat.key, seat.endpoint, seat.title]);
    for (const alias of seat.aliases) set.add(alias);
    const entry = tokens()[seat.endpoint];
    if (entry) {
      set.add(entry.key);
      set.add(entry.display);
      set.add(entry.principal);
    }
    return [...set].filter(Boolean);
  }

  function aliasSet(seat) {
    return new Set(aliasesOf(seat).map(normId));
  }

  function knownRecipients() {
    const set = new Set(["all"]);
    for (const entry of Object.values(tokens())) {
      set.add(entry.key);
      set.add(entry.display);
      set.add(entry.principal);
    }
    return set;
  }

  // ── state ───────────────────────────────────────────────────────────────
  // 2026-11-18 事故修（身份治理）：loadState 原来把「读失败/解析失败」和「首次运行」当同一件事，
  //   一律吞掉 → 状态回默认 → 下一次 saveState 把好文件覆盖掉。
  //   2026-11-18 23:15 插件重载时真的发生了：四席 session id／甲席的停读板覆盖／两个阅读水位全被清空，
  //   只能人工按记忆恢复。修法三条：
  //   ① 重试 3 次——重载窗口里有并发 rename，瞬时读不到不等于"首次运行"；
  //   ② 主文件读不出时退到 state.json.lastgood（每次成功加载都刷新），再退默认；
  //   ③ 读得到但解析失败的文件改名留证（.corrupt_<ts>），不静默丢弃。
  async function readStateJson(path) {
    let last = null;
    for (let i = 0; i < 3; i++) {
      try {
        return JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        last = error;
        if (error?.code === "ENOENT") return null;
        await sleep(60);
      }
    }
    try {
      await rename(path, `${path}.corrupt_${Date.now()}`);
    } catch {
      /* 留证失败不影响继续 */
    }
    logRoute({ kind: "state-corrupt", error: shortError(last) });
    return null;
  }

  async function loadState() {
    let parsed = await readStateJson(statePath);
    let source = "main";
    if (!parsed) {
      parsed = await readStateJson(`${statePath}.lastgood`);
      source = parsed ? "lastgood" : "";
    }
    if (!parsed || typeof parsed !== "object") return; // 真·首次运行
    {
      if (source === "lastgood") logRoute({ kind: "state-lastgood", note: "主状态文件读不出，已用 lastgood 兜底" });
      try {
        if (source === "main") await writeFile(`${statePath}.lastgood`, JSON.stringify(parsed, null, 2), "utf8");
      } catch {
        /* lastgood 写不进去不影响启动 */
      }
      state = {
        version: 1,
        since: Number(parsed.since) || 0,
        lastTs: String(parsed.lastTs || ""),
        seats: parsed.seats && typeof parsed.seats === "object" ? parsed.seats : {},
        handled: parsed.handled && typeof parsed.handled === "object" ? parsed.handled : {},
        attempts: parsed.attempts && typeof parsed.attempts === "object" ? parsed.attempts : {},
        // 各席自己的阅读水位（seat_read 用；与全局投递水位 state.since 分离）。
        readSince: parsed.readSince && typeof parsed.readSince === "object" ? parsed.readSince : {},
        // 2026-11-18 丙席加：运行时 listen 覆盖（停读板状态）。**必须在这里显式带上**，
        // 否则每次 loadState 重建 state 就把它丢了——重启后停读板会静默失效。
        listen: parsed.listen && typeof parsed.listen === "object" ? parsed.listen : {},
      };
    }
  }

  async function saveState() {
    try {
      await mkdir(cfg.stateDir, { recursive: true });
      const tmp = statePath + ".tmp";
      await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
      await rename(tmp, statePath);
    } catch (error) {
      lastError = `state save failed: ${shortError(error)}`;
    }
  }

  function handledFor(key) {
    const list = Array.isArray(state.handled[key]) ? state.handled[key] : [];
    return new Set(list);
  }

  // ── 运行时 listen 状态（2026-11-18 丙席加，作者裁「插件事」） ────────────────
  // state.listen = { [seatKey]: { listen: bool, until: "YYYY-MM-DD HH:mm"|null, reason: string, by: string, at: ISO } }
  // 语义：**没有条目 = 跟随 YAML 默认**；有条目 = 运行时覆盖。
  // 过期的 mute 自动失效（到期即自动恢复），这样"忘了恢复"不再需要人记得。
  //
  // 2026-11-18 18:1x 修（乙席席位实测报的 bug，board 侧对抗验证）：
  //   `Date.parse("2026-11-18T20:00:00")` 在 JS 里**按 UTC 解析**，而本机是 UTC+8 ⇒ 说的 20:00 变成次日 04:00，
  //   偏差整整 8 小时；跨日用例（今晚 23:50 设到次日 08:00）会直接算错。
  //   改法：手写解析，**一律按本地时间**构造，拒绝歧义。
  function parseLocalMinute(text) {
    const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/.exec(String(text || "").trim());
    if (!m) return NaN;
    const [, y, mo, d, h, mi] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), 0, 0);
    // 反查防止 2月30日 之类被静默进位
    if (dt.getFullYear() !== Number(y) || dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) return NaN;
    return dt.getTime();
  }

  function muteOf(seatKey) {
    const rec = state.listen?.[seatKey];
    if (!rec || typeof rec !== "object") return null;
    if (rec.listen !== false) return null; // 条目存在但为 true＝显式恢复，按无覆盖处理
    if (rec.until) {
      const t = parseLocalMinute(rec.until);
      if (Number.isFinite(t) && Date.now() > t) return { ...rec, expired: true }; // 已到期
    }
    return rec;
  }

  /** 该席现在到底在不在听：过期 mute 视为已恢复；无覆盖则跟 YAML。 */
  function seatListening(seat) {
    const rec = muteOf(seat.key);
    if (!rec) return seat.listen !== false;
    if (rec.expired) return seat.listen !== false; // 到期＝撤销这条覆盖，回到 YAML 默认
    return false;
  }

  /** 对外投影：每席的 listen 真相 + 是否过期 + 剩余分钟。 */
  function seatListenView() {
    const out = {};
    for (const seat of cfg.seats) {
      const rec = state.listen?.[seat.key];
      const effective = seatListening(seat);
      // 2026-11-18 18:1x 修（乙席第二轮的提醒）：同一返回对象里 changedAt 是 UTC 的 Z、
      // mutedUntil 是本地 "YYYY-MM-DD HH:mm"，混着两套时间表示，下一人误读就差 8 小时。
      // 现统一：对外一律给**本地时间**，并保留两个明确命名的字段，不再用裸 at。
      const localStr = (t) => {
        const d = new Date(t);
        if (!Number.isFinite(d.getTime())) return null;
        const p = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
      };
      // 现在 muted **完全由生效值推导**，不再单独读记录里的 listen 字段——
      // 保证 muted === !listening，下游读哪个都不会读歪。
      const muted = effective === false && seat.listen !== false ? true : false;
      let note = rec ? (rec.expired ? "已到期，自动恢复" : rec.reason || "") : "";
      let remainingMin = null;
      if (rec && rec.until && !rec.expired) {
        const t = parseLocalMinute(rec.until);
        if (Number.isFinite(t)) remainingMin = Math.round((t - Date.now()) / 60000);
      }
      out[seat.key] = {
        yamlDefault: seat.listen !== false,
        listening: effective,
        muted,
        mutedUntil: rec && !rec.expired ? rec.until ?? null : null,
        remainingMin: muted ? remainingMin : null,
        reason: note,
        changedBy: rec?.by ?? null,
        // 统一成本地时间（见上）；同时保留原名 changedAt 以免调用方炸，值语义已改为本地
        changedAt: localStr(rec?.at) ?? null,
      };
    }
    return out;
  }

  /** 设置某席的运行时 listen。返回结果供工具回执。 */
  async function setSeatListen(seatKey, listen, opts = {}) {
    const seat = cfg.seats.find((s) => s.key === seatKey);
    if (!seat) throw new Error(`未知席位：${seatKey}（可用：${cfg.seats.map((s) => s.key).join(" / ")}）`);
    if (!state.listen || typeof state.listen !== "object") state.listen = {};
    if (listen === true) {
      // 恢复：登记一条显式 true，覆盖 YAML 默认（这样 YAML 里是 false 也能恢复）
      state.listen[seatKey] = { listen: true, until: null, reason: String(opts.reason || ""), by: String(opts.by || ""), at: new Date().toISOString() };
      await saveState();
      return { seatKey, listening: true, note: "已恢复收听（运行时覆盖）" };
    }
    // 停读板：默认必须有期限，除非该席 allowIndefiniteMute 显式允许
    const until = opts.until ? String(opts.until) : null;
    if (!until && !seat.allowIndefiniteMute) {
      throw new Error(
        `停读板必须给期限（until="YYYY-MM-DD HH:mm"）。无期限停读板就是今早那种「停了没人管」的事故源；` +
          `若该席确实需要无限期停，在 board-seats 配置里给它 allowIndefiniteMute: true。`,
      );
    }
    if (until) {
      const t = parseLocalMinute(until);
      if (!Number.isFinite(t)) throw new Error(`until 格式不对或日期不存在：${until}（要 "YYYY-MM-DD HH:mm"，按本地时间解析）`);
      if (t <= Date.now()) throw new Error(`until 已在过去（${until}），没有意义；要恢复就直接 listen=true。`);
    }
    state.listen[seatKey] = { listen: false, until, reason: String(opts.reason || ""), by: String(opts.by || ""), at: new Date().toISOString() };
    await saveState();
    return { seatKey, listening: false, until, note: until ? `已停读板，${until} 自动恢复` : "已停读板（无期限）" };
  }

  function markHandled(key, ids) {
    const list = Array.isArray(state.handled[key]) ? state.handled[key] : [];
    const merged = [...list, ...ids];
    state.handled[key] = merged.slice(-800);
  }

  let logDirReady = false;
  function logRoute(record) {
    try {
      if (!logDirReady) {
        mkdirSync(cfg.stateDir, { recursive: true });
        logDirReady = true;
      }
      appendFileSync(
        routingPath,
        JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n",
        "utf8",
      );
    } catch {
      /* routing log is best effort */
    }
  }

  function isOtherSeatName(seat, name) {
    const target = normId(name);
    return cfg.seats.some((other) => other.key !== seat.key && aliasSet(other).has(target));
  }

  function attemptKey(seat, id) {
    return `${seat.key}:${id}`;
  }

  // ── board HTTP ──────────────────────────────────────────────────────────
  async function http(pathname, init = {}, token = "") {
    const headers = { "content-type": "application/json; charset=utf-8" };
    if (token) headers["x-token"] = token;
    const response = await fetch(cfg.baseUrl + pathname, {
      ...init,
      headers: { ...headers, ...(init.headers || {}) },
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    const raw = await response.text();
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = { raw };
    }
    if (!response.ok) {
      const error = new Error(body?.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  }

  // ── heartbeat ───────────────────────────────────────────────────────────
  async function writeHeartbeat() {
    try {
      await mkdir(dirname(cfg.heartbeatPath), { recursive: true });
      const payload = {
        at: new Date().toISOString(),
        lastTick,
        lastError,
        watermark: { since: state.since, lastTs: state.lastTs },
        plugin: name,
        pid: process.pid,
        seats: Object.fromEntries(
          cfg.seats.map((seat) => [seat.key, { sessionId: seat.sid || null, title: seat.title }]),
        ),
      };
      await writeFile(cfg.heartbeatPath, JSON.stringify(payload), "utf8");
    } catch {
      /* heartbeat is best effort */
    }
  }

  // ── sessions ────────────────────────────────────────────────────────────
  function agentOptions(seat) {
    if (seat.provider && seat.model) return { provider: seat.provider, model: seat.model };
    return {};
  }

  function seedAgent(agent) {
    try {
      agent?.session?.append?.("sandbox/mode", { mode: cfg.sandbox });
    } catch {
      /* sandbox seed is optional */
    }
    try {
      ctx.get("approval")?.setPolicy?.(agent, cfg.approval);
    } catch {
      /* approval policy is optional */
    }
  }

  function renameSession(agent, title) {
    try {
      ctx.get("sessionTitle")?.rename?.(agent.session, title);
    } catch {
      /* title is cosmetic */
    }
  }

  async function applyPreset(seat, agent) {
    try {
      const applied = await ctx.agentPresets?.select?.(agent, seat.preset);
      seat.presetApplied = String(applied || seat.preset);
    } catch (error) {
      seat.presetApplied = `failed: ${shortError(error)}`;
      logRoute({ kind: "preset", seat: seat.key, preset: seat.preset, error: shortError(error) });
    }
  }

  // 接管既有窗口时不能再 mount 预设（DSH 会抛 "This session has already started"）。
  // 那不是失败：预设早在窗口创建时就挂上了。这里把它记为「已是本席预设」，避免状态页长期红字。
  async function applyPresetLoose(seat, agent) {
    await applyPreset(seat, agent);
    const applied = String(seat.presetApplied || "");
    if (!/already started/i.test(applied)) return applied || String(seat.preset || "cordis");
    // v0.2.1（2026-11-25）：会话已开过 turn，select 被锁（"This session has already started"）。
    // 这**不等于**预设已经挂上——旧写法直接把它记成「已是本席预设」，于是状态页长期显示
    // presetApplied=cordis，而工具其实已被 tool-registry 剥掉（换窗后「没有工具」的那批窗口）。
    // 真相只有 composedPreset 知道：它读 agent.ctx 上真实的绑定，没绑就是 undefined。
    let bound = "";
    try {
      const presets = typeof ctx.get === "function" ? ctx.get("agentPresets") : undefined;
      bound = String(presets?.composedPreset?.(agent?.ctx) || "");
    } catch {
      bound = "";
    }
    if (bound && bound === String(seat.preset || "")) return bound;
    seat.presetApplied = bound ? `lost: ${bound}` : "lost: none";
    logRoute({ kind: "preset-lost", seat: seat.key, wanted: seat.preset, bound });
    return seat.presetApplied;
  }
  async function ensureSeatVisible(seat) {
    try {
      const sessionId = String(seat.sid || "");
      if (!sessionId) return;
      let registry;
      try { registry = ctx.get?.("workspaceRegistry"); } catch { registry = undefined; }
      let ws;
      try {
        ws = await registry?.resolveByPath?.(cfg.cwd);
      } catch {
        /* fall through to list */
      }
      if (!ws) {
        try {
          const all = await registry?.list?.();
          const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
          ws = (all || []).find((w) => norm(w.path) === norm(cfg.cwd));
        } catch {
          /* ignore */
        }
      }
      const workspaceId = cfg.workspaceId || ws?.workspaceId || ws?.id || "";
      if (!ws) {
        logRoute({ kind: "workspace-skip", seat: seat.key, reason: "no-workspace" });
        return;
      }
      if (typeof ws.attachSession !== "function") {
        logRoute({ kind: "workspace-skip", seat: seat.key, reason: "no-attach" });
        return;
      }
      await ws.attachSession(sessionId);
      logRoute({ kind: "workspace", seat: seat.key, workspaceId, sessionId, ok: true });
    } catch (error) {
      logRoute({ kind: "workspace", seat: seat.key, error: shortError(error) });
    }
  }

  async function ensureSeat(seat) {
    if (seat.agent) return seat.agent;
    const saved = state.seats?.[seat.key] || {};
    const candidate = String(saved.sid || seat.adoptSession || "");
    if (candidate) {
      try {
        const live = ctx.agents.get(SessionId(candidate));
        if (live) {
          seat.agent = live;
          seat.sid = candidate;
          state.seats[seat.key] = { ...saved, sid: candidate, adoptedAt: saved.adoptedAt || new Date().toISOString() };
          await saveState();
          seedAgent(live);
          renameSession(live, `${seat.title} · ${sessionStamp(new Date(saved.startedAt || Date.now()))} 换窗`);
          if (!seat.presetApplied) seat.presetApplied = await applyPresetLoose(seat, live);
          await ensureSeatVisible(seat);
          return live;
        }
      } catch {
        /* fall through to resume */
      }
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: SessionId(candidate),
          agentOptions: agentOptions(seat),
          // v0.2.1（2026-11-25 根治「换窗后没有工具」）：恢复的窗口必须在 setup 里
          // 重新 mount 预设。resume 只传 provider/model 时预设没挂上，tool-registry
          // 下一轮就会把该预设带的 34 个内置工具逐条移除（pwsh/read/write/subagent/…，
          // 会话日志里是一条含 34 条 tool-removal 的 developer/message），席位只剩插件
          // 工具，于是回报「没有工具」。create 分支一直有这段，resume 分支漏了——
          // 这是本故障的唯一入口。
          setup: async (agentCtx) => {
            try {
              await ctx.agentPresets?.mount?.(agentCtx, seat.preset);
              seat.presetApplied = String(seat.preset);
              // 成功也留一行：下次宿主冷启动后，这一行就是「恢复路径真的挂了预设」的证据。
              logRoute({ kind: "preset-mounted", seat: seat.key, preset: seat.preset, via: "resume" });
            } catch (error) {
              seat.presetApplied = `failed: ${shortError(error)}`;
              logRoute({ kind: "mount", seat: seat.key, preset: seat.preset, error: shortError(error) });
            }
          },
        });
        if (resumed?.agent) {
          seat.agent = resumed.agent;
          seat.sid = candidate;
          seedAgent(resumed.agent);
          renameSession(resumed.agent, `${seat.title} · ${sessionStamp(new Date(saved.startedAt || Date.now()))} 换窗`);
          if (!seat.presetApplied) seat.presetApplied = await applyPresetLoose(seat, resumed.agent);
          await ensureSeatVisible(seat);
          return resumed.agent;
        }
      } catch (error) {
        logRoute({ kind: "resume", seat: seat.key, sessionId: candidate, error: shortError(error) });
      }
    }

    const sessionId = SessionId(randomUUID());
    const created = await ctx.agents.create({
      sessionId,
      meta: { cwd: cfg.cwd, agentPreset: seat.preset },
      agentOptions: agentOptions(seat),
      setup: async (agentCtx) => {
        try {
          await ctx.agentPresets?.mount?.(agentCtx, seat.preset);
          // v0.1.11：新窗 mount 成功即记一笔——否则 status 会一直显示上一次的 mount 失败（实测）。
          seat.presetApplied = String(seat.preset);
        } catch (error) {
          seat.presetApplied = `failed: ${shortError(error)}`;
          logRoute({ kind: "mount", seat: seat.key, preset: seat.preset, error: shortError(error) });
        }
      },
    });
    const agent = created?.agent;
    if (!agent) throw new Error(`agent create failed for seat ${seat.key}`);
    seat.agent = agent;
    seat.sid = String(sessionId);
    state.seats[seat.key] = { sid: seat.sid, startedAt: new Date().toISOString() };
    await saveState();
    seedAgent(agent);
    renameSession(agent, `${seat.title} · ${sessionStamp()} 开`);
    await ensureSeatVisible(seat);
    return agent;
  }

  function sessionStamp(date = new Date()) {
    const p = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
  }

  // ── context 读数（31 号单①）──────────────────────────────────────────────
  // 病根：只试 ctx.tokenMeter 直取属性；服务若不在该属性上，contextPressure 恒
  // 不可达 → status.context 恒 null、rotateOnContextPct 形同虚设。修：两条取服务
  // 路径（ctx.get / ctx.tokenMeter）都试；仍无读数则用 tokenMeter.estimateMessage
  // 对会话消息估算＋cfg.fallbackContextWindow 兜底，并在读数里标 source 便于甄别。
  function meterService() {
    try {
      return ctx.get?.("tokenMeter") || ctx.tokenMeter || null;
    } catch {
      return ctx.tokenMeter || null;
    }
  }

  function contextSnapshot(seat) {
    const session = seat.agent?.session;
    if (!session) return { tokens: 0, window: cfg.fallbackContextWindow, pct: 0, source: "no-session" };
    const meter = meterService();
    try {
      const p = meter?.contextPressure?.(session);
      if (p && p.contextWindow > 0) {
        return {
          tokens: p.pressureTokens,
          window: p.contextWindow,
          pct: Math.round((p.pressureTokens / p.contextWindow) * 100),
          source: "contextPressure",
        };
      }
    } catch {
      /* fall through to estimate */
    }
    // 兜底：estimateMessage 逐条估算＋fallbackContextWindow（配置兜底窗）。
    try {
      if (typeof meter?.estimateMessage === "function") {
        let tokens = 0;
        for (const entry of session.log ?? []) {
          const msg = entry?.data?.message;
          if (msg) {
            try {
              tokens += Number(meter.estimateMessage(msg)) || 0;
            } catch {
              /* 单条估算失败不拖垮整段 */
            }
          }
        }
        if (tokens > 0) {
          return {
            tokens,
            window: cfg.fallbackContextWindow,
            pct: Math.round((tokens / cfg.fallbackContextWindow) * 100),
            source: "estimate+fallbackWindow",
          };
        }
      }
    } catch {
      /* ignore */
    }
    return { tokens: 0, window: cfg.fallbackContextWindow, pct: 0, source: "unavailable" };
  }

  function rotationReason(seat) {
    if (!seat.agent) return "";
    const last = Number(seat.lastRotateAt) || 0;
    if (last && Date.now() - last < cfg.rotateCooldownMs) return "";
    try {
      const snap = contextSnapshot(seat);
      if (snap.pct >= cfg.rotateOnContextPct * 100) return `上下文 ${snap.pct}%（${snap.source}）`;
    } catch {
      /* ignore */
    }
    const events = (seat.agent.session?.log ?? []).length;
    if (cfg.rotateMaxEvents > 0 && events > cfg.rotateMaxEvents) return `事件数 ${events}`;
    const startedAt = state.seats?.[seat.key]?.startedAt;
    if (cfg.rotateDaily && startedAt) {
      try {
        if (new Date(startedAt).toDateString() !== new Date().toDateString()) return "跨天";
      } catch {
        /* ignore */
      }
    }
    return "";
  }

  // ── 换窗 handoff（31 号单②c/④）──────────────────────────────────────────
  // 换窗前把「最近 N 条摘要＋水位＋盘上文件清单」写成交接件；新窗首条批文提示先读。
  // 交接件只作索引与未结项提示，真值仍是盘上 mtime/sha 与板上回报（31 号单④口径）。
  async function writeHandoff(seat, reason) {
    try {
      await mkdir(cfg.handoffDir, { recursive: true });
      const file = join(cfg.handoffDir, `${seat.key}_${sessionStamp().replace(/[^0-9]/g, "")}.md`);
      const log = seat.agent?.session?.log ?? [];
      const recent = log.slice(-8).map((entry) => {
        const kind = entry?.type || "?";
        const text = textOf(entry?.data?.message?.content) || textOf(entry?.data?.content) || "";
        return `- [${kind}] ${text.replace(/\s+/g, " ").slice(0, 120)}`;
      });
      let diskList = "(未取到)";
      try {
        const entries = await readdir(cfg.cwd, { withFileTypes: true });
        diskList = entries
          .filter((e) => e.isFile() || e.isDirectory())
          .slice(0, 30)
          .map((e) => `- ${e.name}${e.isDirectory() ? "/" : ""}`)
          .join("\n");
      } catch {
        /* keep placeholder */
      }
      const body = [
        `# 换窗交接 · ${seat.title} · ${sessionStamp()}`,
        "",
        `> 本件不构成状态，状态以盘上 mtime/sha 与板上回报为准。`,
        `> 换窗原因：${reason}｜旧会话 ${seat.sid || "?"}｜水位 since=${state.since} lastTs=${state.lastTs}`,
        "",
        "## 最近 8 条摘要",
        ...(recent.length ? recent : ["- （空）"]),
        "",
        "## 未结项（需新窗先看）",
        `- 读板：席位窗用 seat_read（自动接阅读水位）；全局投递水位 since=${state.since}；`,
        `- 回归/交接疑问先查工作区的交接记录。`,
        "",
        "## 盘上文件清单（cwd 顶层，只作导航）",
        diskList,
        "",
      ].join("\n");
      await writeFile(file, body, "utf8");
      logRoute({ kind: "handoff", seat: seat.key, file, reason });
      return file;
    } catch (error) {
      logRoute({ kind: "handoff-failed", seat: seat.key, error: shortError(error) });
      return "";
    }
  }

  async function rotateSeat(seat, reason) {
    const oldSessionId = seat.sid;
    const handoffFile = await writeHandoff(seat, reason);
    seat.handoffPath = handoffFile;
    seat.agent = null;
    seat.sid = "";
    // 换窗后重记 preset 状态：不清掉会一直显示上一窗的 mount 结果。
    seat.presetApplied = "";
    // 接管来的会话只用一次：轮换必须开新窗，否则会反复接回同一个（可能已被
    // 上一个插件实例释放掉存储的）旧会话——2026-11-16 实测
    // "cannot append outside a SessionStore" 就是这条造成的。
    seat.adoptSession = "";
    delete state.seats[seat.key];
    await ensureSeat(seat);
    seat.lastRotateAt = Date.now();
    if (seat.agent) renameSession(seat.agent, `${seat.title} · ${sessionStamp()} 换窗`);
    await saveState();
    logRoute({ kind: "rotate", seat: seat.key, oldSessionId, sessionId: seat.sid, reason });
    return { seat: seat.key, oldSessionId, sessionId: seat.sid, reason };
  }

  // ── routing ─────────────────────────────────────────────────────────────
  function forwardable(message) {
    if (!message || !message.id) return false;
    if (String(message.client ?? "").toLowerCase() === "system") return false;
    const type = String(message.type || "chat");
    if (!cfg.forwardTypes.includes(type)) return false;
    const text = String(message.text || "").trim();
    if (!text) return false;
    if (/^〔(执行|值班)/.test(text)) return false;
    return true;
  }

  function routeSeats(message) {
    const to = normalizeTo(message.to).map(normId);
    if (!to.length) return [];
    const from = normId(message.from);
    const out = [];
    for (const seat of cfg.seats) {
      // 2026-11-18 丙席改：运行时 listen 由 state.listen 覆盖 YAML 默认（见 seatListening）。
      // 手动唤醒席与"正在停读板"的席位都不参与分拣——板上任何件都不投给它。
      if (!seatListening(seat)) continue;
      const aliases = aliasSet(seat);
      if (aliases.has(from)) continue;
      const named = to.some((target) => aliases.has(target));
      const broadcast = seat.includeAll && to.includes("all");
      if (named || broadcast) out.push(seat);
    }
    return out;
  }

  function renderBatch(seat, list) {
    const handoffLine = seat.handoffPath
      ? `\n【换窗交接】上一窗刚换过窗口，先读交接件：${seat.handoffPath}（内含最近摘要＋水位＋未结项），再处理本批。\n`
      : "";
    const head = `【青铜树 · 自动分拣】你是${seat.title}。本批 ${list.length} 条，按收件人分给你。${handoffLine}`;
    const body = list
      .map((message) => {
        const task =
          message.task && message.task.no
            ? `TASK:${message.task.no} DEADLINE:${message.task.deadline || ""} DELIVERABLE:${message.task.deliverable || ""}\n`
            : "";
        return `board#${message.id}@${message.ts || ""} ${message.from || "?"}→${normalizeTo(message.to).join(",")}${
          message.type ? ` (${message.type})` : ""
        }\n${task}${message.text || ""}`;
      })
      .join("\n\n");
    return [head, "", seat.instructions || "", "", "【板件】", "", body, "", REPLY_CONTRACT].join("\n");
  }

  function readLatestReply(agent, baseline) {
    const log = agent?.session?.log ?? [];
    let reply = "";
    for (const entry of log.slice(baseline)) {
      if (entry?.type === "assistant/message") {
        const value = cleanReply(textOf(entry.data?.message?.content));
        if (value) reply = value;
      }
    }
    return reply;
  }

  function shouldPost(reply) {
    const text = cleanReply(reply);
    if (!text) return false;
    const lines = text.split(/\r?\n/);
    const firstLine = String(lines[0] || "").trim();
    // 只认「整段就是 SKIP」：旧写法 includes(SKIP) 会把正文里提到 SKIP 的真回帖整条丢掉。
    if (/^SKIP[.。!！]?$/i.test(firstLine) && lines.filter((line) => line.trim()).length === 1) return false;
    if (/^[（(]?\s*跳过/.test(text)) return false;
    if (cfg.suppressAckReply && text.length <= 14 && /(已阅|收到|知悉|明白|^ok$|^OK$)/.test(text)) return false;
    return true;
  }

  async function maybePostReply(seat, list, reply) {
    if (!shouldPost(reply)) return { posted: false };
    const text = cleanReply(reply);
    const self = new Set(aliasesOf(seat).map(normId));
    const knownNorm = new Set([...knownRecipients()].map(normId));
    const senders = [...new Set(list.map((message) => String(message.from || "").trim()).filter(Boolean))]
      .filter((name) => !self.has(normId(name)))
      // 另一席的件不自动回：否则 甲席→乙席→甲席 会绕过提示词形成机械互刷（qwen 审查 P1-6）。
      .filter((name) => !isOtherSeatName(seat, name))
      .filter((name) => knownNorm.has(normId(name)));
    if (!senders.length) {
      logRoute({
        kind: "reply-no-recipient",
        seat: seat.key,
        ids: list.map((message) => message.id),
        skipped: text.slice(0, 80),
      });
      return { posted: false };
    }

    // 两席互投的自动回帖冷却：一批件全部来自另一席时，最多每 seatReplyCooldownMs 回一次。
    // 提示词要求"不是必要不回"，但提示词不是刹车，这里补一道代码闸。
    const fromOtherSeat = list.every((message) =>
      isOtherSeatName(seat, String(message.from || "").trim()),
    );
    if (fromOtherSeat) {
      const now = Date.now();
      const lastAt = lastAutoReplyAt.get(seat.key) || 0;
      if (now - lastAt < cfg.seatReplyCooldownMs) {
        logRoute({
          kind: "reply-cooldown",
          seat: seat.key,
          ids: list.map((message) => message.id),
          skipped: text.slice(0, 80),
        });
        return { posted: false, cooldown: true };
      }
      lastAutoReplyAt.set(seat.key, now);
    }

    const last = list[list.length - 1] || {};
    const body = {
      to: senders,
      type: "notice",
      text,
      topic: String(last.topic || "#大群"),
      caused_by: Number(last.id) || undefined,
      // 幂等键：同一条件被重投时，板按 client+cid 去重，不会出现两条一样的回帖。
      client_msg_id: `board-seats:${seat.key}:${last.id}`,
    };
    try {
      const result = await http("/post", { method: "POST", body: JSON.stringify(body) }, tokenFor(seat));
      return { posted: true, id: result?.id ?? null };
    } catch (error) {
      // 回帖失败不再抛出：抛了就等于整批失败，水位不推进、每 5 秒重跑一次模型。
      // 这里只记账，本批按「已投递、未回帖」收尾；正文留在 routing.ndjson 里可人工补发。
      logRoute({
        kind: "reply-post-failed",
        seat: seat.key,
        ids: list.map((message) => message.id),
        error: shortError(error),
        text: text.slice(0, 400),
      });
      return { posted: false, error: shortError(error) };
    }
  }

  async function sendToSeat(agent, text, seat) {
    let lastSeen = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        agent.followup(
          createUserMessage({
            content: [{ type: "text", text }],
            source: { kind: "user" },
          }),
        );
        return;
      } catch (error) {
        lastSeen = error;
        logRoute({ kind: "followup-retry", seat: seat.key, attempt, error: shortError(error) });
        await sleep(1000 * attempt);
      }
    }
    throw lastSeen;
  }

  async function deliver(seat, list) {
    const agent = await ensureSeat(seat);
    const baseline = (agent.session?.log ?? []).length;
    // followup 在目标会话正忙时会抛：退避重试 3 次，避免整批因一次忙而掉进重试循环。
    await sendToSeat(agent, renderBatch(seat, list), seat);
    await withTimeout(agent.whenIdle(), cfg.deliverTimeoutMs, `seat ${seat.key} idle timeout`);
    const reply = readLatestReply(agent, baseline);
    const posted = await maybePostReply(seat, list, reply);
    // handoff 只提示第一窗第一批，消费即清（31 号单②c：新会话首条提示先读 handoff）。
    seat.handoffPath = "";
    return { seat: seat.key, count: list.length, ...posted };
  }

  // ── tick ────────────────────────────────────────────────────────────────
  async function ensureCursor() {
    if (state.since > 0) {
      ready = true;
      return true;
    }
    try {
      const health = await http("/health");
      if (Number(health?.last_id) > 0) {
        state.since = Number(health.last_id);
        state.lastTs = "";
        await saveState();
        ready = true;
        return true;
      }
    } catch (error) {
      lastError = `cursor init failed: ${shortError(error)}`;
    }
    return false;
  }

  async function resetCursorIfAhead() {
    try {
      const health = await http("/health");
      const lastId = Number(health?.last_id);
      if (Number.isFinite(lastId) && lastId > 0 && state.since > lastId) {
        // 板被归档/重编号后 since 会跑到 last_id 前面，/inbox 恒空、两席永远静默。
        logRoute({ kind: "cursor-reset", from: state.since, to: lastId });
        state.since = lastId;
        state.lastTs = "";
        await saveState();
      }
    } catch (error) {
      lastError = `cursor check failed: ${shortError(error)}`;
    }
  }

  async function tick() {
    if (!cfg.enabled || busy) {
      await writeHeartbeat();
      return;
    }
    if (!ready) {
      const ok = await ensureCursor();
      if (!ok) {
        await writeHeartbeat();
        return;
      }
    }
    busy = true;
    try {
      for (const seat of cfg.seats) {
        const reason = rotationReason(seat);
        if (reason) await rotateSeat(seat, reason);
      }

      const pullToken = tokenFor(cfg.seats[0]);
      const payload = await http(`/inbox?since=${state.since}&limit=200`, {}, pullToken);
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.messages) ? payload.messages : [];
      if (!list.length) {
        await resetCursorIfAhead();
        lastTick = new Date().toISOString();
        lastError = "";
        return;
      }

      const last = list[list.length - 1];
      const pending = new Map(cfg.seats.map((seat) => [seat.key, []]));
      for (const message of list) {
        if (!forwardable(message)) continue;
        // 同文去重：同发件人＋同文本在 dupWindowMs 内只投一次（31 号单⑤，修 #3569/#3570
        // 同文重复卡乙席 5 分钟）。键含 from：不同发件人的同文（如两席各回「收到」）不误杀。
        // 只挡「不同 id 的同文」——同 id 因投递失败被重拉重试的路径不许误伤
        // （失败时水位不推进，下一轮同 id 会再拉到；若按文本一视同仁去重＝静默丢件）。
        // 重复件不进任何席位的 pending，但仍要 markHandled——否则水位不推进会反复重投。
        const textKey = String(message.text || "").replace(/\s+/g, " ").trim().slice(0, 2000);
        const dedupKey = textKey ? `${String(message.from || "?")}|${textKey}` : "";
        const seen = dedupKey ? deliveredTextAt.get(dedupKey) : null;
        if (dedupKey && seen && seen.id !== message.id && Date.now() - seen.at < cfg.dupWindowMs) {
          for (const seat of cfg.seats) markHandled(seat.key, [message.id]);
          logRoute({ kind: "dup-skip", id: message.id, from: message.from, at: message.ts, dupOf: seen.id });
          continue;
        }
        if (dedupKey) deliveredTextAt.set(dedupKey, { id: message.id, at: Date.now() });
        for (const seat of routeSeats(message)) {
          if (handledFor(seat.key).has(message.id)) continue;
          pending.get(seat.key).push(message);
        }
      }
      // 去重表止血：超过 2000 条清最旧一半，防长期驻留无界增长。
      if (deliveredTextAt.size > 2000) {
        const entries = [...deliveredTextAt.entries()].sort((a, b) => a[1] - b[1]);
        for (const [k] of entries.slice(0, entries.length / 2)) deliveredTextAt.delete(k);
      }

      let failed = false;
      await Promise.all(
        cfg.seats.map(async (seat) => {
          const batch = pending.get(seat.key);
          if (!batch.length) return;
          try {
            const result = await deliver(seat, batch);
            markHandled(seat.key, batch.map((message) => message.id));
            for (const message of batch) delete state.attempts[attemptKey(seat, message.id)];
            processed += batch.length;
            logRoute({
              kind: "deliver",
              seat: seat.key,
              ids: batch.map((message) => message.id),
              replied: result.posted === true,
              reply_id: result.id ?? null,
            });
          } catch (error) {
            let over = false;
            for (const message of batch) {
              const key = attemptKey(seat, message.id);
              const next = (Number(state.attempts[key]) || 0) + 1;
              state.attempts[key] = next;
              if (next >= cfg.maxAttempts) over = true;
            }
            if (over) {
              // 同一批连续失败到上限：丢弃并告警，止住"每 5 秒重跑一次模型"的烧钱循环。
              markHandled(seat.key, batch.map((message) => message.id));
              for (const message of batch) delete state.attempts[attemptKey(seat, message.id)];
              lastError = `deliver ${seat.key} dropped after ${cfg.maxAttempts} attempts: ${shortError(error)}`;
              logRoute({
                kind: "deliver-dropped",
                seat: seat.key,
                ids: batch.map((message) => message.id),
                error: shortError(error),
              });
            } else {
              failed = true;
              skipped += 1;
              lastError = `deliver ${seat.key} failed: ${shortError(error)}`;
              logRoute({
                kind: "deliver-failed",
                seat: seat.key,
                ids: batch.map((message) => message.id),
                attempt: Number(state.attempts[attemptKey(seat, batch[0]?.id)] || 0),
                error: shortError(error),
              });
            }
          }
        }),
      );

      if (!failed) {
        state.since = Number(last.id) || state.since;
        state.lastTs = String(last.ts || "");
        await saveState();
      } else {
        await saveState();
      }
      lastTick = new Date().toISOString();
    } catch (error) {
      lastError = shortError(error);
    } finally {
      busy = false;
      await writeHeartbeat();
    }
  }

  // ── tools ───────────────────────────────────────────────────────────────
  function seatByAgentId(agentId) {
    for (const seat of cfg.seats) {
      const sid = seat.sid || state.seats?.[seat.key]?.sid || seat.adoptSession;
      if (sid && sameSession(sid, agentId)) return seat;
    }
    return null;
  }

  // v0.2.0（2026-11-18 身份治理）——身份解析，唯一入口。
  //
  // 解析顺序（先到先得，绝不回落到「别人的令牌」）：
  //   ① 窗口绑定：本会话就是某席位的窗口（state.seats[key].sid）→ 该席；
  //   ② 预设绑定：本会话的预设登记在某席的 presets 里（seat-c / cordis-seat-c → 丙席）→ 该席；
  //   ③ 都不是 → 无席位（unbound）：不许用任何席位令牌发言，署「控制台」。
  //
  // 为什么要有 ③：2026-11-18 之前，凡是认不出身份的会话都拿进程级根令牌
  // （~/.dsh/c2-board-token＝dsh-seat-b）发言，于是丙席的成果被署成乙席
  // （board#4232 / #4357 两次实测）。那是 Hardy 1988 的 confused deputy：
  // 授权来自「代理自身的环境权限」，不是「请求者的委托」。根令牌现在＝控制台，
  // 未绑定会话只会署成控制台，冒名在结构上不再可能。
  function principalOf(execution) {
    const agentId = execution?.agent?.id;
    const byWindow = seatByAgentId(agentId);
    if (byWindow) return { seat: byWindow, source: "window" };
    let preset = "";
    try {
      preset = presetOfAgent(execution);
    } catch {
      preset = "";
    }
    const byPreset = preset ? presetSeat.get(preset) : null;
    if (byPreset) return { seat: byPreset, source: "preset" };
    return { seat: null, source: "", preset };
  }

  // 台账里要写的 instance＝发起这次动作的会话 id（板端 /post 会原样收下，截断 120 字符）。
  // 没有它，同名两窗（丙席主窗 / 丙席临时窗）在板上就分不开——署名对了，追责仍断。
  function instanceOf(execution) {
    try {
      return String(normId(execution?.agent?.id) || "");
    } catch {
      return "";
    }
  }

  // v0.2.0（2026-11-18 身份治理）——席位工具闸：一个席位只有一处签名口。
  //
  // 历史教训（同类故障已三次）：#4232 丙席成果被署乙席、#4357 丙席报告被署乙席、
  // #4404 戊席内容被署丁席。共同点＝这些工具带的是**进程级根令牌**，谁调就以根令牌主人发言。
  // 2026-11-18 起根令牌＝「控制台」（不再等于任何席位），所以它们再也冒充不了席位；
  // 但对已绑定身份的会话仍一律禁用——要发言只能走 seat_post / seat_report（本席自己的钥匙）。
  const SEAT_BLOCKED_BOARD_TOOLS = new Set(["board_post", "board_ack", "board_report", "board_pull"]);
  // 兜底：新增的 board_* 工具若没被显式列出，照样挡（宁严不松）。
  // 例外：board_health 只读、不进台账；board_seats_* 是本插件自己的运维口（status/rotate）。
  function isBlockedBoardTool(name) {
    if (SEAT_BLOCKED_BOARD_TOOLS.has(name)) return true;
    return name.startsWith("board_") && !name.startsWith("board_seats_") && name !== "board_health";
  }
  // 丙席额外禁用两条「能改变身份」的工具：c2_new_session / c2_dispatch 可指定 preset 起会话，
  // 新会话的身份由桥再猜一次——历史上正是这条路径把丙席成果署成乙席。本席要人，找乙席。
  const HUANSU_EXTRA_BLOCKED = new Set(["c2_new_session", "c2_dispatch"]);
  function presetOfAgent(execution) {
    try {
      const session = execution?.agent?.session;
      if (!session) return "";
      // 2026-11-18 06:1x 丙席修（真机探针实测，board#4371 guard_probe_report）：
      // 原写法 ctx.agentPresets?.presetForSession(...) 在 tools.guard 回调里恒抛
      //   cannot get property "agentPresets" without inject
      // ——所以那道丙席闸**从来没生效过**（#4357 的误署正是它没拦住的结果之一）。
      // 改为 ctx.get("agentPresets")：这是插件里取可选服务的正规口，
      // 与上面 ctx.get("tools")/ctx.get("sessionTitle") 同款，不要求 inject 声明。
      const presets = typeof ctx.get === "function" ? ctx.get("agentPresets") : undefined;
      return String(presets?.presetForSession?.(session) || "");
    } catch {
      return "";
    }
  }
  try {
    ctx.tools.guard?.((execution) => {
      const agentId = execution?.agent?.id;
      if (!agentId) return undefined;
      const toolName = String(execution?.name || "");
      const { seat } = principalOf(execution);
      // 未绑定身份的会话不拦：它的署名只能是「控制台」，冒充不了任何席位。
      if (!seat) return undefined;
      const who = `${seat.title}（${seat.endpoint}）`;
      if (isBlockedBoardTool(toolName)) {
        return {
          reason:
            `${who} 禁用 ${toolName}：它带的是进程级根令牌（现在＝「控制台」），不是你的席位钥匙——` +
            `用了要么把功劳记到控制台，要么再去借别人的钥匙。发帖用 seat_post，交付回执用 seat_report，读板用 seat_read。`,
        };
      }
      if (seat.key === "seat-c" && HUANSU_EXTRA_BLOCKED.has(toolName)) {
        return {
          reason:
            `丙席席禁用 ${toolName}：自派会让新会话的身份再被桥猜一次，历史上正是这条路径把丙席成果署成乙席（board#4232/#4357）。` +
            `要人力请投乙席（dsh-seat-b）；要裁决请投甲席（dsh-seat-a）。`,
        };
      }
      return undefined;
    });
  } catch (error) {
    console.warn("[board-seats] seat tool guard registration failed:", shortError(error));
  }

  try {
    ctx.tools.register({
      name: "seat_post",
      description:
        "以你所在席位的身份（甲席 / 乙席 / 丙席）在青铜树上发一张新帖。身份由工具从会话解析，调用方不能指定；未绑定会话调用会被拒（未绑定会话的发言一律署「控制台」）。收件人必须逐个写明，省略收件人不会广播。帖型受本席职权限制：只有甲席能发 job；丙席只能发 report/chat/alert。",
      parameters: {
        type: "object",
        properties: {
          to: {
            type: "array",
            description: "收件人端点名或显示名，例如 [\"dsh-seat-b\"]、[\"dsh-seat-a\"]、[\"all\"]。必须非空。",
            items: { type: "string" },
          },
          type: {
            type: "string",
            description: "帖型：report（交成果/回执正文，必须用它，不要用 notice 冒充）/ chat（说明、讨论）/ alert（告警）/ verify（复核结论）/ receipt（受理回执）/ job（派单，仅甲席可用，需带 task 且满足板的一页纸与 RULING 闸）。缺省 notice＝chat。",
          },
          text: { type: "string", description: "正文。含 U+FFFD 乱码会被拒。" },
          topic: { type: "string", description: "可选：房间名，默认 #大群。" },
          caused_by: { type: "number", description: "可选：被引用的板上消息 id（回帖追踪用）。" },
          task: {
            type: "object",
            description: "可选：job 帖的任务域 {no, deadline, deliverable}。",
            properties: {
              no: { type: "string" },
              deadline: { type: "string" },
              deliverable: { type: "string" },
            },
          },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          {
            type: "text",
            text: `已以 ${value.from} 身份发帖 board#${value.id ?? "(未知)"} → ${value.to.join(",")}（${value.type}）`,
          },
        ],
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const { seat, source } = principalOf(exec);
        if (!seat) {
          throw new Error(
            "seat_post 只给已绑定身份的会话用：本会话既不是席位窗口，预设也没绑席位（seat-c）。" +
            "未绑定会话的发言一律署「控制台」——不要用 board_post 去借别人的名字。",
          );
        }
        const to = normalizeTo(args.to);
        if (!to.length) throw new Error("to 必须写明收件人；需要广播请显式写 [\"all\"]");
        // v0.1.11：席位级收件人白名单（空＝不限）。板端 allow_to 闸同口径兜底。
        if (seat.allowedTo && seat.allowedTo.length) {
          const allowed = allowedRecipients(seat);
          const bad = to.filter((name) => name === "all" || !allowed.has(name));
          if (bad.length) {
            throw new Error(
              `收件人超出本席授权范围：${bad.join(",")}；本席只能发给 ${seat.allowedTo.join("/")}（板端 allow-to 闸同口径）`,
            );
          }
        }
        const text = String(args.text || "").trim();
        if (!text) throw new Error("text 不能为空");
        if (text.includes("\uFFFD")) throw new Error("正文含 U+FFFD 乱码，拒发");
        const canonical = canonicalType(args.type);
        // v0.2.0：帖型白名单＝令/验/行分离的执行点。只有甲席能发 job。
        if (seat.allowedTypes && seat.allowedTypes.length && !seat.allowedTypes.includes(canonical)) {
          throw new Error(
            `本席不能发 ${canonical} 帖（${seat.title} 允许：${seat.allowedTypes.join("/")}）。` +
            `令权只属甲席；验收权只属派单方；交付走 report。写清你要做的是什么，换对帖型再发。`,
          );
        }
        const body = { to, type: canonical, text, from: seat.title, instance: instanceOf(exec) };
        if (args.topic) body.topic = String(args.topic);
        if (Number.isFinite(args.caused_by)) body.caused_by = Number(args.caused_by);
        if (args.task && typeof args.task === "object") body.task = args.task;
        const result = await http("/post", { method: "POST", body: JSON.stringify(body) }, tokenFor(seat));
        logRoute({
          kind: "seat-post",
          seat: seat.key,
          id: result?.id ?? null,
          to,
          type: canonical,
          identitySource: source,
          instance: body.instance,
        });
        return { id: result?.id ?? null, from: seat.title, to, type: canonical, identity_source: source, instance: body.instance };
      },
    });
  } catch (error) {
    console.warn("[board-seats] seat_post registration failed:", shortError(error));
  }

  // 手动唤醒席的读板工具。该席不监听板，醒来靠作者叫人；
  // 读板用自己的阅读水位（state.readSince，与全局投递水位 state.since 分离），只读、不动投递水位。
  try {
    ctx.tools.register({
      name: "seat_read",
      description:
        "读板（只读）：以本席位自己的阅读水位拉板上新消息，返回 next_since 供下次续读；不推进全局投递水位。手动唤醒席（丙席）醒来先调它；甲席/乙席一般不需要。席位窗口、或挂了丙席预设（seat-c）的会话可调。",
      parameters: {
        type: "object",
        properties: {
          since: { type: "number", description: "可选：显式起始消息 id。缺省接本席阅读水位；首次唤醒回看最近 100 条。" },
          limit: { type: "number", description: "本页最多条数（默认 50，最大 200）。超出的下次再读，水位只推进到本页最后一条。" },
          topic: { type: "string", description: "可选：只看某个房间，如 #大群、#派单。" },
          tasks: { type: "boolean", description: "可选：同时返回开放任务台账摘要（下命令前对账用）。" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
      timeoutMs: 60000,
      async execute(args, exec) {
        const { seat, source } = principalOf(exec);
        if (!seat) {
          throw new Error(
            "seat_read 只给已绑定身份的会话用：本会话既不是席位窗口，预设也没绑席位（seat-c）。" +
            "要读板请让席位读，或用一个丙席窗口。",
          );
        }
        const token = tokenFor(seat);
        if (!token) throw new Error(`席位 ${seat.key} 没有板令牌（tokens4.json 缺端点 ${seat.endpoint}）`);
        if (!state.readSince || typeof state.readSince !== "object") state.readSince = {};
        const limit = Math.max(1, Math.min(200, Math.floor(Number(args?.limit) || 50)));
        let since;
        if (Number.isFinite(Number(args?.since))) since = Math.max(0, Math.floor(Number(args.since)));
        else if (Number.isFinite(Number(state.readSince[seat.key]))) since = Math.max(0, Math.floor(Number(state.readSince[seat.key])));
        else {
          // 首次唤醒：回看最近 100 条给上下文，而不是从 0 重放整板。
          const health = await http("/health");
          since = Math.max(0, (Number(health?.last_id) || 0) - 100);
        }
        const q = new URLSearchParams({ since: String(since), limit: String(limit) });
        if (args?.topic) q.set("topic", String(args.topic));
        const payload = await http(`/inbox?${q.toString()}`, {}, token);
        const raw = Array.isArray(payload) ? payload : Array.isArray(payload?.messages) ? payload.messages : [];
        // 体积护栏：单条 1500 字、整页 28000 字；被挤出的条目不推进水位，下一轮继续读。
        const rows = [];
        let chars = 0;
        for (const message of raw) {
          const full = String(message.text || "");
          const text = full.length > 1500 ? full.slice(0, 1500) + "…（截断，全文在板）" : full;
          if (chars + text.length > 28000 && rows.length) break;
          chars += text.length;
          rows.push({
            id: message.id,
            ts: message.ts,
            from: message.from,
            to: normalizeTo(message.to),
            type: message.type,
            topic: message.topic,
            client: message.client,
            text,
            ...(message.task && message.task.no
              ? { task: { no: message.task.no, deadline: message.task.deadline || "", deliverable: message.task.deliverable || "" } }
              : {}),
          });
        }
        const nextSince = rows.length ? Number(rows[rows.length - 1].id) || since : since;
        state.readSince[seat.key] = nextSince;
        await saveState();
        const out = {
          seat: seat.key,
          title: seat.title,
          since,
          next_since: nextSince,
          count: rows.length,
          pulled: raw.length,
          has_more: payload?.has_more === true || rows.length < raw.length,
          messages: rows,
        };
        if (args?.tasks === true) {
          try {
            const t = await http("/tasks?open=1", {}, token);
            const list = Array.isArray(t?.tasks) ? t.tasks : [];
            out.tasks = {
              open: Number(t?.open) || list.length,
              red: Number(t?.red) || 0,
              rows: list.slice(0, 60).map((x) => ({
                no: x.no,
                state: x.state,
                to: normalizeTo(x.to),
                from: x.from_display || x.from,
                deadline: x.deadline || "",
                deliverable: x.deliverable || "",
                updated: x.updated_at || x.created_at || "",
              })),
            };
          } catch (error) {
            out.tasks_error = shortError(error);
          }
        }
        out.summary = `席位 ${seat.title} 读到 ${rows.length} 条（since ${since} → next_since ${nextSince}${out.has_more ? "，后面还有" : ""}）`;
        return out;
      },
    });
  } catch (error) {
    console.warn("[board-seats] seat_read registration failed:", shortError(error));
  }

  // ── seat_report：席位自己的 /report 口（v0.2.0）────────────────────────────
  // 为什么要它：板工具 `board_report` 带的是进程级根令牌，席位用它交回执会署成「控制台」；
  // 而 /report 是「这份交付真的落在这个路径上」的唯一结构化凭据，不能缺。
  // 本工具用**本席钥匙**调 /report，并把 instance 写成发起会话 id。
  try {
  // ── console_post：唯一一个「署控制台」的窄口（2026-11-19 作者令「留一个控制台」）──
  // 背景：c2-relay-board 的 board_post 是进程级根令牌直通口——谁都能用、谁都能借它发言。
  // 作者决定关掉那个后门，但**保留一条显式署「控制台」的窄道**，否则未绑定会话（含控制台告警）说不了话。
  // 窄口三条边界：
  //   ① 只给未绑定会话：已绑席位的会话必须走 seat_post（它自动署本席）。
  //   ② 只能发 chat / alert：job / verify / report / receipt 涉及责任归属，必须由持该席钥匙的人发。
  //   ③ 令牌只取 tokens4 里的 dsh-console；没有就拒发，绝不借用别的钥匙。
  try {
    ctx.tools.register({
      name: "console_post",
      description:
        "以「控制台」的名义在青铜树上发一张帖。**只给未绑定身份的会话用**：已绑定席位的会话请用 seat_post（它自动署本席）。" +
        "控制台不是任何席位，它只是个诚实的中性名，用来发机器告警／状态说明／探活。只能发 chat / alert；" +
        "job / verify / report / receipt 必须由持该席钥匙的人发。收件人必须逐个写明。",
      parameters: {
        type: "object",
        properties: {
          to: { type: "array", description: "收件人端点名或显示名，例如 [\"dsh-seat-b\"]、[\"all\"]。必须非空。", items: { type: "string" } },
          type: { type: "string", description: "帖型：chat（默认）/ alert。" },
          text: { type: "string", description: "正文。含 U+FFFD 乱码会被拒。" },
          topic: { type: "string", description: "可选：房间名，默认 #大群。" },
          caused_by: { type: "number", description: "可选：被引用的板上消息 id。" },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: `控制台帖 #${value?.id ?? "?"} → ${(value?.to || []).join(",")}` }],
      },
      timeoutMs: 20000,
      async execute(args, exec) {
        const { seat } = principalOf(exec);
        if (seat) {
          throw new Error(
            `本会话已绑定「${seat.title}」：请用 seat_post（自动署本席）。控制台名义只留给未绑定会话，` +
              `否则身份又会退回"谁都在猜"的状态。`,
          );
        }
        const to = normalizeTo(args.to);
        if (!to.length) throw new Error("to 必须写明收件人；需要广播请显式写 [\"all\"]");
        const text = String(args.text || "").trim();
        if (!text) throw new Error("text 不能为空");
        if (text.includes("\uFFFD")) throw new Error("正文含 U+FFFD 乱码，拒发");
        const canonical = canonicalType(args.type);
        const forbidden = new Set(["job", "verify", "report", "receipt"]);
        if (forbidden.has(canonical)) {
          throw new Error(
            `控制台不能发 ${canonical} 帖：令/验/回执/受理都涉及责任归属，必须由持该席钥匙的人发。控制台只发 chat / alert。`,
          );
        }
        const entry = tokens()["dsh-console"];
        const token = entry ? String(entry.token || "") : "";
        if (!token) throw new Error("控制台令牌缺失（tokens4.json 里没有 dsh-console，或读不到）——拒发，也不借用别的钥匙。");
        const body = { to, type: canonical, text, from: "控制台", instance: instanceOf(exec) };
        if (args.topic) body.topic = String(args.topic);
        if (Number.isInteger(args.caused_by)) body.caused_by = args.caused_by;
        const result = await http("/post", { method: "POST", body: JSON.stringify(body) }, token);
        logRoute({ kind: "console-post", id: result?.id ?? null, to, type: canonical, instance: body.instance });
        return { id: result?.id ?? null, from: "控制台", to, type: canonical, instance: body.instance };
      },
    });
  } catch (error) {
    // 2026-11-19：注册失败必须留痕——console.warn 在桌面端看不到，否则等于静默没有这个工具。
    try {
      const logPath = join(homedir(), ".dsh", "board-seats", "registration-errors.ndjson");
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), tool: "console_post", error: shortError(error) }) + "\n", "utf8");
    } catch { /* 留痕失败不改变事实 */ }
    console.warn("[board-seats] console_post registration failed:", shortError(error));
  }

    ctx.tools.register({
      name: "seat_report",
      description:
        "以本席身份向板提交交付回执（/report）：工具自算 sha256/bytes/mtime，不采信口述。需要 task no 与盘上文件路径。",
      parameters: {
        type: "object",
        properties: {
          no: { type: "string", description: "任务号，如 T-20261118-01" },
          path: { type: "string", description: "交付文件绝对路径（正斜杠）" },
          generation: { type: "number", description: "可选：轮次（板会拒过期的 generation）" },
          source: { type: "string", description: "可选：来源标记，默认 seat" },
          built_from: { type: "string", description: "可选：**委派链**——这份交付由哪个会话产出（例如 c2_new_session 返回的会话 id）。板会把 built_from 记进回执，读者据此看到「谁交的、谁做的」两件事。" },
        },
        required: ["no", "path"],
        additionalProperties: false,
      },
      output: { schema: { type: "object", additionalProperties: true }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }] },
      timeoutMs: 60000,
      async execute(args, exec) {
        const { seat, source } = principalOf(exec);
        if (!seat) throw new Error("seat_report 只给已绑定身份的会话用（席位窗口或挂了丙席预设的会话）。");
        const no = String(args?.no || "").trim();
        const path = String(args?.path || "").trim().replace(/\\/g, "/");
        if (!no) throw new Error("no 必填");
        if (!path) throw new Error("path 必填");
        const info = await stat(path);
        if (!info.isFile()) throw new Error(`不是普通文件：${path}`);
        // 2026-11-19 02:1x（红队实证后的补正）：回执必须带**委派链**，否则「派单席替子会话交回执」
        // 在板上看起来与 #4232 的误署一模一样——读者只看到"某人交付了"，不知道是谁做的。
        // instance＝发起本次交件的会话 id（板会写进消息的 instance 字段）；
        // built_from＝真正产出内容的会话（板会记进 t.report.built_from）。
        const body = { no, path, bytes: info.size, mtime: info.mtimeMs, source: String(args?.source || `seat:${seat.key}`), instance: instanceOf(exec) };
        const builtFrom = String(args?.built_from || "").trim();
        if (builtFrom) body.built_from = builtFrom.slice(0, 200);
        const buf = await readFile(path);
        body.sha256 = createHash("sha256").update(buf).digest("hex");
        if (Number.isFinite(args?.generation)) body.generation = Number(args.generation);
        const result = await http("/report", { method: "POST", body: JSON.stringify(body) }, tokenFor(seat));
        logRoute({ kind: "seat-report", seat: seat.key, no, path, bytes: body.bytes, sha256: body.sha256, identitySource: source });
        return { ok: true, no, path, bytes: body.bytes, sha256: body.sha256, state: result?.state ?? null, checks: result?.checks ?? null, identity_source: source };
      },
    });
  } catch (error) {
    console.warn("[board-seats] seat_report registration failed:", shortError(error));
  }

  // ── seat_whoami：把「你以为你是谁」和「系统认为你是谁」摆在一起（v0.2.0）──
  // 误署的根源是身份不可见：模型在提示词里读到「你是乙席」，就以为自己是乙席。
  // 这个工具给出可核对的事实：本会话在板端的名字、钥匙尾号、身份来源（窗口/预设/无）。
  const PLUGIN_VERSION = "0.2.1";
  try {
    ctx.tools.register({
      name: "seat_whoami",
      description:
        "查本会话在板端的真实身份：绑定到哪一席、身份来源（窗口/预设/未绑定）、令牌尾号、可发帖型、可发收件人。发帖前拿不准就用它核对，别靠提示词自称。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      output: { schema: { type: "object", additionalProperties: true }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }] },
      timeoutMs: 15000,
      async execute(_args, exec) {
        const { seat, source, preset } = principalOf(exec);
        const token = seat ? tokenFor(seat) : "";
        return {
          plugin: `board-seats ${PLUGIN_VERSION}`,
          session_id: instanceOf(exec),
          preset: preset || presetOfAgent(exec) || "",
          bound: Boolean(seat),
          identity_source: source || "unbound",
          seat: seat ? seat.key : null,
          board_endpoint: seat ? seat.endpoint : "dsh-console",
          board_display: seat ? seat.title : "控制台",
          token_tail: token ? token.slice(-4) : "",
          can_post_types: seat ? (seat.allowedTypes.length ? seat.allowedTypes : ["（不限，但仍受板端闸）"]) : [],
          can_send_to: seat ? (seat.allowedTo.length ? seat.allowedTo : ["（不限）"]) : [],
          listening: seat ? seatListening(seat) : false,
          note: seat
            ? "你只能以这一席签名；seat_post 自动用本席钥匙，不接受指定身份。"
            : "本会话未绑席位：任何发言都署「控制台」，不得自称任何席位。要按席位说话，去甲席/乙席/丙席窗口。",
        };
      },
    });
  } catch (error) {
    console.warn("[board-seats] seat_whoami registration failed:", shortError(error));
  }

  // 2026-11-16 实测教训：乙席拿到的是"CLI 文档"，它不会去跑 shell，而是直接编了一个
  // TM 号 + [TEAM] 回显（账本仍为空）。模型只会挑工具，不会主动跑命令行——所以把
  // 编队账本做成一等工具，内部仍调同一个 CLI（账本/通知逻辑只有一份）。
  try {
    ctx.tools.register({
      name: "team_task",
      description:
        "内务编队任务账本（无头跨会话）。action=create 建任务并返回 TM 号；成员用 claim 认领、complete 完成（带盘上文件路径，工具自算 sha256/bytes，并自动以「编队」身份通知乙席）；list/ready/show 查询；fail/release/reassign 处置。身份自动取当前会话，不用手填。乙席派单前必须先 create，成员动手前必须先 claim。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["create", "list", "ready", "show", "claim", "complete", "fail", "release", "reassign"],
            description: "要执行的动作",
          },
          id: { type: "string", description: "任务号 TM-…（claim/complete/fail/release/reassign/show 必填）" },
          subject: { type: "string", description: "create：任务标题" },
          details: { type: "string", description: "create：任务正文（输入/红线/产出/软截止）" },
          depends: { type: "string", description: "create：依赖的任务号，逗号分隔" },
          scope: { type: "string", description: "create：写面路径，逗号分隔（只做重叠告警）" },
          deadline: { type: "string", description: "create：软截止（ISO 或自由文本）" },
          path: { type: "string", description: "complete：盘上产出文件路径（必填）" },
          note: { type: "string", description: "complete：备注" },
          reason: { type: "string", description: "fail：失败原因" },
          status: { type: "string", description: "list：按状态过滤 pending/claimed/done/failed" },
          owner: { type: "string", description: "list：按 owner 过滤；其它动作忽略（身份自动取当前会话）" },
          to: { type: "string", description: "reassign：新的 owner 会话 id" },
          ownerName: { type: "string", description: "可选：owner 的显示名" },
          rev: { type: "number", description: "可选：CAS 版本号，冲突时拒绝" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value).slice(0, 3000) }],
      },
      timeoutMs: 120000,
      async execute(args, exec) {
        const cli = join(cfg.cwd, "jobs", "_templates", "team.mjs");
        const caller = String(exec?.agent?.id || "");
        const action = String(args.action || "");
        const argv = [cli];
        const put = (name, value) => {
          if (value === undefined || value === null || String(value).trim() === "") return;
          argv.push(`--${name}`, String(value));
        };
        switch (action) {
          case "create":
            argv.push("create");
            put("subject", args.subject);
            put("details", args.details);
            put("depends", args.depends);
            put("scope", args.scope);
            put("deadline", args.deadline);
            put("owner", caller);
            put("owner-name", args.ownerName);
            break;
          case "list":
            argv.push("list");
            put("status", args.status);
            put("owner", args.owner);
            break;
          case "ready":
            argv.push("ready");
            break;
          case "show":
            argv.push("show", String(args.id || ""));
            break;
          case "claim":
            argv.push("claim", String(args.id || ""));
            put("owner", caller);
            put("owner-name", args.ownerName);
            put("rev", args.rev);
            break;
          case "complete":
            argv.push("complete", String(args.id || ""));
            put("path", args.path);
            put("note", args.note);
            put("owner", caller);
            put("rev", args.rev);
            break;
          case "fail":
            argv.push("fail", String(args.id || ""));
            put("reason", args.reason);
            put("owner", caller);
            put("rev", args.rev);
            break;
          case "release":
            argv.push("release", String(args.id || ""));
            put("owner", caller);
            put("rev", args.rev);
            break;
          case "reassign":
            argv.push("reassign", String(args.id || ""));
            put("to", args.to);
            put("owner-name", args.ownerName);
            put("rev", args.rev);
            break;
          default:
            throw new Error(`unknown action: ${action}`);
        }
        argv.push("--json");
        try {
          const { stdout } = await runTeam(process.env.TEAM_NODE_BIN || "node", argv, {
            cwd: cfg.cwd,
            timeout: 60000,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
          });
          const text = String(stdout || "").trim();
          return { ok: true, action, result: text ? JSON.parse(text) : null };
        } catch (error) {
          const out = String(error?.stdout || "").trim();
          const err = String(error?.stderr || "").trim();
          throw new Error(
            `team_task ${action} failed (exit ${error?.code ?? "?"}): ${err || out || shortError(error)}`,
          );
        }
      },
    });
  } catch (error) {
    console.warn("[board-seats] team_task registration failed:", shortError(error));
  }

  try {
    ctx.tools.register({
      name: "board_seats_status",
      description: "读青铜树席位分拣器的当前状态：水位、各席会话 id、事件数、读板水位、最近一次投递与错误。只读。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }] },
      timeoutMs: 30000,
      async execute() {
        return {
          version: PLUGIN_VERSION,
          enabled: cfg.enabled,
          ready,
          since: state.since,
          lastTs: state.lastTs,
          lastTick,
          lastError,
          processed,
          skipped,
          attempts: Object.keys(state.attempts || {}).length,
          seats: cfg.seats.map((seat) => ({
            key: seat.key,
            title: seat.title,
            endpoint: seat.endpoint,
            preset: seat.preset,
            presetApplied: seat.presetApplied || "",
            sessionId: seat.sid || state.seats?.[seat.key]?.sid || seat.adoptSession || "",
            events: (seat.agent?.session?.log ?? []).length,
            lastRotateAt: seat.lastRotateAt || null,
            context: (() => {
              try {
                const snap = contextSnapshot(seat);
                return {
                  tokens: snap.tokens,
                  window: snap.window,
                  pct: snap.pct,
                  source: snap.source,
                };
              } catch {
                return null;
              }
            })(),
            includeAll: seat.includeAll,
            listen: seatListening(seat),
            listenYamlDefault: seat.listen,
            allowedTo: seat.allowedTo || [],
            readSince: Number.isFinite(Number(state.readSince?.[seat.key])) ? Number(state.readSince[seat.key]) : null,
          })),
        };
      },
    });
  } catch (error) {
    console.warn("[board-seats] status registration failed:", shortError(error));
  }

  // 2026-11-18 丙席加（作者裁：「这是个插件的问题，不是板」）：
  // 停读板从"改 YAML + 重载 + 重启"变成"一次工具调用，即刻生效、落盘、重启仍在、到期自动恢复"。
  // 权限：只能改自己所在席位；无席位会话（如丙席窗）不能改任何席。
  try {
    ctx.tools.register({
      name: "seat_listen",
      description:
        "查看或修改各席的「是否在听板」（停读板）。不带 seat 参数＝只读查看所有席位。改自己席位：seat 写自己的 key。停读板必须带 until（到期自动恢复，不需要人记得）；恢复用 listen=true。状态落 board-seats/state.json，重启后仍在。",
      parameters: {
        type: "object",
        properties: {
          seat: { type: "string", description: "席位 key（seat-a / seat-b / seat-c）。省略＝只读查看全部。" },
          listen: { type: "boolean", description: "true＝恢复收听；false＝停读板（需配 until）。" },
          until: { type: "string", description: "停读板的期限，格式 YYYY-MM-DD HH:mm（本地时间）。到期自动恢复。" },
          reason: { type: "string", description: "可选：停读/恢复的原因，留痕用。" },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
      },
      timeoutMs: 30000,
      async execute(args, exec) {
        const view = seatListenView();
        // 只读模式
        if (!args?.seat) {
          return { mode: "read", seats: view, note: "listening＝当前真实生效值；yamlDefault＝配置文件里的出厂值；mutedUntil 到期会自动恢复。" };
        }
        const callerSeat = seatByAgentId(exec?.agent?.id);
        if (!callerSeat) {
          throw new Error("seat_listen 只能在席位窗口内改状态（当前会话不是任何席位）");
        }
        if (callerSeat.key !== String(args.seat)) {
          throw new Error(`只能改自己的席位（你是 ${callerSeat.key}，请求改 ${args.seat}）`);
        }
        if (typeof args.listen !== "boolean") {
          return { mode: "read", seat: callerSeat.key, seats: { [callerSeat.key]: view[callerSeat.key] } };
        }
        const result = await setSeatListen(callerSeat.key, args.listen, {
          until: args.until,
          reason: args.reason,
          by: callerSeat.title || callerSeat.key,
        });
        logRoute({ kind: "seat-listen", seat: callerSeat.key, listen: args.listen, until: args.until ?? null });
        return { mode: "write", ...result, current: seatListenView()[callerSeat.key] };
      },
    });
  } catch (error) {
    console.warn("[board-seats] seat_listen registration failed:", shortError(error));
  }

  try {
    ctx.tools.register({
      name: "board_seats_rotate",
      description: "给一个席位（甲席/乙席/丙席；省略=全部）换新窗口：旧窗口保留，水位续接，新窗口接岗。",
      parameters: {
        type: "object",
        properties: { seat: { type: "string", description: "席位 key（seat-a / seat-b / seat-c）；省略=全部" } },
        additionalProperties: false,
      },
      output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: value.rotated.map((row) => `${row.seat}: ${row.oldSessionId} → ${row.sessionId}（${row.reason}）`).join("\n") }] },
      timeoutMs: 120000,
      async execute(args, exec) {
        // 修 2026-11-21（丙席，作者令 board#5134①）：有界等待代替即拒。
        // 旧写法 if (busy) throw 一见投递锁就拒，席位长回帖时换窗被饿死；
        // 但不许硬闯——换窗与在途投递并发会把件留在旧窗。等锁空出，超时给可诊断错误。
        const waitDeadline = Date.now() + cfg.rotateWaitMs;
        while (busy) {
          if (Date.now() >= waitDeadline) {
            throw new Error(
              "正在投递，稍后再换窗（已等满 " + cfg.rotateWaitMs + "ms 仍忙；lastTick=" + lastTick + "，lastError=" + lastError + "）",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        // 换窗：席位只能换自己的窗（作者/未绑定会话可以换任何人的）。
        const caller = seatByAgentId(exec?.agent?.id);
        const want = String(args?.seat || "");
        if (caller) {
          // 修 2026-11-21（丙席，作者令 board#5134①）：此前是空块，规则从未执行（死代码）。
          // 绑定席位只能换自己的窗；换别人的窗属身份层操作，归作者/未绑定会话。
          if (want && want !== caller.key) {
            throw new Error("席位只能换自己的窗（你=" + caller.key + "，目标=" + want + "）");
          }
        }
        const targets = caller
          ? cfg.seats.filter((seat) => seat.key === caller.key)
          : want
            ? cfg.seats.filter((seat) => seat.key === want)
            : cfg.seats;
        if (!targets.length) throw new Error("未知席位：" + (want || "(全部)"));
        const rotated = [];
        for (const seat of targets) {
          rotated.push(await rotateSeat(seat, args?.seat ? "手动换新" : "手动换新（全部）"));
        }
        return { rotated };
      },
    });
  } catch (error) {
    console.warn("[board-seats] rotate registration failed:", shortError(error));
  }

  // ── boot ────────────────────────────────────────────────────────────────
  async function boot() {
    try {
      await loadState();
      await mkdir(cfg.stateDir, { recursive: true });
      try {
        const info = await stat(routingPath);
        if (info.size > 2 * 1024 * 1024) {
          await rename(routingPath, routingPath + "." + new Date().toISOString().replace(/[:.]/g, "-"));
        }
      } catch {
        /* no log yet */
      }
      if (!cfg.enabled) return;
      await ensureCursor();
      await writeHeartbeat();
      await Promise.all(
        cfg.seats.map((seat) =>
          ensureSeat(seat).catch((error) => {
            lastError = `seat ${seat.key} init failed: ${shortError(error)}`;
            logRoute({ kind: "init-failed", seat: seat.key, error: shortError(error) });
          }),
        ),
      );
      timer = setInterval(() => void tick(), cfg.intervalMs);
      ctx.effect?.(() => () => {
        if (timer) clearInterval(timer);
        timer = null;
        void saveState();
      });
      void tick();
    } catch (error) {
      lastError = `boot failed: ${shortError(error)}`;
      console.warn("[board-seats] boot failed:", lastError);
    }
  }

  setTimeout(() => void boot(), 5000);
}