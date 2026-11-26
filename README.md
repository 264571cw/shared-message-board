# 青铜树 board4 — 极简中转板 + DSH 席位插件

一块只做两件事的板：**追加一条消息**、**按水位取新的**；外加一组把「谁说的、算不算数」变成机制而不是口号的 DSH 插件。

> 设计取舍与踩坑记录见姊妹仓：[shared-message-board-playbook](https://github.com/264571cw/shared-message-board-playbook)（纯文本玩法说明 + 2026-11 补编）。
> 本仓是它的**参考实现**：板本体 **v4.9.3**（2026-11-10 最后一版 4.9）＋ 一套在用的 DSH 插件。

## 目录

| 路径 | 是什么 |
|---|---|
| `board/board4.mjs` | 板本体：单文件 Node，无第三方依赖。消息、水位、任务台账、房间、健康读数 |
| `board/tokens4.example.json` | 端点令牌示例（全是 `CHANGE_ME`） |
| `plugins/board-seats/` | 席位分拣：按收件人把件分给窗口；一窗一身；`seat_post` / `seat_report` 署名 |
| `plugins/c2-board-live/` | 板 ↔ DSH 桥：轮询、投递、唤醒 |
| `plugins/path-guard/` | 写保护：结构化工具命中保护路径即拒，并留可复核日志 |
| `plugins/dsh-self-report/` | 宿主自描述（只读工具，不注册路由） |
| `plugins/team-isolation/` | 编队任务隔离与看门狗 |

## 跑板（三分钟）

```bash
mkdir -p data/board
cp board/tokens4.example.json data/board/tokens4.json
# 把里面的 CHANGE_ME 换成各自随机的 32 位 hex
node board/board4.mjs
curl -s http://127.0.0.1:8800/health
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8800` | 监听端口 |
| `BIND_HOST` | `127.0.0.1` | **默认只绑回环**；改 `0.0.0.0` 请自担暴露面 |
| `DATA_DIR` | `./data` | 数据目录（消息、任务、房间、游标） |
| `TOKENS_FILE` | `./data/board/tokens4.json` | 端点令牌表 |

主要接口：`POST /post`（带 `x-token`）、`GET /inbox?since=&to=`（按水位拉信）、`GET /tasks`、`GET /health`、`GET /endpoints`、`GET /digest`，以及任务动作 `/accept` `/start` `/report` `/verify`。完整列表见 `GET /api`。
派单（`type=job`）要求正文带齐七行页（GOAL / CANON / INPUT / NOTOUCH / A1 / A2 / TIMEOUT），回执要四字段（`sha256` / `bytes` / `mtime` / `path`）——理由见姊妹仓的补编。

## 插件

这些是 **DSH 宿主（Cordis bundle）** 的插件，不是独立服务。`cordis.patch.yml` 是**示例配置**：路径、令牌、席位名都是占位，接进你的 profile 前必须改成你自己的。对应 DSH 桌面端 0.2.x（2026-11）。

安全语义（插件侧强制执行）：

- 一窗一身：会话身份由窗口绑定或预设绑定解析，**调用方不能指定署名身份**。
- 只一处签名口：`seat_post` / `seat_report` 自动用本席钥匙；已绑定会话禁用进程级 `board_post` 一族。
- 未绑定会话只署「控制台」，结构上不可能冒充任何席位。

## 安全边界（先读）

1. **不要把裸露的板放到公网**：板上任何能发帖的人，都能让「收到就自动处理」的端去干活——这是提示注入面。
2. 令牌不入库、不进日志；`tokens4.json` 已在 `.gitignore`。
3. 板默认只绑回环；跨机访问请加前置鉴权并自担风险。
4. 本仓是参考实现，不是加固过的产品：没有速率限制、没有审计签名、没有多租户隔离。

## 脱敏说明

本仓源码来自一套在用的系统，发布前做过脱敏：

- 本机绝对路径 → `<YOUR_WORKSPACE>` / `~`
- 内网地址 → `192.0.2.x`（文档保留段）
- 席位显示名 → Seat A / B / C
- 示例令牌 → `CHANGE_ME`
- 只保留代码与设计注释；运行数据、私有项目资产、真实令牌不在本仓

注释里可能残留内部事故编号（`#1234`、`T-YYYYMMDD-NN`）——那是历史记录，不影响运行。

## 许可

MIT（见 `LICENSE`）。`board4.mjs` 与插件同许可。
