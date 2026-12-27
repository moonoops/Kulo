import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DesktopPermissionKind, DesktopSystemPermissions, SystemPermissionState } from "@kulo/protocol";
import { AgentCliError } from "./agent-cli.js";
import { asRecord } from "./computer-browser-host.js";
import { nativeHelper } from "./connectors/native-applications.js";
import { tryJson } from "./platform-fs.js";

const run = promisify(execFile);
const SETTINGS = {
  accessibility: "Accessibility", screen: "ScreenCapture", automation: "Automation",
  "automation-mail": "Automation", "automation-messages": "Automation", "local-network": "LocalNetwork",
  "full-disk-access": "AllFiles", "files-folders": "FilesAndFolders",
} satisfies Record<DesktopPermissionKind, string>;
type NativeKind = Exclude<DesktopPermissionKind, "full-disk-access">;
type AppStatus = Record<"automation" | "automation-mail" | "automation-messages", SystemPermissionState>;
export interface MacPermissions {
  request(kind: NativeKind, signal: AbortSignal): Promise<SystemPermissionState>;
  automationStatus(signal: AbortSignal): Promise<AppStatus>;
}
export function macosDesktopPermissionSettingsUrl(kind: DesktopPermissionKind, release = os.release()): string {
  const major = Number.parseInt(release.split(".")[0] ?? "", 10);
  const pane = major >= 22 ? "com.apple.settings.PrivacySecurity.extension?" : "com.apple.preference.security?";
  return `x-apple.systempreferences:${pane}Privacy_${SETTINGS[kind]}`;
}

export async function openMacosSystemSettings(url: string, signal: AbortSignal): Promise<void> {
  await run("/usr/bin/open", [url], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000, signal });
}

function permissionState(value: unknown): SystemPermissionState {
  switch (value) {
    case "granted": case "not-determined": case "denied": case "restricted": case "unsupported": return value;
    default: return "unknown";
  }
}

// Trigger only the three named folder prompts on explicit request. Do not
// enumerate directories or follow links. Other volumes require separate consent.
async function requestFolders(signal: AbortSignal): Promise<"unknown"> {
  for (const name of ["Desktop", "Documents", "Downloads"]) {
    signal.throwIfAborted();
    try {
      const dir = await fs.open(path.join(os.homedir(), name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await dir.close();
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  signal.throwIfAborted();
  return "unknown";
}

export function macPermissions(root: string): MacPermissions {
  async function helper(args: string[], timeout: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const { stdout } = await run(nativeHelper(root), args, {
      env: { PATH: "/usr/bin:/bin", HOME: os.homedir() }, cwd: os.tmpdir(), timeout, signal, maxBuffer: 4096, encoding: "utf8",
    });
    const envelope = asRecord(tryJson(stdout)), result = asRecord(envelope?.result);
    if (envelope?.ok !== true || !result) {
      if (asRecord(envelope?.error)?.code === "local_network_unavailable") {
        throw new AgentCliError("LOCAL_NETWORK_UNAVAILABLE", "Connect to a local network first");
      }
      throw new AgentCliError("NATIVE_OPERATION_FAILED", "Could not request system access");
    }
    return result;
  }
  return {
    async request(kind, signal) {
      if (kind === "files-folders") return requestFolders(signal);
      const result = await helper(["--request-permission", kind], 85_000, signal);
      return permissionState(result.state);
    },
    async automationStatus(signal) {
      const result = await helper(["--automation-status"], 3_000, signal);
      return {
        automation: permissionState(result.automation),
        "automation-mail": permissionState(result["automation-mail"]),
        "automation-messages": permissionState(result["automation-messages"]),
      };
    },
  };
}

export async function readComputerPermissions(
  platform: NodeJS.Platform, data: unknown, mac: MacPermissions, signal: AbortSignal,
): Promise<DesktopSystemPermissions> {
  const raw = asRecord(data);
  function read(key: string) {
    const state = asRecord(raw?.[key])?.state;
    if (typeof state !== "string" || !state || state.length > 64) throw new AgentCliError("CLI_INVALID_OUTPUT", "Invalid permission state");
    if (state === "not_required" && key === "screen_recording" && platform !== "darwin") return "not-required";
    return permissionState(state);
  }
  const result: DesktopSystemPermissions = {
    platform, permissions: [{ kind: "accessibility", state: read("accessibility") }, { kind: "screen", state: read("screen_recording") }],
  };
  if (platform === "linux") {
    result.linuxSession = process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland" ? "wayland"
      : process.env.DISPLAY ? "x11" : "headless";
  }
  if (platform === "darwin") {
    // A closed target app or an older native helper cannot vouch for Apple Events.
    // Keep the independent agent-desktop checks available in either case.
    const apps = await mac.automationStatus(signal).catch(() => {
      signal.throwIfAborted();
      return undefined;
    });
    const systemEvents = permissionState(asRecord(raw?.automation)?.state);
    result.permissions.push(
      { kind: "automation", state: systemEvents === "unknown" && apps ? apps.automation : systemEvents },
      { kind: "automation-mail", state: apps?.["automation-mail"] ?? "unknown" },
      { kind: "automation-messages", state: apps?.["automation-messages"] ?? "unknown" },
      { kind: "full-disk-access", state: "unknown" }, { kind: "files-folders", state: "unknown" },
    );
    if (Number.parseInt(os.release(), 10) >= 24) result.permissions.push({ kind: "local-network", state: "unknown" });
  }
  return result;
}

export async function guideMacPermission(
  kind: DesktopPermissionKind, mac: MacPermissions, open: (url: string, signal: AbortSignal) => Promise<void>,
  active: () => boolean, signal: AbortSignal,
) {
  const checkActive = () => {
    if (!active()) throw new AgentCliError("OPERATION_CANCELLED", "Permission guide cancelled");
  };
  checkActive();
  if (kind !== "full-disk-access") {
    // A Settings URL alone doesn't register the responsible app with TCC.
    // agent-desktop --request also prompts for other permissions.
    const state = await mac.request(kind, signal);
    checkActive();
    if (state === "granted") return;
  }
  await open(macosDesktopPermissionSettingsUrl(kind), signal);
}
