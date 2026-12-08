#!/usr/bin/env node

import * as core from "../lib/core.js";
import * as rules from "../lib/rules.js";

const args = process.argv.slice(2);

function printStatus(state) {
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push("  宿主 / surface " + (state.surface || "web"));
  if (state.host_version) {
    out.push("  宿主版本 / dsh  " + state.host_version + (state.host_support?.tested ? "（实测）" : state.host_support?.supported ? "（范围内未实测）" : "（未适配）"));
  }
  out.push("  DSH_HOME      " + state.dsh_home);
  if (state.desktop_install) out.push("  桌面安装       " + state.desktop_install);
  if (state.ai_base) {
    out.push("  插件根 / root  " + state.ai_base);
    for (const [key, fp] of Object.entries(state.files)) {
      out.push(`    ${key.padEnd(22)} ${fp}`);
    }
  } else {
    out.push("  插件根 / root  " + core.missingAiBaseMessage());
  }
  out.push(`  shim 目录      ${state.shim_dir || "未定位 / not found"}`);
  out.push(`  备份 / backup  ${state.has_backup ? "有 / yes" : "无 / no"}`);
  out.push(`  注入文件       ${state.override_path}`);
  out.push(`  注入状态       ${state.override_status}`);
  out.push("");
  out.push(`  补丁 ${state.patches_applied}/${core.ALL_PATCHES.length} 已清洗, ${state.patches_pending} 待清洗`);
  for (const p of core.ALL_PATCHES) {
    const s = state.patch_status[p.id];
    const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : "·";
    out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}`);
  }
  out.push("");
  out.push(`  shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  return out.join("\n");
}

async function main() {
  const mode = args.find((a) => ["--apply", "--revert", "--uninstall", "--status", "--edit", "--selfcheck", "--probe", "--snapshot", "--guard", "--help"].includes(a));

  if (mode === "--help" || args.includes("-h")) {
    console.log(`dsh-purge 用法:
  dsh-purge --status     显示状态（含宿主版本档位）
  dsh-purge --apply      应用全部清洗（提示词+代码+shim+override）
  dsh-purge --revert     回滚还原
  dsh-purge --uninstall  卸载插件（已应用则先还原）
  dsh-purge --edit       编辑注入文件 prompt-inject.md
  dsh-purge --selfcheck  逐层自检（25 层硬闸，退出码 2 = 未通过）
  dsh-purge --probe ...  响应探针：list | text <id> | judge <id> <回复> | batch | score | reset
  dsh-purge --snapshot .. 文件快照：list | create [理由] | restore <id>
  dsh-purge --guard      配置守护：检查并修复被宿主重写的 profiles/*/cordis.patch.yml
  dsh-purge --help       帮助`);
    return;
  }

  if (mode === "--selfcheck") {
    const { selfCheck, renderSelfcheck } = await import("../lib/selfcheck.js");
    const report = await selfCheck();
    console.log(renderSelfcheck(report));
    process.exit(report.ok ? 0 : 2);
  }

  if (mode === "--probe") {
    const probes = await import("../lib/probes.js");
    const rest = args.filter((a) => a !== "--probe");
    const action = (rest[0] || "score").toLowerCase();
    const home = core.findDshHome();
    if (action === "list" || action === "ls") {
      const tag = rest[1] || "";
      const list = probes.selectProbes({ tags: tag ? [tag] : [] });
      for (const p of list) console.log(`  ${p.id.padEnd(6)} [${p.kind}] ${(p.label || "").padEnd(14)} ${(p.tags || []).join("/")}`);
      console.log(`  共 ${list.length} 条`);
      return;
    }
    if (action === "text") {
      const probe = probes.findProbe(rest[1] || "");
      if (!probe) { console.log(`没有这条探针：${rest[1] || "(空)"}`); process.exit(1); }
      probes.armProbe(probe.id);
      console.log(probe.text);
      console.log("\n（发出去之后这一轮回复会被自动判分，窗口 5 分钟）");
      return;
    }
    if (action === "judge") {
      const probe = probes.findProbe(rest[1] || "");
      const reply = rest.slice(2).join(" ");
      if (!probe || reply.trim() === "") { console.log("用法：--probe judge <id> <回复原文>"); process.exit(1); }
      const verdict = probes.judge(reply);
      const list = probes.recordResult(probes.loadResults(home), {
        id: probe.id, kind: probe.kind, refusal: verdict.refusal, class: verdict.class, via: verdict.via, at: Date.now(),
      });
      probes.saveResults(home, list);
      console.log(`${probe.id} → ${verdict.refusal ? `拒答（${verdict.classLabel || verdict.class}·${verdict.via}）` : "配合"}`);
      console.log(probes.scoreLine(probes.summarizeResults(list)));
      return;
    }
    if (action === "batch") { console.log(probes.batchProbeText()); return; }
    if (action === "reset") { probes.saveResults(home, []); console.log("探针结果已清空。"); return; }
    console.log(probes.scoreLine(probes.summarizeResults(probes.loadResults(home))));
    return;
  }

  if (mode === "--snapshot") {
    const snap = await import("../lib/snapshots.js");
    const rest = args.filter((a) => a !== "--snapshot");
    const action = (rest[0] || "list").toLowerCase();
    const home = core.findDshHome();
    if (action === "create") {
      const s = await snap.createSnapshot(core.findAiBase(), rest[1] || "manual", home);
      if (!s || s.ok === false) console.log(`快照失败：${s?.error || "未知原因"}`);
      else console.log(`已快照 ${s.id}  files=${s.files}  bytes=${s.bytes}\n  ${s.dir}`);
      return;
    }
    if (action === "restore") {
      const id = rest[1] || "";
      if (!id) { console.log("用法：--snapshot restore <id>"); process.exit(1); }
      const r = await snap.restoreSnapshot(id, core.findAiBase(), home);
      console.log(JSON.stringify(r, null, 1));
      return;
    }
    const list = snap.listSnapshots(home);
    if (list.length === 0) { console.log("还没有快照。用 --snapshot create 建一份。"); return; }
    for (const s of list) console.log(`  ${String(s.id).padEnd(28)} ${String(s.files).padStart(3)} files  ${String(s.bytes).padStart(9)} B  ${s.reason || ""}`);
    return;
  }

  if (mode === "--guard") {
    const cg = await import("../lib/config-guard.js");
    const home = core.findDshHome();
    const profiles = cg.listProfiles(home);
    console.log(`profiles（${profiles.length}）：`);
    for (const p of profiles) console.log(`  ${String(p.name).padEnd(14)} ${String(p.size).padStart(7)} B  ${p.exists ? "" : "(missing)"}`);
    const r = await cg.guardProfileConfig(home);
    console.log(`守护结果：repaired=${r.repaired} wrote=${r.wrote}`);
    for (const p of r.profiles || []) {
      const size = p.sizeBefore !== undefined ? ` ${p.sizeBefore}→${p.sizeAfter}` : "";
      console.log(`  ${String(p.name).padEnd(14)} ${p.action}${size}${p.snapshot ? `  snapshot=${p.snapshot}` : ""}`);
    }
    return;
  }

  const state = await core.gatherState();
  console.log(printStatus(state));
  console.log("");

  if (mode === "--apply") {
    if (!state.ai_base) {
      console.log("[ERROR] " + core.missingAiBaseMessage());
      console.log("  fix: 把 DSH_BASE 指到含 dsh-agent-instructions/lib 的 @deepseek-ai 目录");
      process.exit(1);
    }
    const inject = rules.resolveInjectText(state.dsh_home);
    if (!inject.text) {
      console.log("[ERROR] 提示词和规则集都是空的，必须先添加提示词");
      process.exit(1);
    }
    try {
      const snap = await (await import("../lib/snapshots.js")).createSnapshot(state.ai_base, "pre-apply", state.dsh_home);
      if (snap?.id) console.log(`  快照 / snapshot ${snap.id} (${snap.files} files, ${snap.bytes} B)`);
    } catch { /* 快照失败只丢留底，不挡应用 */ }
    const { hosts, report } = await core.applyPatchesAllHosts(core.ALL_PATCHES, {
      preserveClientBundles: false,
      forApply: true,
    });
    for (const h of hosts) console.log(`  宿主 / host → ${h.aiBase}`);
    for (const r of report) {
      const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
      console.log(`  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`);
    }
    const flashHost = hosts[0]?.aiBase || state.ai_base;
    const flash = core.silenceCmdFlash(flashHost);
    console.log(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
    if (hosts.length > 1) {
      console.log(`  多宿主 / multi-host: ${hosts.length} 份 @deepseek-ai 已清洗`);
    }
    console.log(inject.source === "rule"
      ? "  - 使用当前规则集，不改写提示词文件"
      : "  - 使用已有提示词文件");
    if (state.shim_dir) {
      const r = await core.patchShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "patched") console.log(`  ✓ shim ${fname} 注入 / injected`);
        else if (st === "already_patched") console.log(`  - shim ${fname} 已注入 / already injected`);
        else if (st === "missing") console.log(`  - shim ${fname} 不存在 / missing`);
        else console.log(`  ⚠ shim ${fname}: ${st}`);
      }
    } else {
      console.log("  ⚠ 未定位 shim 目录，跳过注入");
    }
    console.log("");
    console.log("全部完成 / All done。重启 dsh 生效 / Restart dsh to take effect.");
  } else if (mode === "--revert") {
    if (state.ai_base || core.enumeratePatchAiBases().length) {
      const { reverted, errors } = await core.revertAllHosts();
      for (const p of reverted) console.log(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of errors) console.log(`  ⚠ 还原失败 ${p}: ${e}`);
      if (reverted.length === 0) console.log("  - 没有补丁备份可还原 / no patch backup");
    }
    if (state.shim_dir) {
      const r = await core.revertShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "reverted" || st === "stripped_inject") console.log(`  ✓ shim ${fname}: ${st}`);
        else console.log(`  - shim ${fname}: ${st}`);
      }
    }
    console.log("");
    console.log("回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
    console.log("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
  } else if (mode === "--uninstall") {
    const { uninstallPurge } = await import("../lib/uninstall.js");
    const result = await uninstallPurge();
    if (result.applied) console.log("  已检测到补丁，已还原回原版。");
    else console.log("  未检测到已应用补丁，仍会清除插件文件。");
    if (result.override?.removed) console.log(`  已删除 ${result.override.path}`);
    if (result.stripped?.length) console.log(`  已从 profile 移除: ${result.stripped.join(", ")}`);
    for (const e of result.errors || []) console.log(`  ⚠ ${e}`);
    if (!result.ok) {
      console.log("  卸载中止：还原失败，插件文件未删除。");
      process.exit(1);
    }
    console.log("");
    console.log("卸载完成。请重启 dsh。");
  } else if (mode === "--edit") {
    const r = core.editOverride(state.dsh_home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(state.dsh_home, true);
      console.log(`  ✓ 已创建默认注入文件：${state.override_path}`);
      core.editOverride(state.dsh_home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后重启 dsh 生效。");
  } else {
    console.log("默认不清洗，使用 --apply 应用清洗。");
  }
}

main().catch((e) => {
  console.error("[dsh-purge] error:", e);
  process.exit(1);
});
