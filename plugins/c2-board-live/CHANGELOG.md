# c2-board-live · 本地补丁记录

> 本目录以 **Junction** 形式挂在 `~/.dsh/profiles/desktop/node_modules/c2-board-live`。
> 改这里的 `lib/index.js` ＝ 改运行件（同一个目录），但 **ESM 在进程启动时只读一次 → 必须重启 DSH 才生效**。
> `package.json` 的 version 仍为 `0.2.1`（未升版，避免 link 依赖触发 pnpm 重解析）；**运行的是哪一版，以本文件日期段＋`lib/index.js` 的 mtime 为准**。

## 2026-11-16 · 改名适配 + 身份数据驱动

背景：2026-11-15 板端改名（`甲席→甲席`、`乙席→乙席`）。插件内六处写死旧名，改名后失配，症状：
① 席位自己发的 `chat` 不再被回声过滤 → 自激唤醒烧 token；
② `to` 写显示名的件被 `addressedToSelf` 整条丢弃；
③ 任务 `to` 写显示名时交付回报回落到乙席令牌 → `/report` 403 假红灯；
④ 投给新名但不在 `wakeTo` 的件不进 `addrSkippedSeat` → 静默丢件。

补丁 1（应急，03:56）：六处身份表追加新名，旧名保留。
补丁 2（根治，04:12）：新增 `loadIdentitySets()`，从 `tokens4.json` 读「端点名/显示名/主体名」，按 30 秒缓存；`addressedToSelf` / `tokenForTask` / `selfWakeNames` / chat 回声过滤全部改用 `ids()`、`selfIds()`、`receiverIds()`；新增 Config 项 `identityFile` / `groupEndpoint` / `receiverEndpoint`；旧名保留向后兼容。
清理：删除不再使用的 `GROUP_IDS` / `RECEIVER_IDS` 常量。
验证：`node --check` exit=0；重启后心跳新 pid、`lastError` 空。

备份（同目录）：
- `lib/index.js.bak_20261116_改名适配前`
- `lib/index.js.bak_20261116_身份数据化前`

## 重装 / 升级风险（必读）

1. 重装或升级前先确认仍是链接：
   `Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\c2-board-live" -Force | Select LinkType,Target`
   期望 `LinkType=Junction`。**若变成普通 Directory，说明被 npm 源版本替换，本目录的补丁不在运行路径里**。
2. 若链接被替换：从本目录把 `lib/index.js` 拷回，或重建 junction 后重启 DSH。
3. 判断运行版本：比较 `heartbeat.json` 的进程启动时刻（或 `pid`）与 `lib/index.js` 的 mtime——mtime 晚于进程启动＝当前跑的是旧代码。
