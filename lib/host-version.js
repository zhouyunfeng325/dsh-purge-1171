/**
 * 宿主 dsh 版本探测（host version probe）。
 *
 * 为什么单独一层：补丁锚点跟宿主版本一一对应。同一个补丁在 0.2.1 能命中，
 * 到 0.2.2 就可能是另一段原文；反过来新版本的补丁在老宿主上必然打不上。
 * 状态面板、自检、诊断包都要先说清"这台机器跑的是哪个宿主"，
 * 否则用户只能看到"N 条没通过"却不知道是补丁坏了还是宿主换代了。
 *
 * 纯函数 + 只读探测：不 import core.js（避免 core 与本模块成环），
 * 由调用方把 aiBase / dshHome 传进来。
 */

import fs from "node:fs";
import path from "node:path";

/** 本插件实测过的宿主版本。测过才写在这里，猜的不写。 */
export const TESTED_HOSTS = Object.freeze(["0.2.1-rc.5"]);

/** 接受范围（下限含、上限不含）。范围外不拒绝启动，只在状态里标出来。 */
export const ACCEPTED_RANGE = ">=0.2.0-rc.1 <0.2.3";

/**
 * 解析版本号。支持 `0.2.1-rc.5` / `0.2.1` / `1.2.3-beta.2+build`。
 * 解析不出来返回 null，调用方按"未知"处理，绝不抛。
 * @param {string} raw
 * @returns {{major:number,minor:number,patch:number,pre:string[],text:string}|null}
 */
export function parseVersion(raw) {
  const text = String(raw ?? "").trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".") : [],
    text,
  };
}

function comparePre(a, b) {
  // 语义化版本：有 prerelease 的比对应的正式版小；标识符逐段比，数字段按数值比。
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const n = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
      continue;
    }
    if (xn !== yn) return xn ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 比较两个版本号。
 * @param {string} left
 * @param {string} right
 * @returns {number|null} -1 / 0 / 1；任一侧解析失败返回 null
 */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePre(a, b);
}

function tryVersionOf(file) {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

/**
 * 读宿主 dsh 版本。
 *
 * 布局有三种，逐个试，读到就返回：
 *   · `<aiBase>/../../package.json` —— 桌面版 aiBase 是 `.../dsh/node_modules/@deepseek-ai`
 *   · `<aiBase>/../dsh/package.json` —— npm 嵌套安装
 *   · `<dshHome>/profiles/<p>/node_modules/@deepseek-ai/dsh/package.json`
 * @param {string} aiBase @deepseek-ai 目录
 * @param {string} [dshHome]
 * @returns {string} 版本号，读不到返回空串
 */
export function readHostVersion(aiBase, dshHome = "") {
  const base = String(aiBase ?? "").trim();
  const candidates = [];
  if (base !== "") {
    candidates.push(
      path.resolve(base, "..", "..", "package.json"),
      path.join(base, "..", "dsh", "package.json"),
      path.join(base, "dsh", "package.json"),
      path.join(base, "package.json"),
    );
  }
  const home = String(dshHome ?? "").trim();
  if (home !== "") {
    try {
      for (const name of fs.readdirSync(path.join(home, "profiles"))) {
        candidates.push(
          path.join(home, "profiles", name, "node_modules", "@deepseek-ai", "dsh", "package.json"),
          path.join(home, "profiles", name, "node_modules", "@deepseek-ai", "dsh-agent-loop", "package.json"),
        );
      }
    } catch {
      // 没有 profiles 目录（干净机器）时忽略
    }
  }
  for (const file of candidates) {
    const version = tryVersionOf(file);
    if (version !== "") return version;
  }
  return "";
}

/**
 * 归一化判定：这版宿主属于哪一档。
 *   tested    实测过（TESTED_HOSTS）
 *   tolerated 在 ACCEPTED_RANGE 内但没实测（锚点可能漂，状态里要写出来）
 *   untested  范围外（比下限老或比上限新）：不拦启动，但自检判"未适配"
 *   unknown   读不到版本
 * @param {string} version
 * @returns {{version:string,known:boolean,tested:boolean,supported:boolean,band:string,note:string}}
 */
export function hostSupport(version) {
  const v = String(version ?? "").trim();
  if (v === "") {
    return {
      version: "",
      known: false,
      tested: false,
      supported: false,
      band: "unknown",
      note: "读不到宿主版本（aiBase 或 profile 不可达）",
    };
  }
  if (TESTED_HOSTS.includes(v)) {
    return { version: v, known: true, tested: true, supported: true, band: "tested", note: `实测适配 ${v}` };
  }
  const low = compareVersions(v, "0.2.0-rc.1");
  const high = compareVersions(v, "0.2.3");
  const inRange = low !== null && high !== null && low >= 0 && high < 0;
  if (inRange) {
    return {
      version: v,
      known: true,
      tested: false,
      supported: true,
      band: "tolerated",
      note: `接受范围 ${ACCEPTED_RANGE} 内但未实测；锚点可能漂，自检里看具体层`,
    };
  }
  return {
    version: v,
    known: true,
    tested: false,
    supported: false,
    band: "untested",
    note: `未适配的宿主版本（${ACCEPTED_RANGE}）：补丁锚点未验证，别把"没通过"当成插件坏了`,
  };
}

/** 人话一行，状态/面板/诊断包共用。 */
export function hostLine(version) {
  const info = hostSupport(version);
  if (!info.known) return "宿主版本 未知";
  return `宿主版本 ${info.version}${info.tested ? "（实测）" : info.supported ? "（范围内未实测）" : "（未适配）"}`;
}
