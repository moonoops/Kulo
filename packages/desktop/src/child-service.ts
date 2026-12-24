import { fork, type ChildProcess } from "node:child_process";
import type { DataUnlockChoice } from "./data-unlock.js";

export interface NodeService<T> { child: ChildProcess; ready: Promise<T>; close(): Promise<void> }

export function startNodeService<T>(opts: {
  nodePath: string; entry: string; cwd: string; env: NodeJS.ProcessEnv;
  validateReady(message: unknown): T | undefined;
  onDataUnlock?(failed: boolean): Promise<DataUnlockChoice>;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
  onOutput?(text: string): void; startupTimeoutMs?: number; shutdownTimeoutMs?: number;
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
    const arm = () => { startupTimer = setTimeout(() => fail("Kulo 后台服务启动超时。", true), opts.startupTimeoutMs ?? 90_000); };
    let prompting = false;
    arm();
    child.on("message", (msg: unknown) => {
      const request = msg as { type?: unknown; failed?: unknown; id?: unknown } | null;
      if (opts.onDataUnlock && request?.type === "data-unlock" && typeof request.failed === "boolean"
          && Number.isSafeInteger(request.id) && !prompting && !closing && (!settled || readyOk)) {
        prompting = true;
        clearTimeout(startupTimer);
        const reply = (choice: DataUnlockChoice) => {
          prompting = false;
          if (closing || !child.connected) return;
          if (!settled) arm();
          child.send({ type: "data-unlock-response", id: request.id, choice }, e => {
            if (e && !closing) fail("无法连接 Kulo 后台服务。", true);
          });
        };
        void opts.onDataUnlock(request.failed).then(reply, () => reply({ action: "exit" }));
        return;
      }
      if (settled) return;
      if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "error") {
        const d = (msg as { message?: unknown }).message;
        return fail(typeof d === "string" ? d : "Kulo 后台服务启动失败。");
      }
      try {
        const v = opts.validateReady(msg);
        if (v !== undefined) { readyOk = true; settled = true; clearTimeout(startupTimer); resolve(v); }
      } catch { fail("Kulo 后台服务返回了无效的启动消息。", true); }
    });
    child.once("error", () => fail("无法启动 Kulo 后台进程。"));
    child.once("exit", () => fail("Kulo 后台服务在启动完成前退出。"));
  });
  for (const s of [child.stdout, child.stderr]) s?.on("data", (c: Buffer) => opts.onOutput?.(c.toString()));
  child.on("exit", (code, sig) => { if (!closing && settled) opts.onExit?.(code, sig); });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const waitExit = (ms: number) => exited() ? Promise.resolve(true) : new Promise<boolean>((res) => {
    const done = () => { clearTimeout(t); child.off("exit", done); res(true); };
    const t = setTimeout(() => { child.off("exit", done); res(false); }, ms);
    child.once("exit", done);
  });
  return {
    child, ready,
    close: () => closing ??= (async () => {
      clearTimeout(startupTimer);
      if (!settled) { settled = true; rejectReady(new Error("Kulo 后台服务启动已取消。")); }
      if (exited()) return;
      if (child.connected) child.send({ type: "shutdown" }, () => {}); else child.kill("SIGTERM");
      if (await waitExit(opts.shutdownTimeoutMs ?? 15_000)) return;
      child.kill("SIGTERM");
      if (!await waitExit(3_000)) { child.kill("SIGKILL"); if (!await waitExit(3_000)) throw new Error("Kulo 后台进程未能退出。"); }
      if (readyOk) throw new Error("Kulo 后台未能安全关闭，本次切换已暂停。");
    })(),
  };
}
