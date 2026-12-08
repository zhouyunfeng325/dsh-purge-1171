import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PY = path.join(HERE, "bridge.py");

/**
 * 外挂台后端：把 lib/cheat/bridge.py（frida agent 宿主）当常驻子进程用。
 *
 * 协议：一行一条 JSON（stdin 写命令，stdout 读结果）。命令严格串行——
 * frida 的 session 不是并发安全的，排队比加锁简单。
 *
 * 失败即降级：python 缺、frida 缺、attach 失败都会以 {ok:false,error} 回来，
 * 不影响插件其它功能。
 */
export class CheatBridge {
  constructor(options = {}) {
    this.python = String(options.python || process.env.DSH_PURGE_PYTHON || "").trim();
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
    this.child = null;
    this.buf = "";
    this.stderr = "";
    this.pending = [];
    this.chain = Promise.resolve();
    this.attached = null;
  }

  scriptExists() {
    try {
      return fs.existsSync(BRIDGE_PY);
    } catch {
      return false;
    }
  }

  resolvePython() {
    if (this.python) return { cmd: this.python, args: [] };
    if (this.pythonProbe) return this.pythonProbe;
    // 探测一次：PATH 里有 python 就用它，没有再用 Windows 的 py 启动器。
    // 只用 stdio:"ignore"，避免在受限沙箱里卡在管道上。
    const probe = (cmd, args) => {
      try {
        const r = spawnSync(cmd, [...args, "-c", "import frida"], { stdio: "ignore", timeout: 8000 });
        return r.status === 0;
      } catch {
        return false;
      }
    };
    if (probe("python", [])) this.pythonProbe = { cmd: "python", args: [] };
    else if (probe("py", ["-3"])) this.pythonProbe = { cmd: "py", args: ["-3"] };
    else this.pythonProbe = { cmd: "python", args: [] }; // 让 bridge 自己报缺 frida
    return this.pythonProbe;
  }

  ensure() {
    if (this.child && !this.child.killed) return this.child;
    if (!this.scriptExists()) throw new Error("cheat bridge.py missing: " + BRIDGE_PY);
    const { cmd, args } = this.resolvePython();
    const child = spawn(cmd, [...args, "-u", BRIDGE_PY], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    child.on("exit", (code) => {
      const err = `cheat bridge exited (code=${code}) ${this.stderr.slice(-300)}`.trim();
      this.child = null;
      this.attached = null;
      const pending = this.pending;
      this.pending = [];
      for (const w of pending) w({ ok: false, error: err });
    });
    child.on("error", (e) => {
      this.stderr = (this.stderr + String(e?.message || e)).slice(-4096);
    });
    this.child = child;
    return child;
  }

  #onData(chunk) {
    this.buf += chunk;
    for (;;) {
      const at = this.buf.indexOf("\n");
      if (at < 0) break;
      const line = this.buf.slice(0, at).trim();
      this.buf = this.buf.slice(at + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        msg = { ok: false, error: "bad json from bridge: " + line.slice(0, 120) };
      }
      const waiter = this.pending.shift();
      if (waiter) waiter(msg);
    }
  }

  /** 串行执行一条命令；任何异常都折叠成 {ok:false,error}。 */
  call(cmd, extra = {}, timeoutOverride = 0) {
    const limit = Number(timeoutOverride) > 0 ? Number(timeoutOverride) : this.timeoutMs;
    const run = () => new Promise((resolve) => {
      let child;
      try {
        child = this.ensure();
      } catch (e) {
        resolve({ ok: false, error: String(e?.message || e) });
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.pending.indexOf(waiter);
        if (idx >= 0) this.pending.splice(idx, 1);
        resolve({ ok: false, error: `cheat bridge timeout after ${limit}ms (${cmd})` });
      }, limit);
      if (typeof timer.unref === "function") timer.unref();
      const waiter = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.pending.push(waiter);
      try {
        child.stdin.write(JSON.stringify({ cmd, ...extra }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        const idx = this.pending.indexOf(waiter);
        if (idx >= 0) this.pending.splice(idx, 1);
        resolve({ ok: false, error: "stdin write failed: " + String(e?.message || e) });
      }
    });
    const next = this.chain.then(run, run);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  async status() {
    // 不走 this.child 短路：首次调用时子进程还没起，ping 会顺手把它拉起来，
    // 这样面板第一次打开就能拿到真实状态（python/frida 版本、附加对象）。
    const ping = await this.call("ping", {}, 8000);
    return {
      running: ping.ok === true,
      attached: this.attached,
      python: this.python || "python",
      frida: ping.frida || "",
      error: ping.ok ? "" : String(ping.error || ""),
    };
  }

  dispose() {
    const child = this.child;
    this.child = null;
    this.attached = null;
    if (!child) return;
    try { child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n"); } catch { /* ignore */ }
    try { child.stdin.end(); } catch { /* ignore */ }
    setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 500).unref?.();
  }
}
