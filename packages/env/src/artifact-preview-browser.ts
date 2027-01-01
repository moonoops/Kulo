import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, resolveManagedBrowserExecutable } from "./computer-browser-host.js";

export function previewExecutable(): string | undefined {
  const { executablePath } = resolveManagedBrowserExecutable();
  if (!executablePath || !isAbsolute(executablePath)) return;
  try {
    accessSync(executablePath, constants.X_OK);
    if (statSync(executablePath).isFile()) return executablePath;
  } catch { return undefined; }
}

function launch(executable: string, profile: string): ChildProcess {
  // No inherited credentials, proxies, extensions, profile or externally reachable CDP listener.
  const env: NodeJS.ProcessEnv = { HOME: profile, TMPDIR: profile, TMP: profile, TEMP: profile };
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    env.USERPROFILE = env.LOCALAPPDATA = env.APPDATA = profile;
  }
  return spawn(executable, [
    "--headless", "--remote-debugging-pipe", "--user-data-dir=" + profile,
    "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--use-mock-keychain",
    "--disable-background-networking", "--disable-component-update", "--disable-extensions",
    "--disable-sync", "--disable-default-apps", "--disable-breakpad", "--disable-crash-reporter",
    "--no-pings", "--mute-audio", "--deny-permission-prompts", "--disable-quic",
    "--proxy-server=http://blocked.invalid", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "about:blank",
  ], {
    cwd: profile, env, windowsHide: true, detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
}

function forceClose(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, timeout: 500,
    });
    if (result.status !== 0) child.kill("SIGKILL");
  } else {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
  }
}

type Fields = Record<string, unknown>;
interface Pending { resolve: (value: Fields) => void; reject: (error: Error) => void }
export interface PreviewBrowser {
  send(method: string, params?: Fields, sessionId?: string): Promise<Fields>;
  onEvent?: (method: string, params: Fields, sessionId?: string) => Promise<void>;
}

// The browser owns fds 3/4. Commands and replies are UTF-8 JSON terminated by NUL.
// Page-controlled event text, exceptions and browser diagnostics never leave this process.
async function usePipe<T>(child: ChildProcess, signal: AbortSignal, run: (browser: PreviewBrowser) => Promise<T>): Promise<T> {
  const writer = child.stdio[3] as Writable;
  const reader = child.stdio[4] as Readable;
  const pending = new Map<number, Pending>();
  let failure: Error | undefined, sequence = 0, partial = "";
  const stop = () => {
    failure ??= new Error("artifact_preview_unavailable");
    for (const p of pending.values()) p.reject(failure);
    pending.clear();
  };
  const closed = new Promise<void>(resolve => child.once("close", () => { stop(); resolve(); }));
  child.on("error", stop);
  writer.on("error", stop);
  reader.on("error", stop).on("end", stop);
  signal.addEventListener("abort", stop, { once:true });
  const browser: PreviewBrowser = {
    async send(method, params = {}, sessionId) {
      if (failure) throw failure;
      signal.throwIfAborted();
      if (pending.size >= 64) { stop(); throw new Error("artifact_preview_unavailable"); }
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        writer.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
      });
    },
  };
  reader.setEncoding("utf8").on("data", (chunk: string) => {
    if (failure) return;
    if (partial.length + chunk.length > 4 * 1024 * 1024) return stop();
    const messages = (partial + chunk).split("\0");
    partial = messages.pop()!;
    for (const raw of messages) {
      let msg: Fields | undefined;
      try { msg = asRecord(JSON.parse(raw)); } catch { return stop(); }
      if (!msg) return stop();
      if (typeof msg.id === "number") {
        const request = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) request?.reject(new Error("preview_command_failed"));
        else request?.resolve(asRecord(msg.result) ?? {});
      } else if (typeof msg.method === "string") {
        void browser.onEvent?.(msg.method, asRecord(msg.params) ?? {}, typeof msg.sessionId === "string" ? msg.sessionId : undefined).catch(stop);
      }
    }
  });
  try {
    return await run(browser);
  } finally {
    signal.removeEventListener("abort", stop);
    browser.onEvent = undefined;
    if (!failure && !signal.aborted) {
      void browser.send("Browser.close").catch(stop);
      await Promise.race([closed, delay(250, undefined, { ref:false })]);
    }
    stop();
    forceClose(child);
    writer.destroy();
    reader.destroy();
    await closed;
  }
}

export async function withPreviewBrowser<T>(
  executable: string, signal: AbortSignal, run: (browser: PreviewBrowser) => Promise<T>,
): Promise<T> {
  const profile = await mkdtemp(join(tmpdir(), "kulo-artifact-preview-"));
  try {
    signal.throwIfAborted();
    return await usePipe(launch(executable, profile), signal, run);
  } finally {
    await rm(profile, { force:true, recursive:true, maxRetries:3, retryDelay:25 });
  }
}
