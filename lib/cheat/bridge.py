#!/usr/bin/env python3
"""dsh-purge 外挂台 · Frida 桥（标准输入/输出行协议 JSON）。

设计：常驻进程，父进程（Node）按行写 JSON 命令，本进程按行回 JSON 结果。
只用标准库 + frida，不装额外包；所有内存操作都发生在 agent 侧的 JS 里，
Python 这层只做会话管理与序列化。

命令：
  {"cmd":"ping"}
  {"cmd":"ps"}                         列出进程（name/pid）
  {"cmd":"attach","target":<pid|name>} 附加，返回 pid + 模块数
  {"cmd":"modules"}                    模块表 name/base/size
  {"cmd":"read","addr":"0x...","size":N}
  {"cmd":"write","addr":"0x...","hex":"aabbcc"}
  {"cmd":"scan","pattern":"41 42 ?? 44","module":"game.exe","limit":32}
  {"cmd":"scan_value","value":"1234","type":"int32","limit":32}
  {"cmd":"protect","addr":"0x...","size":N,"prot":"rwx"}
  {"cmd":"detach"}
  {"cmd":"quit"}
"""
import base64
import json
import sys

try:
    import frida
except Exception as exc:  # pragma: no cover - 环境缺 frida 时直接报给父进程
    print(json.dumps({"ok": False, "error": "frida import failed: %s" % exc}), flush=True)
    sys.exit(1)


AGENT_SOURCE = r"""
const MAX_SCAN = 4096;

function mods() {
  return Process.enumerateModules().map(function (m) {
    return { name: m.name, base: m.base.toString(), size: m.size, path: m.path };
  });
}

function fromHex(hex) {
  const clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  const out = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  return out;
}

function moduleFor(name) {
  const list = Process.enumerateModules();
  if (!name) return null;
  const want = String(name).toLowerCase();
  return list.find(function (m) { return m.name.toLowerCase() === want; }) || null;
}

rpc.exports = {
  ping: function () { return "pong"; },
  modules: function () { return mods(); },
  read: function (addr, size) {
    // 直接回 ArrayBuffer：frida 的 RPC 二进制通道会把它交给 Python 的 bytes()，
    // 不需要 btoa（agent 侧没有浏览器/Node 的 btoa）。
    return ptr(addr).readByteArray(size);
  },
  write: function (addr, hex) {
    const bytes = fromHex(hex);
    ptr(addr).writeByteArray(bytes);
    return bytes.length;
  },
  scan: function (pattern, moduleName, limit) {
    const cap = Math.min(Number(limit) || 32, MAX_SCAN);
    const hits = [];
    const ranges = [];
    if (moduleName) {
      const m = moduleFor(moduleName);
      if (m) ranges.push({ base: m.base, size: m.size, label: m.name });
    } else {
      // 模块之外的游戏数据在匿名堆里，只扫模块会漏；rw- 范围才有。
      for (const r of Process.enumerateRanges("rw-")) ranges.push({ base: r.base, size: r.size, label: "" });
    }
    for (const r of ranges) {
      if (hits.length >= cap) break;
      let found = [];
      try {
        found = Memory.scanSync(r.base, r.size, pattern);
      } catch (e) {
        continue;
      }
      for (const hit of found) {
        hits.push({ address: hit.address.toString(), module: r.label || null,
                    offset: hit.address.sub(r.base).toString() });
        if (hits.length >= cap) break;
      }
    }
    return hits;
  },
  scanValue: function (value, type, limit) {
    const cap = Math.min(Number(limit) || 32, MAX_SCAN);
    const spec = {
      int8: ["int8", 1, DataView.prototype.getInt8],
      uint8: ["uint8", 1, DataView.prototype.getUint8],
      int16: ["int16", 2, DataView.prototype.getInt16],
      uint16: ["uint16", 2, DataView.prototype.getUint16],
      int32: ["int32", 4, DataView.prototype.getInt32],
      uint32: ["uint32", 4, DataView.prototype.getUint32],
      int64: ["int64", 8, null],
      float: ["float", 4, DataView.prototype.getFloat32],
      double: ["double", 8, DataView.prototype.getFloat64],
    }[type] || null;
    if (!spec) throw new Error("unsupported value type: " + type);
    const hits = [];
    const ranges = Process.enumerateRanges("rw-");
    for (const range of ranges) {
      if (hits.length >= cap) break;
      let found = [];
      try {
        found = Memory.scanSync(range.base, range.size, patternFor(value, spec[0]));
      } catch (e) { continue; }
      for (const hit of found) {
        hits.push({ address: hit.address.toString(), value: value, type: type });
        if (hits.length >= cap) break;
      }
    }
    return hits;
  },
  readValue: function (addr, type) {
    const p = ptr(addr);
    switch (String(type)) {
      case "int8": return p.readS8();
      case "uint8": return p.readU8();
      case "int16": return p.readS16();
      case "uint16": return p.readU16();
      case "int32": return p.readS32();
      case "uint32": return p.readU32();
      case "int64": return p.readS64().toString();
      case "uint64": return p.readU64().toString();
      case "float": return p.readFloat();
      case "double": return p.readDouble();
      default: throw new Error("unsupported value type: " + type);
    }
  },
  readPointer: function (addr) {
    // 返回字符串：JS Number 装不下 64 位地址。
    return ptr(addr).readPointer().toString();
  },
  protect: function (addr, size, prot) {
    Memory.protect(ptr(addr), size, prot);
    return true;
  },
};

function patternFor(value, type) {
  const dv = new DataView(new ArrayBuffer(8));
  if (type === "int8") dv.setInt8(0, Number(value));
  else if (type === "uint8") dv.setUint8(0, Number(value));
  else if (type === "int16") dv.setInt16(0, Number(value), true);
  else if (type === "uint16") dv.setUint16(0, Number(value), true);
  else if (type === "int32") dv.setInt32(0, Number(value), true);
  else if (type === "uint32") dv.setUint32(0, Number(value), true);
  else if (type === "float") dv.setFloat32(0, Number(value), true);
  else if (type === "double") dv.setFloat64(0, Number(value), true);
  else throw new Error("unsupported type: " + type);
  const size = { int8: 1, uint8: 1, int16: 2, uint16: 2, int32: 4, uint32: 4, float: 4, double: 8 }[type];
  const parts = [];
  for (let i = 0; i < size; i++) parts.push(("0" + (dv.getUint8(i) & 0xff).toString(16)).slice(-2));
  return parts.join(" ");
}
"""


class Bridge:
    def __init__(self):
        self.device = frida.get_local_device()
        self.session = None
        self.script = None
        self.pid = None
        # 上一轮 scan_value 的候选，scan_next 用它做变化过滤
        self.last_scan = []

    def require_session(self):
        if self.session is None or self.script is None:
            raise RuntimeError("not attached; run attach first")

    def attach(self, target):
        if isinstance(target, str) and target.isdigit():
            target = int(target)
        if isinstance(target, int):
            pid = target
        else:
            proc = self.device.get_process(str(target))
            pid = proc.pid
        self.session = self.device.attach(pid)
        self.script = self.session.create_script(AGENT_SOURCE)
        self.script.load()
        self.pid = pid
        self.last_scan = []
        mods = self.script.exports_sync.modules()
        return {"pid": pid, "modules": len(mods), "module_list": mods[:8]}

    def detach(self):
        try:
            if self.script is not None:
                self.script.unload()
        except Exception:
            pass
        try:
            if self.session is not None:
                self.session.detach()
        except Exception:
            pass
        self.session = None
        self.script = None
        self.pid = None
        self.last_scan = []
        return True


NUMERIC_TYPES = {"int8", "uint8", "int16", "uint16", "int32", "uint32", "float", "double"}

FILTERS = {
    "changed": lambda cur, prev: cur != prev,
    "unchanged": lambda cur, prev: cur == prev,
    "increased": lambda cur, prev: cur > prev,
    "decreased": lambda cur, prev: cur < prev,
    "any": lambda cur, prev: True,
}


def _numeric(value):
    """把扫描到的值折成 float 供比较；非数值（int64 字符串等）返回 None。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def handle(bridge, req):
    cmd = str(req.get("cmd") or "")
    if cmd == "ping":
        return {"ok": True, "pong": True, "frida": frida.__version__}
    if cmd == "ps":
        procs = [{"pid": p.pid, "name": p.name} for p in bridge.device.enumerate_processes()]
        procs.sort(key=lambda x: x["name"].lower())
        return {"ok": True, "processes": procs}
    if cmd == "attach":
        return {"ok": True, **bridge.attach(req.get("target"))}
    if cmd == "detach":
        return {"ok": True, "detached": bridge.detach()}
    if cmd == "quit":
        return {"ok": True, "bye": True}

    bridge.require_session()
    if cmd == "modules":
        return {"ok": True, "modules": bridge.script.exports_sync.modules()}
    if cmd == "read":
        addr, size = req.get("addr"), int(req.get("size") or 64)
        if size <= 0 or size > 65536:
            raise ValueError("size must be 1..65536")
        data = bytes(bridge.script.exports_sync.read(addr, size))
        return {"ok": True, "addr": addr, "size": len(data), "hex": data.hex(),
                "ascii": "".join(chr(b) if 32 <= b < 127 else "." for b in data)}
    if cmd == "write":
        n = bridge.script.exports_sync.write(req.get("addr"), str(req.get("hex") or ""))
        return {"ok": True, "written": n}
    if cmd == "scan":
        hits = bridge.script.exports_sync.scan(
            str(req.get("pattern") or ""), req.get("module") or None, int(req.get("limit") or 32))
        return {"ok": True, "hits": hits, "count": len(hits)}
    if cmd == "scan_value":
        hits = bridge.script.exports_sync.scan_value(
            str(req.get("value")), str(req.get("type") or "int32"), int(req.get("limit") or 32))
        # 只留能参与数值比较的候选；int64/uint64 走字符串，不参与 scan_next
        bridge.last_scan = [
            {"address": h["address"], "value": _numeric(h["value"]), "type": h["type"]}
            for h in hits if h["type"] in NUMERIC_TYPES
        ]
        return {"ok": True, "hits": hits, "count": len(hits), "keptForNext": len(bridge.last_scan)}
    if cmd == "scan_next":
        flt = str(req.get("filter") or "changed")
        limit = int(req.get("limit") or 32)
        if not bridge.last_scan:
            raise RuntimeError("no previous value scan; run scan_value first")
        if flt not in FILTERS:
            raise ValueError("filter must be one of: " + ", ".join(FILTERS))
        keep = FILTERS[flt]
        out = []
        for item in bridge.last_scan:
            try:
                cur = bridge.script.exports_sync.read_value(item["address"], item["type"])
            except Exception:
                continue  # 地址已失效（目标释放了这块内存）
            cur_num = _numeric(cur)
            if keep(cur_num, item["value"]):
                out.append({"address": item["address"], "value": cur, "prev": item["value"], "type": item["type"]})
                if len(out) >= limit:
                    break
        bridge.last_scan = [{"address": h["address"], "value": _numeric(h["value"]), "type": h["type"]} for h in out]
        return {"ok": True, "hits": out, "count": len(out), "filter": flt}
    if cmd == "resolve":
        module = req.get("module")
        chain = req.get("chain") or []
        typ = str(req.get("type") or "int32")
        if not module or not chain:
            raise ValueError("resolve needs module and chain")
        mods = bridge.script.exports_sync.modules()
        hit = next((m for m in mods if str(m["name"]).lower() == str(module).lower()), None)
        if hit is None:
            raise ValueError("module not found: %s" % module)
        addr = int(hit["base"], 16) + int(str(chain[0]), 16)
        for off in chain[1:]:
            pointer = bridge.script.exports_sync.read_pointer(hex(addr))
            addr = int(pointer, 16) + int(str(off), 16)
        value = bridge.script.exports_sync.read_value(hex(addr), typ)
        return {"ok": True, "address": hex(addr), "value": value, "type": typ, "module": hit["name"], "base": hit["base"]}
    if cmd == "protect":
        bridge.script.exports_sync.protect(req.get("addr"), int(req.get("size")), str(req.get("prot") or "rw-"))
        return {"ok": True}
    raise ValueError("unknown cmd: %s" % cmd)


def main():
    bridge = Bridge()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": "bad json: %s" % exc}), flush=True)
            continue
        try:
            resp = handle(bridge, req)
        except Exception as exc:
            resp = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
        print(json.dumps(resp, ensure_ascii=False), flush=True)
        if req.get("cmd") == "quit":
            break


if __name__ == "__main__":
    main()
