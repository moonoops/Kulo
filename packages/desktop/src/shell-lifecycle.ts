import { readSecureFileSync } from "./desktop-fs.js";
import { isDesktopAppCommand, type DesktopAppCommand } from "./desktop-menu.js";
import { resolveDesktopRuntimePaths } from "./runtime-config.js";

export class DesktopStartupReady {
  #pending?: { ownerId: number; origin: string; resolve(): void; reject(err: Error): void; timer: NodeJS.Timeout };
  #take() { const p = this.#pending; if (p) { clearTimeout(p.timer); this.#pending = undefined; } return p; }
  wait(ownerId: number, origin: string, timeoutMs = 30_000): Promise<void> {
    this.cancel(new Error("启动已由新的请求替代。"));
    return new Promise((resolve, reject) => {
      this.#pending = { ownerId, origin, resolve, reject, timer: setTimeout(() => this.cancel(new Error("Kulo 界面启动超时。")), timeoutMs) };
    });
  }
  acknowledge(ownerId: number, origin: string) {
    if (!this.#pending || this.#pending.ownerId !== ownerId || this.#pending.origin !== origin) return false;
    this.#take()!.resolve(); return true;
  }
  cancel(error = new Error("Kulo 界面启动已取消。")) { this.#take()?.reject(error); }
}

export type DesktopBootIntent = { type: "notification-open"; topicId: string; eventId?: string } | { type: "command"; command: DesktopAppCommand };

export function createDesktopIntentQueue() {
  let pending: DesktopBootIntent | undefined;
  return {
    enqueue(intent: DesktopBootIntent) {
      if (intent.type === "notification-open") {
        const { topicId, eventId } = intent;
        if (typeof topicId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(topicId.trim())) return false;
        if (eventId !== undefined && (typeof eventId !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(eventId))) return false;
        pending = { type: intent.type, topicId: topicId.trim(), ...(eventId ? { eventId } : {}) };
      } else if (intent.type === "command" && isDesktopAppCommand(intent.command)) pending = { type: intent.type, command: intent.command };
      else return false;
      return true;
    },
    peek: (): DesktopBootIntent | undefined => (pending ? { ...pending } : undefined),
    hasPending: () => pending !== undefined,
    flush(deliver: (intent: DesktopBootIntent) => void) {
      const next = pending; if (!next) return false;
      pending = undefined; deliver({ ...next }); return true;
    },
    clear() { pending = undefined; },
  };
}

export async function tryAttachExternalHostRuntime(dataDir: string, deps: {
  readToken?: (tokenPath: string) => string | undefined;
  discover?: (stateDir: string, token: string) => Promise<{ url: URL; status?: { pid?: number } } | undefined>;
} = {}): Promise<{ url: string; token: string; pid?: number } | undefined> {
  const paths = resolveDesktopRuntimePaths(dataDir);
  let token: string | undefined;
  try {
    token = (deps.readToken ?? ((p) => { const t = readSecureFileSync(p, 64, "invalid-token", { minBytes: 64 }); return t && /^[a-f0-9]{64}$/.test(t) ? t : undefined; }))(paths.tokenPath);
  } catch { return undefined; }
  if (!token) return undefined;
  try {
    const discover = deps.discover ?? (await import("@kulo/env/local-instance")).discoverKuloRuntime;
    const running = await discover(paths.stateDir, token);
    if (!running) return undefined;
    const pid = typeof running.status?.pid === "number" && Number.isSafeInteger(running.status.pid) && running.status.pid > 0
      ? running.status.pid
      : undefined;
    return { url: running.url.origin, token, ...(pid !== undefined ? { pid } : {}) };
  } catch { return undefined; }
}
