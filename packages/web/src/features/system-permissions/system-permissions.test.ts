import type { DesktopSystemPermissions } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest } from "../../kulo-api";
import { isMicrophonePermissionFailure } from "./permission-recovery";
import { PermissionStatusLoader } from "./permission-status-loader";
import { authorizeMedia, authorizeNotifications, readClientPermissions } from "./system-permissions";
import { effectiveState, sessionHint } from "./permission-guide";
import { authorizeMicrophone, guideDesktopPermissions, noteMicrophoneAccess, openNativeAppPermissionSettings,
  readDesktopPermissions, readMicrophonePermission, requestSystemPermissionHelp, } from "./system-permissions";

vi.mock("../../kulo-api", () => ({ apiRequest: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  noteMicrophoneAccess(false);
});

function browser(state?: PermissionState) {
  const stop = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
  const query = vi.fn().mockResolvedValue({ state });
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia }, ...(state ? { permissions: { query } } : {}) });
  return { stop, getUserMedia, query };
}

describe("system-permissions and permission-recovery", () => {
  it("never activates media on inspection, releases a video-only stream and checks native Linux notifications separately", async () => {
    const { getUserMedia, stop } = browser("prompt");
    const notify = vi.fn().mockResolvedValue(true);
    const openSettings = vi.fn();
    const status = vi.fn(async () => ({ platform: "linux", permissions: [] }));
    vi.stubGlobal("window", { isSecureContext: true, kuloDesktop: { notify, systemPermissions: { status, openSettings } } });
    expect((await readClientPermissions()).permissions).toEqual([
      { kind: "microphone", state: "not-determined" }, { kind: "camera", state: "not-determined" },
      { kind: "notifications", state: "unknown" },
    ]);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(await authorizeMedia("camera")).toEqual({ kind: "camera", state: "granted" });
    expect(getUserMedia).toHaveBeenCalledWith({ video: true });
    expect(stop).toHaveBeenCalledOnce();
    await authorizeNotifications();
    expect(notify).toHaveBeenCalledOnce();
    expect(openSettings).not.toHaveBeenCalled();
    status.mockResolvedValue({ platform: "win32", permissions: [] });
    await authorizeNotifications();
    expect(openSettings).toHaveBeenCalledWith("notifications");
  });

  it("keeps Linux session restrictions separate from OS permissions", () => {
    const linux = { platform: "linux", permissions: [] };
    const headless = { ...linux, linuxSession: "headless" as const };
    expect(effectiveState("accessibility", "granted", headless)).toBe("unknown");
    expect(effectiveState("screen", "not-required", headless)).toBe("unsupported");
    expect(effectiveState("screen", "not-required", { ...linux, linuxSession: "wayland" })).toBe("unsupported");
    expect(effectiveState("screen", "not-required", { ...linux, linuxSession: "x11" })).toBe("not-required");
    expect(sessionHint(headless)).toContain("图形会话");
    expect(sessionHint({ platform: "win32", permissions: [] })).toContain("UAC");
  });

  it("reads/authorizes browser and desktop microphone permissions, validates remote guides, and opens settings safely", async () => {
    const dev = browser("prompt");
    expect(await readMicrophonePermission()).toEqual({ kind: "microphone", state: "not-determined" });
    expect(dev.getUserMedia).not.toHaveBeenCalled();

    const noQuery = browser();
    expect(await readMicrophonePermission()).toEqual({ kind: "microphone", state: "unknown" });
    expect(await authorizeMicrophone()).toEqual({ kind: "microphone", state: "granted" });
    expect(noQuery.stop).toHaveBeenCalledOnce();
    expect((await readMicrophonePermission()).state).toBe("granted");

    const granted = browser("granted");
    granted.getUserMedia.mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));
    await expect(authorizeMicrophone()).rejects.toThrow("Blocked");
    expect((await readMicrophonePermission()).state).toBe("unknown");

    const denied = browser("denied");
    await expect(authorizeMicrophone()).rejects.toThrow("浏览器");
    expect(denied.getUserMedia).not.toHaveBeenCalled();

    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() }, permissions: { query: vi.fn().mockRejectedValue(new Error("query failed")) } });
    await expect(readMicrophonePermission()).rejects.toThrow("query failed");

    const status = vi.fn().mockResolvedValue({ platform: "darwin", permissions: [{ kind: "microphone", state: "denied" }] });
    const reqMic = vi.fn().mockResolvedValue({ platform: "darwin", permissions: [{ kind: "microphone", state: "denied" }] });
    const openSettings = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { kuloDesktop: { systemPermissions: { status, requestMicrophone: reqMic, openSettings } }, dispatchEvent: vi.fn() });
    expect((await readMicrophonePermission()).state).toBe("denied");
    expect((await authorizeMicrophone()).state).toBe("denied");
    expect(reqMic).toHaveBeenCalledOnce();

    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ platform: "darwin", permissions: [{ kind: "accessibility", state: "denied" }, { kind: "screen", state: "unknown" }], guide: "started" })
      .mockResolvedValueOnce({ platform: "darwin", permissions: [{ kind: "accessibility", state: "granted" }] });
    const guided = await guideDesktopPermissions("remote/id", "screen");
    expect(guided.permissions.map((p) => p.state)).toEqual(["denied", "unknown"]);
    await expect(readDesktopPermissions("remote/id")).rejects.toThrow("无效");

    expect(await openNativeAppPermissionSettings("full-disk-access", { localHost: true })).toBe("opened");
    expect(await openNativeAppPermissionSettings("full-disk-access", { localHost: false })).toBe("remote");
    openSettings.mockRejectedValueOnce(new Error("old shell"));
    vi.mocked(apiRequest).mockResolvedValueOnce({ ok: true });
    expect(await openNativeAppPermissionSettings("automation", { localHost: true })).toBe("opened");

    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    requestSystemPermissionHelp({ kind: "screen", envId: "remote" });
    expect((dispatch.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ kind: "screen", envId: "remote" });

    expect(isMicrophonePermissionFailure(new DOMException("Denied", "NotAllowedError"))).toBe(true);
    expect(isMicrophonePermissionFailure(new DOMException("Blocked", "SecurityError"))).toBe(true);
    expect(isMicrophonePermissionFailure(new DOMException("None", "NotFoundError"))).toBe(false);
    expect(isMicrophonePermissionFailure(new Error("provider"))).toBe(false);
  });
});

describe("PermissionStatusLoader", () => {
  const mic = { platform: "browser", permissions: [{ kind: "microphone" as const, state: "granted" as const }] };
  const snap = (state: "granted" | "denied"): DesktopSystemPermissions => ({
    platform: "darwin", permissions: [{ kind: "accessibility", state }, { kind: "screen", state }],
  });
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  it("aborts stale device requests, isolates mic vs desktop refresh, and supports dispose/remount", async () => {
    const first = deferred<DesktopSystemPermissions>();
    const second = deferred<DesktopSystemPermissions>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const loader = new PermissionStatusLoader(vi.fn().mockResolvedValue(mic), load);
    loader.configure("first", true, null);
    loader.configure("second", true, null);
    expect((load.mock.calls[0]?.[1] as AbortSignal).aborted).toBe(true);
    second.resolve(snap("granted"));
    await settle();
    first.resolve(snap("denied"));
    await settle();
    loader.acceptGuide("first", { ...snap("denied"), guide: "started" });
    expect(loader.getSnapshot()).toMatchObject({ desktop: snap("granted"), checking: false });
    loader.acceptGuide("second", { ...snap("denied"), guide: "started" });
    expect(loader.getSnapshot().desktop).toMatchObject(snap("denied"));
    loader.dispose();

    const stale = deferred<DesktopSystemPermissions>();
    const load2 = vi.fn() .mockResolvedValueOnce(snap("granted")) .mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error("connection lost"));
    const micFn = vi.fn().mockResolvedValue(mic);
    const loader2 = new PermissionStatusLoader(micFn, load2);
    loader2.configure("remote", true, null);
    await settle();
    const oldReq = loader2.refresh();
    await loader2.refresh();
    stale.resolve(snap("granted"));
    await oldReq;
    expect(loader2.getSnapshot()).toMatchObject({ desktop: null, desktopError: "connection lost", checking: false });
    await loader2.refreshDesktop();
    expect(micFn).toHaveBeenCalledTimes(3);
    loader2.dispose();

    const pendingMic = deferred<typeof mic>();
    const mic3 = vi.fn().mockReturnValueOnce(pendingMic.promise).mockResolvedValueOnce(mic);
    const loader3 = new PermissionStatusLoader(mic3, vi.fn());
    loader3.configure("", false, "No device");
    loader3.dispose();
    pendingMic.resolve(mic);
    await settle();
    expect(loader3.getSnapshot().client).toBeNull();
    loader3.configure("", false, "No device");
    await settle();
    expect(loader3.getSnapshot()).toMatchObject({ client: mic, checking: false });
    loader3.dispose();
  });
});
