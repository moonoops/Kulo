import { fork, type ChildProcess } from "node:child_process";

export interface NodeService<T> { child: ChildProcess; ready: Promise<T>; close(): Promise<void> }

export function startNodeService<T>(opts: {
  nodePath: string; entry: string; cwd: string; env: NodeJS.ProcessEnv;
  validateReady(message: unknown): T | undefined;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
  onOutput?(text: string): void;
  startupTimeoutMs?: number; shutdownTimeoutMs?: number;
}): NodeService<T> {
  const child = fork(opts.entry, [], {
    execPath: opts.nodePath, execArgv: [], cwd: opts.cwd, env: opts.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  let closing: Promise<void> | undefined, settled = false, readyOk = false;
  let rejectReady!: (err: Error) => void, startupTimer!: NodeJS.Timeout;

  const ready = new Promise<T>((resolve, reject) => {
    rejectReady = reject;
    const fail = (msg: string, kill = false) => {
      if (settled) return;
      settled = true; clearTimeout(startupTimer); reject(new Error(msg));
      if (kill) child.kill("SIGTERM");
    };
    startupTimer = setTimeout(() => fail("Kulo 后台服务启动超时。", true), opts.startupTimeoutMs ?? 90_000);
    child.on("message", (msg: unknown) => {
      if (settled) return;
      if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "error") {
        const d = (msg as { message?: unknown }).message;
        fail(typeof d === "string" ? d : "Kulo 后台服务启动失败。");
        return;
      }
      try {
        const value = opts.validateReady(msg);
        if (value !== undefined) { readyOk = true; settled = true; clearTimeout(startupTimer); resolve(value); }
      } catch { fail("Kulo 后台服务返回了无效的启动消息。", true); }
    });
    child.once("error", () => fail("无法启动 Kulo 后台进程。"));
    child.once("exit", () => fail("Kulo 后台服务在启动完成前退出。"));
  });

  child.stdout?.on("data", (c: Buffer) => opts.onOutput?.(c.toString()));
  child.stderr?.on("data", (c: Buffer) => opts.onOutput?.(c.toString()));
  child.on("exit", (code, sig) => { if (!closing && settled) opts.onExit?.(code, sig); });

  const waitExit = (ms: number) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : new Promise<boolean>((resolve) => {
          const done = () => { clearTimeout(t); child.off("exit", done); resolve(true); };
          const t = setTimeout(() => { child.off("exit", done); resolve(false); }, ms);
          child.once("exit", done);
        });

  return {
    child, ready,
    close: () => closing ??= (async () => {
      clearTimeout(startupTimer);
      if (!settled) { settled = true; rejectReady(new Error("Kulo 后台服务启动已取消。")); }
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (child.connected) child.send({ type: "shutdown" }, () => {}); else child.kill("SIGTERM");
      if (await waitExit(opts.shutdownTimeoutMs ?? 15_000)) return;
      child.kill("SIGTERM");
      if (!await waitExit(3_000)) {
        child.kill("SIGKILL");
        if (!await waitExit(3_000)) throw new Error("Kulo 后台进程未能退出。");
      }
      if (readyOk) throw new Error("Kulo 后台未能安全关闭，本次切换已暂停。");
    })(),
  };
}
