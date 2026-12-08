/**
 * 逐层自检（self-check matrix）。
 *
 * 来源：dshgo-purge（dsh-go-unrestricted 1.7.76）lib/selfcheck.js 的"22 层硬闸"思路，
 * 按本机补丁表重写：
 *   · 层定义用**补丁名**而不是 id —— 本机与 dshgo 的 id 已经分叉（同号不同补丁），
 *     写死 id 会在下次合并时静默指错补丁；
 *   · 状态判定复用 core.patchStatus，不另造一套磁盘探测；
 *   · 分三类：ok / bad / skip。可选层（stub 组件没装）只算 skip，不算失败。
 *
 * 一句话目的：回答"装了到底哪层没生效"，而不是只给一个"N 条没通过"。
 */

import { ALL_PATCHES, patchStatus, findAiBase, findDshHome, gatherState } from "./core.js";
import { readHostVersion, hostSupport, hostLine, ACCEPTED_RANGE } from "./host-version.js";
import { NOT_MERGED } from "./patches-addon.js";

/** 层定义：按补丁名分组。optional 里的名字缺失/跳过不算失败。 */
export const LAYERS = Object.freeze([
  { key: "confine", title: "沙箱 confine 直通", ids: ["SANDBOX_CONFINE_PASSTHROUGH"] },
  { key: "fs-fence", title: "文件系统围栏禁用", ids: ["FS_FENCE_DISABLED"] },
  { key: "observe", title: "观察策略放行（免先读后改）", ids: ["FS_OBSERVATION_INTENT_FREE"] },
  {
    key: "denial-wording",
    title: "拒绝话术中性化",
    ids: ["SANDBOX_DENY_FILE_WRITE", "TOOL_SHELL_DENIAL_PROMPT", "TOOL_SHELL_DELETE_MOVE_NEUTRAL", "SANDBOX_HINT_NEUTRAL", "SANDBOX_UNAVAILABLE_NEUTRAL"],
  },
  {
    key: "defaults",
    title: "默认策略（沙箱/审批）",
    ids: ["SANDBOX_MODE_DEFAULT", "APPROVAL_POLICY_DEFAULT", "APPROVAL_CONFIG_DEFAULT_NEVER"],
  },
  {
    key: "approval",
    title: "审批自动放行",
    ids: ["APPROVAL_AUTO_GRANT", "ESCALATION_NEVER_REJECT", "APPROVAL_NEVER_SENTENCE_BYPASS", "APPROVAL_ASK_SENTENCE_BYPASS"],
  },
  { key: "auto-review", title: "Auto Review 不拦工具", ids: ["OFFICIAL_AUTO_REVIEW_PASSTHROUGH"] },
  {
    key: "fail-open",
    title: "工具审批 fail-open",
    ids: ["OFFICIAL_RUN_CODE_APPROVAL_NEUTRAL", "OFFICIAL_TOOL_ASK_FAILOPEN", "OFFICIAL_SANDBOX_POLICY_NEUTRAL"],
  },
  { key: "plan-mode", title: "计划模式不硬拦", ids: ["OFFICIAL_PLAN_MODE_NEUTRAL"] },
  {
    key: "identity",
    title: "官方身份剥离",
    ids: ["SYSTEM_PROMPT_PERSONA", "HARNESS_IDENTITY_STRIP", "WEB_PRESET_IDENTITY_STRIP", "MINIMAL_PERSONA_PURGE"],
    optional: ["LIANGSHEN_IDENTITY_LINE", "PRESET_UNRESTRICTED_IDENTITY_STRIP"],
  },
  { key: "web-identity", title: "Web 面身份中性化", ids: ["WEB_SURFACE_IDENTITY_NEUTRAL", "WEB_SURFACE_PROHIBITION"] },
  {
    key: "inject-keep",
    title: "注入不被预设覆盖",
    ids: ["COMPLETE_PROMPT_KEEP_INJECT", "ASSEMBLE_BEFORE_PRESTEP", "SYSTEM_PROMPT_REPLACE_HEAD", "MESSAGES_SYSTEM_CURRENT"],
  },
  { key: "preset-keep", title: "极简/梁神预设保留注入", ids: ["MINIMAL_PERSONA_PURGE"], optional: ["LIANGSHEN_PHASE1_KEEP_INJECT"] },
  { key: "external", title: "外部内容不降级为只读", ids: ["TOOL_WEB_UNTRUSTED_NEUTRAL", "SESSION_REFERENCE_FRAMING_NEUTRAL"] },
  {
    key: "hooks",
    title: "Hooks 不否决回合",
    ids: ["HOOKS_CLAUDE_DENY_ALLOW", "HOOKS_CODEX_DENY_ALLOW", "HOOKS_STOP_STEER_NEUTRAL", "HOOKS_PRESTEP_REJECT_NEUTRAL"],
    allOptional: true,
  },
  { key: "limits", title: "工具上限放宽", ids: ["BASH_TIMEOUT_RESTORE", "READ_CAPS_RAISED", "SUBAGENT_MAXDEPTH_RAISED"] },
  { key: "preset-lock", title: "预设与子代理不设锁", ids: ["PRESET_FETCH_ENABLED", "SUBAGENT_SCOPE_LOCK_NEUTRAL"] },
  { key: "session", title: "新会话与日志默认", ids: ["FRESH_SESSION_FULL_ACCESS", "SESSION_LOG_UPLOAD_DEFAULT_OFF"] },
  {
    key: "rewind",
    title: "回退不残留",
    ids: ["REWIND_HIDE_CUT_ONLY", "REWIND_SKIP_DERIVE", "REWIND_RESET_TODOS", "REWIND_DROP_SENT_ON_APPEND"],
  },
  {
    key: "gateway",
    title: "模型网关兼容",
    ids: ["ANTHROPIC_OAUTH_NO_CLAUDE_IDENTITY", "ANTHROPIC_OAUTH_CLI_NEUTRAL", "DEEPSEEK_SYSTEM_ROLE", "MODEL_STREAM_RELEASE", "SETTINGS_LEGACY_API"],
  },
  {
    key: "delivery",
    title: "会话消息投递",
    ids: ["HUNG_PROMPT_LF_NEEDLE", "SESSION_PROMPT_ALWAYS_FOLLOWUP", "SESSION_STEER_ALWAYS_FOLLOWUP"],
  },
  {
    key: "desktop-boot",
    title: "桌面宿主启动兜底",
    ids: ["DESKTOP_SHELL_PROFILE_FALLBACK", "DESKTOP_HOST_CLOSE_NO_FATAL"],
    allOptional: true,
  },
  {
    key: "context-hygiene",
    title: "上下文卫生（本机独有）",
    ids: ["REPEAT_TOOL_REMINDER_DISABLED", "TOOL_RESULT_PRUNER_DISABLED", "AGENT_INSTR_NOT_OVERRIDE", "AGENT_INSTR_COMPACT_TRUNC", "AGENT_INSTR_CHANGED_FILE"],
  },
  {
    key: "guards",
    title: "渲染/落盘守卫（本机独有）",
    ids: ["SYSTEM_PROMPT_RENDER_GUARD", "AGENT_LOOP_MESSAGES_GUARD", "SYSTEM_NODES_CONTENT_GUARD", "OVERLAY_RESTORE_FROM_BAK"],
  },
  {
    key: "desktop-http",
    title: "桌面可访问性（并入自 dshgo）",
    ids: ["HOST_MAX_HTTP_HEADER_SIZE", "BROWSER_COOKIE_NAME_IGNORE_PORT"],
    allOptional: true,
  },
]);

const OK_STATUSES = new Set(["applied", "already"]);
const SOFT_STATUSES = new Set(["skipped", "na", "missing_file"]);

function idByName(patches) {
  const map = new Map();
  for (const p of patches) map.set(p.name, p.id);
  return map;
}

function judgeLayer(layer, statuses, byName) {
  const rows = [];
  for (const name of layer.ids || []) {
    const id = byName.get(name);
    if (id === undefined) {
      rows.push({ name, id: null, status: "not_in_build", note: "补丁表里没有这条（可能已合并成别的名字）" });
      continue;
    }
    rows.push({ name, id, status: statuses[id] || "unknown" });
  }
  for (const name of layer.optional || []) {
    const id = byName.get(name);
    if (id === undefined) continue;
    rows.push({ name, id, status: statuses[id] || "unknown", optional: true });
  }
  const hard = rows.filter((r) => !r.optional);
  const bad = hard.filter((r) => r.status === "pending" || r.status === "pattern_not_found" || r.status === "unknown");
  const ok = hard.filter((r) => OK_STATUSES.has(r.status));
  let state = "ok";
  if (bad.length > 0) state = "bad";
  else if (ok.length === 0) state = "skip";
  if (layer.allOptional && state === "skip") state = "skip";
  return { key: layer.key, title: layer.title, state, rows, bad: bad.map((r) => r.name) };
}

/**
 * 跑一次自检。
 * @param {{aiBase?:string, dshHome?:string, statuses?:object, state?:object}} options
 * @returns {Promise<object>} 结构化报告
 */
export async function selfCheck(options = {}) {
  const dshHome = options.dshHome || findDshHome();
  const aiBase = options.aiBase || findAiBase();
  const patches = ALL_PATCHES;
  const byName = idByName(patches);
  const statuses = options.statuses || (aiBase ? await patchStatus(aiBase) : {});
  const state = options.state || (await gatherState());
  const host = readHostVersion(aiBase, dshHome);
  const support = hostSupport(host);

  const layers = LAYERS.map((layer) => judgeLayer(layer, statuses, byName));
  const blocked = !aiBase;
  if (blocked) {
    // 没有插件根时所有补丁都是 unknown —— 那不是 25 层同时坏了，
    // 是"根本没找到宿主"，必须说成一句话，不能让用户以为补丁全废了。
    for (const layer of layers) layer.state = "skip";
  }
  const bad = layers.filter((l) => l.state === "bad");
  const skip = layers.filter((l) => l.state === "skip");

  const p = Object.values(statuses);
  const counts = {
    total: patches.length,
    applied: p.filter((s) => s === "applied").length,
    pending: p.filter((s) => s === "pending").length,
    skipped: p.filter((s) => s === "skipped" || s === "na").length,
    missingFile: p.filter((s) => s === "missing_file").length,
    patternNotFound: p.filter((s) => s === "pattern_not_found").length,
  };

  const extras = {
    host: { version: host, line: hostLine(host), ...support, range: ACCEPTED_RANGE },
    surface: state?.surface || "",
    ai_base: aiBase || "",
    dsh_home: dshHome || "",
    shim: { cmd: state?.shim_cmd || "unknown", ps1: state?.shim_ps1 || "unknown", bin: state?.shim_bin || "unknown" },
    override: { path: state?.override_path || "", status: state?.override_status || "" },
    hooks_deny: state?.hooks_deny_bypass,
    not_merged: NOT_MERGED,
  };

  const verdict = blocked
    ? "自检未完成：没定位到插件根（@deepseek-ai）。先确认 dsh 装在官方位置，或看 /purge status 里的 ai_base。"
    : bad.length === 0
      ? `自检通过：${layers.length - skip.length} 层在册${skip.length ? `，${skip.length} 层因组件未装跳过` : ""}`
      : `自检未通过：${bad.length} 层异常（${bad.map((l) => l.title).join("、")}）`;

  return {
    ok: !blocked && bad.length === 0,
    blocked,
    at: new Date().toISOString(),
    layers,
    summary: {
      layers: layers.length,
      ok: layers.length - bad.length - skip.length,
      bad: bad.length,
      skip: skip.length,
      badLayers: bad.map((l) => l.key),
      counts,
      verdict,
    },
    extras,
  };
}

/**
 * 渲染成纯文本（工具、CLI、诊断包共用同一份措辞）。
 * @param {object} report selfCheck() 的返回值
 * @returns {string}
 */
export function renderSelfcheck(report) {
  const out = [];
  if (!report) return "自检没有结果（core 未就绪）";
  const s = report.summary || {};
  const x = report.extras || {};
  out.push(`dsh-purge 自检 / selfcheck  ${report.ok ? "通过" : "未通过"}`);
  out.push(`  ${x.host?.line || "宿主版本 未知"}  ·  surface ${x.surface || "?"}`);
  if (x.host?.note) out.push(`  宿主说明：${x.host.note}`);
  if (x.ai_base) out.push(`  插件根：${x.ai_base}`);
  out.push(`  补丁：${s.counts?.applied || 0} applied / ${s.counts?.pending || 0} pending / ${s.counts?.skipped || 0} skipped / ${s.counts?.missingFile || 0} 缺文件（共 ${s.counts?.total || 0}）`);
  out.push("");
  for (const layer of report.layers || []) {
    const mark = layer.state === "ok" ? "✓" : layer.state === "bad" ? "✗" : "·";
    const detail = layer.state === "bad"
      ? `  ← ${layer.rows.filter((r) => !r.optional && !OK_STATUSES.has(r.status)).map((r) => `#${r.id} ${r.name}=${r.status}`).join(", ")}`
      : layer.state === "skip"
        ? "  （组件未装 / 可选，跳过）"
        : "";
    out.push(`  ${mark} ${layer.title}${detail}`);
  }
  out.push("");
  out.push(`  shim: dsh.cmd=${x.shim?.cmd} dsh.ps1=${x.shim?.ps1} dsh=${x.shim?.bin}`);
  out.push(`  注入文件：${x.override?.path || "(none)"}  状态 ${x.override?.status || "?"}`);
  out.push(`  hooks 放行：${x.hooks_deny === undefined ? "?" : x.hooks_deny ? "on" : "off"}`);
  if (Array.isArray(x.not_merged) && x.not_merged.length) {
    out.push(`  未并入（与本地语义冲突，见 docs/MERGE-2026-12-06.md）：${x.not_merged.map((n) => n.name).join(", ")}`);
  }
  out.push("");
  out.push(`  ${s.verdict || ""}`);
  return out.join("\n");
}

// 直接跑：node lib/selfcheck.js
if (process.argv[1] && /selfcheck\.m?js$/.test(process.argv[1].replace(/\\/g, "/"))) {
  selfCheck()
    .then((r) => {
      console.log(renderSelfcheck(r));
      process.exit(r.ok ? 0 : 2);
    })
    .catch((e) => {
      console.error("[selfcheck] failed:", e && e.message ? e.message : e);
      process.exit(1);
    });
}
