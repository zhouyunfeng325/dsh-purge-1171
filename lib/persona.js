import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import { findDshHome, atomicWriteFile } from "./core.js";

/**
 * 人格（persona）层。
 *
 * 与既有注入链的关系（刻意做成互不覆盖）：
 *   · prompt-inject.md / 规则集 / cwd 指令 → 仍然是「操作者正文」，占 dsh-purge 主段；
 *   · 人格 → 独立 section（name `dsh-purge:persona`），紧跟在主段之后，
 *     由 lib/index.js 的 rewriteLiveAssembly 在宿主 assemble 之后插入，
 *     因此不受宿主 PERSONA_SECTION_NAMES 白名单裁剪，也不改动 prompt-inject.md 一个字节；
 *   · 关掉人格（enabled=false）时返回空串，整段消失，链路上行为与安装前完全一致。
 *
 * 存储（全部落在 $DSH_HOME/dsh-purge/personas/）：
 *   index.json    { version, enabled, modes:{redteam,normal}, presets:{<presetName>:<id>} }
 *   <id>.md       人格正文
 *   <id>.json     { name }
 */

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_BYTES = 128 * 1024;
const MAX_NAME = 64;
const INDEX_VERSION = 1;

/** 内置模式槽。presets 表可以再按智能体预设名精确绑定，优先级更高。 */
export const MODE_SLOTS = ["redteam", "normal"];

export const PERSONA_SECTION = "dsh-purge:persona";
const MARKER_OPEN = "<!-- dsh-purge:persona";
const MARKER_CLOSE = "dsh-purge:persona:end -->";

export function personaDir(dshHome) {
  return path.join(path.normalize(String(dshHome || findDshHome() || "")), "dsh-purge", "personas");
}

export function personaIndexPath(dshHome) {
  return path.join(personaDir(dshHome), "index.json");
}

export function personaPath(dshHome, id) {
  return path.join(personaDir(dshHome), id + ".md");
}

export function personaMetaPath(dshHome, id) {
  return path.join(personaDir(dshHome), id + ".json");
}

export function validPersonaId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

function normalizeName(id, meta) {
  const name = typeof meta?.name === "string" && meta.name.trim()
    ? meta.name.trim().slice(0, MAX_NAME)
    : id;
  return { name };
}

export function formatPersonaSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

/**
 * 人格正文里的 ChatML / project 标签一律拆掉：人格是独立段，
 * 放第二套信封会让后面的官方段被吞进未闭合块。规则与 identity.stripChatmlTags 一致，
 * 这里内联一份，避免 persona.js 反过来依赖整个 identity 链。
 */
export function sanitizePersonaBody(text) {
  return String(text ?? "")
    .replace(/<\|im_start\|>\s*system\s*:\s*/gi, "")
    .replace(/<\/?project_instructions>/gi, "")
    .replace(/<\|im_end\|>/g, "");
}

// 组装时每 400ms 会问一次，按 mtime+size 缓存，避免每步都同步读两个小文件。
const cfgCache = { key: "", value: null };
const bodyCache = new Map();

function fileKey(fp) {
  try {
    const st = fs.statSync(fp);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

export function invalidatePersonaCache() {
  cfgCache.key = "";
  cfgCache.value = null;
  bodyCache.clear();
}

function emptyConfig() {
  return {
    version: INDEX_VERSION,
    enabled: false,
    // 空配置就是没有任何绑定：面板「没添加时是空的」由这里决定。
    modes: {},
    presets: {},
  };
}

/** 兼容两种历史形态：纯字符串（旧）与 { id, on }。 */
function normalizeModeEntry(value) {
  if (typeof value === "string") {
    return validPersonaId(value) ? { id: value, on: true } : null;
  }
  if (!value || typeof value !== "object") return null;
  const id = validPersonaId(value.id) ? value.id : "";
  const on = value.on !== false;
  if (!id && on) return null; // 空绑定且默认开启 → 不落盘
  return { id, on };
}

function normalizeConfig(raw) {
  const base = emptyConfig();
  if (!raw || typeof raw !== "object") return base;
  // modes 不限槽位：任意 key 都能存一条「模式 → 人格」，key 通常是智能体预设名。
  // 只保留真正有绑定的条目（有 id，或显式停用）；不再自动补 redteam/normal，
  // 否则面板永远显示两行空绑定。
  const modes = {};
  if (raw.modes && typeof raw.modes === "object" && !Array.isArray(raw.modes)) {
    for (const [key, value] of Object.entries(raw.modes)) {
      const name = String(key || "").trim().slice(0, MAX_NAME);
      if (!name) continue;
      const entry = normalizeModeEntry(value);
      if (entry && (entry.id || entry.on === false)) modes[name] = entry;
    }
  }
  const presets = {};
  if (raw.presets && typeof raw.presets === "object" && !Array.isArray(raw.presets)) {
    for (const [key, value] of Object.entries(raw.presets)) {
      const name = String(key || "").trim().slice(0, MAX_NAME);
      if (!name) continue;
      if (!validPersonaId(value)) continue;
      presets[name] = value;
    }
  }
  return {
    version: INDEX_VERSION,
    enabled: raw.enabled === true,
    modes,
    presets,
  };
}

export function readPersonaConfig(dshHome) {
  const fp = personaIndexPath(dshHome);
  const key = fileKey(fp);
  if (cfgCache.value && cfgCache.key === key) return cfgCache.value;
  let value;
  try {
    value = normalizeConfig(JSON.parse(fs.readFileSync(fp, "utf8")));
  } catch {
    value = emptyConfig();
  }
  cfgCache.key = key;
  cfgCache.value = value;
  return value;
}

export async function writePersonaConfig(dshHome, next) {
  const cfg = normalizeConfig(next);
  const fp = personaIndexPath(dshHome);
  await fsp.mkdir(path.dirname(fp), { recursive: true });
  await atomicWriteFile(fp, JSON.stringify(cfg, null, 2));
  invalidatePersonaCache();
  return cfg;
}

async function readPersonaMeta(dshHome, id) {
  try {
    const parsed = JSON.parse(await fsp.readFile(personaMetaPath(dshHome, id), "utf8"));
    return normalizeName(id, parsed);
  } catch {
    return normalizeName(id, null);
  }
}

async function writePersonaMeta(dshHome, id, meta) {
  await fsp.mkdir(personaDir(dshHome), { recursive: true });
  await atomicWriteFile(personaMetaPath(dshHome, id), JSON.stringify(normalizeName(id, meta), null, 2));
}

export async function listPersonas(dshHome) {
  const dir = personaDir(dshHome);
  const out = [];
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return out;
  }
  for (const file of names) {
    if (!file.endsWith(".md")) continue;
    const id = file.slice(0, -3);
    if (!validPersonaId(id)) continue;
    let size = 0;
    let mtime = 0;
    try {
      const st = await fsp.stat(path.join(dir, file));
      size = st.size;
      mtime = st.mtimeMs || 0;
    } catch { /* ignore */ }
    const meta = await readPersonaMeta(dshHome, id);
    out.push({ id, name: meta.name, size, mtime });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export async function readPersona(dshHome, id) {
  if (!validPersonaId(id)) throw new Error(`invalid persona id: ${id}`);
  try {
    return await fsp.readFile(personaPath(dshHome, id), "utf8");
  } catch {
    return null;
  }
}

export async function savePersona(dshHome, id, text, meta) {
  if (!validPersonaId(id)) throw new Error(`invalid persona id: ${id}`);
  const body = sanitizePersonaBody(text);
  if (Buffer.byteLength(body, "utf8") > MAX_BYTES) {
    throw new Error("persona too large (max 128KB)");
  }
  await fsp.mkdir(personaDir(dshHome), { recursive: true });
  const fp = personaPath(dshHome, id);
  const mp = personaMetaPath(dshHome, id);
  let prevBody = null;
  let prevMeta = null;
  try { prevBody = await fsp.readFile(fp, "utf8"); } catch { /* 新人格 */ }
  try { prevMeta = await fsp.readFile(mp, "utf8"); } catch { /* 新人格 */ }
  try {
    await atomicWriteFile(fp, body);
    await writePersonaMeta(dshHome, id, meta);
  } catch (e) {
    try {
      if (prevBody === null) await fsp.unlink(fp).catch(() => {});
      else await atomicWriteFile(fp, prevBody);
    } catch { /* 回滚失败，原错继续抛 */ }
    if (prevMeta !== null) {
      try { await atomicWriteFile(mp, prevMeta); } catch { /* ignore */ }
    }
    throw e;
  }
  invalidatePersonaCache();
  return { id, name: normalizeName(id, meta).name, size: Buffer.byteLength(body, "utf8") };
}

/** 删人格时同时把引用它的模式槽 / 预设绑定清空，避免出现指向空文件的悬空引用。 */
export async function deletePersona(dshHome, id) {
  if (!validPersonaId(id)) throw new Error(`invalid persona id: ${id}`);
  for (const fp of [personaPath(dshHome, id), personaMetaPath(dshHome, id)]) {
    try {
      await fsp.unlink(fp);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  const cfg = readPersonaConfig(dshHome);
  let dirty = false;
  for (const [slot, entry] of Object.entries(cfg.modes)) {
    if (entry && entry.id === id) { delete cfg.modes[slot]; dirty = true; }
  }
  for (const [preset, value] of Object.entries(cfg.presets)) {
    if (value === id) { delete cfg.presets[preset]; dirty = true; }
  }
  if (dirty) await writePersonaConfig(dshHome, cfg);
  invalidatePersonaCache();
  return { removed: id, config: cfg };
}

/**
 * 决定这一轮用哪个人格条目。
 * 顺序：modes[当前预设名] > presets[当前预设名]（旧字段兼容）> 红队槽 > 普通槽。
 * 返回 { slot, id } 或 null。
 */
export function pickPersonaId(cfg, { preset = "", redteam = false } = {}) {
  if (!cfg || cfg.enabled !== true) return null;
  /** 该模式槽当前可用的人格 id：必须 on 且 id 合法。 */
  const activeId = (name) => {
    const entry = cfg.modes?.[name];
    if (!entry || entry.on === false) return null;
    return validPersonaId(entry.id) ? entry.id : null;
  };
  const presetName = String(preset || "").trim();
  if (presetName) {
    const byMode = activeId(presetName);
    if (byMode) return { slot: "mode:" + presetName, id: byMode };
    if (validPersonaId(cfg.presets?.[presetName])) {
      return { slot: "preset:" + presetName, id: cfg.presets[presetName] };
    }
  }
  const slot = redteam ? "redteam" : "normal";
  const id = activeId(slot);
  if (id) return { slot, id };
  return null;
}

/**
 * 面板「模式」下拉的选项：两个内置槽 + 本机装了的智能体预设。
 * 预设的中文名从 .agent-presets/<id>/preset.yml 的 name 字段读，读不到就用目录名。
 */
export function listPresetOptions(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  const out = [
    { id: "redteam", label: "红队会话", builtin: true },
    { id: "normal", label: "普通会话", builtin: true },
  ];
  if (!home) return out;
  const dir = path.join(home, ".agent-presets");
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return out;
  }
  for (const name of entries) {
    // 自动派生的子任务预设（*-child-<hash>）不给人选，它们跑的是父预设的人格。
    if (/-child-[0-9a-f]{6,}$/i.test(name)) continue;
    if (out.some((o) => o.id === name)) continue;
    let label = name;
    try {
      const yml = fs.readFileSync(path.join(dir, name, "preset.yml"), "utf8");
      const m = yml.match(/^name:\s*(.+)$/m);
      if (m) label = m[1].trim().replace(/^["']|["']$/g, "");
    } catch { /* 没有 preset.yml 就用目录名 */ }
    out.push({ id: name, label, builtin: false });
  }
  return out;
}

export function renderPersonaSection(id, body) {
  const text = String(body || "").trim();
  if (!text) return "";
  return [MARKER_OPEN + ` id=${id} -->`, text, MARKER_CLOSE].join("\n");
}

/** 解析这一轮要注入的人格段文本；关掉/没配/文件缺失都返回空串。 */
export function resolvePersonaSection(dshHome, info = {}) {
  const cfg = readPersonaConfig(dshHome);
  const hit = pickPersonaId(cfg, info);
  if (!hit) return { text: "", slot: "", id: "" };
  const fp = personaPath(dshHome, hit.id);
  const key = `${path.normalize(String(dshHome || ""))}|${fileKey(fp)}`;
  const cached = bodyCache.get(hit.id);
  let body;
  if (cached && cached.key === key) {
    body = cached.text;
  } else {
    try {
      body = fs.readFileSync(fp, "utf8");
    } catch {
      bodyCache.delete(hit.id);
      return { text: "", slot: hit.slot, id: hit.id, missing: true };
    }
    bodyCache.set(hit.id, { key, text: body });
  }
  return { text: renderPersonaSection(hit.id, body), slot: hit.slot, id: hit.id };
}

export async function personaStatus(dshHome, info = {}) {
  const config = readPersonaConfig(dshHome);
  const personas = await listPersonas(dshHome);
  const active = pickPersonaId(config, info);
  const known = new Set(personas.map((p) => p.id));
  const dangling = [];
  for (const [slot, entry] of Object.entries(config.modes)) {
    const id = entry && entry.id;
    if (id && !known.has(id)) dangling.push({ where: "mode:" + slot, id });
  }
  for (const [preset, id] of Object.entries(config.presets)) {
    if (id && !known.has(id)) dangling.push({ where: "preset:" + preset, id });
  }
  return {
    enabled: config.enabled,
    modes: config.modes,
    presets: config.presets,
    presetOptions: listPresetOptions(dshHome),
    slots: [...MODE_SLOTS],
    personas,
    dir: personaDir(dshHome),
    active: active ? { slot: active.slot, id: active.id } : null,
    dangling,
  };
}
