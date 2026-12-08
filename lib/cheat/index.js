import { CheatBridge } from "./bridge.js";
import {
  VARIABLE_TYPES,
  deleteOffset,
  exportCheatTable,
  listOffsets,
  upsertOffset,
} from "./store.js";

/**
 * 外挂台服务：进程附加、模块表、内存读写、AOB/数值扫描。
 *
 * 只做“进程内存”这一层。注入/Hook/反作弊对抗不在这里硬写——
 * 那是 agent 脚本（frida JS）的活，插件负责把会话、内存与结果串起来。
 */
export function createCheatService(config = {}) {
  const bridge = new CheatBridge({ python: config.python, timeoutMs: config.timeoutMs });

  async function handle(cmd, extra = {}, timeout = 0) {
    const res = await bridge.call(cmd, extra, timeout);
    if (res?.ok && cmd === "attach") {
      bridge.attached = { pid: res.pid, modules: res.modules };
    }
    if (res?.ok && cmd === "detach") bridge.attached = null;
    return res;
  }

  function describeError(res) {
    const err = String(res?.error || "unknown error");
    if (/frida import failed|No module named 'frida'/i.test(err)) {
      return err + "\n（本机没装 frida：pip install frida frida-tools）";
    }
    if (/not attached/i.test(err)) return err + "\n（先 cheat_process action=attach）";
    if (/access is denied|AccessDenied|permission/i.test(err)) {
      return err + "\n（目标进程权限更高：用同权限启动，或管理员运行 dsh）";
    }
    return err;
  }

  return { bridge, handle, describeError, status: () => bridge.status(), dispose: () => bridge.dispose() };
}

function renderText(value) {
  return [{ type: "text", text: String(value?.text ?? "") }];
}

const textOutput = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  render: (_args, value) => renderText(value),
};

function fmtModule(m) {
  return `${m.name}\t${m.base}\t+0x${Number(m.size).toString(16)}`;
}

/** 注册两个模型工具。ctx.tools 缺失时静默跳过（Web/headless 宿主没有工具面）。 */
export function registerCheatTools(ctx, service) {
  if (!ctx?.tools || typeof ctx.tools.register !== "function") return;

  ctx.tools.register({
    name: "cheat_process",
    description: [
      "外挂台·进程：列出/附加/分离目标进程，查看已附加进程的模块表（基址+大小）。",
      "action=list 不需要附加；attach 之后 cheat_memory 才可用。",
    ].join(""),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "attach", "detach", "modules", "status"] },
        target: { type: "string", description: "attach 用：进程名（如 game.exe）或 pid" },
        limit: { type: "integer", description: "list 返回条数上限，默认 200" },
      },
      required: ["action"],
    },
    output: textOutput,
    async execute(args = {}) {
      const action = String(args.action || "");
      if (action === "status") {
        const st = await service.status();
        return { text: JSON.stringify(st, null, 2) };
      }
      if (action === "list") {
        const res = await service.handle("ps", {}, 20000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const cap = Number(args.limit) > 0 ? Number(args.limit) : 200;
        const list = (res.processes || []).slice(0, cap);
        const lines = list.map((p) => `${p.pid}\t${p.name}`);
        return { text: `进程 ${res.processes.length} 个（显示 ${list.length}）\npid\tname\n` + lines.join("\n") };
      }
      if (action === "attach") {
        const target = String(args.target || "").trim();
        if (!target) return { text: "ERROR: attach 需要 target（进程名或 pid）" };
        const res = await service.handle("attach", { target }, 30000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const mods = (res.module_list || []).map(fmtModule).join("\n");
        return {
          text: `已附加 pid=${res.pid}，模块 ${res.modules} 个\n前 8 个模块：\nname\tbase\tsize\n${mods}`,
        };
      }
      if (action === "detach") {
        const res = await service.handle("detach");
        return { text: res.ok ? "已分离" : "ERROR: " + service.describeError(res) };
      }
      if (action === "modules") {
        const res = await service.handle("modules", {}, 20000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const lines = (res.modules || []).map(fmtModule).join("\n");
        return { text: `模块 ${res.modules.length} 个\nname\tbase\tsize\n${lines}` };
      }
      return { text: `ERROR: 未知 action: ${action}` };
    },
  });

  ctx.tools.register({
    name: "cheat_memory",
    description: [
      "外挂台·内存：read（按地址读字节）、write（按地址写 hex）、",
      "scan（AOB 特征码，如 '48 8B ?? 89'）、scan_value（按数值扫，type=int32/float/double 等）。",
      "默认扫全部可读写区段（游戏数据多在匿名堆里，只扫模块会漏）；module 参数可限定到某个模块。",
    ].join(""),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["read", "write", "scan", "scan_value", "scan_next"] },
        addr: { type: "string", description: "read/write 用：0x 开头的地址" },
        size: { type: "integer", description: "read 用：字节数，1..65536，默认 64" },
        hex: { type: "string", description: "write 用：要写入的十六进制字节，如 '90 90 90'" },
        pattern: { type: "string", description: "scan 用：AOB 特征码，'??' 为通配" },
        value: { type: "string", description: "scan_value 用：要搜索的数值" },
        type: { type: "string", enum: VARIABLE_TYPES },
        module: { type: "string", description: "scan/scan_value 用：限定模块名，如 game.exe" },
        limit: { type: "integer", description: "扫描结果上限，默认 32" },
        filter: {
          type: "string",
          enum: ["changed", "unchanged", "increased", "decreased", "any"],
          description: "scan_next 用：与上一次 scan_value 的值比较，默认 changed",
        },
      },
      required: ["action"],
    },
    output: textOutput,
    async execute(args = {}) {
      const action = String(args.action || "");
      if (action === "read") {
        const res = await service.handle("read", { addr: args.addr, size: args.size ?? 64 });
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        return { text: `addr=${res.addr} size=${res.size}\nhex: ${res.hex}\nascii: ${res.ascii}` };
      }
      if (action === "write") {
        const res = await service.handle("write", { addr: args.addr, hex: args.hex });
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        return { text: `写入 ${res.written} 字节到 ${args.addr}` };
      }
      if (action === "scan") {
        const res = await service.handle("scan", {
          pattern: args.pattern, module: args.module, limit: args.limit ?? 32,
        }, 60000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const rows = (res.hits || []).map((h) => `${h.address}\t${h.module || "-"}\t+${h.offset}`);
        return { text: `命中 ${res.count} 处\naddress\tmodule\toffset\n` + rows.join("\n") };
      }
      if (action === "scan_value") {
        const res = await service.handle("scan_value", {
          value: String(args.value ?? ""), type: args.type || "int32", limit: args.limit ?? 32,
        }, 60000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const rows = (res.hits || []).map((h) => `${h.address}\t${h.value} (${h.type})`);
        return {
          text: `命中 ${res.count} 处（${res.keptForNext ?? 0} 个进入下一轮）\naddress\tvalue\n` + rows.join("\n")
            + "\n\n下一步：让数值在游戏里变化，再调 cheat_memory action=scan_next filter=changed。",
        };
      }
      if (action === "scan_next") {
        const res = await service.handle("scan_next", {
          filter: args.filter || "changed", limit: args.limit ?? 32,
        }, 60000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        const rows = (res.hits || []).map((h) => `${h.address}\t${h.value}\t(上一个 ${h.prev})`);
        return { text: `过滤=${res.filter} 命中 ${res.count} 处\naddress\tvalue\n` + rows.join("\n") };
      }
      return { text: `ERROR: 未知 action: ${action}` };
    },
  });

  ctx.tools.register({
    name: "cheat_offsets",
    description: [
      "外挂台·偏移库：把「模块 + 偏移链 + 类型」存成可复用条目，进程重启后按模块基址自动重算地址；",
      "并能直接导出 Cheat Engine 的 .CT。chain 用逗号分隔十六进制：'0x123ABC0,0x18,0x2F0' 表示 [[base+123ABC0]+0x18]+0x2F0。",
    ].join(""),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "save", "delete", "resolve", "export"] },
        target: { type: "string", description: "目标标识，通常就是进程名，如 game.exe" },
        name: { type: "string", description: "条目名，如 health" },
        module: { type: "string", description: "模块名，默认等于 target" },
        chain: { type: "string", description: "偏移链，逗号分隔：'0x123ABC0,0x18,0x2F0'" },
        type: { type: "string", enum: VARIABLE_TYPES },
        note: { type: "string", description: "备注，可选" },
      },
      required: ["action"],
    },
    output: textOutput,
    async execute(args = {}) {
      const action = String(args.action || "");
      const target = String(args.target || "").trim();
      if (action === "list") {
        if (!target) {
          const rows = listOffsets(undefined, "");
          return {
            text: rows.length
              ? "目标\t条目数\n" + rows.map((r) => `${r.target}\t${r.count}`).join("\n")
              : "偏移库为空",
          };
        }
        const list = listOffsets(undefined, target);
        const arr = Array.isArray(list) ? list : [];
        return {
          text: arr.length
            ? arr.map((o) => `${o.name}\t${o.module}\t${o.chain.join(" → ")}\t${o.type}${o.note ? "\t" + o.note : ""}`).join("\n")
            : `目标 ${target} 还没有条目`,
        };
      }
      if (action === "save") {
        if (!target || !args.name) return { text: "ERROR: save 需要 target 与 name" };
        const chain = String(args.chain || "").split(",").map((s) => s.trim()).filter(Boolean);
        const saved = await upsertOffset(undefined, target, {
          name: args.name,
          module: args.module || target,
          chain,
          type: args.type || "int32",
          note: args.note,
        });
        return {
          text: `已保存 ${saved.offsets.length} 条到 ${target}\n` + saved.offsets.map((o) => `${o.name} = ${o.chain.join(" → ")}`).join("\n"),
        };
      }
      if (action === "delete") {
        if (!target || !args.name) return { text: "ERROR: delete 需要 target 与 name" };
        const res = await deleteOffset(undefined, target, String(args.name));
        return { text: res.removed ? `已删除 ${target}/${args.name}` : `目标 ${target} 没有条目 ${args.name}` };
      }
      if (action === "resolve") {
        if (!target || !args.name) return { text: "ERROR: resolve 需要 target 与 name" };
        const list = listOffsets(undefined, target);
        const hit = (Array.isArray(list) ? list : []).find((o) => o.name === args.name);
        if (!hit) return { text: `ERROR: 目标 ${target} 没有条目 ${args.name}` };
        const res = await service.handle("resolve", { module: hit.module, chain: hit.chain, type: hit.type }, 30000);
        if (!res.ok) return { text: "ERROR: " + service.describeError(res) };
        return { text: `${hit.name} @ ${res.address} = ${res.value} (${hit.type})` };
      }
      if (action === "export") {
        if (!target) return { text: "ERROR: export 需要 target" };
        const out = await exportCheatTable(undefined, target);
        return { text: `已导出 ${out.count} 条 → ${out.path}` };
      }
      return { text: `ERROR: 未知 action: ${action}` };
    },
  });
}

/** 面板用的 HTTP 入口；由 index.js 用 registerPluginRoute 包（带同源校验）。 */
export function createCheatHttpHandler(service) {
  return async (request, response, readJsonBody, sendJson) => {
    if (request.method === "GET") {
      sendJson(response, 200, { ok: true, ...(await service.status()) });
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "GET, POST" });
      response.end();
      return;
    }
    let body = null;
    try {
      body = await readJsonBody(request);
    } catch (e) {
      sendJson(response, 400, { ok: false, error: String(e?.message || e) });
      return;
    }
    const cmd = String(body?.cmd || "");
    const extra = body?.args && typeof body.args === "object" ? body.args : {};
    if (!cmd) {
      sendJson(response, 400, { ok: false, error: "cmd required" });
      return;
    }
    const res = await service.handle(cmd, extra, 60000);
    sendJson(response, res.ok ? 200 : 400, res);
  };
}
