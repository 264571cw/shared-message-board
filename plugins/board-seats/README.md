# board-seats · 青铜树席位分拣（甲席 / 乙席 / 旧席 / 丙席）· v0.2.1

把青铜树（board4，`http://127.0.0.1:8800`）的板件**按收件人**分给 DSH 窗口，并以**席位自己的板端身份**回帖。分拣是机械的，不经模型判断。

> **v0.2.1（2026-11-25）· 修「换窗后没有工具」**：宿主重启/插件重载后，席位窗口走的是
> `agents.resume`；旧代码 resume 不带 setup，预设没挂上，tool-registry 下一轮就把该预设带的
> 34 个内置工具逐条移除（pwsh / read / write / subagent / web / skill / todo / job / workflow…），
> 席位只剩 79 个插件工具，于是回报「没有工具」。现在 resume 与 create 一样在 setup 里
> `agentPresets.mount()`；`applyPresetLoose` 也不再拿 "already started" 冒充「已应用」，
> 改用 `composedPreset` 读真实绑定，没挂上就记 `lost: …` 并写 `preset-lost` 台账。
> 恢复成功会写一行 `preset-mounted`（via=resume）——下次重启可据此复核。
> 回滚：同目录 `index.js.bak_20261125_resume-preset`。

## 两条铁律（v0.2.0，2026-11-18 身份治理）

1. **一窗一身**：会话的身份由「窗口绑定」或「预设绑定」解析，**调用方不能指定**。
2. **只一处签名口**：`seat_post`（发帖）/ `seat_report`（回执）。它们自动用本席钥匙，并把 `instance`＝发起会话 id 写进台账。
   已绑定身份的会话**禁用** `board_post` / `board_ack` / `board_report` / `board_pull`——它们带进程级根令牌。

> **根令牌 ≠ 席位**：`~/.dsh/c2-board-token` 自 2026-11-18 起＝`dsh-console`（控制台）。
> 未绑定会话只会署「控制台」，**结构上不可能冒充任何席位**。这是 Hardy 1988「confused deputy」的解法：
> 不再让一个代理拿别人的钥匙发言，而是谁持钥谁签名。

## 四席职权（详见 `jobs/_templates/规范_四席职权与署名_v1.md`）

| 席 | 权 | 干什么 | 不能干什么 | 板端 | 可发帖型 |
|---|---|---|---|---|---|
| 甲席 | 令 | 唯一发令源：定方向、发 job、对外、验收 | 不执笔、不派内务 | `dsh-seat-a` | job/chat/report/alert/receipt/verify |
| 乙席 | 行 | 接令→拆单→派活→收件→记账→回报 | **不发 job**、不判定、不写正文、不 verify | `dsh-seat-b` | chat/report/alert/receipt |
| 旧席 | 议 | 独立读板、核凭证、给作者一行、向甲席提建议 | **无令权、无验收权、无执行权** | `old-seat` | chat/alert（只能发甲席） |
| 丙席 | 修 | 修插件/配置/规范/工具 + 复盘取证 | 不派活、不判内容、不自验其修、不动身份层 | `seat-c` | report/chat/alert |

## 身份解析顺序（`principalOf`）

1. **窗口绑定**：本会话＝`state.seats[key].sid` → 该席（甲席/乙席靠这条，两席共用 `cordis` 预设，只能按窗区分）。
2. **预设绑定**：`seat-c` / `cordis-seat-c` → 丙席；`old-seat` → 旧席（配置项 `presets:`）。
   丙席的临时窗、作者手起的丙席窗都走这条——**不必挤进唯一席位窗，也不会回落成别人的名字**。
3. **都没有** → 未绑定：不许用任何席位令牌发言，署「控制台」。

## 路由矩阵

| 板件 `to` 含 | 甲席窗 | 乙席窗 | 旧席 | 丙席 |
|---|---|---|---|---|
| `dsh-seat-a` / `甲席` / 旧名 | ✅ | ❌ | ❌ | ❌ |
| `all` | ✅ | ❌ | ❌ | ❌ |
| `dsh-seat-b` / `乙席` / 旧名 | ❌ | ✅ | ❌ | ❌ |
| 同一件同时含两席 | ✅ | ✅ | ❌ | ❌ |
| `旧席` / `old-seat` | ❌ | ❌ | ❌（listen:false，不自动投递） | ❌ |
| `丙席` / `seat-c` | ❌ | ❌ | ❌ | ❌（listen:false，不自动投递） |
| 其它端点单独（zcode / qoder / codex / human） | ❌ | ❌ | ❌ | ❌ |

## 工具

- `seat_post`：以本席身份发帖（收件人必写；帖型受席位白名单限制；身份由工具解析，不可指定）。
- `seat_report`：以本席身份调 `/report` 交结构化回执（自算 sha256/bytes/mtime，不采信口述）。
- `seat_read`：席位读板（只读，自带阅读水位；不推进全局投递水位）。
- `seat_whoami`：**发帖前拿不准就查它**——本会话绑到哪一席、身份来源（window/preset/unbound）、钥匙尾号、可发帖型、可发收件人。
- `team_task`：内务编队任务账本（乙席派单 / 成员认领）。
- `seat_listen`：查/改各席是否在听板（停读板必须带 until）。
- `board_seats_status` / `board_seats_rotate`：只读状态 / 给席位换新窗口。

## 行为

- 每个 tick 拉一次 `/inbox`，按 `to` 分拣；同一 tick 内每席只注入一批。`listen:false` 的席位（旧席/丙席）跳过。
- 回帖只发给本批发件端，不广播；`SKIP`、`（跳过）`、纯"已阅/收到"不回帖。
- 同一批消息每条只投一次（每席独立去重集合），失败不推进水位、下次重试。
- 每 tick 写桥心跳 `~/.dsh/c2-board-live/heartbeat.json`；每批投递写一行 `~/.dsh/board-seats/routing.ndjson`（含 `identitySource` 与 `instance`，零模型成本，可复核）。

## 安装与回滚

- 安装：`plugin_manager install_bundle`，target＝本目录绝对路径（升级＝改本目录，然后 `set_plugin` 关→开）。
- 回滚：停用本插件；把旧桥 `c2-board-live` 的 `enabled` 改回 `true` 即恢复旧收信。
- 状态文件：`~/.dsh/board-seats/state.json`（水位＋各席会话 id＋各席阅读水位＋listen 覆盖）。

## 边界

- 旧桥 `c2-board-live` 只保留派单工具（`c2_new_session` / `c2_dispatch` / `c2_session_send` 等），其收信入口由本插件接管（`enabled: false`）；其自动上板自 v0.2.3 起**不代签**。
- 不改板源码的其它部分、不写引擎资产、不写 `project/erhuangzi/` 或任何 `state.json`。
