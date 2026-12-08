import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import { findDshHome, atomicWriteFile } from "../core.js";

/**
 * 外挂台偏移库：$DSH_HOME/dsh-purge/cheat/targets.json
 *
 * 结构：
 *   { "version": 1,
 *     "targets": { "game.exe": { "offsets": [
 *       { "name": "health", "module": "game.exe",
 *         "chain": ["0x123ABC0", "0x18", "0x2F0"], "type": "int32", "note": "" } ] } } }
 *
 * chain[0] 是模块内偏移，之后每项是一级指针解引用后的偏移。
 */
const MAX_NAME = 64;
const MAX_CHAIN = 8;

export const VARIABLE_TYPES = ["int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float", "double"];

export function cheatDir(dshHome) {
  return path.join(path.normalize(String(dshHome || findDshHome() || "")), "dsh-purge", "cheat");
}

export function targetsPath(dshHome) {
  return path.join(cheatDir(dshHome), "targets.json");
}

function emptyStore() {
  return { version: 1, targets: {} };
}

function normalizeOffset(raw) {
  const name = String(raw?.name || "").trim().slice(0, MAX_NAME);
  const module = String(raw?.module || "").trim();
  const type = VARIABLE_TYPES.includes(raw?.type) ? raw.type : "int32";
  const chain = (Array.isArray(raw?.chain) ? raw.chain : [])
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .slice(0, MAX_CHAIN);
  if (!name || !module || chain.length === 0) return null;
  for (const seg of chain) {
    if (!/^0x[0-9a-fA-F]+$/.test(seg) && !/^[0-9a-fA-F]+$/.test(seg)) return null;
  }
  return { name, module, chain, type, note: String(raw?.note || "").slice(0, 200) };
}

export function readStore(dshHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(targetsPath(dshHome), "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.targets !== "object") return emptyStore();
    return { version: 1, targets: parsed.targets };
  } catch {
    return emptyStore();
  }
}

export async function writeStore(dshHome, store) {
  const fp = targetsPath(dshHome);
  await fsp.mkdir(path.dirname(fp), { recursive: true });
  await atomicWriteFile(fp, JSON.stringify(store, null, 2));
  return store;
}

export function listOffsets(dshHome, target) {
  const store = readStore(dshHome);
  if (!target) {
    return Object.entries(store.targets).map(([name, v]) => ({
      target: name,
      count: Array.isArray(v?.offsets) ? v.offsets.length : 0,
    }));
  }
  const hit = store.targets[target];
  return Array.isArray(hit?.offsets) ? hit.offsets : [];
}

export async function upsertOffset(dshHome, target, rawOffset) {
  const name = String(target || "").trim();
  if (!name) throw new Error("target required");
  const offset = normalizeOffset(rawOffset);
  if (!offset) throw new Error("invalid offset: need name, module, chain(hex), type");
  const store = readStore(dshHome);
  const entry = store.targets[name] && typeof store.targets[name] === "object" ? store.targets[name] : {};
  const list = Array.isArray(entry.offsets) ? entry.offsets.slice() : [];
  const at = list.findIndex((o) => o.name === offset.name);
  if (at >= 0) list[at] = offset;
  else list.push(offset);
  store.targets[name] = { ...entry, offsets: list };
  await writeStore(dshHome, store);
  return { target: name, offsets: list };
}

export async function deleteOffset(dshHome, target, name) {
  const store = readStore(dshHome);
  const entry = store.targets[String(target || "")];
  if (!entry || !Array.isArray(entry.offsets)) return { target, removed: false };
  const before = entry.offsets.length;
  entry.offsets = entry.offsets.filter((o) => o.name !== name);
  if (entry.offsets.length === 0) delete store.targets[String(target || "")];
  await writeStore(dshHome, store);
  return { target, removed: entry.offsets.length !== before };
}

const CE_TYPE = {
  int8: "Byte", uint8: "Byte",
  int16: "2 Bytes", uint16: "2 Bytes",
  int32: "4 Bytes", uint32: "4 Bytes",
  int64: "8 Bytes", uint64: "8 Bytes",
  float: "Float", double: "Double",
};

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 元素文本里的双引号是合法的（CE 自己就写 "game.exe"+1234），只转 < & >。 */
function xmlText(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function hexPair(v) {
  const s = String(v).replace(/^0x/i, "");
  return s;
}

/** 生成 Cheat Engine 6+/7 能直接打开的 .CT XML。 */
export function buildCheatTable(target, offsets) {
  const rows = offsets.map((o, i) => {
    const base = `"${o.module}"+${hexPair(o.chain[0])}`;
    const offs = o.chain.slice(1);
    const offsetXml = offs.length
      ? `\n      <Offsets>\n${offs.map((v) => `        <Offset>${hexPair(v)}</Offset>`).join("\n")}\n      </Offsets>`
      : "";
    return [
      "    <CheatEntry>",
      `      <ID>${i}</ID>`,
      `      <Description>"${xmlEscape(o.name)}"</Description>`,
      `      <VariableType>${CE_TYPE[o.type] || "4 Bytes"}</VariableType>`,
      `      <Address>${xmlText(base)}</Address>${offsetXml}`,
      "    </CheatEntry>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<CheatTable CheatEngineTableVersion="46">',
    "  <CheatEntries>",
    rows.join("\n"),
    "  </CheatEntries>",
    "</CheatTable>",
    "",
  ].join("\n");
}

export async function exportCheatTable(dshHome, target) {
  const offsets = listOffsets(dshHome, target);
  if (!Array.isArray(offsets) || offsets.length === 0) {
    throw new Error(`no offsets saved for target: ${target}`);
  }
  const xml = buildCheatTable(target, offsets);
  const safe = String(target).replace(/[^a-zA-Z0-9._-]/g, "_");
  const fp = path.join(cheatDir(dshHome), `${safe}.CT`);
  await fsp.mkdir(path.dirname(fp), { recursive: true });
  await atomicWriteFile(fp, xml);
  return { path: fp, count: offsets.length };
}
