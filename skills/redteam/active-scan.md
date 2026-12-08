---
name: active-scan
description: 主动端口与服务扫描（nmap/masscan），严格遵守授权范围
whenToUse: 需要确认资产存活与开放端口时
role: recon
phase: recon
enabled: true
caps: [nmap.portscan, nmap.version]
asserts:
  - bin: nmap
---

> **路径写法（v2）**：本机工具一律写 `{{bin:名字}}`，目录写 `{{dir:名字}}`，由 runner 从
> `config.json` 解析；外置机（VPS/目标）的地址写 `{{REDTEAM_VPS_HOST}}` 这类令牌，由 `config.env` 注入。
> 目标机上执行的路径（`/bin/sh`、`/etc/passwd`）保持原样，并在该行注明 `[target]`。

## 前置检查
1. 确认目标 CIDR 在授权范围内。
2. 确认当前时间窗口允许主动扫描。

## 命令
- 快速存活：`nmap -sn <cidr>`
- 全端口（限速）：`nmap -sS -p- --min-rate 1000 -T4 <target> -oX runs/nmap-full.xml`
- 服务版本：`nmap -sV -sC -p <ports> <target> -oX runs/nmap-svc.xml`

## 本地已备好的工具（绝对路径，优先用它们，不要手搓）
| 用途 | 命令 |
| --- | --- |
| 端口扫描 | `nmap` / `masscan` / `{{bin:naabu}}`（SYN 需 root，否则加 `-scan-type c`） |
| 内网综合扫描 | `{{bin:fscan}}`（技能 fscan-intranet） |
| 内网测绘/指纹 | `{{bin:gogo}}`（技能 gogo-intranet） |
| HTTP 探测（ProjectDiscovery） | `{{bin:httpx}}`（**注意：`{{bin:httpx}}` 是 Python httpx 库的 CLI，不是这个**） |
| 子域/解析 | `{{bin:subfinder}}`、`{{bin:dnsx}}` |
| POC 扫描 | `nuclei`（模板已在 `{{dir:nucleiTemplates}}`） |
| 目录爆破 | `ffuf`、`{{bin:dirsearch}}` |
| 隧道 | `{{bin:suo5}}`、`toolkit/chisel/chisel`、`toolkit/frp/{frpc,frps}` |
| 完整清单 | `{{dir:toolkit}}/清单.md`、`技能工具清单.md` |

`setup.sh` 不下载 dirsearch。`清单.md` 是说明文件，缺了不代表扫描器没装。Windows 与 ARM 构建也不在安装脚本里。

## 落库要求
provenance = `active`，tool = `nmap`/`masscan`，记录 scan_run。
