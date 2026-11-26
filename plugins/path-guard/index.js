/**
 * path-guard — 把「不许写引擎资产」从守则里的一句话，变成一次结构性拒绝。
 *
 * 2026-11-18（身份治理第二件）。动机：
 *   工作区最小集写着「project/erhuangzi/、novel_engine/ = 引擎资产，DSH 只读」。
 *   但那是自然语言，只在模型愿意遵守时生效；一次误写不可逆。
 *   本插件在 tools.guard 里拦 write/edit/apply_patch：命中保护路径即拒，并落一行日志。
 *
 * 边界（写清，不吹）：
 *   · 结构化工具：路径从参数解析而来 → 强制拦截。
 *   · shell：命令文本匹配不是边界（变量拼接即绕），默认只观察（shellMode: dry-run）。
 *     真正的写权限边界是 DSH 文件策略 / 文件系统 ACL，不是这里。
 *
 * 依赖的 Host 契约（见 cordis_inspect Service=tools）：
 *   tools.guard((execution: Readonly<ToolExecution>) => string | {reason} | undefined)
 *   ToolExecution extends ToolExecutionInput { name, arguments, agent }
 */

import { appendFileSync, mkdirSync } from "node:fs";

export const name = "path-guard";

// tools 是硬依赖：没有它这个插件就不该挂上。
export const inject = ["tools"];

const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "create_file", "write_file", "multi_edit"]);
const SHELL_TOOLS = new Set(["pwsh", "bash", "shell", "run_command"]);
// shell 观察档里，只有出现这些「写动词」才记成 would-deny-write，避免把读命令也记成风险。
const SHELL_WRITE_VERB =
  /(\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|\bNew-Item\b|\bRemove-Item\b|\bMove-Item\b|\bRename-Item\b|\bCopy-Item\b|\bClear-Content\b|\bSet-ItemProperty\b|>>?\s*\S+|\bdel\b|\brm\b|\bmv\b|\bcp\b|\btee\b|\bsed\s+-i\b)/i;

function str(value) {
  return typeof value === "string" ? value : "";
}

function shortError(error) {
  return String(error?.message ?? error ?? "unknown error");
}

// ── 路径归一 ───────────────────────────────────────────────────────────────
function toPosix(p) {
  return str(p).trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/");
}

// 解析 . / ..（只处理 posix 形式；Windows 盘符保持原样）
function resolvePosix(p) {
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  const lead = p.startsWith("/") ? "/" : "";
  return lead + parts.join("/");
}

function normalize(raw, cwd) {
  let p = toPosix(raw);
  if (!p) return "";
  // 去掉可能的 file:// 前缀
  p = p.replace(/^file:\/*/i, "");
  const isAbs = /^[a-zA-Z]:\//.test(p) || p.startsWith("/");
  if (!isAbs) p = `${toPosix(cwd).replace(/\/+$/, "")}/${p}`;
  return resolvePosix(p).toLowerCase();
}

// ── 从工具参数里捞出「这次要写到哪里」 ──────────────────────────────────────
function candidatePaths(toolName, args, cwd) {
  const out = [];
  const push = (v) => {
    const n = normalize(v, cwd);
    if (n) out.push(n);
  };
  if (!args || typeof args !== "object") return out;

  if (WRITE_TOOLS.has(toolName)) {
    for (const key of ["file_path", "filePath", "path", "filename", "file"]) push(args[key]);
    // apply_patch 这类把目标写在补丁正文里的工具：抓 *** Update File: / *** Add File: 行
    const patch = str(args.patch || args.diff || args.input);
    if (patch) {
      const re = /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)$/gm;
      let m;
      while ((m = re.exec(patch))) push(m[1].trim());
    }
  }
  return out;
}

export function apply(ctx, config = {}) {
  const cwd = str(config.cwd) || process.cwd();
  const mode = config.mode === "dry-run" ? "dry-run" : "enforce";
  const shellMode = config.shellMode === "enforce" ? "enforce" : "dry-run";
  const logPath = str(config.logPath);
  const raw = Array.isArray(config.protected) ? config.protected : [];
  const protectedPaths = raw
    .map((item) => ({
      path: normalize(item?.path, cwd),
      isFile: !String(item?.path || "").endsWith("/") && /\.[a-z0-9]{2,6}$/i.test(String(item?.path || "")),
      reason: str(item?.reason) || "protected path",
    }))
    .filter((item) => Boolean(item.path));

  // ── 落盘日志（同步写一行，失败不影响判定）────────────────────────────────
  function logDecision(record) {
    if (!logPath) return;
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n";
      // 同步写：guard 是同步回调，异步写会丢行。
      mkdirSync(logPath.replace(/\/[^/]+$/, ""), { recursive: true });
      appendFileSync(logPath, line, "utf8");
    } catch {
      /* 日志失败不改变拦截结果 */
    }
  }

  function matchProtected(normalizedPath) {
    for (const item of protectedPaths) {
      if (item.isFile) {
        if (normalizedPath === item.path) return item;
      } else if (normalizedPath === item.path || normalizedPath.startsWith(`${item.path}/`)) {
        return item;
      }
    }
    return null;
  }

  function denyByStructuredTool(execution) {
    const toolName = String(execution?.name || "");
    if (!WRITE_TOOLS.has(toolName)) return undefined;
    const paths = candidatePaths(toolName, execution?.arguments, cwd);
    for (const p of paths) {
      const hit = matchProtected(p);
      if (!hit) continue;
      const enforce = mode === "enforce";
      logDecision({
        kind: enforce ? "deny" : "would-deny",
        tool: toolName,
        path: p,
        rule: hit.path,
        agent: String(execution?.agent?.id || ""),
      });
      if (!enforce) continue;
      return {
        reason:
          `path-guard 拒绝写入：${p}\n` +
          `命中的保护路径：${hit.path}（${hit.reason}）\n` +
          `要做就用作业单走引擎/工具链，不要由会话直写。`,
        info: { name: "path-guard", code: "protected_path" },
      };
    }
    return undefined;
  }

  function observeShell(execution) {
    const toolName = String(execution?.name || "");
    if (!SHELL_TOOLS.has(toolName)) return undefined;
    const args = execution?.arguments;
    const cmd = str(args?.command || args?.cmd || args?.script);
    if (!cmd) return undefined;
    const lower = cmd.toLowerCase();
    for (const item of protectedPaths) {
      // 用「相对段」匹配：命令里可能写绝对或相对路径，统一用路径末段串比对
      const tail = item.path.split("/").slice(-2).join("/");
      if (!lower.includes(tail) && !lower.includes(item.path)) continue;
      const writeish = SHELL_WRITE_VERB.test(cmd);
      const enforce = shellMode === "enforce" && writeish;
      logDecision({
        kind: enforce ? "deny" : writeish ? "would-deny-write" : "shell-touch",
        tool: toolName,
        rule: item.path,
        command: cmd.slice(0, 300),
        agent: String(execution?.agent?.id || ""),
      });
      if (!enforce) continue;
      return {
        reason:
          `path-guard 拒绝 shell 写操作：命令触及保护路径 ${item.path}（${item.reason}）。\n` +
          `如需变更，请走作业单；读操作请直接用 read/grep，不要绕 shell。`,
        info: { name: "path-guard", code: "protected_path_shell" },
      };
    }
    return undefined;
  }

  try {
    ctx.tools.guard?.((execution) => {
      try {
        return denyByStructuredTool(execution) ?? observeShell(execution);
      } catch {
        // 守卫自身出错绝不能拦死正常工具：宁可放过，也不能把会议话弄瘫。
        return undefined;
      }
    });
    logDecision({
      kind: "boot",
      mode,
      shellMode,
      protectedCount: protectedPaths.length,
      paths: protectedPaths.map((p) => p.path),
    });
    console.log(`[path-guard] active mode=${mode} shell=${shellMode} protected=${protectedPaths.length}`);
  } catch (error) {
    console.warn("[path-guard] guard registration failed:", shortError(error));
  }
}
