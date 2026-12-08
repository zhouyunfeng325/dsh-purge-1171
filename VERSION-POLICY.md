# 版本号规则 / Version Policy

## 一句话

**从 1171 起，版本号就是四位纯数字，每发一版 +1：1171 → 1172 → 1173 → …**

## 细则

| 项 | 规则 |
| --- | --- |
| 起始版本 | **1171**（原先的 `1.2.0` 重新命名为 1171，历史三段式到此为止） |
| 递增方式 | 整数 +1，不跳号、不复用、不回退 |
| 版本字符串 | `package.json` → `"version": "1171"`（纯数字，不带 `v`，不带点） |
| git tag | `v1171`、`v1172` …（`v` + 版本号） |
| GitHub Release | 标签与标题都用 `v1171`；`release-notes.md` 首行必须是 `# 1171`（CI 硬校验） |
| 发布包命名 | `dsh-purge-1171.zip` |
| 分支 | `master` 每次 push 触发 `.github/workflows/release.yml` 自动发布 |

## 同步位置（改版本号必须三处一致）

1. `package.json` → `version`
2. `release-notes.md` → 首行 `# <版本>`
3. `README.md` / `README.zh-CN.md` → `<strong>Version <版本></strong>` 与 `dsh://plugin/install?...version=<版本>`

## 怎么改

```bash
# 版本 +1（自动同步上面全部位置，并做一致性自检）
node scripts/bump-version.mjs --next

# 只校验当前各处版本号是否一致
node scripts/bump-version.mjs --check

# 指定版本（慎用，只在需要跳号或首次迁移时）
node scripts/bump-version.mjs 1172
```

发版：

```bash
node scripts/bump-version.mjs --next
git add -A
git commit -m "release: 1172"
git push origin master
git tag v1172 && git push origin v1172
```

## 为什么不用三段式

`1.2.0` 这套容易被误读成「语义化版本」，但本插件是**对着宿主 dsh 逐个版本打补丁**的：改的是提示词与 `@deepseek-ai` 里的字节，不是库的公开 API。语义化的「主/次/修」在这里没有对应含义，反而每次都要解释「这次算 minor 还是 patch」。

纯序号版本只回答一个问题：**这是第几版**。历史关系靠 `release-notes.md` 与 git 历史表达，够了。

> 兼容性提示：宿主侧读插件版本只用于显示与「有没有新版」的粗判定，不做严格 SemVer 解析；`1171` 大于任何 `1.x`，因此不会误报更新。若某个第三方工具坚持 SemVer，按 `1171.0.0` 理解即可。
