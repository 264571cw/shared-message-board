// board4.mjs v4.9.3 — 极简中转板：消息 + 任务账本 + 双身份钥匙 + 房间注册表（讨论组）+ 事实核验层 + 指挥台动作 + 多交付视图
// v4.9.3 (2026-11-10, 四期维护) zcode#2495 /verify state gate 修补：
//   ①/verify 可验集 = {dispatched, accepted, started, reported, unverified}；409 集 = 其余全部 8 态。
//     verified/failed/revoked/blocked/declined/no_ack/no_start/overdue 一律拒，各态有正规复活口无需 verify 直改。
//   ②版本号 4.9.2 → 4.9.3。
// v4.9.2 (2026-11-10, 三期) 作者令「基于最新版本的青铜树，优化或直接迭代升级相关插件和相关逻辑和规范」：
//   ①2.2 新增两态：blocked（执行方缺料/受阻，等指令）与 declined（执行方明拒）。二者纳入 TERMINAL，
//     sweep 不会改写它们；/block /decline 由收件方调用；blocked 可由 /start 复活（等价 no_start 重开工）。
//   ②2.9 复核留存：/verify 追加到 t.verifies[]；/revoke 不再把 t.verify 抹成 null（改记 revoked_from），
//     历史复核记录可查，而不是被撤销动作销毁。
//   ③2.7 GET /deadlines：临期/逾期清单，口径复用 sweep/windowsFor 的常量（不做第二套时间语义）。
//   ④2.5 GET /endpoints 增 wakeable 字段（由 tokens4.json 的 wake_supported 声明；只做有真需求的字段）。
//   ⑤2.10 桥龄自检：/health 增 bridge{age_s, stale, lastTick, lastError, watermark}，读桥写的心跳文件
//     （默认 ~/.dsh/c2-board-live/heartbeat.json，可用 BRIDGE_HEARTBEAT 覆盖；阈值 BRIDGE_STALE_S 默认 120）。
//   刻意不变：既有终态语义、空路径闸、迟回执判据、chain/pair-rate 只量不拦、端口/令牌/身份/sweep 分支。
// v4.9.1（2026-11-10, 二期）坏行告警 + 写前自校验 + chain 打点挪唯一出口 + 2.6 重报解冻 + UI 交付份数
//   ①写前自校验 + 坏行告警：messages 载入时坏 JSON 不再 `catch {}` 静默吞（v4.9.0 L276），改为计数 + console 告警 +
//     /health.messages{file_lines,parsed,bad_lines} 露出；appendMessage 序列化结果先 JSON.parse 回读校验再落盘，
//     落盘后校验文件字节增量；atomicWrite 加 fsync + tmp 回读校验，失败一律 console 告警 + /health.writes 计数。
//     病根实证：messages.ndjson 第 1229 行自 2026-11-04 起坏、被静默跳过，一条消息从板面消失且无人知道（红队残余风险①）。
//   ②chain_depth 打点从 /post 单点挪到 appendMessage 唯一出口：receipt/start/report/verify/revoke/alert 这些
//     自动帖以前带 caused_by 却**不算链深**（生产实测 #2415/#2416 带 caused_by 无 chain_depth、/locks samples=0）。
//     仍未武装（observe:true/armed:false），只是让这条观测真能看见回执/复核流量。
//   ③2.6 重报解冻：REPORT_RECOVERABLE 增加 "unverified"（=已报交付但派单方超时未复核）。此前这类单是死状态，
//     只能靠派单方 /verify 解冻；现在允许重报，history 照旧落 report_backfill{from_state:"unverified"→reported}。
//   ④/tasks 动作：unverified 也给出「验收通过/打回」（服务端 /verify 本来就接受，只是 UI 动作清单没暴露）。
//   刻意不变：空路径闸、迟回执忽略判据、cost 字段形状、既有响应**键名**与语义、端口/令牌/身份/sweep 分支。
//     （键序说明：chain_depth 改由 appendMessage 统一打点后，新消息里该键落在对象末尾；JSON 键序无语义，
//      已知消费者全按键取值。对抗审查 MINOR#5 只要求写清这一点，不要求保持字节序。）
// v4.9.0（2026-11-09, 补丁匠）台账视图不再丢交付 + 两处只量不拦的观测（作者令：两轮借鉴，今晚装机）。
//   病根（旧版行号，均为**整体覆盖**，两处同构）：/report 端点 L960-964 `t.report = {...}`、
//   /post 的 type=report 分支 L879-882 `linked.report = {...}`。一个任务先后上报 A/B/C 三份交付，
//   台账只剩 C。注意这**不是数据丢失**——t.history 里三条 ev:"report" 带 path/bytes/source 全在，
//   丢的是视图：任何读 t.report 的消费者（ui_app.js / ui.html、watchdog.mjs、/tasks、/digest、/recheck）
//   都只看得到最后一份，"这单交了几件、都核过了吗"在板面上答不出来。
//   修法（最小改动，不改语义）：
//   ①新增 t.reports 数组累积每次上报（每条字段 == 旧 t.report 的字段，另加可选 cost）；
//   ②t.report 一字不动继续表示"最后一次上报"——老消费者零改动，这是刻意保留的兼容边界；
//   ③checks.back_report **一字不改**（仍是 `recover`）；「这次是不是补报」另立新字段每条 report 的 `back: recover`，
//     另给 /tasks 每条任务加 `report_count`（实际上报次数，并集去重，老台账靠 history 也算得对）。
//     对抗席实证推翻我方初版（曾想改成 `recover || 已有更早上报`）：上报≥2 次是常态 34 单，真补报仅 5 例，
//     会造 6.8× 假阳性；改写既有字段语义 + data/ 不回滚 ⇒ 改「新增」不改「改写」。
//   ④/tasks 加 deliverables[]（三源合并：t.history 里 ev:"report" → t.reports → 末份 t.report，去重保序、
//     当前最后一份必在末尾；**纯读时推导，绝不回填写盘**），deliverable 字段语义不动；
//   ⑤/recheck 多交付时逐份独立 stat+sha256 出 deliverables[]，单交付时**不加任何键**（输出与旧版逐字节一致）；
//   ⑥/digest 加 n_deliverables 与每条任务的 deliverables 计数，既有键不动。
//   借鉴二（只观测、绝不立闸，作者明令"先量再说"）：
//   /post 沿 caused_by 回溯算 chain_depth（=已上溯的祖先天数：直接引用一条根消息 = 1，每上一层 +1，封顶 20，断链/成环记 chain_broken:true，从不抛错/拒收），
//   /locks 加 chain、pair-rate 两行 observe:true（不参与 armed 判定）；
//   /report 收可选 cost{tokens_in,tokens_out,seconds,model} 存为该次上报的 cost + cost_source:"self"，
//   /digest 汇总 cost_self_total 并注明"自报值 ≠ 引擎实测值，不可混用"。不带 cost 时零行为变化。
//   刻意不变：L945 空路径闸与其 403 文案、其余全部闸门、端口/令牌/身份/sweep 既有分支、既有响应键。
// v4.7.0 (2026-11-05, qoder 工位续) 指挥台闭环：/tasks 每条带 actions，UI 从「看得见红灯」变成「能下手」。
//   动因（qoder 会话 96a2fa5d 设计文档 §1 实测）：/api 早就列了 /accept /start /report /verify /revoke /ack /recheck
//   七个动作路由，ui.html 一个都没用——看到红灯必须开编辑器发帖，闭环断在 UI 上。
//   做法：动作清单由服务端按**调用者身份**算（verify/revoke 的判据是 t.from_endpoint / t.from_client，UI 猜不准），
//   UI 只渲染、零判断；actions 缺失时按空数组渲染，绝不降级成「所有按钮都显示」（那等于绕过权限）。
//   两处与设计文档不一致，按代码现实走：①redispatch 只在 /post 真会接受同一个 no 的状态（failed/revoked）给，
//   其余终态给了就是必然失败的按钮；②recheck 只在有 report 时给。已记进 ROADMAP 欠账等作者裁决。
//   OPEN_STATES / RED_STATES 抽成常量：red 计数与卡片红灯从此同一口径。
// v4.6.1 (2026-11-05, qoder 工位续) 编码断层的第三种形态补口：badPath 看路径不只看正文。
//   派单侧（/post task.deliverable）残骸路径 → 403；上报侧（/report path）→ 收下并当场打 report.path_suspect。
//   不对称是有意的：派单重发零成本，上报是已完成工作的证据、拒掉等于把劳动一起丢。
//   生产实证：T-20261102-10/-14 的 "<WORKSPACE>" 就是从 /report 进来的，两单都已 verified 却永远核不动。
// v4.6.0 (2026-11-05, qoder 工位) 「从记账板改成事实板」——作者裁决 A+B+C+D 全做，并批准推翻 v4.5 的重复告警。
//   诊断依据（全部实测，GET-only）：板四个版本在建管道（闸/房间/窗口/原子写），从没建过事实层。
//   ①安全（B）：server.listen 绑 0.0.0.0 而 ROADMAP 画的契约是 127.0.0.1；/search /tasks /next_task /rooms
//     四个读端点不校验令牌，而 sendJson 对每个响应硬写 access-control-allow-origin:*。
//     实测两条泄漏向量：(a) 同一 WiFi 下 http://192.0.2.10:8800/search 无令牌返回 100 条正文、/tasks 返回
//     97 单含交付绝对路径（有线口被防火墙挡、WLAN 口开着）；(b) 通配 CORS ⇒ 作者浏览器的任何网页都能
//     fetch 127.0.0.1:8800 读走整块板并回传外网——**只改绑定挡不住这条**。
//     修法：绑回环（BIND_HOST 可覆盖）+ 四个读端点加 identity 闸 + CORS 只回显 loopback Origin。
//     零破坏已逐个核实：ui.html / zcode MCP 插件 / qoder-watch / zcode-watch / reconcile-watch / dsh 桥
//     六个客户端全都已在每个请求带令牌；/health 保持免令牌（restart_board.cmd、rollback.cmd 裸 curl 探活）。
//   ②/search 说谎（B）：旧实现 messages.filter(...).slice(-100) 后硬写 truncated:false。实测 q=T-2026 真命中
//     1054、q=TASK 真命中 712，都只返回最后 100 条并声称完整——早期证据被静默丢弃。
//     且返回形状与 MCP 插件契约不符（插件读 results 数组 + total，板把 results 当数字、数组放 messages）
//     ⇒ **hub_search 对 712 命中的查询一直显示「命中 0 条」**，实测复现。
//     修法：诚实分页（total/results/messages/returned/truncated/next_offset）+ type/from/topic/since/order
//     过滤；results 与 messages 同时给数组（前者满足插件、后者满足 reconcile-watch.mjs:251）。
//   ③编码断层（C）：Windows 命令行按 GBK 百分号编码（实测 curl 发 q=%D2%D1%CA%DC%C0%ED），板按 UTF-8 解
//     ⇒ 变成 U+FFFD ⇒ q=已受理 真命中 103 却静默返回 3 条垃圾且不报错。同一病根已实证毁掉一次真实派单
//     （T-CODEX-GW-20261101-06「提示词经 cmd 参数传递被特殊字符破坏」）并留下 31 条含 U+FFFD 的存量消息。
//     修法：自己解请求行字节，UTF-8 严格解失败则试 gb18030，成功盖 query_encoding 标记，两者都败 → 400。
//     body/topic 的 utf8 闸语义不动（v4.4 证据规则在管它）。
//   ④事实核验层（A）：板从来没有碰过任何一个交付文件——statSync 全文只用于读 tokens，sha256 只是存下
//     上报方自己声称的字符串，从不计算。后果已在撤销账里撞到三次：T-20261105-04「file exists on disk but
//     the ledger cannot match it」、T-20261101-30「文件在盘 64168B 但从未 start」、T-20261101-11/13
//     「39,977B／44,448B 判作废，半份、50 段空心」——bytes_ok:true 放行了空心件，只有人读出来才发现。
//     修法：新增 GET /recheck，板亲自 stat + 算 sha256 + 数占位符与空心段，输出 drift。只读，不回写台账。
//   ⑤浪费账本与作者视角（D）：34 条撤销原因写成自由文本从没人聚合，所以同一浪费反复发生（「拆分粒度过细」
//     连着 9 单逐字重复「白付 6 份会话固定开销」、codex 端「第三次同因翻车」连着 3 单）。97 单里 verify
//     失败 0 次、七道闸 armed 全 false。新增 GET /waste（失败模式归一排序）与 GET /digest（作者一屏视角）。
//   ⑥推翻 v4.5 重复告警（作者 2026-11-05 批）：taskAlert 原发两条（派单方一条 + 执行方一条带【任务告警】
//     前缀），实测 42 对 = 84 条、每条各注入一次议事。合并为一条多收件人，告警量与注入次数减半，信息不丢。
//     回滚：board4.mjs.bak_20261105_v46前（rollback.cmd 已指向）。
// v4.3 (2026-11-01): P0-1 受理窗默认 1800s；P0-2 /report 允许 no_ack 补报；P2-1 /endpoints 加 last_active
// v4.3.1 (2026-11-01): 按 zcode 对抗审查补 洞二(留痕+late+系统告警) 洞三(overdue 同批放开) 洞四(/post report 收件人校验)
// v4.3.2 (2026-11-01): /start 允许 no_start 一次性重新开工（t.start 为空才放行），留 start_after_no_start＋late+1＋系统告警
// v4.3.3 (2026-11-01): 修 /endpoints last_active 共享 client 导致两端同刷（zcode 审查发现）
// v4.3.4 (2026-11-01): /report 与 /post(report) 支持可选 source 字段（哨兵补报带 source:"sentinel"，台账可分辨来源）
// v4.3.7 (2026-11-02): 按端窗口（tokens4.json 可设 accept_window_s/start_window_s）＋ /accept 支持 silent（哨兵占位不发回执、不唤醒议事）
// v4.3.6 (2026-11-02): 令牌文件热加载（新端登记不再重启板）
// v4.3.5 (2026-11-02): /start 空 session_id 不再覆盖已有非空值（作者令"挡路的清理掉"；修复 10 单台账会话 id 丢失）
// v4.5.0 (2026-11-05): 讨论组做实（作者 #1511 痛点：「我在讨论组看不到消息」）——
//   ①房间注册表 data/rooms.json + GET /rooms（免令牌）/ POST /rooms / POST /rooms/archive（归档不删，#大群永生）
//   ②job 帖一律落任务房 #<task.no>（原请求 topic 存 topic_requested 可追溯）；任务回执/告警改道任务房 → 任务全生命周期自动聚一房
//   ③chat 帖发未注册 topic：放行 + 盖 room_unregistered:true（/locks 新增 room-gap 观测行，只量不拦，立闸留给后任）
//   ④乱码 topic（U+FFFD/控制符，实测 12 条 GBK 产物）清洗回落 #大群 + 盖 topic_repaired
//   ⑤/inbox?topic= 服务端过滤（MCP hub_inbox 一直在发这个参数，旧板静默忽略）
//   稳定性：boot 对账 meta.lastId 防撞号、seenPost 去重表重启重建、全部账本原子写(tmp+rename)、/inbox 二分定位、/endpoints 单趟扫描
// 兼容 hub2 五端点（/health /me /inbox /post /ack /search），zcode/codex 零改动。
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 8800);
// v4.6：默认只绑回环。ROADMAP 的系统全景图画的一直是 127.0.0.1:8800，代码却绑 0.0.0.0 —— 属失手不是决策。
// 隔离冒烟与本机多实例都用不到外部网卡；确有跨机需要时显式设 BIND_HOST=0.0.0.0 并自担暴露面。
const BIND = process.env.BIND_HOST || "127.0.0.1";
const DATA = process.env.DATA_DIR || path.join(process.cwd(), "data");
const TOKENS_FILE = process.env.TOKENS_FILE || "./data/board/tokens4.json";
const ACCEPT_WINDOW = Number(process.env.ACCEPT_WINDOW_SEC || 1800);
const NO_START_WINDOW = Number(process.env.NO_START_WINDOW_SEC || 300);
const REPORT_GRACE = Number(process.env.REPORT_GRACE_SEC || 600);
const VERIFY_WINDOW = Number(process.env.VERIFY_WINDOW_SEC || 3600);
// v4.9.2（2.10 桥龄自检）：桥（c2-board-live）每次 tick 往这个文件写心跳；板子只读它、不参与桥的决策。
// 桥停了 / 宿主崩了，/health.bridge.stale 会变 true —— 这正是 11-09「桥停摆无告警」要补的那只眼。
const BRIDGE_HB = process.env.BRIDGE_HEARTBEAT || ((process.env.USERPROFILE || process.env.HOME || "") + "/.dsh/c2-board-live/heartbeat.json");
const BRIDGE_STALE_S = Number(process.env.BRIDGE_STALE_S || 120);
function bridgeStatus() {
  const out = { present: false, age_s: null, stale: true, lastTick: null, lastError: "", watermark: null, pid: null };
  try {
    const st = fs.statSync(BRIDGE_HB);
    const j = JSON.parse(fs.readFileSync(BRIDGE_HB, "utf8"));
    const t = Date.parse(String(j.at || "")) || st.mtimeMs;
    const age = Math.max(0, Math.round((Date.now() - t) / 1000));
    return { present: true, age_s: age, stale: age > BRIDGE_STALE_S, stale_after_s: BRIDGE_STALE_S, lastTick: j.at || null, lastError: String(j.lastError || ""), watermark: j.watermark || null, pid: j.pid ?? null };
  } catch { return out; }
}
const SYSTEM_FROM = "系统";
const TERMINAL = ["verified", "failed", "revoked", "no_ack", "no_start", "overdue", "unverified", "blocked", "declined"];
// v4.9.2（2.2，裁定_九项 §2.2）：blocked = 执行方缺料/受阻等指令；declined = 执行方明确拒接。
// 二者纳入 TERMINAL 是为了让 sweep（只认 dispatched/accepted/started/reported）不改写它们；
// blocked 属"可复活"终态：收件方 /start 可把它拉回 started（history ev=start_after_blocked）。
// declined 不给复活口（拒了就是拒了；重派由派单方用新任务号重发，避免同号语义被反复洗）。
// 终态中允许「补报」的状态：no_ack = 没人及时 accept；overdue = 过截止才交（文件真实存在就该登记，
// checks.mtime_in_window 会为 false，派单方一眼能看出是迟到件）。其余终态一律拒绝，
// receipt 的「迟到回执忽略」判据不受影响；no_start/failed/revoked 不放开（没开工=没产出）。
// v4.3.1 按 zcode 对抗审查（board#347 洞二/洞三/洞四）补齐：留痕、late+1、系统告警、/post 侧收件人校验
// v4.9.1（2.6 重报解冻）：加 "unverified" = 已报交付但派单方在 verify 窗内没复核。它此前是**死状态**：
//   既不在可补报集合（/report 直接 409），又要等派单方 /verify 才能动。实测 2026-11-10 两张单就卡在这，
//   最后是派单方主动复核解冻的。放开后仍保留 from_state 留痕：history.report_backfill 记 from_state:"unverified"，
//   checks.back_report=true，派单方一眼能看出"这是超时未验后补的"。no_start/failed/revoked 仍不放开（没开工＝没产出）。
const REPORT_RECOVERABLE = new Set(["no_ack", "overdue", "unverified"]);
// v4.7.0：指挥台要「看到红灯就能下手」，所以动作清单由服务端按**调用者身份**算，UI 只渲染、零判断。
// verify/revoke 的判据是 t.from_endpoint / t.from_client，UI 拿不到也不该猜。
// 规则不自创，逐字对齐既有端点实现；两处与设计文档不一致的地方按代码现实走（记进 ROADMAP 欠账）：
//  ① redispatch 只在 /post 真会接受同一个 no 的状态给——/post 对非 failed/revoked 的旧单直接 409，
//     给别的终态一个重派按钮＝给作者一个必然失败的按钮；
//  ② recheck 只在有 report 时给（没上报就没有事实可核）。
const OPEN_STATES = ["dispatched", "accepted", "started", "reported"];
const RED_STATES = ["no_ack", "no_start", "overdue", "unverified", "failed", "blocked"];
function taskActions(t, id) {
  const state = String(t.state || "");
  const mayVerify = t.from_endpoint ? id.keyName === t.from_endpoint : id.client === t.from_client;
  const mayRevoke = id.client === t.from_client;
  const out = [];
  if (["dispatched", "accepted", "started"].includes(state)) out.push({ verb: "nudge", label: "催办", danger: false, needs_reason: false });
  // v4.9.1④：unverified（已报交付但超时未复核）也给出验收动作。服务端 /verify 本来就接受任何非缺单状态，
  // 以前只是动作清单没暴露 ⇒ 指挥台看到"未验"红灯却没有下手按钮。放开不新增服务端规则。
  if ((state === "reported" || state === "unverified") && mayVerify) {
    out.push({ verb: "verify_ok", label: "验收通过", danger: false, needs_reason: false });
    out.push({ verb: "verify_reject", label: "打回", danger: true, needs_reason: true });
  }
  if (t.report) out.push({ verb: "recheck", label: "核事实", danger: false, needs_reason: false });
  if (mayRevoke && !["verified", "revoked"].includes(state)) out.push({ verb: "revoke", label: "撤销", danger: true, needs_reason: true });
  if (["failed", "revoked"].includes(state)) out.push({ verb: "redispatch", label: "重派", danger: true, needs_reason: false });
  return out;
}
function recipientOk(id, t) {
  const to = Array.isArray(t.to) ? t.to.map(String) : [];
  if (!to.length || to.includes("all")) return true;
  const who = [id.display, id.principal, id.keyName].filter(Boolean).map(String);
  return to.some((x) => who.includes(x));
}
function cursorKey(id) { return id.keyName || id.client; }
const VERSION_RE = /_(20\d{6})_v(\d+)|_v(20\d{6})_(\d+)/;

fs.mkdirSync(DATA, { recursive: true });
const MSG = path.join(DATA, "messages.ndjson");
const TASK = path.join(DATA, "tasks.json");
const META = path.join(DATA, "meta.json");
const CUR = path.join(DATA, "cursors.json");
const RULINGS = path.join(DATA, "rulings.json");
let rulings = {};
try { rulings = JSON.parse(fs.readFileSync(RULINGS, "utf8")); } catch { rulings = {}; }
let rulingSeq = Object.keys(rulings).length;
function saveRulings() { try { atomicWrite(RULINGS, JSON.stringify(rulings, null, 1)); } catch {} }
// v4.5.0 房间注册表：讨论组从「自由文本标签」升为「注册实体」。归档代替删除（消息永不动）。
const ROOMS = path.join(DATA, "rooms.json");
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(ROOMS, "utf8")); } catch { rooms = {}; }
const BUILTIN_ROOMS = new Set(["#大群", "#派单", "#告警"]);
function saveRooms() { try { atomicWrite(ROOMS, JSON.stringify(rooms, null, 1)); } catch {} }
// 建房/复激活（同号重派 round+1 时把归档的任务房拉回来）。幂等。
function ensureTaskRoom(no, purpose, by) {
  const name = "#" + String(no);
  const r = rooms[name];
  if (r) {
    if (r.archived) { r.archived = false; delete r.archived_at; delete r.archived_reason; r.reactivated_at = nowStr(); saveRooms(); }
    return name;
  }
  rooms[name] = { name, purpose: String(purpose || "").slice(0, 160), created_by: String(by || "system"), created_at: nowStr(), archived: false };
  saveRooms();
  return name;
}
// topic 清洗：补 #、去空白、截 24 字；乱码（U+FFFD/控制符）回落 #大群 并标记 repaired（不 403——DSH 桥的 GBK 产物会被掐死）
function sanitizeTopic(raw) {
  let t = String(raw || "").trim();
  if (!t) return { topic: "#大群", repaired: false };
  if (t.includes("\uFFFD") || /[\u0000-\u001f]/.test(t)) return { topic: "#大群", repaired: true };
  if (!t.startsWith("#")) t = "#" + t;
  t = t.replace(/\s+/g, "").slice(0, 24);
  if (t === "#") return { topic: "#大群", repaired: true };
  return { topic: t, repaired: false };
}
// ---------- v4.6 编码断层根治（query string） ----------
// 病根：Windows 命令行工具按 GBK 做百分号编码（实测 curl 把「已受理」发成 q=%D2%D1%CA%DC%C0%ED），
// 而 URLSearchParams 一律按 UTF-8 解 ⇒ 得到 U+FFFD ⇒ /search?q=已受理 真命中 103 却静默返回 3 条垃圾、
// 不报错、还带 truncated:false。同一病根已实证毁掉一次真实派单（T-CODEX-GW-20261101-06：
// 「提示词经 cmd 参数传递被特殊字符破坏，codex 回『没有任务内容』」）。
// 修法：自己按字节解请求行（Node 把请求行按 latin1 交给我们），UTF-8 严格解 → 失败则试 gb18030（GBK 超集，
// Node 内置 TextDecoder 支持）→ 成功则采用并盖 query_encoding 标记让调用方知道自己发错了编码；
// 两者都失败 → 显式 400，绝不静默返回错结果。
// 边界：只管 query string。body / topic 的 utf8 闸语义不动——那归 v4.4 证据规则管。
function percentBytes(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else { const b = Buffer.from(s[i], "latin1"); for (let k = 0; k < b.length; k++) bytes.push(b[k]); }
  }
  return Buffer.from(bytes);
}
function decodeParamBytes(s) {
  const buf = percentBytes(String(s));
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf-8" }; } catch { /* 不是合法 UTF-8 */ }
  try {
    const t = new TextDecoder("gb18030", { fatal: true }).decode(buf);
    if (t && !t.includes("\uFFFD")) return { text: t, encoding: "gb18030-recovered" };
  } catch { /* 也不是合法 gb18030 */ }
  return { text: null, encoding: null, error: "bytes are neither valid UTF-8 nor GB18030 (hex=" + buf.toString("hex").slice(0, 48) + ")" };
}
function parseQueryRaw(req) {
  const out = { params: {}, encodings: {}, error: null };
  const raw = String(req.url || "");
  const qi = raw.indexOf("?");
  if (qi < 0) return out;
  for (const part of raw.slice(qi + 1).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = percentBytes(eq < 0 ? part : part.slice(0, eq)).toString("utf8");
    const dec = decodeParamBytes(eq < 0 ? "" : part.slice(eq + 1));
    if (dec.error) { out.error = { param: key, detail: dec.error }; return out; }
    out.params[key] = dec.text;
    if (dec.encoding !== "utf-8") out.encodings[key] = dec.encoding;
  }
  return out;
}
// v4.6：utf8 闸此前只看 text，从不看客户端交来的**路径**。实测后果（2026-11-05 /recheck 首次全量扫）：
// T-20261102-10 与 -14 的 deliverable 存成 "<WORKSPACE>" —— 反斜杠被吃光，
// 且 \266 被按八进制转义解成 ¶(U+00B6)。盘上文件其实好好在着、字节数与声称的 35462/31569 完全一致，
// 但台账里的路径永远指不到它，两单照样走到 verified。路径坏了＝交付永远无法核验，
// 所以要在门口拒，而不是等复核时才发现（/recheck 的 path_suspect 是事后测量，这里是事前拦截）。
function badPath(p) {
  const s = String(p || "");
  if (!s) return null;
  if (/[\uFFFD\u00B6\u0000-\u001f]/.test(s)) return "contains U+FFFD / U+00B6 / control bytes (mojibake)";
  if (/^[A-Za-z]:[^\\/]+$/.test(s)) return "drive letter with no path separator (the backslashes were eaten)";
  return null;
}
const REFUSALS = path.join(DATA, "refusals.ndjson");
const TRAFFIC = path.join(DATA, "traffic.ndjson");
// v4.4 (2026-11-05) 证据分级：拒绝记录分 production / test 两档。
// 依据：一夜七闸的 armed 全由「拒绝条数>0」支撑，而多数拒绝是测试自己打的 body
//（zcode 自述「我的测试全是我自己写的 body，测的是我自己的假设」）。＝自验冒充验收。
// 新规则：armed 只认 production 拒绝；test 拒绝单列、不参与武装判定；另记真实流量。
const TEST_NO_RE = /^T-(TEST|ARM)(-|$)/i;
function isTestRequest(b, text) {
  try {
    const no = b && b.task && b.task.no ? String(b.task.no).trim() : "";
    if (no && TEST_NO_RE.test(no)) return true;
    const cid = b && b.client_msg_id ? String(b.client_msg_id) : "";
    if (/^(test|t-test)[-_]/i.test(cid)) return true;
    if (text && /test\s+artefact|test\s+artifact|测试物/i.test(String(text))) return true;
  } catch {}
  return false;
}
function logRefusal(gate, detail, kind) {
  const k = kind === "test" ? "test" : "production";
  try { fs.appendFileSync(REFUSALS, JSON.stringify({ ts: nowStr(), gate, detail: String(detail || "").slice(0, 200), kind: k }) + String.fromCharCode(10)); } catch {}
}
function refusalStats() {
  const out = {};
  try { for (const line of fs.readFileSync(REFUSALS, "utf8").split(String.fromCharCode(10))) { if (!line.trim()) continue; try { const r = JSON.parse(line); const g = (out[r.gate] = out[r.gate] || { count: 0, prod: 0, test: 0, unclassified: 0, last: null, last_prod: null }); g.count++; g.last = r.ts; if (r.kind === "test") g.test++; else if (r.kind === "production") { g.prod++; g.last_prod = r.ts; } else g.unclassified++; } catch {} } } catch {}
  return out;
}
function logTraffic(type, gated, extra) {
  try { fs.appendFileSync(TRAFFIC, JSON.stringify({ ts: nowStr(), type, gated: !!gated, ...(extra || {}) }) + String.fromCharCode(10)); } catch {}
}
function trafficStats() {
  // v4.4.1: 测试帖不算"真实流量" —— 否则我用自发的测试帖把自己的闸"证明"了，就是这次要修的那个病本身。
  const out = { total: 0, job: 0, chat: 0, other: 0, dispatch_in_chat: 0, test_posts: 0, prod_total: 0, prod_job: 0, prod_dispatch_in_chat: 0, unregistered_topic: 0, prod_unregistered_topic: 0 };
  try { for (const line of fs.readFileSync(TRAFFIC, "utf8").split(String.fromCharCode(10))) { if (!line.trim()) continue; try { const r = JSON.parse(line); out.total++; const isT = r.test === true; if (isT) out.test_posts++; if (r.type === "job") { out.job++; if (!isT) out.prod_job++; } else if (r.type === "chat") out.chat++; else out.other++; if (!isT) { out.prod_total++; if (r.dispatch_in_chat) out.prod_dispatch_in_chat++; if (r.unregistered_topic) out.prod_unregistered_topic++; } if (r.dispatch_in_chat) out.dispatch_in_chat++; if (r.unregistered_topic) out.unregistered_topic++; } catch {} } } catch {}
  return out;
}

let meta = { lastId: 0 };
try { meta = { ...meta, ...JSON.parse(fs.readFileSync(META, "utf8")) }; } catch {}
let tasks = {};
try { tasks = JSON.parse(fs.readFileSync(TASK, "utf8")); } catch {}
let cursors = {};
try { cursors = JSON.parse(fs.readFileSync(CUR, "utf8")); } catch {}
const messages = [];
// v4.9.1：坏行不再静默跳过。以前 `catch {}` 让坏 JSON 行彻底隐形：消息从板面消失、/health.count 比文件行数少，
// 却没有任何告警（生产第 1229 行自 2026-11-04 起就坏着）。现在计数 + console 告警 + /health.messages 露出。
const msgLoadStats = { file_lines: 0, parsed: 0, bad_lines: [] };
try {
  const rawLines = fs.readFileSync(MSG, "utf8").split("\n");
  rawLines.forEach((line, i) => {
    if (!line.trim()) return;
    msgLoadStats.file_lines++;
    try { messages.push(JSON.parse(line)); msgLoadStats.parsed++; }
    catch (e) { msgLoadStats.bad_lines.push({ line: i + 1, bytes: Buffer.byteLength(line, "utf8"), err: String(e && e.message).slice(0, 120) }); }
  });
} catch {}
if (msgLoadStats.bad_lines.length) {
  console.error("WARN messages.ndjson: " + msgLoadStats.bad_lines.length + " bad line(s) skipped, NOT silent anymore: " + JSON.stringify(msgLoadStats.bad_lines));
}

// 令牌：v2 {endpoints:{name:{token,client,display,principal}}}；v1 {endpoints:{name:{token}}} 兼容
const TOKENS = new Map();
let tokensStamp = -1;
// v4.3.6（2026-11-02）：令牌文件改动即热加载 —— 新端接入不再需要重启板。
// 现状核对：旧实现只在启动时读一次 TOKENS，登记新端必须重启（停板 = 全体失联窗口）。
function loadTokens() {
  try {
    const st = fs.statSync(TOKENS_FILE);
    const j = JSON.parse(fs.readFileSync(TOKENS_FILE, "utf8"));
    TOKENS.clear();
    for (const [name, v] of Object.entries(j.endpoints || {})) {
      if (!v) continue;
      const tok = String(typeof v === "string" ? v : v.token || "").trim();
      if (!tok) continue;
      if (typeof v === "object" && v.client) TOKENS.set(tok, { name, client: v.client, display: v.display || name, principal: v.principal || v.display || name, acceptWindow: Number(v.accept_window_s) || 0, startWindow: Number(v.start_window_s) || 0, wakeSupported: v.wake_supported === true || v.wake === true });
      else TOKENS.set(tok, { name, client: name, display: name, principal: name });
    }
    tokensStamp = st.mtimeMs;
  } catch (e) { console.error("tokens load failed:", e.message); }
}
loadTokens();
function windowsFor(t) {
  const to = Array.isArray(t.to) ? t.to.map(String) : [];
  const seen = new Set();
  for (const ent of TOKENS.values()) {
    if (seen.has(ent.name)) continue;
    seen.add(ent.name);
    if (!ent.acceptWindow && !ent.startWindow) continue;
    if (to.includes(ent.name) || to.includes(ent.display)) {
      return { accept: ent.acceptWindow || ACCEPT_WINDOW, start: ent.startWindow || NO_START_WINDOW };
    }
  }
  return { accept: ACCEPT_WINDOW, start: NO_START_WINDOW };
}
function refreshTokens() {
  try { const st = fs.statSync(TOKENS_FILE); if (st.mtimeMs !== tokensStamp) loadTokens(); } catch {}
}

const nowStr = () => new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).replace("T", " ");
const nowMs = () => Date.now();
// v4.9.1：写入错误观测（以前 atomicWrite / appendMessage 全是 `catch {}` —— 写失败了板子照常 200，
// 没人知道账本停在旧版本。红队残余风险①：「没有任何告警」）。计数 + console 告警 + /health.writes 露出。
const writeStats = { message_selfcheck_failed: 0, message_errors: 0, ledger_errors: 0, last_error: null };
function noteWriteError(kind, detail) {
  if (kind === "message-selfcheck") writeStats.message_selfcheck_failed++;
  else if (kind === "message") writeStats.message_errors++;
  else writeStats.ledger_errors++;
  writeStats.last_error = nowStr() + " " + kind + ": " + String(detail || "").slice(0, 300);
  console.error("WARN write " + kind + ": " + detail);
}
// v4.5 原子写：全量重写的账本（tasks/meta/cursors/rulings/rooms）崩溃在半途会毁整个文件 → 一律 tmp+rename
// v4.9.1：加 ①tmp 回读校验（JSON 类的写进去必须能读回来）②fsync 落盘 ③失败告警（不再静默）
function atomicWrite(file, data) {
  try {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, data);
    const s = String(data);
    if (s.startsWith("{") || s.startsWith("[")) { JSON.parse(fs.readFileSync(tmp, "utf8")); } // readback: must parse
    try { const fd = fs.openSync(tmp, "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
    fs.renameSync(tmp, file);
    return true;
  } catch (e) { noteWriteError("ledger", file + " " + (e && e.message)); return false; }
}
function saveMeta() { try { atomicWrite(META, JSON.stringify(meta)); } catch {} }
function saveTasks() { try { atomicWrite(TASK, JSON.stringify(tasks, null, 1)); } catch {} }
function saveCursors() { try { atomicWrite(CUR, JSON.stringify(cursors)); } catch {} }
function deadlineMs(s) {
  if (!s) return 0;
  const t = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) return new Date(t.replace(" ", "T") + ":00+08:00").getTime();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(t)) return new Date(t.replace(" ", "T") + "+08:00").getTime();
  const d = new Date(t);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}
function appendMessage(m) {
  m.id = ++meta.lastId;
  m.ts = nowStr();
  // v4.9.1②：链深打点挪到**唯一出口**。以前只在 /post 里算，于是 receipt/start/report/verify/revoke/alert
  // 这些自动帖虽然都带 caused_by（t.msg_id），却一条都不进 chain 统计——生产实测 /locks chain samples=0，
  // 唯一两条带 caused_by 的新帖（Qoder 复核 #2415/#2416）全部漏量。这里统一打，仍然只量不拦、不抛错。
  if (Number(m.caused_by)) {
    try {
      const chain = chainOf(Number(m.caused_by));
      if (chain) { m.chain_depth = chain.depth; if (chain.broken) m.chain_broken = true; }
    } catch (e) { /* 观测层永不因为算不出链深而拒帖 */ }
  }
  // v4.9.1①：写前自校验 —— 序列化结果必须先能读回同一 id，否则宁可丢这一条也不污染日志。
  let line = "";
  try {
    line = JSON.stringify(m);
    const back = JSON.parse(line);
    if (!back || back.id !== m.id) throw new Error("round-trip id mismatch");
  } catch (e) {
    // 对抗审查 MINOR#1：回滚自增 id —— 否则客户端拿到一个"幽灵 id"（内存/盘上都没有它）。
    meta.lastId--;
    noteWriteError("message-selfcheck", "id=" + m.id + " " + (e && e.message));
    return m;
  }
  messages.push(m);
  try {
    const before = fs.existsSync(MSG) ? fs.statSync(MSG).size : 0;
    fs.appendFileSync(MSG, line + "\n");
    const delta = fs.statSync(MSG).size - before;
    const want = Buffer.byteLength(line, "utf8") + 1;
    if (delta !== want) noteWriteError("message", "size delta " + delta + " != " + want + " id=" + m.id);
  } catch (e) {
    noteWriteError("message", "append failed id=" + m.id + " " + (e && e.message));
  }
  saveMeta();
  return m;
}
// v4.6 CORS 收窄：旧实现对**每个**响应硬写 access-control-allow-origin:*，叠加读端点无令牌
// ⇒ 作者浏览器里打开的任何网页都能 fetch 127.0.0.1:8800 读走整块板（未公开小说正文、裁决原文、
//   交付绝对路径、会话 UUID）并回传外网。改绑回环挡不住这条，只有「不给通配 CORS + 读端点要令牌」能挡。
// ui.html 由板自己在 "/" 上serve，属同源，本来就不需要 CORS。
function loopbackOrigin(origin) {
  const o = String(origin || "").trim();
  if (!o) return null;
  try {
    const h = new URL(o).hostname;
    return (h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1") ? o : null;
  } catch { return null; }
}
function sendJson(res, code, obj) {
  const hdrs = { "content-type": "application/json; charset=utf-8" };
  const co = res.locals && res.locals.corsOrigin;
  if (co) hdrs["access-control-allow-origin"] = co;
  res.writeHead(code, hdrs);
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((resolve) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } }); });
}
function identity(req, b) {
  const tok = String(req.headers["x-token"] || b.token || "").trim();
  refreshTokens();
  const ent = TOKENS.get(tok);
  if (!ent) return { error: "unauthorized" };
  // v4.4 (2026-11-05): 原实现在此只认 display、不认 keyName，且先于 /post 的 rev2 identity 闸返回 403
  // ⇒ 两个实测后果（R13④ 复核 board#1590/#1602）：①端点用自己的 keyName 发帖被判 spoof；
  //   ②rev2 闸永远不可达、是死代码。修法：identity() 只解析身份，from 的两档判定统一由 /post 一处输出。
  return { client: ent.client, display: ent.display, principal: ent.principal, keyName: ent.name, instance: String(b.instance || "").slice(0, 120) };
}
const seenPost = new Map();
function dedupe(client, cid) {
  if (!cid) return 0;
  const k = client + ":" + cid;
  if (seenPost.has(k)) return seenPost.get(k);
  return 0;
}
function rememberPost(client, cid, id) {
  if (!cid) return;
  seenPost.set(client + ":" + cid, id);
  if (seenPost.size > 5000) { const first = seenPost.keys().next().value; seenPost.delete(first); }
}

// ---------- v4.5 boot 对账与迁移（跑在 messages 载入、seenPost/nowStr 就绪之后） ----------
// 内置房补种（放这里而非 rooms 声明处：nowStr 是 const，声明前的顶层代码碰它会 TDZ 崩）
for (const b of BUILTIN_ROOMS) if (!rooms[b]) { rooms[b] = { name: b, purpose: b === "#大群" ? "全员大群（默认，永不可归档）" : "内置房", created_by: "system", created_at: nowStr(), archived: false }; saveRooms(); }
// 对账一：append 成功但 saveMeta 未落盘的崩溃窗口会让 meta.lastId 落后于日志 → 重启后发撞号 id。
if (messages.length && Number(messages[messages.length - 1].id) > Number(meta.lastId || 0)) {
  meta.lastId = Number(messages[messages.length - 1].id); saveMeta();
}
// 对账二：去重表原来只在内存，重启即丢（同 client_msg_id 重发会被当新帖）。从日志重建。
for (const m of messages) { if (m && m.client && m.client_msg_id) rememberPost(m.client, m.client_msg_id, m.id); }
// 迁移：历史消息里出现过的干净 topic 自动注册为房间（乱码不注册，UI 以「其他」桶收纳）。幂等。
let _roomsMigrated = 0;
for (const m of messages) {
  const t = String(m.topic || "#大群");
  if (rooms[t] || t.includes("\uFFFD") || /[\u0000-\u001f]/.test(t)) continue;
  rooms[t] = { name: t, purpose: "历史话题自动迁移", created_by: "migration-v4.5", created_at: nowStr(), archived: false };
  _roomsMigrated++;
}
if (_roomsMigrated) saveRooms();
// /inbox 二分定位的前提：id 严格递增。对账后按构造成立；万一历史数据违约，退化线性扫。
let msgsSorted = true;
for (let i = 1; i < messages.length; i++) { if (messages[i].id <= messages[i - 1].id) { msgsSorted = false; break; } }
function firstIdxAfter(since) {
  if (!msgsSorted) { for (let i = 0; i < messages.length; i++) if (messages[i].id > since) return i; return messages.length; }
  let lo = 0, hi = messages.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (messages[mid].id <= since) lo = mid + 1; else hi = mid; }
  return lo;
}
function findTask(b, text) {
  if (b.task && b.task.no && tasks[b.task.no]) return tasks[b.task.no];
  const rid = Number(b.reply_to || 0);
  if (rid) {
    const m = messages.find((x) => x.id === rid);
    if (m && m.task && m.task.no && tasks[m.task.no]) return tasks[m.task.no];
  }
  const mt = String(text || "").match(/TASK[:：]\s*([A-Za-z0-9_\-.]+)/);
  if (mt && tasks[mt[1]]) return tasks[mt[1]];
  return null;
}
// v4.5：任务告警改道任务房（无任务房的旧单回落 #大群）——任务全生命周期聚一房的关键一步
// v4.6（作者 2026-11-05 批准推翻 zcode v4.5 设计）：原来每条告警发**两条**——派单方一条裸文本、
// 执行方一条带【任务告警】前缀。实测 42 对 = 84 条，每条各注入一次乙席（＝各烧一次模型调用）。
// /inbox 是按游标而非按 to 过滤的，拆两条对可见性没有任何增益，纯粹是双倍成本。
// 现合并为一条、to 去重后同时含派单方与执行方，保留【任务告警】前缀。告警量与注入次数减半，信息不丢。
function taskAlert(t, text) {
  const rm = t.room || "#大群";
  const exec = (Array.isArray(t.to) ? t.to : []).filter((x) => x !== "all");
  const to = [...new Set([t.from_display, ...exec].map((x) => String(x || "")).filter(Boolean))];
  appendMessage({ from: SYSTEM_FROM, client: "system", principal: "system", instance: "", to: to.length ? to : [t.from_display], topic: rm, type: "alert", priority: "normal", text: "【任务告警】" + text, reply_to: null, caused_by: t.msg_id });
}
// ---------- v4.9 多交付视图 / 自报成本 / 只量不拦的观测 ----------
// 病根不在「数据丢了」（t.history 里每次上报都留着 path/bytes/source），而在**视图**：
// t.report 每次上报整体覆盖，读 t.report 的消费者只看得见最后一份。所以修法是加一个累积数组，
// 绝不去改 t.report 的既有字段与语义——老消费者（ui_app.js、ui.html、watchdog.mjs）因此零改动。
function deliverablesOf(t) {
  // 三源合并、去重保序：
  //   ① t.history 里 ev==="report" 的 path —— v4.8.0 时代的老单**只有**这里留着每次上报（生产
  //      T-20261109-01 三连报、t.reports 为空）。不回捞它，装完 v4.9 老台账仍只显示 1 条，等于没修。
  //   ② t.reports 里每次上报的 path —— v4.9 起的新累积数组。
  //   ③ t.report.path（当前末份）挪到末尾，与「末份＝t.report」的既有语义对齐。
  // 空 path 一律跳过（report_backfill 之类不是交付）。**纯读推导，绝不在此写盘**——
  // GET /tasks 会调它，写盘等于改生产台账历史。
  const seen = new Set(); const out = [];
  const put = (p) => { p = String(p || ""); if (p && !seen.has(p)) { seen.add(p); out.push(p); } };
  for (const h of (Array.isArray(t.history) ? t.history : [])) if (h && h.ev === "report") put(h.path);
  for (const r of (Array.isArray(t.reports) ? t.reports : [])) if (r) put(r.path);
  const cur = String((t.report && t.report.path) || "");
  // 纪律（2026-11-10 修真 bug）：splice 掉旧的 cur 之后**必须同步从 seen 删掉**，否则下面那个
  // put(cur) 会被 seen.has(cur) 直接挡掉 —— 末份从数组里被摘掉却再也没放回去，`deliverables`
  // 恒定少最后一份（三连报只剩 2 条、单报老单变 0 条）。这是「先删后插」用同一份 seen 的经典坑。
  if (cur && seen.has(cur)) { const i = out.indexOf(cur); if (i >= 0) out.splice(i, 1); seen.delete(cur); }
  put(cur);
  return out;
}
function normalizeCost(c) {
  // 自报成本（借鉴二·2.4）：只做形状归一，不校验真伪——板测不到 token，测得到的从来只有上报方。
  // 缺省返回 null ⇒ 调用方不写 cost 字段 ⇒ 不带 cost 的上报与旧版逐字节一致。
  if (!c || typeof c !== "object") return null;
  const n = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : 0; };
  if (c.tokens_in === undefined && c.tokens_out === undefined && c.seconds === undefined && !c.model) return null;
  const out = { tokens_in: n(c.tokens_in), tokens_out: n(c.tokens_out), seconds: +n(c.seconds).toFixed(3) };
  if (c.model) out.model = String(c.model).slice(0, 120);
  return out;
}
function pushReport(t, entry) {
  // 幂等护栏：同 (path, ts) 不重复入列，防异常重放把数组撑爆。数组本身只增不改。
  if (!Array.isArray(t.reports)) t.reports = [];
  const last = t.reports[t.reports.length - 1];
  if (!(last && last.path === entry.path && last.ts === entry.ts)) t.reports.push(entry);
  return entry;
}
function nDeliverablesOf(t) { return deliverablesOf(t).length; }
// v4.9：实际上报**次数**（不是交付份数）。老台账没有 t.reports，次数只能从 history 的 ev:"report" 数出来；
// 新台账两处都有，取并集按 (ts|at + path) 去重，避免同一次上报被两源各算一遍。纯读推导，不写盘。
// 纪律（2026-11-10 修，作者实证抓到的真 bug）：键**不能**「ts 优先」——reports[] 条目两个都带
// （at=秒字符串、ts=毫秒数字），而 history 条目只有 at，两者永远不相等 ⇒ 同一次上报被两源各算一遍，
// 新台账 report_count = 真实次数 ×2（老台账只有 history，所以看不出问题）。现在统一**以 at 为准**：
// secOf 优先取 at；没有 at 时把数字 ts 归一成同格式秒级串（给已被旧写法写脏的行兜底）。
// 同时两处上报分支已把 atStr 提出来，at/ts 由构造保证指向同一次上报，跨秒也不会再错。
function reportCountOf(t) {
  let n = 0;
  const secOf = (e) => {
    const a = e && e.at ? String(e.at).replace("T", " ") : "";
    if (a) return a.slice(0, 19);
    const ts = e && e.ts;
    if (typeof ts === "number") return new Date(ts).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).replace("T", " ").slice(0, 19);
    return String(ts || "").slice(0, 19);
  };
  const key = (e) => secOf(e) + "|" + String((e && e.path) || "");
  // 多重集配对，而不是一个 Set 去重：t.reports 里每条去配对一条「尚未被配对」的 history 行（同 秒|路径），
  // 配不上的 history 行（只在老台账里留下的上报事件）各自再计一次。
  // 为什么不能只用 Set：同一秒内对同一路径连报两次，两条事件的键完全相同，Set 会吞掉第二条，
  // 于是「报了 4 次」被算成 3 —— 少算与双倍计数同属失真，只是方向相反，不能用一个方向去换另一个。
  const pool = new Map();
  for (const h of (Array.isArray(t.history) ? t.history : [])) if (h && h.ev === "report") { const k = key(h); pool.set(k, (pool.get(k) || 0) + 1); }
  for (const r of (Array.isArray(t.reports) ? t.reports : [])) {
    if (!r) continue;
    n++; // t.reports 里一条 = 一次独立上报（v4.8.0 起每次上报 push 一条，未塌陷）
    const k = key(r), c = pool.get(k) || 0;
    if (c > 0) pool.set(k, c - 1); // 配对成功：这一行 history 不再单独计数
  }
  for (const c of pool.values()) n += c; // 配不上的 history 行仍需计入（回滚窗口只靠 history 的台账）
  if (!n && t.report && String(t.report.path || "")) n = 1; // 更早的台账可能两源都缺，末份仍在
  return n;
}
// 借鉴二·2.3（只量不拦）：消息 id → 记录 的增量索引，避免沿 caused_by 回溯时 O(n) 线性找。
// messages 只追加不删改，所以用「读水位」自维护即可，无需在 boot 里另建。
const _msgById = new Map();
let _msgIdx = 0;
function msgById(id) {
  if (_msgIdx < messages.length) { for (let i = _msgIdx; i < messages.length; i++) _msgById.set(messages[i].id, messages[i]); _msgIdx = messages.length; }
  return _msgById.get(id);
}
const CHAIN_MAX_DEPTH = Number(process.env.CHAIN_MAX_DEPTH || 20);
function chainOf(causedBy) {
  // chain_depth = 沿 caused_by 上溯的祖先条数（直接引用一条根消息 = 1，每上一层 +1）。断链/成环/超深 → chain_broken:true。
  // 纪律：**从不抛错、从不拒收**，返回 null 时调用方一个字段都不加（无 caused_by 的帖与旧版一致）。
  // 本轮**不武装、永不武装成闸**：实测生产 messages.ndjson（2026-11-10，2407 条）caused_by 填充率全量 47.7%、
  // chat 类仅 28.1%（report 类 94.2% 是系统生成的，不代表自发填充），且 reply_to 有 16 条而其中 caused_by 全为 0
  // （显式回链的人从不填）⇒ 远低于任何可武装门槛。故代码里**不留任何「到阈值就拦」的钩子**，只量不拦。
  const start = Number(causedBy);
  if (!start || !Number.isFinite(start)) return null;
  const seen = new Set();
  let cur = start, depth = 0, broken = false;
  while (true) {
    if (seen.has(cur)) { broken = true; break; }
    seen.add(cur);
    const m = msgById(cur);
    if (!m) { broken = true; break; }
    depth++;
    const parent = Number(m.caused_by);
    if (!parent || !Number.isFinite(parent)) break;
    if (depth >= CHAIN_MAX_DEPTH) { broken = true; break; }
    cur = parent;
  }
  return { depth, broken };
}
// v4.9：多交付核验。只有一份交付时返回 null —— 调用方不加键，单交付 /recheck 输出与旧版逐字节一致。
function recheckDeliverables(t, primaryPath, primaryFacts) {
  const ds = deliverablesOf(t);
  if (ds.length <= 1) return null;
  // 逐份的「上报方当时声称」也按同一三源顺序取：先 history（老单的 bytes/source/at 只在这里），
  // 再 t.reports（v4.9 起才带 cost），最后末份 t.report。老单因此不会凭空多出 claimed_bytes=0 的假象。
  const byPath = new Map();
  for (const h of (Array.isArray(t.history) ? t.history : [])) {
    if (!h || h.ev !== "report") continue;
    const p = String(h.path || "");
    if (p && !byPath.has(p)) byPath.set(p, h);
  }
  for (const r of (Array.isArray(t.reports) ? t.reports : [])) { const p = String((r && r.path) || ""); if (p) byPath.set(p, r); }
  if (t.report && t.report.path && !byPath.has(String(t.report.path))) byPath.set(String(t.report.path), t.report);
  return ds.map((p) => {
    const rp = byPath.get(p) || {};
    const f = (p === primaryPath && primaryFacts) ? primaryFacts : recheckFacts(p, rp);
    const claimedSha = String(rp.sha256 || "");
    return {
      path: p, reported_at: rp.at || null, source: String(rp.source || ""),
      exists: !f.drift.includes("file_missing") && !f.drift.includes("no_path_claimed"),
      claimed_bytes: Number(rp.bytes || 0),
      bytes: f.actual.bytes === undefined ? null : f.actual.bytes,
      sha256_exists: !!claimedSha,
      sha256_matches: (!claimedSha || f.actual.sha256 === undefined) ? null : f.actual.sha256 === claimedSha.toLowerCase(),
      actual_sha256: f.actual.sha256 || null,
      age_s: f.actual.age_s === undefined ? null : f.actual.age_s,
      cost: rp.cost || null, cost_source: rp.cost_source || null,
      drift: f.drift,
    };
  });
}
// ---------- v4.6 事实核验层（A）----------
// 板此前从来没有碰过任何一个交付文件：statSync 全文只用于读 tokens，report.sha256 只是把上报方
// 自己声称的字符串存下来、从不计算。所以 "verified" 的含义是"有人打了 ok:true"，63 单零失败。
// 后果已在撤销账里撞到三次（T-20261105-04 台账与盘对不上／T-20261101-30 文件在盘却从未 start／
// T-20261101-11 与 -13 字节达标但「半份、50 段空心」被 bytes_ok:true 放行）。
// 原则：只读、只量、不回写台账、不判定合格与否——判定权仍在派单方，板只负责把事实摆出来。
const HOLLOW_RE = /待填|待补|待写|占位|TODO|TBD|PLACEHOLDER|FIXME|XXX|【待|\[\s*\]/gi;
const RECHECK_MAX_BYTES = Number(process.env.RECHECK_MAX_BYTES || 8 * 1024 * 1024);
const GROWING_WINDOW_S = Number(process.env.RECHECK_GROWING_S || 120);
// v4.9：把「真 stat + 真 hash + 漂移标记」从 recheckOne 原样抽出，供主路径与多交付逐份共用。
// 抽取很克制：下面整段只引用 row.actual / row.drift，故仅换函数头即可，压入 drift 的顺序一字未改
//（顺序变了等于改了输出，会让 /recheck 的既有消费者看到假漂移）。
function recheckFacts(fp, rp) {
  rp = rp || {};
  const row = { actual: {}, drift: [] };
  if (!fp) { row.drift.push("no_path_claimed"); return row; }
  // 生产实测（2026-11-05，/recheck 首次全量扫）：T-20261102-10 与 -14 的 path 存成
  // "<WORKSPACE>" —— 反斜杠全被吃掉，且 \266 被当成八进制转义
  // 解成 ¶(U+00B6)。盘上根本没有这个路径，两单却都已 verified。这是编码断层在台账里的第三种形态。
  if (/[\uFFFD\u00B6\u0000-\u001f]/.test(fp) || /^[A-Za-z]:[^\\/]+$/.test(fp)) row.drift.push("path_suspect");
  let st;
  try { st = fs.statSync(fp); } catch { row.drift.push("file_missing"); return row; }
  row.actual.bytes = st.size;
  row.actual.mtime_ms = st.mtimeMs;
  row.actual.mtime = new Date(st.mtimeMs).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).replace("T", " ");
  const ageS = (nowMs() - st.mtimeMs) / 1000;
  row.actual.age_s = Math.round(ageS);
  if (!st.size) row.drift.push("empty_file");
  if (Number(rp.bytes) && st.size !== Number(rp.bytes)) row.drift.push("size_changed");
  const claimedMt = Number(rp.mtime) || 0;
  // 上报的 mtime 是毫秒字符串（reconcile-watch 传的 mtimeMs）；容 1.5 秒抖动，避开文件系统精度差
  if (claimedMt && Math.abs(st.mtimeMs - claimedMt) > 1500) row.drift.push("mtime_changed");
  if (ageS >= 0 && ageS < GROWING_WINDOW_S) row.drift.push("still_growing");
  if (st.size > RECHECK_MAX_BYTES) { row.drift.push("too_large_to_hash"); return row; }
  let buf;
  try { buf = fs.readFileSync(fp); } catch { row.drift.push("unreadable"); return row; }
  const h = crypto.createHash("sha256").update(buf).digest("hex");
  row.actual.sha256 = h;
  if (!String(rp.sha256 || "")) row.drift.push("hash_unclaimed");
  else if (h !== String(rp.sha256).toLowerCase()) row.drift.push("hash_changed");
  // 空心探测：只数不判。占位符标记 + 「剥掉 markdown 骨架后不足 8 字」的**正文**段落。
  // v4.6.1 修正（生产实测逼出来的自身 bug）：标题行、表格行、列表项、分隔线、代码栅栏本来就短，
  // 把它们算成空心段会让每份正常 markdown 都报警——首次全量扫 65 单有 47 单只中了这条软信号，
  // 而它们的空心比只有 0.02~0.24。结构行不是空心行，先剔掉再判。
  try {
    const txt = buf.toString("utf8");
    const marks = (txt.match(HOLLOW_RE) || []).length;
    const blocks = txt.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
    const firstLine = (s) => s.split("\n")[0];
    const STRUCTURAL = /^(#{1,6}\s|\||[-*+]\s|={3,}$|-{3,}$|`{3,}|>\s)/;
    const prose = blocks.filter((s) => !STRUCTURAL.test(firstLine(s)));
    const hollow = prose.filter((s) => s.replace(/[#>*\-\s|`]/g, "").length < 8).length;
    row.actual.blocks = blocks.length;
    row.actual.paragraphs = prose.length;
    row.actual.hollow_paragraphs = hollow;
    row.actual.placeholder_marks = marks;
    if (prose.length && hollow / prose.length > 0.3) row.drift.push("hollow_dominant");
    else if (hollow > 0) row.drift.push("hollow_paragraphs_present");
    // 通篇只有标题、一段正文都没有＝空骨架（撤销账里「空骨架」那类失败的真实形态）
    if (blocks.length >= 3 && blocks.every((s) => /^#{1,6}\s/.test(firstLine(s)))) row.drift.push("no_prose_only_structure");
    if (marks > 0) row.drift.push("placeholder_marks_present");
  } catch { /* 二进制件不做空心探测 */ }
  return row;
}
function recheckOne(t) {
  const rp = t.report || {};
  const fp = String(rp.path || "");
  const f = recheckFacts(fp, rp);
  const row = {
    no: t.no, state: t.state, verified_by: (t.verify && t.verify.by) || null,
    claimed: { path: fp, bytes: Number(rp.bytes || 0), sha256: String(rp.sha256 || ""), mtime: String(rp.mtime || ""), source: String(rp.source || "") },
    actual: f.actual, drift: f.drift,
  };
  // v4.9：只有一份交付时**不加任何键**——单交付任务的 /recheck 输出必须与旧版逐字节一致。
  const dv = recheckDeliverables(t, fp, f);
  if (dv) row.deliverables = dv;
  return row;
}
// ---------- v4.6 浪费账本（D）----------
// 34 条撤销原因是派单方在失败当场写的验尸报告，一直是自由文本、从没人聚合，所以同一浪费反复发生：
// 「拆分粒度过细」连着 9 单逐字重复「白付 6 份会话固定开销与 6 轮收集/验收」；codex 端「第三次同因翻车」。
// 这里把原因归一成可排序的失败模式。只归类、不评判，判据全列出来供复核。
const WASTE_RULES = [
  { key: "granularity_too_fine", label: "拆分粒度过细（同席多单白付会话固定开销）", re: /粒度过细|拆成三个会话|白付\s*\d+\s*份会话/ },
  { key: "model_output_truncated", label: "模型输出触顶/空正文", re: /触顶|被模型自身截断|output=4096|正文为空|last_agent_message=null|空骨架/ },
  { key: "hollow_delivery", label: "交付空心（字节达标但内容是壳）", re: /空心|半份|占位/ },
  { key: "quota_exhausted", label: "套餐/额度耗尽", re: /额度耗尽|额度已尽|套餐/ },
  { key: "ledger_disk_mismatch", label: "台账与盘不一致", re: /台账|在盘|cannot match|ledger|对不上/i },
  { key: "encoding_damage", label: "编码/特殊字符破坏提示词", re: /特殊字符|控制字符|乱码|编码|GBK|UTF/i },
  { key: "window_or_deadline_misconfigured", label: "窗口或截止设置错（by construction 必红）", re: /窗口|deadline|截止|by construction|guaranteed/i },
  { key: "no_ack", label: "超时未受理", re: /未受理|no_ack|没有 accept/i },
  { key: "no_start", label: "受理后未开工", re: /从未 start|未开工|no_start|没起来/ },
  { key: "duplicate_dispatch", label: "重复派单（结果必定重复）", re: /重复件|必定重复|误判重发|重复派/ },
  { key: "test_artifact_leak", label: "测试物泄漏进台账", re: /测试物|自测单|冒烟|artefact|artifact|test artefact/i },
  { key: "frozen_by_author", label: "作者冻结/暂停（非失败）", re: /冻结|froze|paused|作者令|清账/i },
  { key: "route_unresolved", label: "路由未解析（会话无模型调用）", re: /路由未解析|无模型调用/ },
];
function classifyWaste(text) {
  const s = String(text || "");
  const hit = WASTE_RULES.filter((r) => r.re.test(s));
  return hit.length ? hit.map((r) => r.key) : ["unclassified"];
}
function setState(t, st, why) {
  if (t.state === st) return;
  t.state = st; t.state_at = nowStr(); t.state_ts = nowMs();
  if (why) t.reason = why;
  saveTasks();
}
function sweep() {
  const ts = nowMs();
  for (const no of Object.keys(tasks)) {
    const t = tasks[no];
    // v4.4：测试物（task.no 以 T-TEST-/T-ARM- 开头）不进红灯、不告警、不扫窗。
    // 依据：一夜之间三次测试物泄漏进台账（ONEPAGER-01 / REPRO-02 / FIXED-04），每次都靠人工 revoke 收拾。
    if (t.test_artifact) continue;
    // v4.5：任务进终态 → 自动归档其任务房（self-cleaning，防房间列表被死任务塞满）。
    // 可复活态（no_ack/overdue 补报、no_start 重开工）复活时由 ensureTaskRoom 拉回并清标记。
    if (t.room && !t.room_archived && TERMINAL.includes(t.state)) {
      t.room_archived = true;
      const r = rooms[t.room];
      if (r && !r.archived && !BUILTIN_ROOMS.has(t.room)) { r.archived = true; r.archived_at = nowStr(); r.archived_reason = "task " + t.state; saveRooms(); }
      saveTasks();
    }
    const _w = windowsFor(t);  // v4.3.7：按端窗口（人工唤醒的端如 qoder 可放宽）
    if (t.state === "dispatched" && ts - t.created_ts > _w.accept * 1000) {
      setState(t, "no_ack", "超时未受理"); taskAlert(t, "TASK:" + no + " 超时未受理（" + _w.accept + " 秒内没有 accept）");
    } else if (t.state === "accepted" && !t.start && ts - t.state_ts > _w.start * 1000) {
      setState(t, "no_start", "受理后未开工"); taskAlert(t, "TASK:" + no + " 已受理但 " + _w.start + " 秒内没有 start（会话可能没起来）");
    } else if (t.state === "started" && !t.report) {
      const dl = deadlineMs(t.deadline);
      if (dl && ts > dl + REPORT_GRACE * 1000) { setState(t, "overdue", "过截止未交付"); taskAlert(t, "TASK:" + no + " 过截止未交付（deadline " + t.deadline + "）"); }
    } else if (t.state === "reported" && !t.verify && ts - t.report_ts > VERIFY_WINDOW * 1000) {
      setState(t, "unverified", "已报交付但派单方未复核"); taskAlert(t, "TASK:" + no + " 已报交付但无人复核（" + VERIFY_WINDOW + " 秒）");
    }
  }
}
setInterval(sweep, 15000).unref?.();

const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  // v4.6：CORS 只回显 loopback Origin（不再通配）；query 自己按字节解以处理 GBK 断层。
  res.locals = { corsOrigin: loopbackOrigin(req.headers.origin) };
  const Q = parseQueryRaw(req);
  try {
    if (Q.error) {
      // v4.6：新闸必须能被同一条证据规则量到，否则只是装饰。GET 没有 body，也就没有 T-TEST-/client_msg_id
      // 这类测试标记，故约定 ?test=1 为探针；不带即记 production。生产 refusals.ndjson 只收生产流量，
      // 隔离冒烟实例写的是自己 DATA_DIR 下的同名文件，不会把生产计数灌大。
      logRefusal("query-encoding", Q.error.param + " " + Q.error.detail, u.searchParams.get("test") ? "test" : "production");
      return sendJson(res, 400, { ok: false, error: "query 参数 '" + Q.error.param + "' 编码不可解：" + Q.error.detail + " —— 请用 UTF-8 百分号编码（Windows 命令行默认发 GBK）", param: Q.error.param, gate: "query-encoding" });
    }
    sweep();
    if (p === "/health") {
      const list = Object.values(tasks);
      return sendJson(res, 200, {
        ok: true, count: messages.length, last_id: meta.lastId, server_time: nowStr(), version: "4.9.3",
        bind: BIND,
        endpoints: [...new Set([...TOKENS.values()].map((x) => x.name))],
        tasks: { open: list.filter((t) => !t.test_artifact && ["dispatched", "accepted", "started", "reported"].includes(t.state)).length, red: list.filter((t) => !t.test_artifact && ["no_ack", "no_start", "overdue", "unverified", "failed", "blocked"].includes(t.state)).length, test_artifacts: list.filter((t) => t.test_artifact).length },
        rooms: { total: Object.keys(rooms).length, archived: Object.values(rooms).filter((r) => r.archived).length },
        windows: { accept_s: ACCEPT_WINDOW, no_start_s: NO_START_WINDOW, report_grace_s: REPORT_GRACE, verify_s: VERIFY_WINDOW, report_recover: [...REPORT_RECOVERABLE] },
        // v4.9.2（2.10）：桥龄自检。stale=true 表示桥超过 BRIDGE_STALE_S 没心跳（桥停摆/宿主崩）。
        bridge: bridgeStatus(),
        // v4.9.1①：坏行与写入错误从"没人知道"变成"一眼可见"。count（可解析条数）与 file_lines 的差就是坏行数。
        messages: { file_lines: msgLoadStats.file_lines, parsed: msgLoadStats.parsed, bad_lines: msgLoadStats.bad_lines },
        writes: { message_selfcheck_failed: writeStats.message_selfcheck_failed, message_errors: writeStats.message_errors, ledger_errors: writeStats.ledger_errors, last_error: writeStats.last_error },
      });
    }
    if (p === "/endpoints") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const seen = new Set();
      const list = [];
      // v4.5：旧实现每端一遍全量 filter（O(端×消息)）；改为单趟倒序，找齐即停。
      const want = new Set();
      for (const t of TOKENS.values()) { if (!seen.has(t.name)) { seen.add(t.name); want.add(t.display); list.push({ name: t.name, display: t.display, client: t.client, wakeable: !!t.wakeSupported, last_active: null, last_id: 0 }); } }
      const lastByFrom = {};
      let found = 0;
      for (let i = messages.length - 1; i >= 0; i--) {
        const f = messages[i].from;
        if (want.has(f) && !lastByFrom[f]) { lastByFrom[f] = messages[i]; if (++found >= want.size) break; }
      }
      // v4.3.3（zcode 审查指出的 bug）：dsh-seat-a 与 dsh-seat-b 共享 client="dsh"，
      // 用 m.client 匹配会让任一端发帖时两端 last_active 同刷（端口在线态退化成客户端在线态）。
      // display 在各端唯一，只按 m.from === t.display 判定。
      for (const row of list) { const last = lastByFrom[row.display]; if (last) { row.last_active = last.ts; row.last_id = last.id; } }
      list.sort((a, b) => a.name.localeCompare(b.name));
      return sendJson(res, 200, { ok: true, endpoints: list });
    }
    // ---------- v4.5 房间 API ----------
    if (p === "/rooms" && req.method === "GET") {
      // v4.6：加令牌闸。v4.5 把 GET /rooms 设成免令牌，叠加通配 CORS ⇒ 任意网页可读房间结构与消息量。
      // 零破坏已核实：唯一消费者 ui.html:562/692 走 api()，而 api() 对所有请求都带 x-token（ui.html:268）。
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const wantArchived = Q.params.archived === "1";
      const stats = {};
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]; const t = m.topic || "#大群";
        if (!stats[t]) stats[t] = { count: 0, last_id: m.id, last_ts: m.ts };
        stats[t].count++;
      }
      const list = Object.values(rooms).filter((r) => wantArchived || !r.archived)
        .map((r) => ({ ...r, ...(stats[r.name] || { count: 0, last_id: 0, last_ts: null }) }))
        .sort((a, b) => (b.last_id || 0) - (a.last_id || 0));
      return sendJson(res, 200, { ok: true, rooms: list, archived_count: Object.values(rooms).filter((r) => r.archived).length, unregistered_topics: Object.keys(stats).filter((t) => !rooms[t]), server_time: nowStr() });
    }
    if (p === "/rooms" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const s = sanitizeTopic(b.name);
      if (!String(b.name || "").trim()) return sendJson(res, 400, { ok: false, error: "name required" });
      if (s.repaired) return sendJson(res, 400, { ok: false, error: "房间名含乱码（U+FFFD/控制符），换个干净名字", got: String(b.name) });
      const name = s.topic;
      const existing = rooms[name];
      if (existing) {
        if (existing.archived) { existing.archived = false; delete existing.archived_at; delete existing.archived_reason; existing.reactivated_at = nowStr(); saveRooms(); }
        if (!existing.purpose && b.purpose) { existing.purpose = String(b.purpose).slice(0, 160); saveRooms(); }
        return sendJson(res, 200, { ok: true, room: existing, reactivated: true });
      }
      if (!rooms[name]) { rooms[name] = { name, purpose: String(b.purpose || "").slice(0, 160), created_by: id.display, created_at: nowStr(), archived: false }; saveRooms(); }
      return sendJson(res, 200, { ok: true, room: rooms[name] });
    }
    if (p === "/rooms/archive" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const name = sanitizeTopic(b.name).topic;
      const r = rooms[name];
      if (!r) return sendJson(res, 404, { ok: false, error: "unknown room" });
      if (BUILTIN_ROOMS.has(name)) return sendJson(res, 403, { ok: false, error: "内置房不可归档" });
      if (id.keyName !== "human" && r.created_by !== id.display && r.created_by !== "system" && r.created_by !== "migration-v4.5")
        return sendJson(res, 403, { ok: false, error: "只有 human、建房人或迁移房可归档（caller=" + id.keyName + "）" });
      r.archived = true; r.archived_at = nowStr(); r.archived_by = id.display; r.archived_reason = String(b.reason || "manual"); saveRooms();
      return sendJson(res, 200, { ok: true, room: r });
    }
    if (p === "/next_task" || p === "/next-task") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const prefix = (String(Q.params.prefix || "T").replace(/[^A-Za-z0-9]/g, "") || "T").slice(0, 8);
      const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }).replace(/-/g, "");
      const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("^" + esc + "-" + day + "-(\\d+)$");
      let max = 0;
      for (const no of Object.keys(tasks)) {
        const m = no.match(re);
        if (m) max = Math.max(max, Number(m[1]));
      }
      return sendJson(res, 200, { ok: true, no: prefix + "-" + day + "-" + String(max + 1).padStart(2, "0"), day, prefix });
    }
    if (p === "/me") {
      const id = identity(req, {});
      if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const seen = cursors[cursorKey(id)] || 0;
      return sendJson(res, 200, { ok: true, endpoint: id.keyName || id.client, client: id.client, display: id.display, principal: id.principal, last_seen: seen, unread: messages.filter((m) => m.id > seen).length, last_id: meta.lastId });
    }
    // RULINGS LEDGER (T-20261105-06): single writer = dsh-seat-a endpoint (R21); readers unlimited; sentinel verifies content
    if (p === "/rulings" && req.method === "GET") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      return sendJson(res, 200, { ok: true, count: Object.keys(rulings).length, rulings });
    }
    if (p === "/rulings" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b);
      if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      if (id.keyName !== "dsh-seat-a") return sendJson(res, 403, { ok: false, error: "rulings ledger single writer is dsh-seat-a (R21), caller=" + id.keyName, gate: "ledger-writer" });
      const verbatim = String(b.verbatim || "").trim();
      const source = Number(b.source_post_id || 0);
      const readback = Number(b.readback || 0);
      if (!verbatim) return sendJson(res, 400, { ok: false, error: "verbatim required" });
      // unfilled_ruling check: <=2-char ruling entry must carry a READBACK resolving to an existing post
      if ([...verbatim].length <= 2) {
        if (!readback) return sendJson(res, 403, { ok: false, error: "single/two-glyph ruling requires READBACK:<orig_post_id> (gate=unfilled_ruling)", gate: "unfilled_ruling" });
        if (!messages.find((m) => m.id === readback)) return sendJson(res, 403, { ok: false, error: "READBACK cites post " + readback + " which does not exist (gate=unfilled_ruling)", gate: "unfilled_ruling" });
      }
      const rid = String(b.id || ("R" + String(++rulingSeq).padStart(3, "0")));
      rulings[rid] = { id: rid, verbatim, receiver: String(b.receiver || id.keyName), ts: nowStr(), source_post_id: source || null, readback: readback || null };
      saveRulings();
      return sendJson(res, 200, { ok: true, ruling: rulings[rid] });
    }
    // GATE locks (T-20261105-05 #3) —— v4.4 证据分级重写（2026-11-05）
    // 旧口径：armed = (拒绝条数 > 0)。问题：拒绝是测试自己打的，等于自验。
    // 新口径：armed = (该闸辖域内出现过真实流量) && (真实流量上的拒绝 >= 1)。
    //   测试注入的拒绝 单列，永不参与武装判定；
    //   旧记录没有 kind 字段 ⇒ 归 unclassified，同样不算证据（分不清真伪的，就不当证据）。
    //   有真实流量但一次没拒 ⇒ claim="pass-through only"，仍是未证明。
    if (p === "/locks") {
      // v4.6：/api 一直把 locks 列在 token_required 里，代码却没校验——文档与行为不符。
      // 按文档收口（全部真实客户端都带令牌：ui.html、hub2 插件、两套 watch、冒烟脚本），不改文档去迁就漏洞。
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const rs = refusalStats();
      const tr = trafficStats();
      const note = "evidence rule v4.4: armed = (exercised on production traffic) AND (production refusals >= 1). test_injected and unclassified refusals are listed but never count. Real traffic with zero refusals = 'pass-through only' = unproven.";
      const mk = (name, scope, check) => {
        const r = rs[name] || { count: 0, prod: 0, test: 0, unclassified: 0, last: null, last_prod: null };
        const exercised = scope === "job" ? tr.prod_job : tr.prod_total;  // v4.4.1: 只认非测试流量
        return {
          evidence_class: "counted",
          armed: !!(exercised > 0 && r.prod > 0),
          claim: r.prod > 0 ? "armed" : exercised > 0 ? "pass-through only (real traffic, zero production refusals)" : "unexercised (no production traffic)",
          check,
          refusals: r.count, production_refusals: r.prod, test_injected_refusals: r.test, unclassified_refusals: r.unclassified,
          exercised_on: { scope, posts: exercised },
          last_refusal: r.last, last_production_refusal: r.last_prod, note,
        };
      };
      const gates = {
        identity: mk("identity", "any", "explicit from != token owner -> 403 (rev2, single implementation now in /post; old duplicate removed); omitted from -> stamped from_source:token-inferred"),
        "job-fields": mk("job-fields", "job", "type=job requires exactly one RULING:/DEFAULT: line -> 403"),
        locks: { evidence_class: "self_evident", armed: true, claim: "served", armed_note: "serving this row IS the evidence — no refusal form exists for this endpoint", check: "this endpoint", refusals: 0, production_refusals: 0, test_injected_refusals: 0, unclassified_refusals: 0, note },
        "ledger-id": mk("ledger-id", "job", "RULING id must resolve in rulings.json -> 403; single writer dsh-seat-a, READBACK enforced"),
        "one-pager": mk("one-pager", "job", "type=job must carry GOAL:/CANON:/INPUT:/NOTOUCH:/A1:/A2:/TIMEOUT: -> missing -> 403 with names"),
        cursor_safety: { evidence_class: "behavioral", armed: false, claim: "behavioral (no refusal form exists)", check: "pull does not advance the watermark; armed requires the crash-injection rerun file, never a refusal count", refusals: 0, production_refusals: 0, test_injected_refusals: 0, unclassified_refusals: 0, note },
        utf8: mk("utf8", "any", "U+FFFD in body -> 403"),
        // v4.6 新闸：query 参数按字节自解。GBK 字节能解则自动恢复并盖 query_encoding（不拒），
        // 既非 UTF-8 也非 GB18030 的字节才 400。历史病灶：Windows 命令行默认发 GBK，
        // 旧板用 new URL() 强解 → /search 静默返回错结果（712 条命中报 0 条），无人察觉。
        "query-encoding": mk("query-encoding", "any", "query bytes neither valid UTF-8 nor GB18030 -> 400; recoverable GBK is auto-decoded and stamped query_encoding:gb18030-recovered instead of refused"),
        // v4.8 新闸：/report 空路径拒收。v4.6 对损坏路径是「收下打标」，本闸只拒「什么都没说」的空路径。
        "report-empty-path": mk("report-empty-path", "report", "/report with empty/missing path -> 403 (T-20261105-11: manual report without path measured bytes=0, ledger showed fake empty delivery); damaged-but-nonempty paths remain pass-through with path_suspect per v4.6"),
      };
      // 通道缺口（2026-11-05 实测最大的一处，此前不属于任何闸）：真实派单以 type=chat 发出时，
      // job-fields / ledger-id / one-pager 三闸一次也看不到它。这里只做**测量**，不做拦截——
      // 拦截会误伤历史合法形态；先把盲区量出来，再决定要不要立类型。
      gates["channel-gap"] = {
        evidence_class: "observational",
        armed: tr.prod_dispatch_in_chat > 0,
        claim: "measured, not gated",
        check: "a chat post carrying a TASK:/DELIVERABLE: block is stamped dispatch_in_chat:true and counted here; it is NOT covered by the three job gates — this number is the size of the blind spot",
        refusals: 0, production_refusals: 0, test_injected_refusals: 0, unclassified_refusals: 0,
        dispatch_in_chat: tr.dispatch_in_chat, note,
      };
      // v4.5 room-gap：chat 帖发往未注册房间的盲区测量（房间注册表 GET /rooms）。只量不拦——立闸（register-or-403）留给后任裁决。
      gates["room-gap"] = {
        evidence_class: "observational",
        armed: tr.prod_unregistered_topic > 0,
        claim: "measured, not gated",
        check: "chat posts to unregistered topics are stamped room_unregistered:true and counted here; room registry lives at GET /rooms; upgrade path is register-or-403, decision deliberately left open",
        refusals: 0, production_refusals: 0, test_injected_refusals: 0, unclassified_refusals: 0,
        unregistered_topic_posts: tr.unregistered_topic, prod_unregistered_topic_posts: tr.prod_unregistered_topic, note,
      };
      // v4.9 借鉴二·2.3：两条**只观察、绝不拦截**的度量（evidence_class=observational、observe:true、armed:false）。
      // 纪律：它们不是闸——不产生任何 403、不写 refusalStats、不改任何既有行的语义。
      // 前面 channel-gap / room-gap 已经立了「只量不拦」的先例，这两行照同一体例。
      const chained = messages.filter((m) => typeof m.chain_depth === "number");
      gates["chain"] = {
        evidence_class: "observational", observe: true, armed: false,
        claim: "measured, not gated",
        check: "chain_depth is stamped at appendMessage (the single exit for ALL message kinds: post, receipt, start, report, verify, revoke, alert) by walking caused_by upwards (one hop per ancestor: citing a root message directly = 1), capped at " + CHAIN_MAX_DEPTH + " levels; broken / cyclic / missing parent -> chain_broken:true. This row only measures: it never rejects a post and never adds an HTTP error.",
        samples: chained.length,
        max_depth: chained.reduce((a, m) => Math.max(a, m.chain_depth), 0),
        deeper_than_3: chained.filter((m) => m.chain_depth > 3).length,
        broken: messages.filter((m) => m.chain_broken).length,
        note,
      };
      const PAIR_WINDOW_S = Number(process.env.PAIR_WINDOW_S || 3600);
      const PAIR_ALERT = Number(process.env.PAIR_ALERT || 30);
      const pairCut = nowMs() - PAIR_WINDOW_S * 1000;
      const pairCount = {};
      for (const m of messages) {
        if (m.type !== "chat") continue;
        const ts = Date.parse(String(m.ts || "").replace(" ", "T") + "+08:00");
        if (isNaN(ts) || ts < pairCut) continue;
        const toK = Array.isArray(m.to) ? m.to.join(",") : String(m.to || "");
        const k = String(m.from || "?") + "→" + toK;
        pairCount[k] = (pairCount[k] || 0) + 1;
      }
      const pairTop = Object.entries(pairCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([pair, count]) => ({ pair, count }));
      gates["pair-rate"] = {
        evidence_class: "observational", observe: true, armed: false,
        claim: "measured, not gated",
        check: "counts type=chat posts per from→to pair inside a sliding window (default 3600s). Going over the threshold only shows up in this row — there is no rate limit and no rejection anywhere on the write path.",
        window_s: PAIR_WINDOW_S, threshold: PAIR_ALERT,
        pairs_seen: Object.keys(pairCount).length,
        top5: pairTop,
        over_threshold: pairTop.filter((p) => p.count > PAIR_ALERT).map((p) => p.pair),
        note,
      };
      return sendJson(res, 200, { ok: true, since: "2026-11-05T03:55+08:00 rev:evidence-v4.4.1", evidence_rule: "v4.4", gates, traffic: tr, note });
    }
    if (p === "/inbox") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      let since = Q.params.since; const hasSince = since !== undefined;
      since = Number(since || 0) || 0;
      // GATE cursor-safety (T-20261105-05 #4): a pull never advances the watermark; explicit ack/mark only
      if (!hasSince) { since = cursors[cursorKey(id)] || 0; }
      const limit = Math.max(1, Math.min(500, Number(Q.params.limit || 200)));
      // v4.5：?topic= 服务端过滤（MCP hub_inbox 一直在发这个参数，旧板静默忽略）＋二分定位 since（替代全量 filter）
      const topicF = Q.params.topic;
      const start = firstIdxAfter(since);
      const list = []; let overflow = false;
      if (topicF) {
        for (let i = start; i < messages.length; i++) {
          if ((messages[i].topic || "#大群") !== topicF) continue;
          if (list.length >= limit) { overflow = true; break; }
          list.push(messages[i]);
        }
      } else {
        const end = Math.min(messages.length, start + limit);
        list.push(...messages.slice(start, end));
        overflow = end < messages.length;
      }
      const lastId = list.length ? list[list.length - 1].id : since;
      const ck = cursors[cursorKey(id)] || 0;
      const warn = hasSince ? undefined : "watermark not advanced (pull is read-only): pass since=<next_since>, advance explicitly via /ack — gate=cursor-safety";
      return sendJson(res, 200, { ok: true, ...(warn ? { warning: warn } : {}), ...(topicF ? { topic: topicF } : {}), ...(Object.keys(Q.encodings).length ? { query_encoding: Q.encodings } : {}), messages: list, unread: messages.filter((m) => m.id > ck).length, last_id: meta.lastId, cursor: ck, has_more: overflow, next_since: lastId });
    }
    if (p === "/post" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b);
      const isTest = isTestRequest(b, b.text);
      if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      // GATE identity (T-20261105-05 #1 rev2) —— v4.4 起为**唯一**实现（identity() 里那份重复判定已删，
      // 原因见 identity() 注释：旧判定先 403，本闸永不可达）。显式 from 必须等于 display 或 keyName；
      // 缺省 from 放行并盖 from_source:"token-inferred"。
      const wantFrom = String(b.from || "").trim();
      const fromSource = wantFrom ? "explicit" : "token-inferred";
      if (wantFrom && wantFrom !== id.display && wantFrom !== id.keyName) { logRefusal("identity", "mismatch " + wantFrom, isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "from/token mismatch: got '" + wantFrom + "' but token owns '" + id.keyName + "/" + id.display + "' (gate=identity)", gate: "identity" }); }
      const cid = String(b.client_msg_id || "");
      const dup = dedupe(id.client, cid);
      if (dup) return sendJson(res, 200, { ok: true, id: dup, dup: true });
      const text = String(b.text || "").trim();
      if (!text) return sendJson(res, 400, { ok: false, error: "text required" });
      // GATE utf8 (T-20261105-05 #5): damaged bytes never enter the board (F7); fence exemption to follow
      if (text.includes("�")) { logRefusal("utf8", "U+FFFD in body", isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "text contains U+FFFD (damaged bytes) — post rejected; use a UTF-8 file-based posting tool (gate=utf8)" , gate: "utf8"}); }
      const TYPE_MAP = { notice: "chat", intel: "chat", decision: "chat", chat: "chat", job: "job", contract: "job", ack: "receipt", receipt: "receipt", report: "report", alert: "alert", verify: "verify" };
      const type = TYPE_MAP[String(b.type || "chat").toLowerCase()] || "chat";
      // v4.4 通道测量：真实派单以 chat 形态发出时，job 三闸看不到它。这里只测量、不拦截（测量进 traffic.ndjson，/locks 汇总成 channel-gap）。
      const isDispatchShape = type === "chat" && /^(TASK[:：]|DELIVERABLE[:：])/m.test(text);
      // v4.5 topic 清洗：乱码（U+FFFD/控制符，实测 GBK 产物 12 条）回落 #大群 盖 topic_repaired；未注册房盖 room_unregistered（room-gap 只量不拦）
      const tsan = sanitizeTopic(b.topic || b.room || "#大群");
      let topic = tsan.topic;
      const topicRepaired = tsan.repaired;
      const topicUnregistered = type !== "job" && !rooms[topic];
      let topicRequested = null; // job 帖被改道任务房时，原请求 topic 留痕
      logTraffic(type, type === "job", { dispatch_in_chat: isDispatchShape, test: isTest, by: id.keyName, unregistered_topic: topicUnregistered });
      // GATE job-fields (T-20261105-05 #2): dispatch/freeze-lift semantics in a job post must cite exactly one RULING:/DEFAULT: line
      // T-20261105-07 fix: gate scope is type === "job" itself (spec said so; the keyword sub-condition was an
      // unjustified narrowing that let a complete task{} job post with zero one-pager lines through — #1555/#1560)
      if (type === "job") {
        const cites = (text.match(/^(RULING:|DEFAULT:)\s*\S+/gm) || []).length;
        if (cites !== 1) { logRefusal("job-fields", "cites=" + cites, isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "job post requires exactly one RULING: or DEFAULT: line (found " + cites + ", gate=job-fields)", gate: "job-fields" }); }
        // GATE ledger-id (T-20261105-06 #4): a RULING citation must resolve to an entry in the rulings ledger
        const mr = text.match(/^RULING:\s*#?(\S+)/m);
        if (mr) {
          const rid = mr[1];
          if (!rulings[rid]) { logRefusal("ledger-id", "unknown id " + rid, isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "RULING cites ledger id '" + rid + "' which does not exist in rulings.json (gate=ledger-id)", gate: "ledger-id" }); }
        }
        // GATE one-pager (T-20261105-07 #1): form check only — the seven one-pager lines must exist; no semantics judged
        const NEED = ["GOAL:", "CANON:", "INPUT:", "NOTOUCH:", "A1:", "A2:", "TIMEOUT:"]; // RULING/DEFAULT covered by the two gates above
        const missing = NEED.filter((k) => !new RegExp("^" + k, "m").test(text));
        if (missing.length) { logRefusal("one-pager", "missing " + missing.join(","), isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "job post missing one-pager lines: " + missing.join(" ") + " (gate=one-pager)", gate: "one-pager", missing }); }
      }
      const to = (Array.isArray(b.to) ? b.to : String(b.to || "").split(",")).map((s) => String(s).trim()).filter(Boolean);
      const KNOWN = new Set();
      for (const t of TOKENS.values()) { KNOWN.add(t.name); KNOWN.add(t.display); }
      const badTo = to.filter((x) => x !== "all" && !KNOWN.has(x));
      if (badTo.length) return sendJson(res, 400, { ok: false, error: "未知收件人: " + badTo.join(","), suggestions: [...KNOWN].filter((x) => x !== "all") });
      // v4.3.1 /post 的 report 分支此前不收件人校验：任何端可给任何单报交付（今晚 path="" bytes=0 假绿事件的入口）。
      // 补报口子打开前先缝上：不是该单收件人，403 且不进台账。
      if (type === "report") {
        const pre = findTask(b, text);
        if (pre && !recipientOk(id, pre)) { pre.history.push({ at: nowStr(), ev: "wrong_recipient_report", by: id.display, via: "post" }); saveTasks(); return sendJson(res, 403, { ok: false, error: "not your task", to: pre.to }); }
        // v4.5：经 /post 的 report 帖也聚任务房（与 /report 端点一致），原 topic 留痕
        if (pre && pre.room && topic !== pre.room) { topicRequested = topic; topic = pre.room; }
      }
      const tNo = b.task && b.task.no ? String(b.task.no).trim() : "";
      let priorTask = null;
      if (type === "job") {
        if (!tNo) return sendJson(res, 400, { ok: false, error: "job 必须带 task.no" });
        if (!to.length) return sendJson(res, 400, { ok: false, error: "job 必须指定收件人 to" });
        if (to.length === 1 && to[0] === "all") return sendJson(res, 400, { ok: false, error: "job 不能只发 all（没人会接）" });
        if (!b.task.deadline) return sendJson(res, 400, { ok: false, error: "job 必须带 task.deadline" });
        if (!b.task.deliverable) return sendJson(res, 400, { ok: false, error: "job 必须带 task.deliverable" });
        const badDeliv = badPath(b.task.deliverable);
        if (badDeliv) { logRefusal("utf8", "task.deliverable " + badDeliv, isTest ? "test" : "production"); return sendJson(res, 403, { ok: false, error: "task.deliverable 路径已损坏：" + badDeliv + " —— 这种路径下的交付永远无法核验。请改用 UTF-8 的文件式发帖工具，不要在命令行里手打中文路径。(gate=utf8)", gate: "utf8", field: "task.deliverable", detail: badDeliv }); }
        const old = tasks[tNo];
        priorTask = old;
        if (old && !["failed", "revoked"].includes(old.state)) return sendJson(res, 409, { ok: false, error: "task.no 已存在且未终结", state: old.state });
        // v4.5 路由：job 帖一律落任务房 #<task.no>（作者 #1511「全挤大群」的根治；指挥 #1539 已自我规定 job 进讨论组频道）。
        // 原请求 topic 留痕在 topic_requested，不 403、不丢信息。
        topicRequested = topic;
        topic = ensureTaskRoom(tNo, b.task.deliverable, id.display);
      }
      // v4.9.1②：链深打点已挪进 appendMessage（唯一出口），此处不再单独算——否则自动帖（receipt/verify/…）
      // 永远漏量。纪律不变：只量不拦、算不出来就不写字段、断链只盖 chain_broken:true、从不拒帖。
      const msg = appendMessage({
        from: id.display, from_source: fromSource, client: id.client, principal: id.principal, instance: id.instance,
        to: to.length ? to : ["all"], topic, type, priority: String(b.priority || "normal"), text,
        reply_to: b.reply_to ?? null, caused_by: b.caused_by ?? null, client_msg_id: cid || null,
        ...(isDispatchShape ? { dispatch_in_chat: true } : {}),
        ...(isTest ? { test_artifact: true } : {}),
        ...(topicRepaired ? { topic_repaired: true } : {}),
        ...(topicUnregistered ? { room_unregistered: true } : {}),
        ...(topicRequested ? { topic_requested: topicRequested } : {}),
        task: b.task ? { no: tNo, deadline: b.task.deadline, deliverable: String(b.task.deliverable), asset: !!b.task.asset } : null,
      });
      rememberPost(id.client, cid, msg.id);
      if (type === "job") {
        const prior = priorTask ? (priorTask.prev || []).concat([{ ...priorTask, prev: undefined }]) : [];
        tasks[tNo] = {
          no: tNo, msg_id: msg.id, from_client: id.client, from_display: id.display, from_endpoint: id.keyName, to,
          deadline: b.task.deadline, deliverable: String(b.task.deliverable), asset: !!b.task.asset,
          state: "dispatched", created_ts: nowMs(), created_at: nowStr(), accept: null, start: null, report: null, verify: null, history: [],
          round: priorTask ? (priorTask.round || 1) + 1 : 1, prev: prior, late: 0, room: topic,
          ...(isTest ? { test_artifact: true, history0: "test artefact — excluded from red lights and alerts" } : {}),
        };
        saveTasks();
      }
      const linked = (type === "receipt" || type === "report") ? findTask(b, text) : null;
      const recoverable = !!(linked && type === "report" && TERMINAL.includes(linked.state) && REPORT_RECOVERABLE.has(linked.state));
      const late = !!(linked && TERMINAL.includes(linked.state) && !recoverable);
      if (late) {
        linked.late = (linked.late || 0) + 1;
        linked.history.push({ at: nowStr(), ev: "late_" + type + "_ignored", by: id.display, byClient: id.client });
        saveTasks();
        appendMessage({ from: SYSTEM_FROM, client: "system", principal: "system", instance: "", to: [id.display], topic: linked.room || "#大群", type: "alert", priority: "normal", text: "忽略迟到回执 TASK:" + linked.no + "（任务已是 " + linked.state + "）", reply_to: null, caused_by: linked.msg_id });
      }
      if (linked && !late && type === "receipt" && !linked.accept) {
        linked.accept = { at: nowStr(), by: id.display, client: id.client, instance: id.instance, via: "post" };
        linked.history.push({ at: nowStr(), ev: "accept", by: id.display });
        setState(linked, "accepted");
      }
      const repFromP = linked ? linked.state : "";
      if (linked && recoverable) linked.late = (linked.late || 0) + 1;
      if (linked && !late && type === "report") {
        const fp = String(b.path || (b.task && b.task.path) || ""); const bytes = Number(b.bytes || 0);
        const mt = Number(b.mtime || 0) || (b.mtime ? new Date(String(b.mtime)).getTime() : 0);
        const dl = deadlineMs(linked.deadline);
        // v4.9：与 POST /report 同构地累积到 linked.reports（刻意扩展——两处都写 t.report，
        // 只修一处会让「/post 报一次 + /report 再报一次」的 task 在 deliverables 里**静默丢掉第一份**，
        // 两个视图（/tasks 与 /recheck）也会各说各话）。字段形状保持本分支原样，不补 path_suspect。
        // checks.back_report 维持本分支原有判据 recoverable，不因"上报≥2 次"改变（同 /report 的理由）。
        const costEntryP = normalizeCost(b.cost);
        // atStr 只取一次：at（秒级串）与 history 的 at 必须由构造保证同值，否则 reportCountOf 的
        // 并集去重会退化成「同一次上报算两次」（见 reportCountOf 上方纪律注释）。
        const atStrP = nowStr();
        const reportEntryP = {
          at: atStrP, ts: nowMs(), path: fp, bytes, mtime: b.mtime || "", sha256: String(b.sha256 || ""), source: String(b.source || "manual"),
          ...(costEntryP ? { cost: costEntryP, cost_source: "self" } : {}),
          back: recoverable,
          checks: { version_ok: linked.asset ? VERSION_RE.test(fp) : true, bytes_ok: bytes > 0, mtime_in_window: mt ? mt > linked.created_ts && (!dl || mt <= dl) : null, back_report: recoverable },
        };
        linked.report = reportEntryP;
        pushReport(linked, reportEntryP);
        linked.report_ts = nowMs();
        if (!linked.accept) { linked.accept = { at: nowStr(), by: id.display, client: id.client, implied: true }; }
        linked.history.push({ at: atStrP, ev: "report", by: id.display, path: fp, bytes, source: String(b.source || "manual") });
        if (recoverable) linked.history.push({ at: atStrP, ev: "report_backfill", by: id.display, from_state: repFromP, to_state: "reported", late: linked.late, via: "post" });
        setState(linked, "reported"); saveTasks();
        if (recoverable) taskAlert(linked, "TASK:" + linked.no + " 补报已收（" + repFromP + " → reported，bytes=" + bytes + "），待派单方复核");
      }
      return sendJson(res, 200, { ok: true, id: msg.id, ts: msg.ts, topic, type, task_no: tNo || undefined });
    }
    // ── v4.9.2（2.7）临期/逾期清单：口径与 sweep 同源（deadlineMs + windowsFor），不做第二套时间语义。
    if (p === "/deadlines" && req.method === "GET") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const now = nowMs();
      const rows = Object.values(tasks).filter((t) => !t.test_artifact).map((t) => {
        const dl = deadlineMs(t.deadline);
        const w = windowsFor(t);
        return { no: t.no, state: t.state, to: t.to, deadline: t.deadline || "", remaining_s: dl ? Math.round((dl - now) / 1000) : null, overdue: !!(dl && dl < now), accept_s: w.accept, start_s: w.start, report_grace_s: REPORT_GRACE, verify_s: VERIFY_WINDOW, reported_at: (t.report && t.report.at) || null };
      }).filter((r) => ["dispatched", "accepted", "started", "reported", "blocked", "overdue"].includes(r.state)).sort((a, b) => (a.remaining_s === null ? 1e15 : a.remaining_s) - (b.remaining_s === null ? 1e15 : b.remaining_s));
      return sendJson(res, 200, {
        ok: true, server_time: nowStr(), now_ms: now,
        counts: { rows: rows.length, overdue: rows.filter((r) => r.overdue).length, due_1h: rows.filter((r) => r.remaining_s !== null && r.remaining_s >= 0 && r.remaining_s <= 3600).length, due_6h: rows.filter((r) => r.remaining_s !== null && r.remaining_s >= 0 && r.remaining_s <= 21600).length },
        rows,
        note: "remaining_s/deadline use the same deadlineMs() and sweep windows as the sweeper; negative remaining_s = overdue. Rows include in-flight + blocked + already-overdue states (overdue rows stay listed until closed).",
      });
    }
    // ── v4.9.2（2.2）blocked：执行方缺料/受阻，等派单方指令。只允许在途单报；收件方（执行侧）才能报。
    if (p === "/block" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      if (!["dispatched", "accepted", "started"].includes(t.state)) return sendJson(res, 409, { ok: false, error: "only in-flight tasks can be blocked", state: t.state });
      const isDispatcher = t.from_endpoint ? id.keyName === t.from_endpoint : id.client === t.from_client;
      if (isDispatcher || !recipientOk(id, t)) return sendJson(res, 403, { ok: false, error: "only the assignee may report blocked", to: t.to });
      const reason = String(b.reason || "");
      t.blocked = { at: nowStr(), by: id.display, reason };
      t.history.push({ at: nowStr(), ev: "block", by: id.display, reason });
      setState(t, "blocked", reason || "blocked"); saveTasks();
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: id.instance, to: [t.from_display], topic: t.room || "#大群", type: "alert", priority: "normal", text: "TASK:" + no + " 执行方报阻塞（" + (reason || "未写原因") + "），等指令", reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    // ── v4.9.2（2.2）declined：执行方明确拒接（终态；不给复活口，派单方如需重来请用新任务号）。
    if (p === "/decline" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      if (!["dispatched", "accepted", "started"].includes(t.state)) return sendJson(res, 409, { ok: false, error: "only in-flight tasks can be declined", state: t.state });
      const isDispatcher = t.from_endpoint ? id.keyName === t.from_endpoint : id.client === t.from_client;
      if (isDispatcher || !recipientOk(id, t)) return sendJson(res, 403, { ok: false, error: "only the assignee may decline", to: t.to });
      const reason = String(b.reason || "");
      t.declined = { at: nowStr(), by: id.display, reason };
      t.history.push({ at: nowStr(), ev: "decline", by: id.display, reason });
      setState(t, "declined", reason || "declined"); saveTasks();
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: id.instance, to: [t.from_display], topic: t.room || "#大群", type: "alert", priority: "normal", text: "TASK:" + no + " 执行方拒接（" + (reason || "未写原因") + "）", reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    if (p === "/accept" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      if (TERMINAL.includes(t.state)) { t.history.push({ at: nowStr(), ev: "late_accept_ignored", by: id.display }); saveTasks(); return sendJson(res, 409, { ok: false, error: "task is terminal", state: t.state }); }
      if (!recipientOk(id, t)) { t.history.push({ at: nowStr(), ev: "wrong_recipient_accept", by: id.display }); saveTasks(); return sendJson(res, 403, { ok: false, error: "not your task", to: t.to }); }
      if (t.accept) return sendJson(res, 409, { ok: false, error: "already accepted", by: t.accept.by });
      t.accept = { at: nowStr(), by: id.display, client: id.client, instance: String(b.session_id || "") };
      t.history.push({ at: nowStr(), ev: "accept", by: id.display });
      setState(t, "accepted"); saveTasks();
      if (!b.silent) appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: String(b.session_id || ""), to: [t.from_display], topic: t.room || "#大群", type: "receipt", priority: "normal", text: "已受理 TASK:" + no + (b.session_id ? " 会话 " + b.session_id : ""), reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    if (p === "/start" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      // v4.3.2（作者 2026-11-01 批）：no_start = 「受理后没开工」，不是「干过活失败」。
      // 只对这一种终态开一次「重新开工」口子，且必须从未 start（t.start 为空），
      // 重新开工后若再停摆只会走 overdue，不会回到 no_start，因此无法反复洗单。
      const recoverStart = t.state === "no_start" && !t.start;
      // v4.9.2（2.2）：blocked 是"缺料等指令"的终态，收件方补料后可 /start 复活（不占 no_start 的一次性口子）。
      const recoverBlocked = t.state === "blocked";
      // v4.3.5（作者 2026-11-02 令）：空 session_id 不得覆盖已有的非空值
      const prevSid = (t.start && t.start.session_id) || "";
      const sidNow = String(b.session_id || "").trim() || prevSid;
      if (TERMINAL.includes(t.state) && !recoverStart && !recoverBlocked) { t.history.push({ at: nowStr(), ev: "late_start_ignored", by: id.display }); saveTasks(); return sendJson(res, 409, { ok: false, error: "task is terminal", state: t.state }); }
      if (!recipientOk(id, t)) { t.history.push({ at: nowStr(), ev: "wrong_recipient_start", by: id.display }); saveTasks(); return sendJson(res, 403, { ok: false, error: "not your task", to: t.to }); }
      if (recoverBlocked) {
        t.blocked_recovered = (t.blocked_recovered || 0) + 1;
        if (t.room) { ensureTaskRoom(t.no); t.room_archived = false; }
        t.history.push({ at: nowStr(), ev: "start_after_blocked", by: id.display, from_state: "blocked", session_id: sidNow, reason: String(b.reason || "") });
      }
      if (recoverStart) {
        t.late = (t.late || 0) + 1;
        t.no_start_recovered = true;
        // v4.5：no_start 重开工 = 任务复活，任务房从归档拉回
        if (t.room) { ensureTaskRoom(t.no); t.room_archived = false; }
        t.history.push({ at: nowStr(), ev: "start_after_no_start", by: id.display, from_state: t.state, session_id: sidNow });
      }
      if (!t.accept) t.accept = { at: nowStr(), by: id.display, client: id.client, implied: true };
      t.start = { at: nowStr(), by: id.display, session_id: sidNow };
      t.history.push({ at: nowStr(), ev: "start", by: id.display, session_id: sidNow });
      setState(t, "started"); saveTasks();
      if (recoverStart) taskAlert(t, "TASK:" + no + " 已从 no_start 重新开工（第 " + t.late + " 次迟到痕迹，会话 " + String(b.session_id || "-") + "），本条留痕");
      if (recoverBlocked) taskAlert(t, "TASK:" + no + " 已从 blocked 恢复开工（会话 " + String(b.session_id || "-") + "），本条留痕");
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: String(b.session_id || ""), to: [t.from_display], topic: t.room || "#大群", type: "receipt", priority: "normal", text: "已开工 TASK:" + no + (b.session_id ? " 会话 " + b.session_id : ""), reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    if (p === "/report" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      const recover = TERMINAL.includes(t.state) && REPORT_RECOVERABLE.has(t.state);
      if (TERMINAL.includes(t.state) && !recover) { t.history.push({ at: nowStr(), ev: "late_report_ignored", by: id.display }); saveTasks(); return sendJson(res, 409, { ok: false, error: "task is terminal", state: t.state }); }
      if (!recipientOk(id, t)) { t.history.push({ at: nowStr(), ev: "wrong_recipient_report", by: id.display }); saveTasks(); return sendJson(res, 403, { ok: false, error: "not your task", to: t.to }); }
      // v4.8.0 GATE report-empty-path：空路径报告一律拒收（作者 2026-11-05 批准）。
      // 与 v4.6 对 badPath 不拦（工作在、字符串伤 → 收下打 path_suspect）刻意不同：空路径什么都没说，
      // 收下只会产出一条永远核不动的 reported——生产 T-20261105-11 就是手动 report 未带 path，
      // 板按空路径测得 bytes=0，台账呈现「空交付」假象，与「报漏了」无法区分。
      // 位置：收件人校验之后、任何状态变更（补报复活/late 计数/ensureTaskRoom）之前，拒收不留半套副作用。
      if (!String(b.path || "").trim()) {
        logRefusal("report-empty-path", "no=" + no + " source=" + String(b.source || "manual"), TEST_NO_RE.test(no) ? "test" : "production");
        return sendJson(res, 403, { ok: false, error: "/report 需要非空绝对路径（收到 path=''）：交付路径必填，带上完整绝对路径重发。空报告只会产出一条永远核不动的 reported 状态。(gate=report-empty-path)", gate: "report-empty-path" });
      }
      const repFrom = t.state;
      // v4.5：补报 = 任务复活（no_ack/overdue → reported），任务房从归档拉回
      if (recover && t.room) { ensureTaskRoom(t.no); t.room_archived = false; }
      if (recover) t.late = (t.late || 0) + 1;
      const src = String(b.source || "manual");
      const fp = String(b.path || ""); const bytes = Number(b.bytes || 0);
      const mt = Number(b.mtime || 0) || (b.mtime ? new Date(String(b.mtime)).getTime() : 0);
      const dl = deadlineMs(t.deadline);
      // v4.6：上报路径同样可能是命令行吃过的残骸（生产 T-20261102-10/-14 就是从 /report 进来的）。
      // 这里不 403：上报是已完成工作的证据，拒掉等于把劳动一起丢掉，重跑一次比派单一贵得多。
      // 所以收下并当场打标记——不必等谁去跑 /recheck 全量扫，台账自己就说「这条永远核不动」。
      // v4.9：t.reports 累积全部上报；t.report 仍是「最后一次」，字段与语义一字未动（老消费者零改动）。
      // 纪律（对抗席实证推翻我方初版，2026-11-10 采纳）：**不许**把 checks.back_report 的判据从 recover
      // 改成「已有更早上报」。上报≥2 次是常态（实测 34 单，改路径/换版本的重报占多数），真补报只有
      // 5 例（history 里的 report_backfill 事件）；改成 >1 会造 6.8× 假阳性，且 data/ 不随代码回滚，
      // 改写既有字段语义比视图少一条更糟。所以 back_report 原样保留 = recover，本次是否补报另立新字段 back。
      const costEntry = normalizeCost(b.cost);
      // atStr 只取一次（同上：at 与 history 的 at 必须同值，否则并集去重会把一次上报算两次）。
      const atStr = nowStr();
      const reportEntry = {
        at: atStr, ts: nowMs(), path: fp, bytes, mtime: String(b.mtime || ""), sha256: String(b.sha256 || ""), source: src,
        path_suspect: badPath(fp),
        ...(costEntry ? { cost: costEntry, cost_source: "self" } : {}),
        back: recover,
        checks: { version_ok: t.asset ? VERSION_RE.test(fp) : true, bytes_ok: bytes > 0, mtime_in_window: mt ? mt > t.created_ts && (!dl || mt <= dl) : null, back_report: recover },
      };
      t.report = reportEntry;
      pushReport(t, reportEntry);
      t.report_ts = nowMs();
      t.history.push({ at: atStr, ev: "report", by: id.display, path: fp, bytes, source: src });
      if (recover) t.history.push({ at: atStr, ev: "report_backfill", by: id.display, from_state: repFrom, to_state: "reported", late: t.late });
      if (!t.accept) t.accept = { at: nowStr(), by: id.display, client: id.client, implied: true };
      setState(t, "reported"); saveTasks();
      if (recover) taskAlert(t, "TASK:" + no + " 补报已收（" + repFrom + " → reported，bytes=" + bytes + "），待派单方复核");
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: id.instance, to: [t.from_display], topic: t.room || "#大群", type: "report", priority: "normal", text: "交付 TASK:" + no + "\n" + fp + "\nbytes=" + bytes + (b.sha256 ? " sha256=" + b.sha256 : ""), reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state, checks: t.report.checks });
    }
    if (p === "/verify" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || b.task_no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      if (t.from_endpoint) {
        if (id.keyName !== t.from_endpoint) return sendJson(res, 403, { ok: false, error: "only dispatcher may verify" });
      } else {
        if (id.client !== t.from_client) return sendJson(res, 403, { ok: false, error: "only dispatcher may verify" });
        t.history.push({ at: nowStr(), ev: "verify_legacy_client_rule", note: "task has no from_endpoint, fell back to client check" });
      }
      // v4.9.3：可验集 gate。可验 = {dispatched, accepted, started, reported, unverified}；
      // 409 集 = 其余全部 {verified, failed, revoked, blocked, declined, no_ack, no_start, overdue}。
      // failed 翻案走 revoke+重派（T-20261107-02 先例），红灯三态各有正规复活口（补报/start），无需 verify 直改。
      const VERIFIABLE = new Set(["dispatched", "accepted", "started", "reported", "unverified"]);
      if (!VERIFIABLE.has(t.state)) return sendJson(res, 409, { ok: false, error: "task state '" + t.state + "' is not verifiable; verifiable states are dispatched/accepted/started/reported/unverified. Failed/rejected tasks must go through /revoke+redispatch. Terminal red states have their own revival paths (back-report/start).", state: t.state });
      const ok = b.ok !== false;
      const atV = nowStr();
      const verifyEntry = { at: atV, ok, reason: String(b.reason || ""), by: id.display };
      t.verify = verifyEntry;
      // v4.9.2（2.9）：复核记录只增不减。以前 /revoke 会把 t.verify 抹成 null，一次撤销就销毁了历史复核证据。
      if (!Array.isArray(t.verifies)) t.verifies = [];
      t.verifies.push(verifyEntry);
      t.history.push({ at: atV, ev: "verify", ok, by: id.display, reason: String(b.reason || "") });
      setState(t, ok ? "verified" : "failed", ok ? "" : String(b.reason || "verify failed")); saveTasks();
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: id.instance, to: t.to, topic: t.room || "#大群", type: "verify", priority: "normal", text: "复核 TASK:" + no + " " + (ok ? "通过" : "不通过：" + String(b.reason || "")), reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    if (p === "/revoke" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const no = String(b.no || "").trim(); const t = tasks[no];
      if (!t) return sendJson(res, 404, { ok: false, error: "unknown task" });
      if (id.client !== t.from_client) return sendJson(res, 403, { ok: false, error: "only dispatcher may revoke" });
      // v4.9.2（2.9）：撤销不再抹掉复核记录 —— t.verify 保留，改记 revoked_from（当时状态+最后复核）。
      if (t.verify || t.state) t.revoked_from = { state: t.state, verify: t.verify || null };
      setState(t, "revoked", String(b.reason || "revoked"));
      t.history.push({ at: nowStr(), ev: "revoke", by: id.display, reason: String(b.reason || "") });
      appendMessage({ from: id.display, client: id.client, principal: id.principal, instance: id.instance, to: t.to, topic: t.room || "#大群", type: "alert", priority: "normal", text: "已撤销 TASK:" + no + (b.reason ? "（" + String(b.reason) + "）" : "") + "，请停止执行，勿再受理。", reply_to: null, caused_by: t.msg_id });
      return sendJson(res, 200, { ok: true, state: t.state });
    }
    if (p === "/tasks") {
      // v4.6：加令牌闸。旧实现无令牌即返回全量台账（含交付绝对路径、会话 UUID、sha256），
      // 实测从 WLAN 口 http://192.0.2.10:8800/tasks 可无凭据拉走 97 单。
      // 零破坏已核实：ui.html:692、qoder-watch:161、zcode-watch:141、dsh 桥 board() 全都带令牌。
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const openOnly = Q.params.open === "1";
      const list = Object.values(tasks).filter((t) => !openOnly || OPEN_STATES.includes(t.state));
      // v4.6：补 red / open 计数 —— MCP 插件 toolHubTasks 一直在读 r.red 做红灯显示，板从没返回过。
      // v4.7.0：计数与 actions 共用 OPEN_STATES/RED_STATES，红灯计数与卡片上的红灯是同一批。
      const live = list.filter((t) => !t.test_artifact);
      // actions 挂在浅拷贝上：直接写回 list 里的对象会把 actions 存进 tasks.json，污染台账。
      // v4.9：deliverables = 该任务已上报过的全部交付路径（去重、保序、当前最后一份在末尾）。
      // 纯增量键；t.deliverable 是**派单声明**的路径，语义一字未动（这单要交什么 ≠ 实际交了哪几件）。
      const out = list.map((t) => ({ ...t, deliverables: deliverablesOf(t), report_count: reportCountOf(t), actions: taskActions(t, id) }));
      return sendJson(res, 200, {
        ok: true, server_time: nowStr(), tasks: out,
        open: live.filter((t) => OPEN_STATES.includes(t.state)).length,
        red: live.filter((t) => RED_STATES.includes(t.state)).length,
      });
    }
    if (p === "/ack" && req.method === "POST") {
      const b = await body(req); const id = identity(req, b); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const mid = Number(b.id || b.msg_id || 0);
      if (mid > (cursors[cursorKey(id)] || 0)) { cursors[cursorKey(id)] = mid; saveCursors(); }
      return sendJson(res, 200, { ok: true, cursor: cursors[cursorKey(id)] });
    }
    if (p === "/search") {
      // v4.6 重写。旧实现两处硬伤（均实测）：
      //  ①说谎：messages.filter(...).slice(-100) 之后硬写 truncated:false。q=T-2026 真命中 1054、
      //    q=TASK 真命中 712，都只返回最后 100 条并声称完整——而且 slice(-100) 丢的是**早期**证据，
      //    任何席位做历史检索都会拿到"看起来完整"的残缺结果。
      //  ②形状不符：MCP 插件 toolHubSearch 读 r.results 当**数组**、r.total 当数字，板却把 results
      //    当数字、数组放 messages ⇒ hub_search 对 712 命中的查询一直显示「命中 0 条」（已复现）。
      //  现：results 与 messages 同时给数组（插件读前者、reconcile-watch.mjs:251 读后者），total 给真命中数，
      //  truncated/next_offset 诚实反映分页；新增 type/from/topic/since/order 过滤。
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const q = String(Q.params.q || "");
      const ql = q.toLowerCase();
      const fType = String(Q.params.type || "");
      const fFrom = String(Q.params.from || "");
      const fTopic = String(Q.params.topic || "");
      const since = Number(Q.params.since || 0) || 0;
      const limit = Math.max(1, Math.min(1000, Number(Q.params.limit || 100) || 100));
      const offset = Math.max(0, Number(Q.params.offset || 0) || 0);
      const hits = [];
      for (const m of messages) {
        if (since && m.id <= since) continue;
        if (fType && m.type !== fType) continue;
        if (fFrom && m.from !== fFrom && m.client !== fFrom) continue;
        if (fTopic && (m.topic || "#大群") !== fTopic) continue;
        if (ql && !String(m.text || "").toLowerCase().includes(ql)) continue;
        hits.push(m);
      }
      const total = hits.length;
      const ordered = String(Q.params.order || "desc") === "asc" ? hits : hits.slice().reverse();
      const page = ordered.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      const truncated = nextOffset < total;
      return sendJson(res, 200, {
        ok: true, query: q, filters: { ...(fType ? { type: fType } : {}), ...(fFrom ? { from: fFrom } : {}), ...(fTopic ? { topic: fTopic } : {}), ...(since ? { since } : {}) },
        total, results: page, messages: page, returned: page.length,
        limit, offset, order: String(Q.params.order || "desc"), truncated,
        ...(truncated ? { next_offset: nextOffset } : {}),
        ...(Object.keys(Q.encodings).length ? { query_encoding: Q.encodings } : {}),
        server_time: nowStr(),
      });
    }
    // ---------- v4.6 事实核验层（A）----------
    if (p === "/recheck") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const all = Q.params.all === "1";
      const no = String(Q.params.no || "").trim();
      let list;
      if (all) list = Object.values(tasks).filter((t) => t.report);
      else {
        if (!no) return sendJson(res, 400, { ok: false, error: "需要 ?no=<task.no> 或 ?all=1" });
        const t = tasks[no];
        if (!t) return sendJson(res, 404, { ok: false, error: "unknown task", no });
        list = [t];
      }
      const rows = list.map((t) => recheckOne(t));
      const withDrift = rows.filter((r) => r.drift.length);
      const byDrift = {};
      for (const r of withDrift) for (const d of r.drift) byDrift[d] = (byDrift[d] || 0) + 1;
      return sendJson(res, 200, {
        ok: true, scope: all ? "all_reported" : no, checked: rows.length,
        clean: rows.length - withDrift.length, drift_count: withDrift.length,
        drift_kinds: byDrift,
        // 只报有漂移的详情 + 全部行的摘要，避免 all=1 时响应体过大
        drift_rows: withDrift,
        // v4.9：all=1 只加 n_deliverables 计数——这行本来就是"压缩视图"（原注释明写怕响应体过大），
        // 把逐份核验数组塞进来会让 97 单的全量扫成倍膨胀。要看逐份详情走 ?no=<单号>。
        rows: all ? rows.map((r) => ({ no: r.no, state: r.state, drift: r.drift, actual_bytes: r.actual.bytes, actual_sha256: r.actual.sha256, n_deliverables: nDeliverablesOf(tasks[r.no] || {}) })) : rows,
        note: "board re-stat + re-hash the deliverable itself; drift = ledger claim vs disk fact. read-only, never writes the ledger, never judges pass/fail — that stays with the dispatcher.",
        server_time: nowStr(),
      });
    }
    // ---------- v4.6 浪费账本（D）----------
    if (p === "/waste") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const all = Object.values(tasks);
      const live = all.filter((t) => !t.test_artifact);
      const revoked = live.filter((t) => t.state === "revoked");
      const modes = {};
      const bump = (key, no, text) => {
        const m = (modes[key] = modes[key] || { key, label: (WASTE_RULES.find((r) => r.key === key) || { label: "未归类（原因文本不匹配任何判据）" }).label, count: 0, tasks: [], sample: null });
        m.count++; if (m.tasks.length < 12) m.tasks.push(no); if (!m.sample) m.sample = String(text || "").slice(0, 200);
      };
      for (const t of revoked) for (const k of classifyWaste(t.reason)) bump(k, t.no, t.reason);
      // 漏斗漏点：派了但没走到 verified 的每一档
      const funnel = {
        dispatched: live.length,
        never_accepted: live.filter((t) => !t.accept).length,
        accepted_never_started: live.filter((t) => t.accept && !t.start).length,
        started_never_reported: live.filter((t) => t.start && !t.report).length,
        reported_never_verified: live.filter((t) => t.report && !t.verify).length,
        verified: live.filter((t) => t.state === "verified").length,
        verify_rejected: live.filter((t) => t.verify && t.verify.ok === false).length,
        revoked: revoked.length,
      };
      // 告警噪声：v4.6 之前每条告警发两遍（派单方 + 执行方），这里量出历史重复对数作为推翻的证据
      const alerts = messages.filter((m) => m.type === "alert");
      const byText = {};
      for (const a of alerts) { const k = String(a.text || "").replace(/^【任务告警】/, "").slice(0, 60); (byText[k] = byText[k] || []).push(a); }
      let dupPairs = 0;
      for (const v of Object.values(byText)) {
        for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) {
          if (Math.abs(new Date(v[i].ts.replace(" ", "T") + "+08:00").getTime() - new Date(v[j].ts.replace(" ", "T") + "+08:00").getTime()) <= 5000) dupPairs++;
        }
      }
      return sendJson(res, 200, {
        ok: true,
        failure_modes: Object.values(modes).sort((a, b) => b.count - a.count),
        funnel,
        alerts: { total: alerts.length, duplicate_pairs_within_5s: dupPairs, note: "duplicate_pairs 是 v4.5 taskAlert 双发造成的历史存量；v4.6 起合并为一条多收件人，新增告警不再产生对" },
        rules: WASTE_RULES.map((r) => ({ key: r.key, label: r.label, pattern: String(r.re) })),
        note: "classification is keyword-based over free-text reasons written by the dispatcher at failure time; rules are listed so every bucket can be re-checked by hand.",
        server_time: nowStr(),
      });
    }
    // ---------- v4.6 作者视角（D）----------
    if (p === "/digest") {
      const id = identity(req, {}); if (id.error) return sendJson(res, 403, { ok: false, error: id.error });
      const hours = Math.max(1, Math.min(720, Number(Q.params.hours || 24) || 24));
      const cutoff = nowMs() - hours * 3600 * 1000;
      const tsOf = (m) => { const t = Date.parse(String(m.ts || "").replace(" ", "T") + "+08:00"); return isNaN(t) ? 0 : t; };
      const win = messages.filter((m) => tsOf(m) >= cutoff);
      // 各席动作
      const seats = {};
      for (const m of win) {
        const k = String(m.from || "?");
        const s = (seats[k] = seats[k] || { from: k, posts: 0, chars: 0, by_type: {} });
        s.posts++; s.chars += String(m.text || "").length; s.by_type[m.type] = (s.by_type[m.type] || 0) + 1;
      }
      const seatList = Object.values(seats).sort((a, b) => b.posts - a.posts);
      const totalPosts = win.length || 1;
      const dshPair = seatList.filter((s) => ["甲席", "乙席"].includes(s.from)).reduce((a, s) => a + s.posts, 0);
      // 红灯与待办
      const live = Object.values(tasks).filter((t) => !t.test_artifact);
      const red = live.filter((t) => ["no_ack", "no_start", "overdue", "unverified", "failed"].includes(t.state));
      const open = live.filter((t) => ["dispatched", "accepted", "started", "reported"].includes(t.state));
      const awaitVerify = live.filter((t) => t.state === "reported");
      // 事实漂移：按需开启（?facts=1）。recheckOne 会真读真算每个交付件，默认关掉，
      // 免得 UI 4 秒轮询把 65 个文件的读取+哈希压在单线程事件循环上。
      const wantFacts = Q.params.facts === "1";
      const rechecked = wantFacts ? live.filter((t) => t.report).map((t) => recheckOne(t)) : [];
      const drifted = rechecked.filter((r) => r.drift.length);
      // 闸门武装态：与 /locks 的 v4.4 证据规则同一判据（armed = 真实流量 && 生产拒绝>=1），不另立口径
      const rs = refusalStats(); const tr = trafficStats();
      const GATE_SCOPE = { identity: "any", "job-fields": "job", "ledger-id": "job", "one-pager": "job", utf8: "any", "query-encoding": "any" };
      const armedGates = [], unarmedGates = [];
      for (const [g, scope] of Object.entries(GATE_SCOPE)) {
        const exercised = scope === "job" ? tr.prod_job : tr.prod_total;
        ((exercised > 0 && ((rs[g] || {}).prod || 0) > 0) ? armedGates : unarmedGates).push(g);
      }
      // 房间分布（#1511「我在讨论组看不到消息」是否真被 v4.5 治好）
      const roomDist = {};
      for (const m of win) { const k = m.topic || "#大群"; roomDist[k] = (roomDist[k] || 0) + 1; }
      // v4.9①：多交付任务计数（"这单交了几件"以前在板面上答不出来，只能翻 history 手工数）。
      const nDeliv = live.filter((t) => nDeliverablesOf(t) > 1).length;
      // v4.9②：自报成本汇总。**自报 ≠ 引擎实测**——板测不到 token，只有上报方自己知道；
      // 所以这里只加总"带 cost 的上报"，并同时报出"没带 cost 的上报"条数，让两边人数得清。
      const costSelf = { tokens_in: 0, tokens_out: 0, seconds: 0, reports_with_cost: 0, reports_without_cost: 0 };
      for (const t of live) {
        for (const r of (Array.isArray(t.reports) ? t.reports : [])) {
          const c = (r && r.cost) || null;
          if (c && typeof c === "object") { costSelf.tokens_in += Number(c.tokens_in || 0); costSelf.tokens_out += Number(c.tokens_out || 0); costSelf.seconds += Number(c.seconds || 0); costSelf.reports_with_cost++; }
          else costSelf.reports_without_cost++;
        }
        // v4.9 之前的台账没有 t.reports：那次上报算"没带 cost"，不能假装它带了 0。
        if (!Array.isArray(t.reports) && t.report) costSelf.reports_without_cost++;
      }
      costSelf.seconds = +costSelf.seconds.toFixed(3);
      return sendJson(res, 200, {
        ok: true, window_hours: hours, server_time: nowStr(),
        n_deliverables: nDeliv,
        cost_self_total: costSelf,
        cost_note: "self-reported by the reporting side, NOT engine-measured; do not mix with measured cost. reports_without_cost counts reports that carried no cost field at all.",
        traffic: {
          posts: win.length,
          noise: {
            chat_ratio: +(win.filter((m) => m.type === "chat").length / totalPosts).toFixed(3),
            dsh_pair_share: +(dshPair / totalPosts).toFixed(3),
            human_posts: win.filter((m) => m.from === "human").length,
            alert_posts: win.filter((m) => m.type === "alert").length,
          },
          seats: seatList,
        },
        tasks: {
          open: open.map((t) => ({ no: t.no, state: t.state, to: t.to, deadline: t.deadline, age_min: Math.round((nowMs() - (t.created_ts || 0)) / 60000), n_deliverables: nDeliverablesOf(t) })),
          red: red.map((t) => ({ no: t.no, state: t.state, reason: t.reason, to: t.to, n_deliverables: nDeliverablesOf(t) })),
          awaiting_your_verify: awaitVerify.map((t) => ({ no: t.no, deliverable: t.deliverable, reported_at: t.report && t.report.at, n_deliverables: nDeliverablesOf(t) })),
        },
        facts: wantFacts ? {
          reported_tasks: rechecked.length,
          drift_count: drifted.length,
          drift: drifted.map((r) => ({ no: r.no, state: r.state, drift: r.drift, claimed_bytes: r.claimed.bytes, actual_bytes: r.actual.bytes })),
          note: "board re-hashed every reported deliverable itself; drift = ledger claim vs disk fact",
        } : { skipped: true, note: "pass ?facts=1 to have the board re-stat and re-hash every reported deliverable" },
        rooms: Object.entries(roomDist).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count, share: +(count / totalPosts).toFixed(3) })),
        rulings: { count: Object.keys(rulings).length, latest: Object.values(rulings).slice(-3) },
        gates: {
          armed: armedGates, unarmed: unarmedGates,
          production_traffic: { total: tr.prod_total, job: tr.prod_job, test_posts_excluded: tr.test_posts },
          note: "same v4.4 evidence rule as /locks: armed = exercised on production traffic AND production refusals >= 1. unarmed does not mean broken — it means unproven.",
        },
      });
    }
    if (p === "/" || p === "/ui") {
      try {
        const ui = fs.readFileSync(process.env.UI_FILE || path.join(process.cwd(), "ui.html"), "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        return res.end(ui);
      } catch { return sendJson(res, 404, { ok: false, error: "ui.html not found" }); }
    }
    if (p === "/ui_app.js") {
      try {
        const js = fs.readFileSync(path.join(process.cwd(), "ui_app.js"), "utf8");
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" });
        return res.end(js);
      } catch { return sendJson(res, 404, { ok: false, error: "ui_app.js not found" }); }
    }
    if (p === "/api") return sendJson(res, 200, { service: "board4", version: "4.9.3", endpoints: ["/health", "/me", "/inbox", "/post", "/accept", "/start", "/block", "/decline", "/report", "/verify", "/revoke", "/tasks", "/deadlines", "/ack", "/search", "/endpoints", "/next_task", "/rooms", "/rooms/archive", "/rulings", "/locks", "/recheck", "/waste", "/digest"], token_required: ["me", "inbox", "post", "accept", "start", "block", "decline", "report", "verify", "revoke", "tasks", "deadlines", "ack", "search", "endpoints", "next_task", "rooms", "rooms/archive", "rulings", "locks", "recheck", "waste", "digest"], token_free: ["health", "ui"] });
    return sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
});
server.listen(PORT, BIND, () => console.log("board4 v4.9.3 listening " + BIND + ":" + PORT + " data=" + DATA + " accept_s=" + ACCEPT_WINDOW + " rooms=" + Object.keys(rooms).length + (msgsSorted ? "" : " [WARN: messages not id-sorted, /inbox fell back to linear]")));



