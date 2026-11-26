# path-guard · 写路径守卫（v0.1.0，2026-11-18）

把「不许写引擎资产」从**守则里的一句话**，变成**一次结构性拒绝**。

## 为什么有它

工作区最小集第 6 条写着：`project/erhuangzi/`、`novel_engine/` = 引擎资产，**DSH 只读**。
但那是自然语言——只有模型愿意遵守时才生效；而一次误写就是**不可逆**的正典污染。
同一类教训在工作区已经出现过多次（误署、假绿、交后被改），共同点都是「守则说不要」而非「做不到」。

## 它拦什么

| 工具 | 处理 | 说明 |
|---|---|---|
| `write` / `edit` / `apply_patch` | **强制拦截** | 目标路径从参数解析，命中保护路径直接拒，并在理由里写明命中哪一条规则 |
| `pwsh` / `bash` | **只观察**（`shellMode: dry-run`） | 命令文本匹配不是边界：变量拼接、管道、脚本文件都能绕。硬边界要靠文件系统 ACL / 沙箱 |
| 其它工具 | 不介入 | 守卫自身出错时**一律放过**——宁可漏拦，不能把正常会话弄瘫 |

保护清单（`cordis.patch.yml` 可改）：

- `novel_engine/` —— 引擎工程目录，DSH 只读
- `project/erhuangzi/` —— 引擎权威项目目录（含 `state.json`）
- `card_store/card_store.db` —— 卡库只经 `card_helper.py` 读写

## 行为

- 命中即返回拒绝理由（含：绝对路径、命中的规则、为什么、应该怎么做）。
- 每次判定落一行 `~/.dsh/path-guard/decisions.ndjson`：`deny` / `would-deny` / `shell-touch` / `boot`。
  `agent` 字段记会话 id——**出了事能追到哪个窗口**，不靠回忆。
- `mode: dry-run` 时只记不拦（改配置即切换，热重载生效）。

## 诚实的限制（对抗审查）

1. **shell 挡不住**。这是故意的：把 `Set-Content` 换成变量拼接就绕过了，若声称"挡住了"就是自欺。真正要做硬边界，得给工作区加 ACL 或让 DSH 用更窄的文件策略。
2. **只防手滑，不防对手**。它能拦住"model 顺手改了 state.json"，拦不住"有人故意用 shell 改"。
3. **保护的是路径，不是内容**。写入 `jobs/` 的东西不受任何检查——那里仍然是自由区。

## 装 / 卸

- 装：`plugin_manager install_bundle`，target＝本目录绝对路径。
- 卸：`plugin_manager remove_bundle @local/path-guard` 或 `set_plugin include:path-guard enabled:false`。

## 验收（可复核）

1. 对 `project/erhuangzi/state.json` 调 `write` → 必须被拒，理由含 `path-guard` 与命中规则。
2. 对普通工作区路径调 `write` → 必须成功（守卫不能误伤正常工作）。
3. `decisions.ndjson` 里能看到上述两条记录，含会话 id。
