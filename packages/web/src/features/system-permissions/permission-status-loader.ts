import type { DesktopSystemPermissions, SystemPermissionStatus } from "@kulo/protocol";
import { readDesktopPermissions, readMicrophonePermission } from "./system-permissions";

export interface PermissionStatusSnapshot {
  microphone: SystemPermissionStatus | null; desktop: DesktopSystemPermissions | null;
  microphoneError: string | null; desktopError: string | null;
  microphoneChecking: boolean; desktopChecking: boolean; checking: boolean;
}

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export class PermissionStatusLoader {
  private state: PermissionStatusSnapshot = { microphone: null, desktop: null, microphoneError: null, desktopError: null, microphoneChecking: false, desktopChecking: false, checking: false };
  private readonly listeners = new Set<() => void>();
  private gens = { desktop: 0, microphone: 0 };
  private controller?: AbortController;
  private target?: { envId: string; available: boolean; error: string | null };
  private disposed = false;

  constructor(private readonly readMicrophone = readMicrophonePermission, private readonly readDesktop = readDesktopPermissions) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(change: Partial<PermissionStatusSnapshot>) {
    this.state = { ...this.state, ...change };
    this.state.checking = this.state.microphoneChecking || this.state.desktopChecking;
    for (const listener of this.listeners) listener();
  }

  private async runSlot<K extends "desktop" | "microphone">(slot: K, load: () => Promise<PermissionStatusSnapshot[K]>) {
    const gen = ++this.gens[slot];
    const active = () => !this.disposed && gen === this.gens[slot];
    this.publish({ [`${slot}Checking`]: true, [`${slot}Error`]: null } as Partial<PermissionStatusSnapshot>);
    try {
      const value = await load();
      if (active()) this.publish({ [slot]: value } as Partial<PermissionStatusSnapshot>);
    } catch (cause) {
      if (active()) this.publish({ [slot]: null, [`${slot}Error`]: errorText(cause) } as Partial<PermissionStatusSnapshot>);
    } finally {
      if (active()) this.publish({ [`${slot}Checking`]: false } as Partial<PermissionStatusSnapshot>);
    }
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
    this.controller?.abort();
    const ctrl = new AbortController();
    this.controller = ctrl;
    if (!this.target?.available) {
      this.gens.desktop++;
      return this.publish({ desktopChecking: false, desktopError: this.target?.error ?? null });
    }
    const { envId } = this.target;
    await this.runSlot("desktop", () => this.readDesktop(envId, ctrl.signal));
  }

  async refreshMicrophone() {
    if (!this.disposed) await this.runSlot("microphone", () => this.readMicrophone());
  }

  dispose() {
    this.disposed = true;
    this.gens.desktop++;
    this.gens.microphone++;
    this.controller?.abort();
    this.listeners.clear();
  }
}
