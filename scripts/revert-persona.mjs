#!/usr/bin/env node
/**
 * 移除「人格（persona）」功能，把 dsh-purge 恢复到 1.1.71 的注入链与面板。
 *
 * 用法：
 *   node scripts/revert-persona.mjs            # 预览将删除哪些块
 *   node scripts/revert-persona.mjs --apply    # 真删（先各存一份 .bak-persona-<时间>）
 *
 * 只动本功能引入的 4 处：lib/index.js（import / withPersonaSection / 路由 / 调用）、
 * client.js（组件块 / SettingsRoot 挂载 / 两份语言键）。lib/persona.js 保留但不再被引用。
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const apply = process.argv.includes("--apply");
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

const edits = [
  {
    file: "lib/index.js",
    cuts: [
      { label: "import persona", from: 'import * as persona from "./persona.js";\n' },
      { label: "import sessionAgentPreset", from: "  sessionAgentPreset,\n" },
      {
        label: "withPersonaSection",
        from: "/**\n * 人格层：独立 section 紧跟主注入段之后。",
        to: "function rewriteLiveAssembly(",
        keepTo: true,
      },
      {
        label: "personas 路由",
        from: "      // ── 人格 ── 存储、模式槽绑定、预览。",
        to: '      }, "dsh-purge: personas");\n',
      },
    ],
    replaces: [
      {
        label: "rewriteLiveAssembly return",
        from: "  return withPersonaSection(rewritten, config, context);",
        to: "  return rewritten;",
      },
    ],
  },
  {
    file: "client.js",
    cuts: [
      {
        label: "PersonaSection 块",
        from: "\t\t/* ---------------------------------------------------------------- 人格 */",
        to: "\t\tfunction RulesSection() {",
        keepTo: true,
      },
      { label: "SettingsRoot 挂载", from: "\t\t\t\th(PersonaSection, null),\n" },
    ],
    replaces: [],
  },
];

function cutBlock(src, cut) {
  const start = src.indexOf(cut.from);
  if (start < 0) return { src, hit: false, note: "起点未找到" };
  if (!cut.to) return { src: src.slice(0, start) + src.slice(start + cut.from.length), hit: true };
  const end = src.indexOf(cut.to, start + cut.from.length);
  if (end < 0) return { src, hit: false, note: "终点未找到" };
  const tail = cut.keepTo ? src.slice(end) : src.slice(end + cut.to.length);
  const removed = src.slice(start, end);
  return { src: src.slice(0, start) + tail, hit: true, bytes: removed.length };
}

let failed = 0;
for (const spec of edits) {
  const fp = path.join(root, spec.file);
  if (!fs.existsSync(fp)) {
    console.log("SKIP 缺文件", fp);
    failed += 1;
    continue;
  }
  let src = fs.readFileSync(fp, "utf8");
  const before = src;
  for (const cut of spec.cuts) {
    const res = cutBlock(src, cut);
    console.log((res.hit ? "CUT  " : "MISS ") + spec.file + "  " + cut.label + (res.bytes ? ` (${res.bytes} B)` : "") + (res.note ? "  " + res.note : ""));
    if (!res.hit) failed += 1;
    src = res.src;
  }
  for (const rep of spec.replaces) {
    if (!src.includes(rep.from)) {
      console.log("MISS " + spec.file + "  " + rep.label);
      failed += 1;
      continue;
    }
    src = src.split(rep.from).join(rep.to);
    console.log("REPL " + spec.file + "  " + rep.label);
  }
  // 语言键：两条字典里所有 persona.* 键都是单行，整行删掉即可
  if (spec.file === "client.js") {
    const stripped = src.replace(/^\t+"persona\.[^"]+":.*\r?\n/gm, "");
    if (stripped !== src) {
      console.log("CUT  client.js  语言键 persona.*");
      src = stripped;
    }
  }
  if (src !== before && apply) {
    const bak = `${fp}.bak-persona-${stamp}`;
    fs.writeFileSync(bak, before, "utf8");
    fs.writeFileSync(fp, src, "utf8");
    console.log("WROTE " + spec.file + "  (备份 " + path.basename(bak) + ")");
  } else if (src !== before) {
    console.log("DRY-RUN " + spec.file + " 将改动 " + (before.length - src.length) + " B");
  }
}

console.log(failed === 0 ? "\n全部块命中。" : `\n有 ${failed} 处没命中，检查文件是否已被改过。`);
if (!apply) console.log("加 --apply 才会写盘。");
process.exitCode = failed === 0 ? 0 : 1;
