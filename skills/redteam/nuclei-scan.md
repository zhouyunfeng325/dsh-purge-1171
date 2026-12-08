---
name: nuclei-scan
description: 模板化漏洞检测：对存活 URL 跑 nuclei，产出可复核的 (template, severity, matchedAt) 事实并落库
whenToUse: 拿到存活 URL 清单后做 Nday/1day 批量检测；或已知组件版本、要确认是否有现成模板可打
role: vuln-scan
phase: vuln-scan
enabled: true
caps: [nuclei.scan]
asserts:
  - bin: nuclei
  - dir: ${DSH_HOME}/redteam/toolkit/nuclei
needs: [asset.alive_url]
cost: { noise: 2, estSeconds: 120, reversible: true }
stop: 目标在授权范围外 / 目标已出现 WAF 拦截或 429 / 同一模板连续两次超时
---

# nuclei 模板化漏洞检测

## 一、这条路解决什么

一条存活 URL（带协议）→ 一批带模板 id 的命中事实 → `redteam_vuln_add`。
**不适用**：目标还没确认存活（先走 `httpx.probe`）、需要登录态才能触发的洞（先让 `browser-automation` 拿 cookie）。

## 二、前置检查（不满足就停，不要硬跑）

| 检查项 | 判定方式 | 不满足怎么办 |
| --- | --- | --- |
| 授权范围已登记 | `cap_run` 的 scope 门会硬拒 | 找用户要 allow 列表，别自己扩 |
| 二进制可用 | `cap_list` 里能看到 `nuclei.scan` | 跑 `tools.mjs install nuclei` |
| 模板库在位 | `nuclei -tl` 能列出模板 | `nuclei -update-templates`（每周最多一次） |

> 版本与模板数量**不在正文里写死**：跑 `redteam_cap_describe { id: "nuclei.scan" }` 看当前契约，
> 版本号由 `nuclei -version` 现取。写死 "v3.11.1 / 13,742 个模板" 的正文，升级一次就全错。

## 三、主路径

```
1) redteam_cap_run { id: "nuclei.scan",
                     params: { target: "<alive url>", severity: "critical,high,medium", rate: 30 } }
   → envelope.findings[] = { template, name, severity, host, matchedAt }
2) severity ∈ {critical, high} → redteam_vuln_add（provenance=active, tool=nuclei.scan, evidence=matchedAt）
3) 需要人复现 → redteam_http_evidence_add 贴原始请求
```

## 四、分支决策（按 envelope 归因，不要盲重试）

| envelope 特征 | 归因 | 下一步 |
| --- | --- | --- |
| `ok:true, count:0` | 模板没覆盖 / 需登录 / severity 过滤太窄 | 换 `templates` 精确打，或放宽 severity；**同一目标最多放宽一次** |
| `exit≠0, stderr` 含 `no templates provided` | 模板库路径没配 | 检查 `config.nucleiTemplatesDir` |
| `phase:"scope"` | 目标不在白名单 | 停，回去要授权 |
| `stderrTail` 含 429 / 403 且连续 | 被封 | 降到 `rate: 5`，或换源 IP（走 `cn-proxy-pool`） |

## 五、逃生口（注册表里没有的能力才走这里）

只有"要跑的模板参数 cap 表达不了"时才直接调二进制；跑完把缺的那条参数补进
`capabilities/nuclei.scan.cap.json` 的 `params`，别让逃生口变成常态。

```powershell
# 本机二进制由 cap 解析，不写死路径：
$n = (Get-Content "$env:DSH_HOME\redteam\config.json" -Raw | ConvertFrom-Json).tools.nuclei
& $n -u <target> -t http/cves/2024/ -jsonl
```

## 六、输出契约

| 字段 | 来源 | 必填 |
| --- | --- | --- |
| findings[].template | nuclei jsonl `template-id` | 是 |
| findings[].severity | `info.severity` | 是 |
| 落库 | `redteam_vuln_add`（provenance=active, tool=nuclei.scan） | 是 |
| 证据 | `artifacts.log`（runner 自动写）+ `redteam_http_evidence_add` | 命中时 |

## 七、验收

```
cap_run { id: "nuclei.scan", params: { target: "http://<fixture>", severity: "critical" } }
期望：ok=true；若命中，findings[0].severity=="critical" 且 artifacts.log 非空
```
