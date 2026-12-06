import { translate as t } from "../../kulo-i18n";
import { copyDeviceTextWhenReady } from "../settings/device-clipboard";

export interface IssuedInvitation { instruction: string; expiresAt: number }
type CopyState = { status: "idle" | "copying" | "copied" } | { status: "manual"; invitation: IssuedInvitation } | { status: "failed"; message: string };
interface CopyOperation { controller: AbortController; state: CopyState; timer?: ReturnType<typeof setTimeout> }
const idle: CopyState = { status: "idle" };

export class DeviceInvitationCopies {
  readonly #ops = new Map<string, CopyOperation>();
  readonly #listeners = new Set<() => void>();
  #scope?: string;
  constructor(private readonly write = copyDeviceTextWhenReady) {}

  setScope(scope: string) {
    if (this.#scope === scope) return;
    this.#scope = scope;
    for (const op of this.#ops.values()) {
      op.controller.abort();
      clearTimeout(op.timer);
    }
    this.#ops.clear();
    this.#notify();
  }
  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  };
  get = (scope: string | undefined, partId: string): CopyState => (scope && scope === this.#scope ? this.#ops.get(partId)?.state ?? idle : idle);
  async copy(scope: string, partId: string, issue: (signal: AbortSignal) => Promise<IssuedInvitation>): Promise<void> {
    if (scope !== this.#scope || this.get(scope, partId).status === "copying") return;
    clearTimeout(this.#ops.get(partId)?.timer);
    const op: CopyOperation = { controller: new AbortController(), state: { status: "copying" } };
    this.#ops.set(partId, op);
    this.#notify();
    const { signal } = op.controller;
    let keepFor = 30_000;
    try {
      const req = issue(signal);
      const write = this.write(req.then(({ instruction }) => (signal.throwIfAborted(), instruction)), signal);
      const [invitation, written] = await Promise.all([req, write.then(() => true, () => false)]);
      if (signal.aborted) return;
      op.state = written ? { status: "copied" } : { status: "manual", invitation };
      if (!written) keepFor = Math.max(0, invitation.expiresAt - Date.now());
    } catch (e) {
      if (signal.aborted) return;
      op.state = { status: "failed", message: e instanceof Error ? e.message : t("未能生成接入指令。", "Could not create a connection instruction.") };
    }
    op.timer = setTimeout(() => {
      this.#ops.delete(partId);
      this.#notify();
    }, keepFor);
    this.#notify();
  }
  #notify() { for (const fn of this.#listeners) fn(); }
}

export const deviceInvitationCopies = new DeviceInvitationCopies();
