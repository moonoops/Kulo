import type { DesktopSystemPermissions } from "@kulo/protocol";
import { readDesktopPermissions, readClientPermissions } from "./system-permissions";
import type { ClientPermissions } from "./system-permissions";

export interface PermissionStatusSnapshot {
  client: ClientPermissions | null; desktop: DesktopSystemPermissions | null;
  clientError: string | null; desktopError: string | null;
  clientChecking: boolean; desktopChecking: boolean; checking: boolean;
}

export class PermissionStatusLoader {
  private state: PermissionStatusSnapshot = { client: null, desktop: null, clientError: null, desktopError: null, clientChecking: false, desktopChecking: false, checking: false };
  private readonly listeners = new Set<() => void>();
  private gens = { desktop: 0, client: 0 };
  private ctrl?: AbortController;
  private target?: { envId: string; available: boolean; error: string | null; showClient: boolean };
  private disposed = false;
  constructor(private readonly readClient = readClientPermissions, private readonly readDesk = readDesktopPermissions) {}
  getSnapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private publish(change: Partial<PermissionStatusSnapshot>) {
    this.state = { ...this.state, ...change };
    this.state.checking = this.state.clientChecking || this.state.desktopChecking;
    for (const fn of this.listeners) fn();
  }
  private async runSlot<K extends "desktop" | "client">(slot: K, load: () => Promise<PermissionStatusSnapshot[K]>) {
    const gen = ++this.gens[slot];
    const active = () => !this.disposed && gen === this.gens[slot];
    this.publish({ [`${slot}Checking`]: true, [`${slot}Error`]: null } as Partial<PermissionStatusSnapshot>);
    try {
      const value = await load();
      if (active()) this.publish({ [slot]: value } as Partial<PermissionStatusSnapshot>);
    } catch (e) {
      if (active()) this.publish({ [slot]: null, [`${slot}Error`]: e instanceof Error ? e.message : String(e) } as Partial<PermissionStatusSnapshot>);
    } finally { if (active()) this.publish({ [`${slot}Checking`]: false } as Partial<PermissionStatusSnapshot>); }
  }
  configure(envId: string, available: boolean, error: string | null, showClient = true) {
    if (!this.disposed && envId === this.target?.envId && available === this.target?.available && error === this.target?.error && showClient === this.target.showClient) return;
    this.disposed = false;
    this.target = { envId, available, error, showClient };
    this.gens.client++;
    this.publish({ desktop: null, desktopError: error, client: null, clientError: null, clientChecking: false });
    void this.refresh();
  }
  async refresh(): Promise<PermissionStatusSnapshot> {
    if (!this.disposed) await Promise.all([this.refreshClient(), this.refreshDesktop()]);
    return this.state;
  }
  async refreshDesktop() {
    if (this.disposed) return;
    this.ctrl?.abort();
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    if (!this.target?.available) {
      this.gens.desktop++;
      return this.publish({ desktopChecking: false, desktopError: this.target?.error ?? null });
    }
    await this.runSlot("desktop", () => this.readDesk(this.target!.envId, ctrl.signal));
  }
  acceptGuide(envId: string, snapshot: DesktopSystemPermissions) {
    if (this.disposed || !this.target?.available || this.target.envId !== envId) return;
    this.ctrl?.abort();
    this.gens.desktop++;
    this.publish({ desktop: snapshot, desktopError: null, desktopChecking: false });
  }
  async refreshClient() { if (!this.disposed && this.target?.showClient) await this.runSlot("client", () => this.readClient()); }
  dispose() {
    this.disposed = true;
    this.gens.desktop++;
    this.gens.client++;
    this.ctrl?.abort();
    this.listeners.clear();
  }
}
