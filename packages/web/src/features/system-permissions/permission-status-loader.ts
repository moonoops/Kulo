import type { DesktopSystemPermissions, SystemPermissionStatus } from "@kulo/protocol";
import { readDesktopPermissions, readMicrophonePermission } from "./system-permissions";

export interface PermissionStatusSnapshot {
  microphone: SystemPermissionStatus | null; desktop: DesktopSystemPermissions | null;
  microphoneError: string | null; desktopError: string | null;
  microphoneChecking: boolean; desktopChecking: boolean; checking: boolean;
}

export class PermissionStatusLoader {
  private state: PermissionStatusSnapshot = { microphone: null, desktop: null, microphoneError: null, desktopError: null, microphoneChecking: false, desktopChecking: false, checking: false };
  private readonly listeners = new Set<() => void>();
  private gens = { desktop: 0, microphone: 0 };
  private ctrl?: AbortController;
  private target?: { envId: string; available: boolean; error: string | null };
  private disposed = false;
  constructor(private readonly readMic = readMicrophonePermission, private readonly readDesk = readDesktopPermissions) {}
  getSnapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private publish(change: Partial<PermissionStatusSnapshot>) {
    this.state = { ...this.state, ...change };
    this.state.checking = this.state.microphoneChecking || this.state.desktopChecking;
    for (const fn of this.listeners) fn();
  }
  private async runSlot<K extends "desktop" | "microphone">(slot: K, load: () => Promise<PermissionStatusSnapshot[K]>) {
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
  configure(envId: string, available: boolean, error: string | null) {
    if (!this.disposed && envId === this.target?.envId && available === this.target?.available && error === this.target?.error) return;
    this.disposed = false;
    this.target = { envId, available, error };
    this.publish({ desktop: null, desktopError: error });
    void this.refresh();
  }
  async refresh(): Promise<PermissionStatusSnapshot> {
    if (!this.disposed) await Promise.all([this.refreshMicrophone(), this.refreshDesktop()]);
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
  async refreshMicrophone() { if (!this.disposed) await this.runSlot("microphone", () => this.readMic()); }
  dispose() {
    this.disposed = true;
    this.gens.desktop++;
    this.gens.microphone++;
    this.ctrl?.abort();
    this.listeners.clear();
  }
}
