#!/usr/bin/env node
/**
 * dsh-purge 版本号推进器 —— 1171 → 1172 → 1173 …
 *
 * 版本号规则（见仓库根 VERSION-POLICY.md）：
 *   · 起始版本 1171（由原来的 1.2.0 重新命名）
 *   · 之后每次发版按整数 +1：1172、1173、1174 …
 *   · git tag 与 GitHub Release 标签为 v<版本号>，例如 v1171
 *
 * 用法：
 *   node scripts/bump-version.mjs --next      # 当前版本 +1
 *   node scripts/bump-version.mjs 1172        # 或显式指定
 *   node scripts/bump-version.mjs --check     # 只校验各处版本号是否一致，不写文件
 *
 * 会同步的位置：
 *   package.json            version / description 前缀
 *   release-notes.md        首行 "# <版本>"（CI 发布前硬校验这一行）
 *   README.md               Version 行 / dsh:// 安装链接里的 version=
 *   README.zh-CN.md         同上
 *
 * 仓库地址迁移（一次性，幂等）：把 tarball / downloadUrl / repo= 指向维护仓库。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = path.join(root, "package.json");
const notesPath = path.join(root, "release-notes.md");
const readmes = ["README.md", "README.zh-CN.md"].map((n) => path.join(root, n));

/* 维护仓库：版本从 1171 起在这个仓库发 */
const REPO_OWNER = "zhouyunfeng325";
const REPO_NAME = "dsh-purge-1171";   /* 仓库名 = 项目名；npm 包名仍是 dsh-purge（插件 id 不变） */
const OLD_REPO_OWNER = "YuJunZhiXue";
const OLD_REPO_NAME = "dsh-purge";    /* 上游仓库名，仅用于一次性署名链接迁移 */

const read = (p) => fs.readFileSync(p, "utf8");
const write = (p, s) => fs.writeFileSync(p, s, "utf8");
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

if (!fs.existsSync(pkgPath)) fail(`找不到 package.json：${pkgPath}`);

const pkg = JSON.parse(read(pkgPath));
const current = String(pkg.version);
const arg = process.argv[2];
const changes = [];

/** 解析目标版本 */
let next;
if (!arg || arg === "--next") {
  if (!/^\d+$/.test(current)) {
    fail(
      `当前版本 ${current} 不是纯数字（历史三段式），首次迁移请显式指定，例如：\n` +
        `  node scripts/bump-version.mjs 1171`,
    );
  }
  next = String(Number(current) + 1);
} else if (arg === "--check") {
  next = current;
} else {
  next = String(arg).replace(/^v/i, "");
}
const isCheck = arg === "--check";
if (!isCheck) {
  if (!/^\d{3,}$/.test(next)) fail(`版本号必须是纯数字（至少三位），收到：${next}`);
  if (next.length === 4 && Number(next) < 1171) {
    fail(`版本号不得小于起始值 1171，收到：${next}`);
  }
}

/* ── 1. package.json ─────────────────────────────────────────── */
const before = read(pkgPath);
let after = before;

if (pkg.version !== next) {
  after = after.replace(
    /("version"\s*:\s*)"[^"]*"/,
    (_m, lead) => `${lead}"${next}"`,
  );
  changes.push(`package.json  version ${current} → ${next}`);
}

/* description 里的版本前缀（形如「（1.2.0 并入 …」）随版本走 */
after = after.replace(
  /(\(|（)([0-9][0-9A-Za-z.\-]*)(\s*并入)/,
  (m, open, ver, tail) => {
    if (ver === next) return m;
    changes.push(`package.json  description 版本前缀 ${ver} → ${next}`);
    return `${open}${next}${tail}`;
  },
);

/* 仓库地址迁移到维护仓库（含 tarball / zip / git / repository 字段） */
const repoFixed = after
  .replaceAll(`github.com/${OLD_REPO_OWNER}/${OLD_REPO_NAME}`, `github.com/${REPO_OWNER}/${REPO_NAME}`)
  .replace(/git\+https:\/\/github\.com\/[^/]+\/dsh-purge(?:-1171)?\.git/g, `git+https://github.com/${REPO_OWNER}/${REPO_NAME}.git`);
if (repoFixed !== after) {
  changes.push(`package.json  仓库地址 → ${REPO_OWNER}/${REPO_NAME}`);
  after = repoFixed;
}
if (after !== before) write(pkgPath, after);

/* ── 2. release-notes.md 首行 ───────────────────────────────── */
if (fs.existsSync(notesPath)) {
  const notes = read(notesPath);
  const lines = notes.split(/\r?\n/);
  const head = (lines[0] || "").trim();
  const m = /^#\s*v?([0-9][0-9A-Za-z.\-]*)\s*$/.exec(head);
  if (m) {
    if (m[1] === next) {
      /* 已经就绪 */
    } else if (m[1] === current) {
      /* 首段就是当前版本（同一次发版内改名）：改标题，保留正文 */
      lines[0] = `# ${next}`;
      write(notesPath, lines.join("\n"));
      changes.push(`release-notes.md  首行 # ${m[1]} → # ${next}`);
    } else {
      /* 首段是更早的版本：在头部插入新段，旧历史原样保留 */
      write(
        notesPath,
        `# ${next}\n\n## 中文\n\n- 版本 **${next}**。\n\n## English\n\n- **${next}**.\n\n${notes}`,
      );
      changes.push(`release-notes.md  头部插入 # ${next}（首段原为 # ${m[1]}，历史保留）`);
    }
  } else {
    write(notesPath, `# ${next}\n\n## 中文\n\n- 版本 **${next}**。\n\n## English\n\n- **${next}**.\n\n${notes}`);
    changes.push(`release-notes.md  头部插入 # ${next}`);
  }
} else {
  write(notesPath, `# ${next}\n\n## 中文\n\n- 版本 **${next}**。\n\n## English\n\n- **${next}**.\n`);
  changes.push(`release-notes.md  新建，首行 # ${next}`);
}

/* ── 3. README 两版 ─────────────────────────────────────────── */
for (const p of readmes) {
  if (!fs.existsSync(p)) continue;
  const src = read(p);
  let out = src;
  out = out.replace(/(<strong>Version\s+)[^<]+(<\/strong>)/g, (_m, a, b) => `${a}${next}${b}`);
  out = out.replace(/([?&]version=)[0-9][0-9A-Za-z.\-]*/g, (_m, a) => `${a}${next}`);
  out = out
    .replaceAll(`github.com/${OLD_REPO_OWNER}/${OLD_REPO_NAME}`, `github.com/${REPO_OWNER}/${REPO_NAME}`)
    .replaceAll(`${OLD_REPO_OWNER}%2F${OLD_REPO_NAME}`, `${REPO_OWNER}%2F${REPO_NAME}`);
  if (out !== src) {
    write(p, out);
    changes.push(`${path.basename(p)}  Version 行 / 安装链接 → ${next}`);
  }
}

/* ── 4. 一致性自检 ──────────────────────────────────────────── */
const problems = [];
const pkg2 = JSON.parse(read(pkgPath));
if (String(pkg2.version) !== next) problems.push(`package.json version=${pkg2.version}，期望 ${next}`);
const notes2 = read(notesPath).split(/\r?\n/)[0].trim();
if (notes2 !== `# ${next}`) problems.push(`release-notes.md 首行="${notes2}"，期望 "# ${next}"`);
for (const p of readmes) {
  if (!fs.existsSync(p)) continue;
  const t = read(p);
  const vm = /<strong>Version\s+([^<]+)<\/strong>/.exec(t);
  if (vm && vm[1].trim() !== next) problems.push(`${path.basename(p)} Version=${vm[1]}`);
  const dm = /[?&]version=([0-9][0-9A-Za-z.\-]*)/.exec(t);
  if (dm && dm[1] !== next) problems.push(`${path.basename(p)} dsh:// version=${dm[1]}`);
}

if (arg === "--check") {
  console.log(`当前版本：${current}`);
  if (problems.length) fail(`版本号不一致：\n  - ${problems.join("\n  - ")}`);
  console.log("✓ 各处版本号一致");
  process.exit(0);
}

if (problems.length) fail(`写入后仍不一致：\n  - ${problems.join("\n  - ")}`);

console.log(changes.length ? changes.map((c) => `✓ ${c}`).join("\n") : "（无变化，版本已是 " + next + "）");
console.log(`\n版本：${current} → ${next}`);
console.log("下一步：");
console.log("  git add -A && git commit -m \"release: " + next + "\" && git push origin master");
console.log("  git tag v" + next + " && git push origin v" + next);
