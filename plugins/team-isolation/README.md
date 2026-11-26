# `@local/team-isolation`

> ⛔ **仍不要装（2026-11-17，第 4 轮）**：qwen 复审推翻了上一轮"高危已清"——6 条修复只 2 条真成立，还挖出 8 个新 bug（N1 高危：带 writeScopes 派单在真实环境第一单就炸）。已修 N1-N4+H3 竞态（N1 红→绿验证），但**这批修复第 3 次需要对抗复审**，且 mock 仍有 9 处失真、M3/M4/M5 未修。详见 [`../S5S6_N1_审查结论与修复计划.md`](../S5S6_N1_审查结论与修复计划.md)。**我的自测绿不可信——这是第 3 次了。**

Fire-and-forget team dispatch over DSH native **Agent Teams** (`ctx.agentTeams`) and **subagents** (`ctx.subagents`), with a timer-based watchdog and a board bridge.

## Why

The old chain (乙席 dispatching work through `c2_session_send`) blocks the caller's turn with `await target.whenIdle()` until the child session finishes — see [`01_诊断_c2_session_send.md`](../01_诊断_c2_session_send.md) for the exact blocking lines. This plugin removes that wait entirely: `team_dispatch` returns `{taskId, sessionId}` in milliseconds, and results arrive asynchronously via the `subagent/end` event and on-disk result files.

## Tools

| Tool | What it does | Blocks on worker? |
|---|---|---|
| `team_dispatch` | Create one native Agent Team task + one isolated subagent worker; return `{taskId, sessionId}` immediately | **No** |
| `team_status` | List/get tasks (read-only) | **No** |
| `team_collect` | Read a task's on-disk result file (path/bytes/mtime/sha256) | **No** |
| `team_watchdog` | Run one watchdog pass (interrupt timed-out workers, flag stalled files) | **No** |

## Hard rules

1. **Never calls `c2_session_send` or `c2_new_session`** (asserted in tests).
2. **Isolation**: each worker is a fresh subagent-tree child (default `spawn` provider = independent context, not a fork of the caller's history).
3. **Watchdog**: `config.watchdog.enabled` turns on a timer that interrupts workers exceeding their per-task timeout and flags result files that stopped growing; it never blocks anyone.
4. **Board bridge**: completion/failure notices post to the C2 board as the「编队」endpoint (`tokens4.json` → `endpoints.team.token`), never through `c2_session_send`.

## Config

See `cordis.patch.yml` for the full default block. Notable fields:

- `subagentProvider` — `spawn` (independent context) or `fork` (inherits caller history).
- `subagentPreset` — agent preset id for workers (default `standard`).
- `resultRoot` — workspace-relative root for worker result files (default `jobs/_team`).
- `watchdog.enabled` / `intervalMs` / `defaultTimeoutMs` / `stallMs`.
- `board.enabled` / `to` / `url` / `tokensFile`.

## Task lifecycle

`pending` → `in_progress` (assigned to the worker's `childId` via `reassign`) → `completed` (worker wrote its result file and `subagent/end` reported `stopReason: 'completed'`) or deleted-with-failure-reason (any other `stopReason`, or watchdog timeout).

Per-task timeout, result path, start time, and external TM id are recorded as machine-readable tags in the task description (`[timeout=…][result=…][startedAt=…][tm=…]`), reconstructed by `team_status`/`team_watchdog`/`team_collect` — this keeps the durable Agent Team projection as the single source of truth without an extra side database.
