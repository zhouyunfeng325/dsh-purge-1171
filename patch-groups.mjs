import { ALL_PATCHES } from "file:///D:/POJIA/DeepSeek/dsh-purge-master/lib/core.js";
const groups = {
  "沙箱/审批/文件": /SANDBOX|APPROVAL|FS_|ESCALATION|FULL_ACCESS|CONFINE/,
  "子代理": /SUBAGENT/,
  "长任务/多轮": /REPEAT|PRUNER|TIMEOUT|READ_CAPS|RENDER|MESSAGES|ASSEMBLE|HUNG|SYSTEM_NODES|STREAM/,
  "工具面": /TOOL_/,
  "提示词/身份": /IDENTITY|PERSONA|INTRO|SENTENCE|DISCLAIMER|SCOPE|SURFACE|DELIVERABLE|REGION|LIANGSHEN/,
  "会话/落盘": /SESSION|REWIND|CHECKPOINT|LOG_/,
};
const seen = new Set();
for (const [g, re] of Object.entries(groups)) {
  const hit = ALL_PATCHES.filter(p => re.test(p.name) && !seen.has(p.id));
  for (const p of hit) seen.add(p.id);
  console.log(`\n== ${g} (${hit.length}) ==`);
  console.log(hit.map(p => `#${p.id} ${p.name}`).join("\n"));
}
const rest = ALL_PATCHES.filter(p => !seen.has(p.id));
console.log(`\n== 其它 (${rest.length}) ==`);
console.log(rest.map(p => `#${p.id} ${p.name}`).join("\n"));
