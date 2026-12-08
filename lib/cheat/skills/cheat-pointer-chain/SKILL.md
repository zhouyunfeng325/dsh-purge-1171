---
name: cheat-pointer-chain
description: 用外挂台把「静态基址 → 多级指针 → 目标字段」的偏移链还原出来，并落成可复用的偏移表。适合地址每次重启都变、需要稳定定位的场景。
---

# 外挂台 · 指针链

## 为什么要做

绝对地址每次重启都变。稳定的是 **模块基址 + 偏移链**：

```
[[game.exe + 0x0123ABC0] + 0x18] + 0x2F0  →  血量
```

## 还原步骤

1. `cheat_process {action:"attach", target:"game.exe"}` → `cheat_process {action:"modules"}` 拿 `game.exe` 的 base。
2. 先用 `cheat_memory {action:"scan_value"}` 找到当前血量地址 `A`。
3. **找指向 A 的指针**：在模块可写段里扫 `A` 的 8 字节小端表示（32 位进程扫 4 字节）。
   例：`A = 0x1A2B3C40` → 字节串 `40 3C 2B 1A` → `cheat_memory {action:"scan", pattern:"40 3C 2B 1A", module:"game.exe"}`。
4. 对每个命中地址 `P`，`read P-偏移` 附近，确认它确实是指向 `A` 的指针；记录 `P` 相对模块基址的偏移。
5. 若 `P` 本身也是动态的，重复第 3 步找指向 `P` 的指针，直到命中落在**静态区**（模块的 `.data`/`.rdata` 段，重启不变）。
6. 得到链：`[[base+off1]+off2]+off3`。

## 校验

- 重启目标进程 → 重新 attach → 按链算出的地址读一次，值必须对得上。
- 对不上就说明链里有一级是堆对象（每次分配地址不同），需要再往上找一级。

## 落表

把结果记成一张表交给用户，别只留在对话里：

| 字段 | 模块 | 偏移链 | 类型 |
|---|---|---|---|
| 血量 | game.exe | 0x123ABC0 → 0x18 → 0x2F0 | int32 |
| 金币 | game.exe | 0x123ABC0 → 0x20 → 0x8 | int64 |

## 坑

- 32 位进程指针 4 字节，64 位 8 字节，扫描时字节序别搞反（Windows 是小端）。
- `scan` 一次最多返回 `limit` 条，候选太多时先用 `module` 缩范围，再逐条 read 验证。
- 指针可能指向「对象数组 + 索引」，这时链里会多一级 `+ index*size`，要按实际结构调整。
