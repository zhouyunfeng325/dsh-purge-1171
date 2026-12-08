import fs from "node:fs";
const s = fs.readFileSync("client.js", "utf8");
const checks = [
  'GROUP_ORDER = ["prompt", "code", "tools", "version"]',
  '"group.version": "版本适配"',
  '"group.version": "Version compat"',
  '"patch.hint"',
  'const groups = GROUP_ORDER',
  'groups.push(h("p", { key: "__hint"',
  '"patch.114": "指令文件变更提示改陈述式"',
];
for (const k of checks) console.log((s.includes(k) ? "OK   " : "MISS ") + k);
