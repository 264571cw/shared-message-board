/**
 * @local/team-isolation — fire-and-forget team dispatch with isolated subagent
 * workers, a timer-based watchdog, and a board bridge.
 *
 * Replaces the old `c2_session_send` / `c2_new_session` blocking chain
 * (see 01_诊断_c2_session_send.md for the exact blocking lines this removes).
 *
 * Contract sources (verified against installed DSH 0.2.2-rc.3 source, see
 * ../02_probe_typert.md):
 *   - ctx.agentTeams  : TeamService  (dsh-agent-team/src/index.ts)
 *   - ctx.subagents   : SubagentRuntime (dsh-subagent/src/index.ts)
 *   - ctx.agents      : Agent service (requireInitiator / currentInitiator)
 *   - ctx.timer       : cordis timer (interval -> disposer)
 *
 * Hard rules (enforced here and asserted in ../tests):
 *   1. NEVER calls c2_session_send or c2_new_session.
 *   2. team_dispatch / team_status / team_collect / team_watchdog never await
 *      subagent completion; results arrive via the `subagent/end` event and via
 *      on-disk result files, both read asynchronously.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

// ── inject / config ────────────────────────────────────────────────────────
export const inject = ["tools", "agentTeams", "subagents", "agents", "timer", "workingDirectory"];

const DEFAULTS = {
  enabled: true,
  maxTasks: 256,
  maxConcurrent: 8,
  defaultTeamEnabled: true,
  subagentProvider: "spawn",
  subagentPreset: "standard",
  resultRoot: "jobs/_team",
  cwd: "",  // workspace root for the legacy board.json (empty => resolve via workingDirectory.ensure)
  watchdog: {
    enabled: false,
    intervalMs: 60000,
    defaultTimeoutMs: 1800000,
    stallMs: 300000,
  },
  board: {
    enabled: true,
    to: "dsh-seat-b",
    url: "http://127.0.0.1:8800",
    tokensFile: "./data/board/tokens4.json",
  },
};

function deepMerge(base, override) {
  if (override === null || override === undefined) return base;
  if (typeof base !== "object" || typeof override !== "object") return override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in base ? deepMerge(base[k], v) : v;
  }
  return out;
}

// ── machine-readable metadata embedded in TeamTaskView.description ─────────
// The native TeamTaskView carries no timestamps or result paths, so the
// watchdog (and team_collect) reconstruct them from bracketed fields appended
// to the description. Human-readable text stays first; these tags trail it.
const META = {
  timeout: /\[timeout=(\d+)\]/gu,
  result: /\[result=([^\]]+)\]/gu,
  startedAt: /\[startedAt=([^\]]+)\]/gu,
  tm: /\[tm=([^\]]+)\]/gu,
};

// L2: take the LAST match — the real tags are appended at the end, so a forged tag
// planted in the description body must not win over the real one.
function lastMatch(re, s) {
  re.lastIndex = 0;
  let m = null;
  let last = null;
  while ((m = re.exec(s)) !== null) last = m;
  return last;
}

export function parseTaskMeta(description = "") {
  const out = {};
  const t = lastMatch(META.timeout, description);
  if (t) out.timeoutMs = Number(t[1]);
  const r = lastMatch(META.result, description);
  if (r) out.resultPath = r[1];
  const s = lastMatch(META.startedAt, description);
  if (s) out.startedAt = s[1];
  const m = lastMatch(META.tm, description);
  if (m) out.tm = m[1];
  return out;
}

export function buildDescription(base, { timeoutMs, resultPath, startedAt, tm }, maxTotal = 16384) {
  const tags = [
    `[timeout=${timeoutMs}]`,
    `[result=${resultPath}]`,
    `[startedAt=${startedAt}]`,
    tm ? `[tm=${tm}]` : "",
  ]
    .filter(Boolean)
    .join("");
  // M4: reserve budget for the tags so a long description can never push them out.
  const overhead = 2 + tags.length; // "\n\n" + tags
  const room = Math.max(0, maxTotal - overhead);
  return `${String(base).slice(0, room)}\n\n${tags}`;
}

// ── board bridge (「编队」identity; NEVER c2_session_send) ─────────────────
async function postToBoard(cfg, text, type = "notice") {
  if (!cfg.board?.enabled) return { skipped: true, reason: "board disabled" };
  let token = "";
  try {
    const raw = await readFile(cfg.board.tokensFile, "utf8");
    const parsed = JSON.parse(raw);
    token = String(parsed?.endpoints?.team?.token || "");
  } catch {
    /* token missing → skip, never fail the task for a notification */
  }
  if (!token) return { skipped: true, reason: "team board token missing" };
  try {
    const response = await fetch(String(cfg.board.url).replace(/\/+$/u, "") + "/post", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-token": token,
      },
      body: JSON.stringify({ to: [cfg.board.to], type, text }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) return { skipped: true, reason: `HTTP ${response.status} ${body?.error || ""}` };
    return { id: body?.id ?? null };
  } catch (error) {
    return { skipped: true, reason: String(error?.message ?? error) };
  }
}

// ── helpers ───────────────────────────────────────────────────────────────
function currentAgent(ctx) {
  if (typeof ctx.agents?.requireInitiator === "function") {
    try {
      return ctx.agents.requireInitiator();
    } catch {
      /* fall through */
    }
  }
  return typeof ctx.agents?.currentInitiator === "function" ? ctx.agents.currentInitiator() : undefined;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function statResult(path) {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    const buf = await readFile(path);
    return { path: path.replaceAll("\\", "/"), bytes: s.size, mtime: Math.round(s.mtimeMs), sha256: sha256(buf) };
  } catch {
    return null;
  }
}

// ── main plugin ───────────────────────────────────────────────────────────
export function apply(ctx, config = {}) {
  const cfg = deepMerge(DEFAULTS, config);
  if (cfg.enabled === false) {
    return () => {};
  }

  /** @type {Map<string, {taskId: string, resultPath: string, startedAt: number, timeoutMs: number, subject: string}>} */
  const byChildId = new Map();
  /** @type {Map<string, string>} taskId -> childId (in-memory convenience; durable fallback = task.ownerId) */
  const byTaskId = new Map();
  // L4: per-task cooldown so a stalled file doesn't alert every tick.
  const stallAlertedAt = new Map();
  /** @type {Set<string>} settled (taskId,childId) epochs — blocks double-settle but allows a reopened task's NEW worker to settle. */
  const settledTasks = new Set();
  const skey = (taskId, childId) => `${taskId}\u0000${childId}`;
  /** @type {string|null} root agent session id captured at dispatch (H2: timer callbacks have no ambient initiator). */
  let rootSessionId = null;

  // H2: resolve a live caller even when no ambient initiator exists (e.g. a plain
  // timer callback). Prefer the captured root's live Agent; fall back to the
  // ambient initiator when present.
  function liveCaller() {
    // N2/N7: never throw — during teardown currentAgent/get can misbehave, and a
    // throw here could leave a settle key sealed. Always return a caller or undefined.
    try {
      if (rootSessionId && typeof ctx.agents?.get === "function") {
        const a = ctx.agents.get(rootSessionId);
        if (a) return a;
      }
      const ambient = currentAgent(ctx);
      if (ambient) return ambient;
      // N5: after a restart rootSessionId is lost and there is no ambient initiator
      // (timer callback). Any live agent resolves to the Team root via rootOf, so the
      // watchdog/safeUpdate can still operate instead of going blind.
      if (typeof ctx.agents?.list === "function") {
        const live = ctx.agents.list() || [];
        if (live.length) return live[0];
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  // H1: resolve a possibly-relative path against the session WORKSPACE root
  // (ctx.workingDirectory.ensure), never process.cwd().
  async function resolvePath(caller, p) {
    if (!p || isAbsolute(p)) return p;
    let root = process.cwd();
    try {
      if (caller && typeof ctx.workingDirectory?.ensure === "function") {
        root = await ctx.workingDirectory.ensure(caller);
      }
    } catch {
      /* fall back to process.cwd() */
    }
    return resolve(root, p);
  }
  const disposers = [];

  function ensureTeamEnabled(caller) {
    if (typeof ctx.agentTeams?.isEnabled === "function" && !ctx.agentTeams.isEnabled(caller)) {
      // Enable for this root without waiting on a human click.
      if (!cfg.defaultTeamEnabled) return Promise.resolve();
      const root = typeof ctx.subagents?.rootOf === "function" ? ctx.subagents.rootOf(caller) : caller;
      return ctx.agentTeams.setEnabled(root, true);
    }
    return Promise.resolve();
  }

  async function safeUpdate(taskId, action, extra = {}) {
    const caller = liveCaller();
    // N2/N8: never let safeUpdate throw — a throw here (getTask outside try during
    // teardown, TEAM_TASK_NOT_FOUND, etc.) would skip the failure cleanup and
    // permanently block the settle channel. Always resolve to { ok: false }.
    let t;
    try {
      t = ctx.agentTeams.getTask(caller, taskId);
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
    if (!t) return { ok: false, error: "task not found" };
    try {
      return { ok: true, task: await ctx.agentTeams.updateTask(caller, { taskId, expectedRevision: t.revision, action, ...extra }) };
    } catch (error) {
      // One retry on revision race (someone else updated since getTask).
      try {
        const fresh = ctx.agentTeams.getTask(caller, taskId);
        return { ok: true, task: await ctx.agentTeams.updateTask(caller, { taskId, expectedRevision: fresh.revision, action, ...extra }) };
      } catch (error2) {
        return { ok: false, error: String(error2?.message ?? error2) };
      }
    }
  }

  // ── subagent/end event: settle task state without blocking anyone ────────
  const onSubagentEnd = (info) => {
    const childId = String(info?.id || "");
    let rec = byChildId.get(childId);
    // S5: after a plugin reload byChildId is empty; recover the correlation from
    // the durable task board (task.ownerId == childId) plus the description tags.
    if (!rec && childId) {
      try {
        const caller = liveCaller();
        const t = (ctx.agentTeams.listTasks(caller) || []).find(
          (x) => x.ownerId === childId && x.status === "in_progress",
        );
        if (t) {
          const meta = parseTaskMeta(t.description || "");
          rec = {
            taskId: t.id,
            resultPath: meta.resultPath || "",
            startedAt: Date.parse(meta.startedAt || "") || Date.now(),
            timeoutMs: meta.timeoutMs ?? cfg.watchdog.defaultTimeoutMs,
            subject: t.subject,
          };
        }
      } catch {
        /* ignore — fall through to the no-op branch below */
      }
    }
    const stopReason = String(info?.stopReason || "");
    const finish = async () => {
      const taskId = rec?.taskId;
      const key = taskId ? skey(taskId, childId) : null;
      if (!taskId || settledTasks.has(key)) return;
      settledTasks.add(key);
      const subject = rec.subject || taskId;
      if (stopReason === "completed") {
        const r = await statResult(rec.resultPath);
        const res = await safeUpdate(taskId, "complete");
        // M6: only report DONE when the ledger actually settled.
        if (!res.ok) {
          await postToBoard(cfg, `[TEAM] ${taskId} SETTLE-FAILED (not DONE) | ${res.error || "unknown"} | child=${childId}`, "alert");
          // N2: don't permanently block the event-settle channel on one failure.
          settledTasks.delete(key);
          return res;
        }
        if (r) {
          await postToBoard(cfg, `[TEAM] ${taskId} DONE by ${childId} | ${r.path} | sha256=${r.sha256} | bytes=${r.bytes}`, "notice");
        } else {
          // P5: no deliverable file — never emit a fake sha256=n/a DONE receipt.
          await postToBoard(cfg, `[TEAM] ${taskId} COMPLETED but no deliverable at ${rec.resultPath} | child=${childId} | 请人工核`, "alert");
        }
        return res;
      }
      const reason = stopReason || "unknown";
      // M1: real `delete` discards the description, so record the failure reason via a
      // separate `edit` first. B4/P7: APPEND to the existing description so the meta
      // tags ([timeout][result]...) survive if delete then fails (no tag overwrite).
      let existing = subject;
      try {
        const cur = ctx.agentTeams.getTask(liveCaller(), taskId);
        if (cur && cur.description) existing = cur.description;
      } catch {}
      await safeUpdate(taskId, "edit", {
        description: `${existing}\n\n【失败】stopReason=${reason}`,
      });
      const res = await safeUpdate(taskId, "delete");
      // B4/P7: gate the FAILED report on delete actually succeeding (no false report).
      if (res.ok) {
        await postToBoard(cfg, `[TEAM] ${taskId} FAILED | stopReason=${reason} | child=${childId}`, "alert");
      } else {
        settledTasks.delete(key);
        await postToBoard(cfg, `[TEAM] ${taskId} SETTLE-FAILED (delete failed) | stopReason=${reason} | ${res.error || ""}`, "alert");
      }
      return res;
    };
    finish().catch(() => {});
    byChildId.delete(childId);
    byTaskId.delete(rec?.taskId);
  };
  ctx.on("subagent/end", onSubagentEnd);
  disposers.push(() => {
    /* ctx.on returns no disposer in all versions; safe no-op cleanup */
  });

  // ── watchdog tick ───────────────────────────────────────────────────────
  async function watchdogTick() {
    const caller = liveCaller();
    if (!caller) return { checked: 0, actioned: 0, note: "no live agent" };
    let tasks = [];
    try {
      tasks = ctx.agentTeams.listTasks(caller) || [];
    } catch {
      return { checked: 0, actioned: 0, note: "agentTeams unavailable" };
    }
    let actioned = 0;
    const nowMs = Date.now();
    for (const t of tasks) {
      if (t.status !== "in_progress") continue;
      const meta = parseTaskMeta(t.description || "");
      const startedAt = meta.startedAt ? Date.parse(meta.startedAt) : NaN;
      const timeoutMs = meta.timeoutMs ?? cfg.watchdog.defaultTimeoutMs;
      const childId = t.ownerId || byTaskId.get(t.id) || "";
      if (Number.isFinite(startedAt) && nowMs - startedAt > timeoutMs) {
        // N4: block the settle channel BEFORE interrupting — the interrupted
        // worker's own subagent/end fires and must not double-post a second FAILED.
        settledTasks.add(skey(t.id, childId));
        if (childId) byChildId.delete(childId);
        byTaskId.delete(t.id);
        if (childId) {
          try {
            ctx.subagents.interrupt(childId, { kind: "user" });
          } catch {
            /* already gone */
          }
        }
        await safeUpdate(t.id, "edit", {
          description: `${t.subject}\n\n【看门狗】超时 ${nowMs - startedAt}ms > ${timeoutMs}ms，已强制打断并标记失败`,
        });
        const del = await safeUpdate(t.id, "delete");
        // Only claim FAILED when the ledger actually recorded it (not a lie).
        if (del.ok) {
          await postToBoard(cfg, `[TEAM] ${t.id} STALLED->FAILED | 超时 ${nowMs - startedAt}ms > ${timeoutMs}ms | child=${childId || "?"}`, "alert");
        } else {
          settledTasks.delete(skey(t.id, childId));
          await postToBoard(cfg, `[TEAM] ${t.id} WATCHDOG-DELETE-FAILED | 超时但未能标记失败 | ${del.error || "unknown"}`, "alert");
        }
        actioned += 1;
        continue;
      }
      if (meta.resultPath) {
        const abs = await resolvePath(caller, meta.resultPath);
        try {
          const s = await stat(abs);
          if (nowMs - s.mtimeMs > cfg.watchdog.stallMs) {
            // L4: cooldown — alert at most once per stallMs per task, not every tick.
            const lastAlert = stallAlertedAt.get(t.id) || 0;
            if (nowMs - lastAlert > cfg.watchdog.stallMs) {
            stallAlertedAt.set(t.id, nowMs);
            await postToBoard(
              cfg,
              `[TEAM] ${t.id} STALLED | 结果文件 ${meta.resultPath} 已 ${Math.round((nowMs - s.mtimeMs) / 1000)}s 无增长，疑似卡住（不自动标失败，留人工裁决）`,
              "alert",
            );
            actioned += 1;
            }
          }
        } catch {
          /* file not created yet — not necessarily a stall */
        }
      }
    }
    return { checked: tasks.length, actioned };
  }

  if (cfg.watchdog?.enabled) {
    const disposeTimer = ctx.timer.interval(() => {
      watchdogTick().catch(() => {});
    }, cfg.watchdog.intervalMs);
    disposers.push(disposeTimer);
  }

  // ── tool: team_dispatch ────────────────────────────────────────────────
  ctx.tools.register({
    name: "team_dispatch",
    description:
      "Fire-and-forget team dispatch: create one isolated subagent worker and one native Agent Team task, return immediately with {taskId, sessionId}. Never waits for the worker to finish; results arrive via the subagent/end event and on-disk result files.",
    parameters: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Short task title (1-200 chars)." },
        description: { type: "string", description: "Full task brief for the worker (what to do, constraints, output expectations)." },
        writeScopes: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative path prefixes this task may write (advisory overlap check).",
        },
        blockedBy: {
          type: "array",
          items: { type: "string" },
          description: "TeamTaskIds that must complete before this task is ready (optional).",
        },
        tm: { type: "string", description: "External TM ledger id (e.g. TM-20261117-18) to correlate with the board-seats team ledger (optional)." },
        resultPath: {
          type: "string",
          description: "Workspace-relative file path where the worker must write its result (default: <resultRoot>/<taskId>/result.md).",
        },
        timeoutMs: {
          type: "number",
          description: "Per-task watchdog timeout in milliseconds (default: watchdog.defaultTimeoutMs).",
        },
        provider: { type: "string", description: "Subagent backend provider name (default: config.subagentProvider, usually 'spawn')." },
        preset: { type: "string", description: "Agent preset id for the worker session (default: config.subagentPreset)." },
      },
      required: ["subject", "description"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, v) => [
        {
          type: "text",
          text: v.taskId
            ? `dispatched ${v.taskId} → session ${v.sessionId} (name=${v.name})｜result=${v.resultPath}｜timeout=${v.timeoutMs}ms`
            : `dispatch failed: ${v.error}`,
        },
      ],
    },
    timeoutMs: 30000,
    async execute(args) {
      const caller = currentAgent(ctx);
      if (!caller) return { error: "no live agent (requireInitiator unavailable)" };
      // H2: remember the root's live session id so timer callbacks can resolve it.
      rootSessionId =
        (typeof ctx.subagents?.rootOf === "function" ? ctx.subagents.rootOf(caller) : caller)?.id || caller?.id || null;
      await ensureTeamEnabled(caller);
      // S6: hard concurrency cap — refuse (do not queue) when too many workers
      // are already in flight. Clear error beats a silent resource blow-up.
      // M3: count only tasks whose owner is a LIVE agent (or unassigned) — zombies
      // (a worker that died / a restart) must not lock the concurrency cap forever.
      const liveOwner = (t) => !t.ownerId || (typeof ctx.agents?.get === "function" && !!ctx.agents.get(t.ownerId));
      const inFlight = (ctx.agentTeams.listTasks(caller) || []).filter((t) => t.status === "in_progress" && liveOwner(t)).length;
      if (inFlight >= cfg.maxConcurrent) {
        return {
          error: `concurrency cap reached: ${inFlight}/${cfg.maxConcurrent} tasks already in_progress; wait or raise config.maxConcurrent`,
          inFlight,
          maxConcurrent: cfg.maxConcurrent,
        };
      }
      const startedAt = new Date().toISOString();
      const timeoutMs = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : cfg.watchdog.defaultTimeoutMs;
      // 1. create native task (millisecond return, durable)
      // M3/审查#2: wrap createTask in try/catch — a bogus blockedBy or a full board
      // (TEAM_TASK_LIMIT / TEAM_TASK_NOT_FOUND) must not become an uncaught throw
      // that escapes the tool; return a structured error instead.
      let task;
      try {
        task = await ctx.agentTeams.createTask(caller, {
          subject: String(args.subject).slice(0, 200),
          description: String(args.description).slice(0, 16384),
          blockedBy: Array.isArray(args.blockedBy) ? args.blockedBy : [],
          writeScopes: Array.isArray(args.writeScopes) ? args.writeScopes : [],
        });
      } catch (error) {
        return {
          error: `createTask failed: ${String(error?.message ?? error)}`,
          taskId: null,
          status: "rejected",
        };
      }

      // H3: do not spawn a worker for a task whose blockers are not yet ready —
      // otherwise reassign fails (TEAM_TASK_BLOCKED) and the task strands pending.
      if (task.blockedBy && task.blockedBy.length > 0 && task.ready === false) {
        await safeUpdate(task.id, "delete");
        return {
          error: `blockedBy not ready: ${task.blockedBy.join(", ")} must complete first`,
          taskId: task.id,
          blockedBy: task.blockedBy,
        };
      }

      // H1: store an ABSOLUTE result path (workspace-root-relative resolves to the
      // session workspace, never process.cwd()).
      const finalResultPath = await resolvePath(
        caller,
        typeof args.resultPath === "string" && args.resultPath.trim()
          ? args.resultPath.trim()
          : `${cfg.resultRoot}/${task.id}/result.md`,
      );
      // M4: buildDescription already reserves tag budget (16384 - 2 - tagsLen),
      // but the edit result was not checked — a silently failed edit would drop
      // all metadata tags (result/startedAt/timeout). Check and surface.
      const finalDescription = buildDescription(String(args.description).slice(0, 16384), {
        timeoutMs,
        resultPath: finalResultPath,
        startedAt,
        tm: typeof args.tm === "string" ? args.tm : undefined,
      });
      const editRes = await safeUpdate(task.id, "edit", { description: finalDescription });
      if (!editRes.ok) {
        // Tags were not persisted. The task is still dispatched but without
        // result/startedAt/timeout tags — surface the degradation loudly.
        await postToBoard(cfg, `[TEAM] ${task.id} WARN | edit failed, metadata tags NOT persisted: ${editRes.error || "unknown"}`, "alert");
      }

      // 2. spawn isolated worker (millisecond return once identity is established)
      const name = `task-${String(task.id).replace(/^task-/u, "")}`;
      const prompt = [
        {
          type: "text",
          text:
            `【编队任务 ${task.id}${args.tm ? ` / ${args.tm}` : ""}】${args.subject}\n\n` +
            `${args.description}\n\n` +
            `---\n` +
            `把你的最终产出写到这个文件（自己决定内容结构，不要只写一句摘要）：\n` +
            `${finalResultPath}\n\n` +
            `写完这个文件即视为交付完成，不需要额外回报。`,
        },
      ];
      let activation;
      try {
        activation = await ctx.subagents.startActivation({
          provider: String(args.provider || cfg.subagentProvider),
          label: String(args.subject).slice(0, 200),
          name,
          prompt,
          parent: caller,
          signal: new AbortController().signal,
          delivery: "caller",
          agentPreset: String(args.preset || cfg.subagentPreset),
          // N1: never override cwd to writeScopes[0] — that dir usually does not
          // exist yet and workingDirectory.set() throws NOT_FOUND, stranding the
          // task. The worker inherits the lead's workspace and the prompt already
          // carries the ABSOLUTE result path.
        });
      } catch (error) {
        // H3/N1: a failed spawn must not strand a zombie pending task.
        await safeUpdate(task.id, "delete");
        return { error: `startActivation failed: ${String(error?.message ?? error)}`, taskId: task.id };
      }

      const childId = String(activation.childId);
      byChildId.set(childId, {
        taskId: task.id,
        resultPath: finalResultPath,
        startedAt: Date.parse(startedAt) || Date.now(),
        timeoutMs,
        subject: String(args.subject),
      });
      byTaskId.set(task.id, childId);

      // 3. assign task to the child (durable ownerId; best-effort, non-fatal)
      let assigned = false;
      try {
        const re = await safeUpdate(task.id, "reassign", { owner: activation.childId });
        assigned = !!re.ok;
        if (!assigned) {
          // H3: a failed reassign would strand the task pending while the worker
          // runs. Roll back — dispose the worker and delete the task — and error.
          // Clear correlation + mark settled first so the dispose-triggered
          // subagent/end doesn't race a second (misleading) settle.
          byChildId.delete(childId);
          settledTasks.add(skey(task.id, childId));
          try { await activation.dispose(); } catch { /* ignore */ }
          await safeUpdate(task.id, "delete");
          return { error: `reassign failed: ${re.error || "unknown"}`, taskId: task.id };
        }
      } catch (error) {
        byChildId.delete(childId);
        settledTasks.add(task.id);
        try { await activation.dispose(); } catch { /* ignore */ }
        await safeUpdate(task.id, "delete");
        return { error: `reassign failed: ${String(error?.message ?? error)}`, taskId: task.id };
      }

      // M5: belt-and-suspenders — if the lead dies before subagent/end fires,
      // the result promise is the only channel that still sees the outcome.
      // Settle the task here too (same logic as onSubagentEnd) so a lead crash
      // cannot strand a task forever.
      activation.result
        .then((r) => {
          if (r && r.stopReason === "completed") return; // handled by onSubagentEnd
          // Non-completed: if onSubagentEnd already settled this, settledTasks
          // has the key; otherwise settle here as the fallback.
          const key = skey(task.id, childId);
          if (settledTasks.has(key)) return;
          settledTasks.add(key);
          // Fire-and-forget: don't block the dispatch return.
          (async () => {
            const reason = (r && r.stopReason) || "unknown";
            let existing = String(args.subject);
            try {
              const cur = ctx.agentTeams.getTask(liveCaller(), task.id);
              if (cur && cur.description) existing = cur.description;
            } catch {}
            await safeUpdate(task.id, "edit", { description: `${existing}\n\n【失败】stopReason=${reason}` });
            const del = await safeUpdate(task.id, "delete");
            if (del.ok) {
              await postToBoard(cfg, `[TEAM] ${task.id} FAILED (fallback settle) | stopReason=${reason} | child=${childId}`, "alert");
            } else {
              settledTasks.delete(key);
              await postToBoard(cfg, `[TEAM] ${task.id} SETTLE-FAILED (fallback, delete failed) | stopReason=${reason} | ${del.error || ""}`, "alert");
            }
          })().catch(() => {});
        })
        .catch(() => {});

      return {
        taskId: task.id,
        sessionId: childId,
        name: activation.name,
        resultPath: finalResultPath,
        timeoutMs,
        tm: typeof args.tm === "string" ? args.tm : null,
        assigned,
        status: "dispatched",
      };
    },
  });

  // ── tool: team_status ──────────────────────────────────────────────────
  ctx.tools.register({
    name: "team_status",
    description:
      "List native Agent Team tasks (optionally filtered by status or id). Read-only and non-blocking: returns immediately, never waits for any worker.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Return only this task's full view (optional)." },
        status: { type: "string", description: "Filter by status: pending | in_progress | completed | deleted (optional)." },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, v) => {
        const tasks = v.tasks || [];
        if (!tasks.length) return [{ type: "text", text: "(no tasks)" }];
        const lines = tasks.map((t) => {
          const meta = parseTaskMeta(t.description || "");
          return `${t.id}  ${t.status}  owner=${t.ownerId || "-"}  ready=${t.ready}  rev=${t.revision}  result=${meta.resultPath || "-"}`;
        });
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    timeoutMs: 15000,
    async execute(args) {
      const caller = currentAgent(ctx);
      if (!caller) return { tasks: [], error: "no live agent" };
      if (args.taskId) {
        try {
          return { tasks: [ctx.agentTeams.getTask(caller, String(args.taskId))] };
        } catch (error) {
          return { tasks: [], error: String(error?.message ?? error) };
        }
      }
      let tasks = ctx.agentTeams.listTasks(caller) || [];
      if (args.status) tasks = tasks.filter((t) => t.status === args.status);
      return {
        tasks: tasks.map((t) => ({ ...t, meta: parseTaskMeta(t.description || "") })),
      };
    },
  });

  // ── tool: team_collect ─────────────────────────────────────────────────
  ctx.tools.register({
    name: "team_collect",
    description:
      "Read one task's on-disk result file and return its path/bytes/mtime/sha256. Read-only and non-blocking; returns null if the file is not there yet.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "TeamTaskId to collect." },
        resultPath: {
          type: "string",
          description: "Override the result file path (optional; defaults to the path recorded in the task description).",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, v) =>
        v.result
          ? [{ type: "text", text: `path=${v.result.path}\nbytes=${v.result.bytes}\nmtime=${v.result.mtime}\nsha256=${v.result.sha256}` }]
          : [{ type: "text", text: `no result file yet: ${v.path || "(unknown)"}${v.error ? ` (${v.error})` : ""}` }],
    },
    timeoutMs: 15000,
    async execute(args) {
      const caller = currentAgent(ctx);
      let path = typeof args.resultPath === "string" && args.resultPath.trim() ? args.resultPath.trim() : "";
      if (!path && caller && args.taskId) {
        try {
          const t = ctx.agentTeams.getTask(caller, String(args.taskId));
          path = parseTaskMeta(t?.description || "").resultPath || "";
        } catch {
          /* ignore */
        }
      }
      if (!path) return { result: null, path: "", error: "no result path recorded" };
      const abs = await resolvePath(liveCaller(), path);
      const r = await statResult(abs);
      return { result: r, path, taskId: String(args.taskId) };
    },
  });

  // ── tool: team_watchdog ────────────────────────────────────────────────
  ctx.tools.register({
    name: "team_watchdog",
    description:
      "Run one watchdog pass now (also runs automatically on a timer when config.watchdog.enabled is true). Interrupts timed-out workers and flags stalled result files. Non-blocking with respect to task completion.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, v) => [{ type: "text", text: `watchdog: checked=${v.checked} actioned=${v.actioned}${v.note ? ` (${v.note})` : ""}` }],
    },
    timeoutMs: 60000,
    async execute() {
      return watchdogTick();
    },
  });

  // ── team_query: L1 unified read-only view over BOTH task ledgers ─────────
  // (native agentTeams board + legacy cross-session jobs/_team/board.json).
  ctx.tools.register({
    name: "team_query",
    description:
      "Unified read-only query over BOTH task ledgers: the native Agent Team board (agentTeams) and the legacy cross-session ledger (jobs/_team/board.json). Non-blocking. Use when you need the full dispatch picture without checking two places.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional filter by status (pending/in_progress/completed/claimed/done/failed...)." },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, v) => {
        const lines = [];
        lines.push(`native agentTeams: ${v.native.length}`);
        for (const t of v.native) lines.push(`  ${t.id} ${t.status} ${t.subject}`);
        lines.push(`legacy board.json: ${v.legacy.length}`);
        for (const t of v.legacy) lines.push(`  ${t.id} ${t.status} ${t.subject}`);
        if (v.errors && v.errors.length) lines.push(`ERRORS: ${v.errors.join(" | ")}`);
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    timeoutMs: 15000,
    async execute(args) {
      const caller = liveCaller();
      const errors = [];
      let native = [];
      try {
        native = (ctx.agentTeams.listTasks(caller) || []).map((t) => ({
          id: t.id, status: t.status, subject: t.subject, owner: t.ownerId || null, source: "agentTeams",
        }));
      } catch (e) {
        errors.push(`agentTeams: ${String((e && e.message) || e)}`);
      }
      let legacy = [];
      // NQ-1: resolve the legacy ledger against the WORKSPACE root (workingDirectory.ensure),
      // never process.cwd() (that is the host process dir, not the workspace).
      let root = typeof cfg.cwd === "string" && cfg.cwd ? cfg.cwd : null;
      if (!root) {
        try {
          root = caller && ctx.workingDirectory && ctx.workingDirectory.ensure
            ? await ctx.workingDirectory.ensure(caller)
            : null;
        } catch (e) {
          errors.push(`workingDirectory: ${String((e && e.message) || e)}`);
        }
      }
      if (!root) {
        errors.push("workspace root unavailable (no cfg.cwd and workingDirectory.ensure failed); legacy ledger not read");
      } else {
        try {
          const raw = await readFile(resolve(root, "jobs/_team/board.json"), "utf8");
          const j = JSON.parse(raw);
          // NQ-4: only `tasks` is the ledger map; version/seq are not tasks.
          const tasks = j && typeof j === "object" && j.tasks && typeof j.tasks === "object" ? j.tasks : {};
          for (const [id, t] of Object.entries(tasks)) {
            if (!t || typeof t !== "object") continue;
            legacy.push({ id, status: String(t.status || t.state || ""), subject: String(t.subject || t.details || ""), owner: t.owner || null, source: "board.json" });
          }
        } catch (e) {
          // NQ-2: surface the error (missing / corrupt / permission), do not silently return [].
          errors.push(`board.json: ${String((e && e.message) || e)}`);
        }
      }
      // NQ-3: apply the status filter to BOTH ledgers consistently.
      const flt = (arr) => (args && args.status ? arr.filter((t) => t.status === args.status) : arr);
      const nF = flt(native);
      const lF = flt(legacy);
      const all = [...nF, ...lF];
      return { native: nF, legacy: lF, all, count: all.length, errors };
    },
  });
  // ── cleanup ────────────────────────────────────────────────────────────
  const cleanup = () => {
    for (const d of disposers) {
      try {
        if (typeof d === "function") d();
      } catch {
        /* ignore */
      }
    }
  };
  // Test hook (harmless in production): lets tests simulate a plugin reload by
  // clearing the in-memory correlation maps. Not part of the public contract.
  cleanup.__debug = { byChildId, byTaskId, settledTasks, get rootSessionId() { return rootSessionId; }, set rootSessionId(v) { rootSessionId = v; } };
  return cleanup;
}
