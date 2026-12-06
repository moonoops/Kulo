import { readSecureFileSync } from "./desktop-fs.js";
import { isDesktopAppCommand, type DesktopAppCommand } from "./desktop-menu.js";
import { resolveDesktopRuntimePaths } from "./runtime-config.js";

export class DesktopStartupReady {
  #pending?: { ownerId: number; origin: string; resolve(): void; reject(err: Error): void; timer: NodeJS.Timeout };
  #take() { const p = this.#pending; if (p) { clearTimeout(p.timer); this.#pending = undefined; } return p; }

  wait(ownerId: number, origin: string, timeoutMs = 30_000): Promise<void> {
    this.cancel(new Error("启动已由新的请求替代。"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.cancel(new Error("Kulo 界面启动超时。")), timeoutMs);
      this.#pending = { ownerId, origin, resolve, reject, timer };
    });
  }

  acknowledge(ownerId: number, origin: string): boolean {
    if (!this.#pending || this.#pending.ownerId !== ownerId || this.#pending.origin !== origin) return false;
    this.#take()!.resolve();
    return true;
  }

  cancel(error = new Error("Kulo 界面启动已取消。")): void { this.#take()?.reject(error); }
}

export type DesktopBootIntent =
  | { type: "notification-open"; topicId: string }
  | { type: "command"; command: DesktopAppCommand };

export interface DesktopIntentQueue {
  enqueue(intent: DesktopBootIntent): boolean;
  peek(): DesktopBootIntent | undefined;
  hasPending(): boolean;
  flush(deliver: (intent: DesktopBootIntent) => void): boolean;
  clear(): void;
}

export function createDesktopIntentQueue(): DesktopIntentQueue {
  let pending: DesktopBootIntent | undefined;
  return {
    enqueue(intent) {
      const next: DesktopBootIntent | undefined = intent.type === "notification-open"
        ? (typeof intent.topicId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(intent.topicId.trim())
            ? { type: "notification-open", topicId: intent.topicId.trim() } : undefined)
        : intent.type === "command" && isDesktopAppCommand(intent.command)
          ? { type: "command", command: intent.command } : undefined;
      if (!next) return false;
      pending = next;
      return true;
    },
    peek: () => (pending ? { ...pending } : undefined),
    hasPending: () => pending !== undefined,
    flush(deliver) {
      const next = pending;
      if (!next) return false;
      pending = undefined;
      deliver({ ...next });
      return true;
    },
    clear() { pending = undefined; },
  };
}

export interface AttachedHostRuntime { url: string; token: string }
export interface AttachExternalHostDeps {
  readToken?: (tokenPath: string) => string | undefined;
  discover?: (stateDir: string, token: string) => Promise<{ url: URL } | undefined>;
}

export async function tryAttachExternalHostRuntime(dataDir: string, deps: AttachExternalHostDeps = {}): Promise<AttachedHostRuntime | undefined> {
  const paths = resolveDesktopRuntimePaths(dataDir);
  let token: string | undefined;
  try {
    token = (deps.readToken ?? ((p) => {
      const t = readSecureFileSync(p, 64, "invalid-token", { minBytes: 64 });
      return t && /^[a-f0-9]{64}$/.test(t) ? t : undefined;
    }))(paths.tokenPath);
  } catch { return undefined; }
  if (!token) return undefined;
  try {
    const discover = deps.discover ?? (await import("@kulo/env/local-instance")).discoverKuloRuntime;
    const running = await discover(paths.stateDir, token);
    return running ? { url: running.url.origin, token } : undefined;
  } catch { return undefined; }
}
