---
name: cheat-memory-basics
description: 用 dsh-purge 外挂台的 cheat_process / cheat_memory 做进程附加、模块基址、AOB 定位、内存读写与验证。适合拿到一个进程就要改数值/改逻辑的场景。
---

# 外挂台 · 内存入门

## 什么时候用

目标是本机进程（单机游戏、离线客户端、自己的测试程序），要按地址读/写内存或按特征码定位代码。

## 固定动作顺序

1. **列进程**：`cheat_process {action:"list"}`，看 pid 与进程名。同名多开时用 pid 指定。
2. **附加**：`cheat_process {action:"attach", target:"game.exe"}` 或 `target:"1234"`。返回模块数与模块表。
3. **拿基址**：`cheat_process {action:"modules"}`。动态地址 = 模块基址 + 偏移，**不要**把绝对地址写死进脚本。
4. **定位**：
   - 代码/常量：`cheat_memory {action:"scan", pattern:"48 8B ?? 89", limit:32}`，`??` 是单字节通配。
   - 数值：`cheat_memory {action:"scan_value", value:"1234", type:"int32"}`。
   - 默认扫全部可读写区段（游戏数据多在匿名堆里，只扫模块会漏）；要窄范围就加 `module:"game.exe"`。
5. **验证**：`cheat_memory {action:"read", addr:"0x...", size:64}`，看 `hex` 与 `ascii` 是否对得上。
6. **改写**：`cheat_memory {action:"write", addr:"0x...", hex:"90 90 90"}`，写完**必须回读**确认。
7. **收尾**：`cheat_process {action:"detach"}`。

## 判据与坑

- `scan_value` 命中的是**数据副本**，改错了不生效。有效做法：先扫到多个地址 → 让目标数值变化 → 再扫一次对比，只留变化过的那个。
- 写代码段（`.text`）通常需要先改页保护，插件这层没有暴露 `protect`，走 frida 脚本或用 `cheat_memory` 写数据区。
- 灰掉的地址（`???`、越界）说明进程重启过：重新 attach，用基址+偏移重算。
- `not attached` 就是没 attach 或已 detach；`access is denied` 是目标权限更高，用同权限启动。

## 输出要求

报地址时给「模块+偏移」形式（例如 `game.exe+0x1A2B3C`），不要只给绝对地址——重启就失效。
