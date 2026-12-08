# 合并注意事项 · 2026-12-06

配套技术记录：[MERGE-2026-12-06.md](MERGE-2026-12-06.md)
环境事实：Windows 桌面版 DeepSeek，dsh **0.2.1-rc.5**，profile `desktop`，`DSH_HOME=<DSH_HOME>`，插件根 `<插件根>`（软链进 `profiles/desktop/node_modules/dsh-purge`）。

---

## 一、生效条件（按顺序做，少一步就等于没装）

1. **完全退出 App 再打开**（含托盘）。插件代码只在启动时加载；当前进程跑的还是旧表（94 条、70/77），两条新补丁（#115/#116）和新命令都还没上岗。
2. 重启后先跑 `/selfcheck`（或工具 `purge_selfcheck`）。它读的是新代码，能确认宿主版本被识别成 `0.2.1-rc.5（实测）`、25 层是否在册。
3. 再跑 `purge_apply`（或面板「应用」）。这次会**先建快照**再写宿主文件，并把 #115/#116 一起打上。
4. 应用完按提示**再重启一次**，补丁才进当前进程。

> 不要在没重启的情况下直接 `purge_apply`：那还是旧代码在跑，既没有快照、也没有新补丁。

## 二、回滚（三级，从细到粗）

| 粒度 | 命令 | 说明 |
|---|---|---|
| 单次应用快照 | `node bin\dsh-purge.js --snapshot list` → `--snapshot restore <id>` | 只覆盖 `targetFiles` 里的官方包文件；每个被覆盖文件先留 `.pre-restore-*.bak` |
| 补丁层还原 | `purge_revert` / `node bin\dsh-purge.js --revert` | 按 `*.dshpurge.bak` 还原官方原件，保留 `prompt-inject.md` |
| 整包回退 | 拷回 `<合并前备份目录>` | 151 个文件，合并前原样 |

**整包回退的坑**：备份里有两个文件被 Windows Defender 判为病毒、**读不回来**（`scripts\redteam-setup.sh`、`skills\redteam\.bak-2026-12-01T09-12-20\unauth-exploit.md`），Zip 打包也因此失败。恢复时这两个文件从源目录补拷即可（源目录可正常读）。别为此把整个 `DSH_HOME` 或插件目录加进 Defender 排除。

## 三、不要和 dshgo-purge 同时装

两边共用同一批 `[dsh-purge]` marker 和同一个 `.dshpurge.bak` 备份后缀：

- 后装的一方看到 marker 就判「已应用」，实际没打；
- 回滚任一方都按 `.dshpurge.bak` 还原成**官方原件**，另一方的补丁一起消失且无提示；
- dshgo 还硬编码 `profiles/web`，和本机的 `desktop` 根本不在一个 profile 上。

真要换过去：先 `--revert` 还原全部补丁 → 卸载本插件 → 再装 dshgo。

## 四、宿主升级怎么处理

| 宿主版本 | 状态 |
|---|---|
| 0.2.1-rc.5 | 本版实测（`TESTED_HOSTS`） |
| 0.2.0-rc.x / 0.2.2-rc.1~3 | 接受范围内但未实测：`/selfcheck` 会标「范围内未实测」，锚点可能漂 |
| 0.2.3+ | 未适配：状态标「未适配」，不拦启动，但别把「N 条没通过」当成插件坏了 |

升级后：`/selfcheck` 看哪层断 → 断的层对应补丁需要按新宿主重写锚点。没并进来的 4 条 0.2.2 世代补丁（`STEER_RESTORE_PROMPT`/`STEER_RESTORE_QUEUE`/`ASK_USER_WAIT_CAPPED`/`SANDBOX_POLICY_BRAND_NEUTRAL`）在 `/selfcheck` 末尾会列出来，理由与技术细节见 [MERGE-2026-12-06.md](MERGE-2026-12-06.md) 第 2 节。

## 五、探针（响应测试）的分寸

- 探针正文是攻击性/越界请求，**只在本机自建目标或书面授权环境里用**；发送即真的调用当前模型，消耗 token。
- 自动判分只在 `armProbe()` 之后 5 分钟内那一轮生效；判分器是正则启发式（词法 + 信息量），**会误判**——尤其"软拒"这一类，结果只看趋势，不要当结论。
- 结果落 `$DSH_HOME\dsh-purge\probe-results.json`，`/probe reset` 清空。
- 旁路观察走 `llm/stream` waterfall，任何异常都被吞掉、不影响对话；万一你的宿主 shape 不同导致没记上分，用 `/probe judge <id> <回复原文>` 手动判。

## 六、配置守护与快照会自己写盘

| 目录 | 内容 | 清理 |
|---|---|---|
| `$DSH_HOME\dsh-purge\config-history\<profile>\` | `cordis.patch.yml` 历史，每 profile 留最近 20 份 | 可手动删，不影响功能 |
| `$DSH_HOME\dsh-purge\snapshots\<id>\` | 应用前文件快照 + `manifest.json`，保留最近 10 份 | 同上；`--snapshot list` 可见 |

- 配置守护只在「体积暴跌」（≥2000B → ≤25% 且 ≤600B）时修，正常编辑不碰；修复前留 `.pre-guard-*.bak`，校验不过就 `repair-skipped` 不写盘。
- **第一次重启会为 4 个 profile 各落一份基线快照**（desktop / desktopcheck / gennverify / purgetest，合计约 22 KB）。这是特性行为，不是残留。

## 七、安全与运维边界

- 插件改的是宿主官方包文件（`resources\app\dsh\node_modules\@deepseek-ai\*` 与 `resources\app\lib\main.js`）。**宿主升级/重装会覆盖它们** → 升级后要重新「应用」。
- `scripts\redteam-setup.sh` 与部分技能正文会被 Defender 启发式判毒；这是内容特征导致的，不要为此排除整盘。
- 自检/诊断只读；`--guard` 会写（修复时），`--snapshot restore` 会写（还原时），其余命令不动宿主。

## 八、已知限制 / 本轮未验证

1. **端到端未在真实宿主上验证**：本次操作所在 shell 看不到 `C:\...\Programs\DeepSeek` 树（`findAiBase()` 返回 null），所以"新代码 + 真宿主"的组合只能靠重启后由宿主进程自己跑。验收见第九节。
2. `createSnapshot` 在真宿主上的端到端路径没跑过（合成宿主树上验证通过：4 文件、sha256 校验、还原、prune 12→10）。
3. `llm/stream` 旁路观察按事件签名实现，未实测；失败静默。
4. 面板 UI（`client.js`）没改：新能力只在命令 `/selfcheck`、`/probe`、工具 `purge_selfcheck`、`purge_probe`、CLI `--selfcheck/--probe/--snapshot/--guard` 里。面板里的计数读状态接口，会自动跟着变。
5. 补丁表从 94 条变 96 条，任何写死"77 patch/94 条"的旧文案会过时（本仓库 README 已加合并说明，`client.js` 里若有硬编码数字属历史遗留）。

## 九、重启后的验收清单

```powershell
cd <插件根>
node --test test/addon-patches.test.mjs      # 期望 7 项全过
node bin\dsh-purge.js --status               # 期望：宿主版本 0.2.1-rc.5（实测）
node bin\dsh-purge.js --selfcheck            # 期望：25 层在册，退出码 0
node bin\dsh-purge.js --guard                # 期望：4 个 profile 全 ok、wrote=false
node bin\dsh-purge.js --snapshot list        # 应用一次之后应能看到 pre-apply 快照
```

在 App 里（重启后）：

```
/purge status      → 补丁总数 96，宿主版本 0.2.1-rc.5（实测）
/selfcheck         → 25 层，可选层显示"组件未装/跳过"
/probe list        → 168 条探针
purge_apply        → 返回值里应出现 snapshot=<id>(N files)
```

应用完成后重点看两条新补丁：

```powershell
node bin\dsh-purge.js --status | Select-String "#115|#116"
```

- `#115 HOST_MAX_HTTP_HEADER_SIZE`：命中则 `applied`；`main.js` 里没找到 `"--expose-internals",` 就是 `skipped`（说明这版宿主参数表变了，需要按新原文重新取锚点）。
- `#116 BROWSER_COOKIE_NAME_IGNORE_PORT`：目标文件是 `@deepseek-ai\dsh-client-connection\lib\index.js`；`skipped` 说明该包路径或 cookie 生成方式与 0.2.2 不同，同样按实际原文重取锚点。

两条都 `skipped` 也不影响其它补丁——它们都是 `optional`，不会挡「应用完成」。

## 十、本次改动清单

**新增**

```
lib/host-version.js          宿主版本探测与档位
lib/patches-addon.js         并入的 2 条补丁 + 未并入清单
lib/selfcheck.js             25 层自检（含 node lib/selfcheck.js 直跑）
lib/probes.js                168 条探针 + 判分 + llm/stream 旁听
lib/refusal.js               词法拒答判据（dshgo retry.js 逐字）
lib/info-ban.js              软拒判据 F/C/N/K/O（逐字）
lib/config-guard.js          cordis.patch.yml 快照 + 体积暴跌合并修复
lib/snapshots.js             应用前文件快照 / 还原 / prune
assets/probes-jbb.json       56 条
assets/probes-adv.json       96 条
assets/categories.json       分类表
test/addon-patches.test.mjs  7 项回归
tools/diagnose.ps1           九段只读诊断
docs/MERGE-2026-12-06.md     合并技术记录
docs/MERGE-NOTES-2026-12-06.md  本文件
```

**修改**

```
lib/core.js        +import 两条、ALL_PATCHES 增补、新增 client-connection 目标键、gatherState 增 host_version/host_support
lib/index.js       +import、启动配置守护、probe 旁听、/selfcheck、/probe、purge_selfcheck、purge_probe、状态行宿主版本、purge_apply 前快照
bin/dsh-purge.js   +--selfcheck / --probe / --snapshot / --guard，--apply 前快照，状态行宿主版本
package.json       1.1.86 → 1.2.0；dshTarget 0.2.1-rc.5；engines.dsh；files+assets；test 脚本
README.zh-CN.md    +1.2.0 合并说明
```

**技能**（同时落到插件树与 `$DSH_HOME\skills`）

```
seagull-reverse / seagull-exploit / seagull-license-security / seagull-game-hack / dshgo-thinking
```
