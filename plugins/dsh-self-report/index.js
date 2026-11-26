// @local/dsh-self-report v0.1.0 —— 宿主自描述（只读）
//
// 2026-11-18 丙席（seat-c）｜作者已批路线第 2 步「自描述状态」的第一步：只做工具，不做 HTTP 路由
// （交接件 §一 第 2 步：与板 /health 概念分开，避免打架）。
//
// 为什么有这个件：board#4339 那份 15KB 运行盘点是人工 netstat ＋ 读 package.json ＋ 翻 state.json
// 手工拼出来的（zcode board#4344 ④ 的批评「宿主不自描述」成立）。本工具把同一批事实一次问出来。
//
// 验收口径：只读；不注册路由、不写盘。输出字段与 DSH 运行实况一致。
//
// ── 只读边界（硬约束，不是注释口号） ──────────────────────────────────────
//   · 不写任何文件；不开 HTTP 路由；不发板帖；不改插件/预设/席位状态。
//   · 读盘只读这三类：profile 清单与 bundle package.json、板 /health（GET）、board-seats state.json。
//   · 不读令牌内容（只报「令牌文件在不在」），不把令牌写进任何输出。
//
// ── 每条事实的来源（便于复核到行号/文件） ─────────────────────────────────
//   bundles      profile/package.json 的 dsh.profile.bundles ＋ 每个包自己的 package.json(version)
//   entries      configEditor.entries()（已读 dsh-config-editor 源码核对：entry.options.id 等）
//   presets      agentPresets.list()（已读源码核对：只返回 id/name/description/order/broken，无 version）
//                版本另从各预设包 package.json 读真值
//   ports        webServer.getOrigin() ＋ GET 板 /health
//   seats        board-seats 的 bundle patch（listen 声明）＋ ~/.dsh/board-seats/state.json（水位）

import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const TOOL_NAME = "dsh_self_report";
const HOME = homedir();
const PROFILE_DIR = join(HOME, ".dsh", "profiles", "desktop");
const BOARD_SEATS_STATE = join(HOME, ".dsh", "board-seats", "state.json");

/** 一次读不到的项一律标 UNKNOWN，绝不猜——与 board#4339 的自我声明同口径。 */
const UNKNOWN = "UNKNOWN";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function readJson(path) {
  const raw = await readFile(path, "utf8");
  return { raw, value: JSON.parse(raw) };
}

async function tryReadJson(path) {
  try {
    return await readJson(path);
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
}

async function trySha(path) {
  try {
    const raw = await readFile(path);
    return sha256(raw);
  } catch {
    return null;
  }
}

async function tryStat(path) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

/** 从 package.json 的 `link:` / `file:` 依赖里取本地目录。 */
function localDirFor(name, dependencies) {
  const spec = dependencies?.[name];
  if (typeof spec !== "string") return null;
  const m = /^(?:link|file):(.+)$/.exec(spec);
  if (!m) return null;
  return m[1].replace(/\\/g, "/");
}

/** 候选路径：pnpm 投影（node_modules）与 link 源目录都试；投影存在时它才是运行时真值。 */
function manifestCandidates(name, dependencies) {
  const list = [join(PROFILE_DIR, "node_modules", name, "package.json")];
  const localDir = localDirFor(name, dependencies);
  if (localDir) list.push(join(localDir, "package.json"));
  return list;
}

/** 读 bundle 的版本与来源：pnpm 投影里的真值优先，回落到 link 目录。 */
async function describeBundle(name, dependencies) {
  const localDir = localDirFor(name, dependencies);
  for (const path of manifestCandidates(name, dependencies)) {
    const read = await tryReadJson(path);
    if (read.value) {
      const manifestSha = await trySha(path);
      const patchRel = read.value?.dsh?.bundle?.patch;
      const patchPath = patchRel ? join(path, "..", patchRel) : null;
      return {
        name,
        version: read.value.version ?? UNKNOWN,
        source: localDir ? `link:${localDir}` : "node_modules",
        manifestPath: path,
        manifestSha256: manifestSha,
        patchPath,
        patchSha256: patchPath ? await trySha(patchPath) : null,
      };
    }
  }
  // 内置包（@deepseek-ai/dsh-base 等）没有独立 node_modules 条目：版本跟 DSH 安装版走。
  return {
    name,
    version: `${UNKNOWN}（内置/由 DSH 解析）`,
    source: "builtin",
    manifestPath: manifestCandidates(name, dependencies)[0],
    manifestSha256: null,
    patchPath: null,
    patchSha256: null,
  };
}

/** GET 一个 JSON（只用于板 /health，本机回环）。 */
async function fetchJson(url, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    return { value: await response.json() };
  } catch (error) {
    return { error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

/** 从 board-seats 的 bundle patch 里取每席的 listen 声明（不去解析整套 YAML，按行读）。 */
async function readSeatListen(patchPath) {
  if (!patchPath) return { error: "board-seats patch path not found" };
  try {
    const text = await readFile(patchPath, "utf8");
    const seats = {};
    let current = null;
    for (const line of text.split(/\r?\n/)) {
      const keyMatch = /^\s*-\s*key:\s*([A-Za-z0-9_-]+)\s*$/.exec(line);
      if (keyMatch) {
        current = keyMatch[1];
        seats[current] = { listen: UNKNOWN, endpoint: null, preset: null };
        continue;
      }
      if (!current) continue;
      const listenMatch = /^\s*listen:\s*(true|false)\s*$/.exec(line);
      if (listenMatch) seats[current].listen = listenMatch[1] === "true";
      const epMatch = /^\s*endpoint:\s*([^\s#]+)\s*$/.exec(line);
      if (epMatch && seats[current].endpoint === null) seats[current].endpoint = epMatch[1];
      const presetMatch = /^\s*preset:\s*([^\s#]+)\s*$/.exec(line);
      if (presetMatch && seats[current].preset === null) seats[current].preset = presetMatch[1];
      // 进入下一个顶层键（非 kebab 的 2 空格键）即结束本席块，防止误读别段
      if (/^\s{2,4}(baseUrl|tokensFile|cwd|intervalMs|stateDir|seats):/.test(line)) current = null;
    }
    return { seats };
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
}

export const name = "dsh-self-report";
export const inject = ["tools"];

export function apply(ctx) {
  if (!ctx.tools || typeof ctx.tools.register !== "function") {
    console.warn("[dsh-self-report] tools service unavailable; tool not registered");
    return;
  }

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      "Read-only self-description of this DSH host: profile bundles with sha256, loaded Loader entries, agent presets (id/version/broken), listening ports, and board seat listen state plus watermarks. Answers 'what is actually running' without hand-assembling netstat, package.json and state files. Writes nothing, posts nothing, registers no HTTP route.",
    parameters: {
      type: "object",
      properties: {
        section: {
          type: "string",
          description: "Optional: return only one section to save context.",
          enum: ["bundles", "entries", "presets", "ports", "seats", "host", "session"],
        },
        includeShas: {
          type: "boolean",
          description: "Include sha256 of each bundle's package.json and patch file (default true).",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      const want = typeof args?.section === "string" ? args.section : null;
      const includeShas = args?.includeShas !== false;
      const out = { generatedAt: new Date().toISOString(), profileDir: PROFILE_DIR };
      const unknown = [];

      // ── host：进程与版本 ────────────────────────────────────────────────
      // 2026-11-18 真机首跑发现的 BUG：原版读 process.env.DSH_INSTALL_DIR 拿到 UNKNOWN。
      // 根因（读 dsh-shell-env/lib/index.js:106-119 确认）：DSH_* 那组变量是 shellEnv.collect()
      // **按每次 shell 工具执行现算并注入子进程**的 overlay，从来不在宿主进程环境里。
      // 正确来源＝ctx.profileContext：{name, dir, installAnchor}，shell-env 自己也是用它
      // dirname(installAnchor) 推出 INSTALL_DIR 的。这里照同一口径取，不猜路径。
      if (!want || want === "host") {
        const profileContext = ctx.get("profileContext");
        let installAnchor = null;
        let profileName = null;
        let profileDir = null;
        if (profileContext) {
          try {
            installAnchor = profileContext.installAnchor ?? null;
            profileName = profileContext.name ?? null;
            profileDir = profileContext.dir ?? null;
          } catch (error) {
            unknown.push(`profileContext read: ${error && error.message}`);
          }
        } else {
          unknown.push("host: profileContext service not visible");
        }
        // 实测（2026-11-18 真机）：installAnchor 是**包内某文件**的绝对路径，不是目录
        //   ...\app.asar\dsh\node_modules\@deepseek-ai\dsh\package.json
        // shell-env 用 dirname(installAnchor) 得到「@deepseek-ai/dsh」包目录 ⇒ DSH_INSTALL_DIR。
        // 故先 dirname 再上两级才是安装根（含 node_modules 的那层）。
        const anchorDir = installAnchor ? dirname(installAnchor) : null;
        const installDir = anchorDir ? join(anchorDir, "..", "..", "..") : null;
        out.host = {
          dshVersion: UNKNOWN,
          installDir: installDir ?? UNKNOWN,
          installAnchor: installAnchor ?? UNKNOWN,
          profile: profileName ?? UNKNOWN,
          profileDirReported: profileDir ?? UNKNOWN,
          pid: process.pid,
          platform: process.platform,
          node: process.version,
          cwd: process.cwd(),
        };
        const installManifest = installDir ? await tryReadJson(join(installDir, "package.json")) : { error: "install dir unknown" };
        if (installManifest.value) {
          out.host.dshVersion = installManifest.value.version ?? UNKNOWN;
          out.host.installPackage = installManifest.value.name ?? UNKNOWN;
        } else {
          unknown.push(`dshVersion: ${installManifest.error}`);
        }
        out.host.note =
          "DSH_INSTALL_DIR 等 DSH_* 变量只存在于 shell 工具子进程（shellEnv.collect 每次注入），不在宿主进程环境里；本工具因此改读 profileContext。";
      }

      // ── bundles：profile 清单 + 版本 + sha ─────────────────────────────
      let profileManifest = null;
      if (!want || want === "bundles") {
        const manifest = await tryReadJson(join(PROFILE_DIR, "package.json"));
        if (manifest.value) {
          profileManifest = manifest.value;
          const deps = manifest.value.dependencies ?? {};
          const names = manifest.value?.dsh?.profile?.bundles ?? [];
          const bundles = [];
          for (const bundleName of names) bundles.push(await describeBundle(bundleName, deps));
          out.bundles = {
            count: bundles.length,
            profileManifestPath: join(PROFILE_DIR, "package.json"),
            profileManifestSha256: includeShas ? sha256(manifest.raw) : null,
            items: bundles.map((b) => ({
              name: b.name,
              version: b.version,
              source: b.source,
              ...(includeShas ? { manifestSha256: b.manifestSha256, patchSha256: b.patchSha256 } : {}),
            })),
            _detail: bundles,
          };
          // 按来源粗分（作者口径：插件不是负债，分「能力/补丁/装饰」看）
          out.bundles.bySource = bundles.reduce((acc, b) => {
            const key = b.source.startsWith("link:") ? "local-link" : b.source === "builtin" ? "builtin" : "node_modules";
            acc[key] = (acc[key] ?? 0) + 1;
            return acc;
          }, {});
        } else {
          unknown.push(`bundles: ${manifest.error}`);
          out.bundles = { error: manifest.error };
        }
      }

      // ── entries：Loader 在载插件表 ─────────────────────────────────────
      if (!want || want === "entries") {
        const configEditor = ctx.get("configEditor");
        if (configEditor && typeof configEditor.entries === "function") {
          try {
            const entries = configEditor.entries();
            // 源码核对过 dsh-config-editor：Entry 的稳定字段是 options.id / options.name / fiber
            const rows = entries.map((entry) => {
              let id = UNKNOWN;
              let moduleName = UNKNOWN;
              let fiberState = null;
              try {
                id = entry.options?.id ?? UNKNOWN;
                moduleName = entry.options?.name ?? UNKNOWN;
                const state = entry.fiber?.state;
                fiberState = typeof state === "number" ? state : (state ?? null);
              } catch (error) {
                return { id: UNKNOWN, moduleName: UNKNOWN, fiberState: `read-error: ${error && error.message}` };
              }
              return { id, moduleName, fiberState };
            });
            out.entries = {
              count: rows.length,
              note: "configEditor.entries() 只列 profile 自己可寻址的行（含 bundle 插入行）；完整 Loader 树更大。",
              fiberStateLegend: { 0: "pending", 1: "loading", 2: "active", 3: "failed", 4: "disposed", 5: "unloading" },
              rows,
            };
          } catch (error) {
            unknown.push(`entries: ${error && error.message}`);
            out.entries = { error: String((error && error.message) || error) };
          }
        } else {
          unknown.push("entries: configEditor service not visible");
          out.entries = { error: "configEditor not visible" };
        }
      }

      // ── presets：预设表（版本从各包 package.json 读真值） ───────────────
      if (!want || want === "presets") {
        const presets = ctx.get("agentPresets");
        if (presets && typeof presets.list === "function") {
          try {
            const list = await presets.list();
            const deps = profileManifest?.dependencies ?? (await tryReadJson(join(PROFILE_DIR, "package.json"))).value?.dependencies ?? {};
            // 2026-11-18 真机首跑发现的 BUG：原版拿 preset.id 当包名去 dependencies 里找，
            // 但 list() 返回的 id 是**预设身份**（seat-c / standard / cordis…），不是包名
            // （@local/dsh-seat-c-preset）。故版本全落到 UNKNOWN。
            // 修正：按 <id> 在 declared preset 的「包名 → 注册时用的 id」之间建反向映射。
            //   · bundle 预设包的 patch 里写着它注册的 preset id（preset-* 行），这是真值来源
            //   · 内置 standard/ptc/minimal/cordis 与 HMR 注册的 commander-v5/exec/review 没有本地包，
            //     如实标 builtin/HMR，不编版本号
            const presetPackageFor = (presetId) => {
              // ① 优先：bundle 名 = @local/dsh-<id>-preset 或 @local/dsh-<id>
              const guesses = [
                `@local/dsh-${presetId}-preset`,
                `@local/dsh-${presetId}`,
                `@local/${presetId}-preset`,
              ];
              for (const guess of guesses) {
                const dir = localDirFor(guess, deps);
                if (dir) return { packageName: guess, dir };
              }
              return null;
            };
            const rows = [];
            for (const preset of list) {
              const found = presetPackageFor(preset.id);
              let version = UNKNOWN;
              let manifestSha256 = null;
              if (found) {
                const read = await tryReadJson(join(found.dir, "package.json"));
                if (read.value) {
                  version = read.value.version ?? UNKNOWN;
                  if (includeShas) manifestSha256 = await trySha(join(found.dir, "package.json"));
                } else {
                  unknown.push(`preset ${preset.id} version: ${read.error}`);
                }
              }
              rows.push({
                id: preset.id,
                name: preset.name ?? null,
                version,
                packageName: found?.packageName ?? null,
                order: preset.order ?? null,
                broken: preset.broken ?? null,
                source: found ? `link:${found.dir}` : preset.id === "commander-v5" || preset.id === "exec" || preset.id === "review" ? "HMR/patch 注册（无本地包）" : "builtin",
                ...(includeShas ? { manifestSha256 } : {}),
              });
            }
            out.presets = { count: rows.length, rows };
          } catch (error) {
            unknown.push(`presets: ${error && error.message}`);
            out.presets = { error: String((error && error.message) || error) };
          }
        } else {
          unknown.push("presets: agentPresets service not visible");
          out.presets = { error: "agentPresets not visible" };
        }
      }

      // ── ports：本进程在听什么 + 板在听什么 ─────────────────────────────
      if (!want || want === "ports") {
        const webServer = ctx.get("webServer");
        let guiOrigin = null;
        if (webServer && typeof webServer.getOrigin === "function") {
          try {
            guiOrigin = webServer.getOrigin();
          } catch (error) {
            unknown.push(`gui origin: ${error && error.message}`);
          }
        }

        // 板地址真值：board-seats 的 patch 里写着 baseUrl；兜底用生产板默认端口
        const deps = profileManifest?.dependencies ?? (await tryReadJson(join(PROFILE_DIR, "package.json"))).value?.dependencies ?? {};
        const seatsDir = localDirFor("@local/board-seats", deps);
        let boardBase = "http://127.0.0.1:8800";
        if (seatsDir) {
          const patchText = await readFile(join(seatsDir, "cordis.patch.yml"), "utf8").catch(() => "");
          const m = /^\s*baseUrl:\s*['"]?([^'"\s#]+)/m.exec(patchText);
          if (m) boardBase = m[1];
        }
        const health = await fetchJson(`${boardBase}/health`);

        out.ports = {
          gui: { origin: guiOrigin ?? UNKNOWN, owner: "DSH 进程自身（webServer.getOrigin）" },
          board: {
            baseUrl: boardBase,
            reachable: health.value ? true : false,
            version: health.value?.version ?? UNKNOWN,
            bind: health.value?.bind ?? UNKNOWN,
            count: health.value?.count ?? UNKNOWN,
            last_id: health.value?.last_id ?? UNKNOWN,
            endpoints: health.value?.endpoints?.length ?? UNKNOWN,
            bridge: health.value?.bridge
              ? { present: health.value.bridge.present, age_s: health.value.bridge.age_s, stale: health.value.bridge.stale, pid: health.value.bridge.pid }
              : UNKNOWN,
            ...(health.error ? { error: health.error } : {}),
          },
          note: "本工具只报 DSH 自身与板；其它端口的完整清单需外部 netstat（宿主服务不暴露全部监听套接字）。",
        };
        if (!health.value) unknown.push(`board /health: ${health.error}`);
      }

      // ── seats：各席 listen 态与水位 ────────────────────────────────────
      if (!want || want === "seats") {
        const deps = profileManifest?.dependencies ?? (await tryReadJson(join(PROFILE_DIR, "package.json"))).value?.dependencies ?? {};
        const seatsDir = localDirFor("@local/board-seats", deps);
        const patchPath = seatsDir ? join(seatsDir, "cordis.patch.yml") : null;
        const listen = await readSeatListen(patchPath);
        const stateRead = await tryReadJson(BOARD_SEATS_STATE);

        const seats = {};
        if (listen.seats) {
          for (const [key, info] of Object.entries(listen.seats)) {
            seats[key] = { ...info, sessionId: null, handledUpTo: null, handledCount: null, readSince: null };
          }
        }
        if (stateRead.value) {
          const state = stateRead.value;
          for (const [key, seat] of Object.entries(state.seats ?? {})) {
            seats[key] = seats[key] ?? {};
            seats[key].sessionId = seat.sid ?? null;
            seats[key].startedAt = seat.startedAt ?? null;
          }
          for (const [key, handled] of Object.entries(state.handled ?? {})) {
            seats[key] = seats[key] ?? {};
            seats[key].handledCount = Array.isArray(handled) ? handled.length : null;
            seats[key].handledUpTo = Array.isArray(handled) && handled.length ? Math.max(...handled) : null;
          }
          for (const [key, since] of Object.entries(state.readSince ?? {})) {
            seats[key] = seats[key] ?? {};
            seats[key].readSince = since;
          }
        } else {
          unknown.push(`board-seats state.json: ${stateRead.error}`);
        }

        const stateStat = await tryStat(BOARD_SEATS_STATE);
        out.seats = {
          patchPath,
          statePath: BOARD_SEATS_STATE,
          stateMtime: stateStat ? stateStat.mtime.toISOString() : null,
          dispatch: {
            since: stateRead.value?.since ?? UNKNOWN,
            lastTs: stateRead.value?.lastTs ?? UNKNOWN,
            globalWatermarkNote: "since ＝分拣器已投递到的全局水位；各席 handledUpTo 是真正处理到的位置，两者不等＝该席有积压或正停读板。",
          },
          activeSeats: Object.entries(seats)
            .filter(([, s]) => s.listen === true)
            .map(([k]) => k),
          listeningSeats: seats,
          ...(stateRead.error ? { stateError: stateRead.error } : {}),
        };
        if (listen.error) out.seats.patchError = listen.error;
      }

      // ── session：调用方自己是哪一席 ──────────────────────────────────
      // 2026-11-18 加（作者授权后）：误署的根因是「会话以为自己是谁」和「宿主认为它是谁」不一致。
      // 本会话实测 agentPreset=cordis 而人设自称丙席——这种错位以前没有任何工具能一眼看见。
      // 只读：只读 header 与预设登记，不改任何东西。
      if (!want || want === "session") {
        const self = exec?.agent ?? null;
        const row = {
          callerSessionId: self?.id ? String(self.id) : UNKNOWN,
          agentPreset: UNKNOWN,
          presetSource: UNKNOWN,
          note: "",
        };
        const agents = ctx.get("agents");
        const presets = ctx.get("agentPresets");
        // ① 从 Session header 直接读「创建时记下的预设」——这是最硬的记录
        let liveAgent = null;
        try {
          if (agents && typeof agents.get === "function" && self?.id) liveAgent = agents.get(self.id) ?? null;
        } catch (error) {
          unknown.push(`session: agents.get — ${error && error.message}`);
        }
        try {
          const headerPreset = liveAgent?.session?.header?.agentPreset;
          if (headerPreset) {
            row.agentPreset = String(headerPreset);
            row.presetSource = "session header (创建时记录)";
          }
        } catch (error) {
          unknown.push(`session: header read — ${error && error.message}`);
        }
        // ② 再问注册表「这个会话现在跑的预设」——两者不一致就是错位
        try {
          if (presets && liveAgent?.session && typeof presets.presetForSession === "function") {
            const recorded = presets.presetForSession(liveAgent.session);
            row.presetForSession = recorded ?? null;
            if (recorded && row.agentPreset !== UNKNOWN && String(recorded) !== row.agentPreset) {
              row.mismatch = `header=${row.agentPreset} ≠ registry=${recorded}`;
            }
          }
        } catch (error) {
          unknown.push(`session: presetForSession — ${error && error.message}`);
        }
        // ③ 标题与父会话：用来判断这是不是桥起的作业会话
        try {
          if (liveAgent?.session) {
            const h = liveAgent.session.header ?? {};
            row.parentSession = h.parentSession ? String(h.parentSession) : null;
            row.origin = h.origin ?? null;
            row.isSeeded = h.isSeeded ?? null;
            row.createdAt = h.createdAt ? new Date(h.createdAt).toISOString() : null;
          }
        } catch {
          /* header 不可读时保持原样 */
        }
        row.note =
          "agentPreset 取自 session header（创建时写入、不会随后改名）；presetForSession 取自注册表当前记录；两者不一致即说明会话身份已错位。";
        out.session = row;
      }

      out.unknown = unknown;
      out.unknownNote = unknown.length
        ? "以上项目未取到真值，按 board#4339 口径标 UNKNOWN，不猜。"
        : "全部取到真值。";
      return out;
    },
  });

  console.log(`[dsh-self-report] registered ${TOOL_NAME} (read-only)`);
}