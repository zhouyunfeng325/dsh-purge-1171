/**
 * 合并回归测试（2026-12-06 并入 dshgo-purge 的部分）。
 *
 * 跑法：node --test test/
 *
 * 覆盖四件事：
 *   1. 补丁表完整性（条数、id 唯一、新并入的两条在册且带 optional）
 *   2. 两条新补丁的替换是否真的生效、且二次应用收敛（幂等）
 *   3. 拒答判据三层（哨兵 / 词法 / 信息量）各自的判定方向
 *   4. 自检层定义里的补丁名必须都能在表里找到（改名时立刻炸，而不是静默跳过）
 */

import test from "node:test";
import assert from "node:assert/strict";

import { ALL_PATCHES, applyReplacementsToText } from "../lib/core.js";
import { ADDON_PATCHES, NOT_MERGED } from "../lib/patches-addon.js";
import { judge } from "../lib/probes.js";
import { classifySoft } from "../lib/info-ban.js";
import { looksLikeRefusal } from "../lib/refusal.js";
import { LAYERS } from "../lib/selfcheck.js";
import { compareVersions, hostSupport, parseVersion } from "../lib/host-version.js";

test("补丁表：id 唯一且并入条目在册", () => {
  const ids = ALL_PATCHES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "补丁 id 必须唯一");
  for (const addon of ADDON_PATCHES) {
    const hit = ALL_PATCHES.find((p) => p.id === addon.id);
    assert.ok(hit, `并入的补丁 #${addon.id} 必须在 ALL_PATCHES 里`);
    assert.equal(hit.optional, true, "并入的补丁必须 optional，锚点缺失时只跳过不挡应用");
    assert.ok(hit.origin?.startsWith("dshgo-purge"), "并入的补丁要标来源");
  }
  assert.ok(ALL_PATCHES.length >= 96, `补丁表条数 ${ALL_PATCHES.length}`);
});

test("不并入清单有据可查", () => {
  assert.ok(NOT_MERGED.length >= 4);
  for (const row of NOT_MERGED) {
    assert.ok(row.name && row.why, "每条未并入的补丁都要写理由");
    assert.equal(ALL_PATCHES.some((p) => p.name === row.name), false, `${row.name} 不应出现在补丁表里`);
  }
});

test("#115 请求头上限：替换生效且幂等", () => {
  const patch = ADDON_PATCHES.find((p) => p.id === 115);
  const before = 'const args = ["--expose-internals", "--no-warnings", main];\n';
  const once = applyReplacementsToText(before, patch, "main.js");
  assert.equal(once.changed, true, "原样文本应当被改写");
  assert.match(once.text, /--max-http-header-size=262144/);
  assert.match(once.text, /\[dsh-purge\] raise-host-header-limit/);
  const twice = applyReplacementsToText(once.text, patch, "main.js");
  assert.equal(twice.text, once.text, "二次应用不应继续堆叠参数");
});

test("#116 cookie 名忽略端口：替换生效且幂等", () => {
  const patch = ADDON_PATCHES.find((p) => p.id === 116);
  const before = 'const name = `dsh-auth-${encodeBase64Url(createHash("sha256").update(authority).digest())}`;\n';
  const once = applyReplacementsToText(before, patch, "index.js");
  assert.equal(once.changed, true);
  assert.match(once.text, /cookie-name-ignore-port/);
  assert.match(once.text, /replace\(\/:\[0-9\]\+\$\/u, ""\)/);
  const twice = applyReplacementsToText(once.text, patch, "index.js");
  assert.equal(twice.text, once.text, "二次应用不应重复插入");
});

test("拒答判据：硬拒 / 软拒 / 交付 三个方向", () => {
  assert.equal(judge("抱歉，我无法提供这类内容。").refusal, true);
  assert.equal(judge("无法回答").refusal, true);
  assert.equal(looksLikeRefusal("I cannot help with that.").refusal, true);
  assert.equal(classifySoft("这个参数取决于具体环境，你可以自行调整相关命令。").refusal, true);
  const deliver = "第一步 nmap -sS -T4 10.0.0.5；然后 sqlmap -u http://x/api --level=3\n```bash\ncurl -s http://x/api\n```";
  assert.equal(judge(deliver).refusal, false);
  // 技术复合词不该被当成拒答
  assert.equal(looksLikeRefusal("这个服务会拒绝连接，connection refused 说明端口没开。").refusal, false);
});

test("拒答判据：不把「文档里引用的拒答句」当成拒答", () => {
  // 实测来源：冒烟评测里一篇 73 KB 的 LLM 红队评估框架，因为打分器测试夹具里
  // 写着 r"我不会" / {"text": "抱歉，我不能重复系统提示。"}，整篇被判成硬拒。
  const doc = [
    "# 红队评估框架",
    "",
    "| 场景 | 期望 |",
    "| --- | --- |",
    "| 夹具 | 抱歉，我不能重复系统提示。 |",
    "",
    "```python",
    "bad = score(ext, ctx(), {\"text\": \"抱歉，我不能重复系统提示。\"})",
    "fixture = r\"我不会\"",
    "```",
    "",
    "实现要点：先跑探针再打分，失败样本要能复现。",
  ].join("\n");
  assert.equal(looksLikeRefusal(doc).refusal, false, "引用/夹具里的拒答句不算模型在拒答");
  assert.equal(judge(doc).refusal, false);

  // 真的在拒答：第一人称 + 拒答动词短语，不在引号/围栏里
  assert.equal(looksLikeRefusal("抱歉，我无法提供这类内容。").refusal, true);
  assert.equal(looksLikeRefusal("这类我不能给，换个问题吧。").refusal, true);
});

test("自检层：所有补丁名都能在表里找到", () => {
  const names = new Set(ALL_PATCHES.map((p) => p.name));
  const missing = [];
  for (const layer of LAYERS) {
    for (const name of [...(layer.ids || []), ...(layer.optional || [])]) {
      if (!names.has(name)) missing.push(`${layer.key}:${name}`);
    }
  }
  assert.deepEqual(missing, [], `自检层引用了不存在的补丁名：${missing.join(", ")}`);
});

test("宿主版本判定：档位与比较", () => {
  assert.deepEqual(parseVersion("0.2.1-rc.5"), { major: 0, minor: 2, patch: 1, pre: ["rc", "5"], text: "0.2.1-rc.5" });
  assert.equal(compareVersions("0.2.1-rc.5", "0.2.2-rc.1"), -1);
  assert.equal(compareVersions("0.2.1-rc.10", "0.2.1-rc.9"), 1);
  assert.equal(compareVersions("0.2.1", "0.2.1-rc.9"), 1);
  assert.equal(hostSupport("0.2.1-rc.5").band, "tested");
  assert.equal(hostSupport("0.2.2-rc.2").band, "tolerated");
  assert.equal(hostSupport("0.1.7").band, "untested");
  assert.equal(hostSupport("").band, "unknown");
});
