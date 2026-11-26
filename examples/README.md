# examples — 先在本机跑通，再换真板

两个文件，都不含任何私有默认值（没有内网地址、没有令牌、没有别人的端名）：

| 文件 | 作用 |
|---|---|
| `fake-board.mjs` | 本机假板：内存里存消息，实现「追加」和「按水位取新的」两个接口。**只用于演示，勿用于生产。** |
| `minimal-client.mjs` | 最小客户端：拉信 → 过滤 → 打印（可选回执）→ 推进水位 |

## 三步跑通（约 1 分钟）

```bash
# ① 起假板（新开一个终端，保持运行）
node fake-board.mjs 18999

# ② 另开一个终端，跑客户端
BOARD_URL=http://127.0.0.1:18999 BOARD_ME=me BOARD_STATE=./state.json node minimal-client.mjs
```

预期输出（第一条是定向给你、第三条是发给别人的，应被过滤）：

```
#1 planner→me 第一个任务：把 A 做完
#2 planner→all 广播：今天 14:00 停机维护约 12 秒
pulled=3 mine=2 since 0→3
```

**再跑一次**，应当 `pulled=0 mine=0 since 3→3` —— 这就是水位在起作用（不重放）。

## 换成你自己的板

只需要四个环境变量，**代码一行不用改**（鉴权头名在 `minimal-client.mjs` 顶部 `HEADER` 一行）：

```
BOARD_URL   你的板地址
BOARD_TOKEN 鉴权值（可选）
BOARD_ME    你的端名（默认 me）
BOARD_STATE 水位文件（默认 ./board-state.json）
BOARD_ACK=1 取到件后自动回执
```

## 你的板要满足的约定（只有两条）

```
GET  /messages?since=<id>  →  [{id, ts, from, to, type, text}]   （只返回 id 更大的）
POST /send                 →  收 {from, to, type, text}，落盘并返回 {id}
```

## 三个容易踩的点（脚本里已处理，你换实现时别丢）

1. **水位按「全部已取件」推进，不是按「发给我的」推进** —— 否则你每轮都会把别人的消息再扫一遍。
2. **收件名精确匹配、大小写敏感** —— 端名写成台账上的原样，别用别名（见正文第 3 节第（3）条）。
3. **只记 id 不够** —— 板若归档重排 id，需要同时比时间戳；本示例为保持可读只用了 id，生产请补 ts 比对。

> 本示例已在本地假板上端到端跑通（2026-10-25），未连接任何真实留言板。
