import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "@typescript/typescript6";
import { describe, expect, it, vi } from "vitest";
import { createMainWindowCloseController } from "../packages/desktop/src/desktop-menu.js";
import { configureDesktopMediaPermissions } from "../packages/desktop/src/media-permissions.js";

type Settings = Parameters<typeof configureDesktopMediaPermissions>;
type Handlers = { [K in keyof Settings[0]]: NonNullable<Parameters<Settings[0][K]>[0]> };
const origin = "https://app.example", foreign = "https://outside.example";
const details = { securityOrigin: origin, requestingUrl: origin + "/home", isMainFrame: true };
const screen = { id: "screen:1:0", name: "Screen 1" };
const editor = { id: "window:2:0", name: "Editor\n\u202e" };

function setup(platform: NodeJS.Platform = "darwin") {
  const wc = { mainFrame: { origin }, isDestroyed: () => false };
  const window = { webContents: wc, isVisible: vi.fn(() => true) };
  const ask = vi.fn(async (_kind: string) => true), status = vi.fn((_kind: string) => "granted");
  const getSources = vi.fn(async () => [screen, editor]);
  const popup = vi.fn<Settings[1]["popup"]>();
  const handlers = {} as Handlers;
  const session: Settings[0] = {
    setPermissionCheckHandler: (cb) => { handlers.setPermissionCheckHandler = cb!; },
    setPermissionRequestHandler: (cb) => { handlers.setPermissionRequestHandler = cb!; },
    setDisplayMediaRequestHandler: vi.fn((cb, opts) => {
      handlers.setDisplayMediaRequestHandler = cb!;
      expect(opts).toEqual({ useSystemPicker: true });
    }),
  };
  configureDesktopMediaPermissions(session, {
    platform, trusted: (url?: string) => Boolean(url && new URL(url).origin === origin), locale: () => "en",
    owner: () => window, systemPreferences: { askForMediaAccess: ask, getMediaAccessStatus: status },
    desktopCapturer: { getSources }, popup, log: vi.fn(),
  } as unknown as Settings[1]);
  const check = (mediaType: string, patch = {}, url = origin) =>
    handlers.setPermissionCheckHandler(wc as never, "media", url, { ...details, mediaType, ...patch } as never);
  const request = (permission: "media" | "display-capture", mediaTypes: string[], patch = {}, owner = wc) =>
    new Promise<boolean>((resolve) => handlers.setPermissionRequestHandler(owner as never, permission, resolve, { ...details, mediaTypes, ...patch } as never));
  const display = (patch = {}) => new Promise((resolve) => handlers.setDisplayMediaRequestHandler({
    securityOrigin: origin, frame: wc.mainFrame, videoRequested: true, audioRequested: false, userGesture: true, ...patch,
  } as never, resolve));
  return { wc, window, status, ask, check, request, display, popup, getSources };
}

describe("Desktop voice and video capture", () => {
  it("stops sharing as soon as a close is intercepted, including before exiting full screen", () => {
    const close = createMainWindowCloseController(), events: string[] = [];
    let full = false;
    const owner = {
      isDestroyed: () => false, isFullScreen: () => full, webContents: { reload: vi.fn() },
      setFullScreen: (next: boolean) => { full = next; events.push("exit"); }, hide: () => events.push("hide"),
    };
    const stop = () => events.push("stop"), e = { preventDefault: vi.fn() };
    close.handleClose(e, owner, false, true, stop);
    expect(events).toEqual(["stop", "hide"]);
    full = true;
    close.handleClose(e, owner, false, true, stop);
    expect(events).toEqual(["stop", "hide", "stop", "exit"]);
    close.handleLeaveFullScreen(owner, false);
    close.handleClose(e, owner, false, false, stop);
    close.handleClose(e, owner, true, true, stop);
    expect(events).toEqual(["stop", "hide", "stop", "exit", "hide"]);
  });

  it("exposes a removable main-frame stop listener without exposing Electron's event", () => {
    const source = readFileSync(new URL("../packages/desktop/src/preload.cts", import.meta.url), "utf8");
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText;
    const ipc = new EventEmitter(), expose = vi.fn(), cb = vi.fn();
    const load = (isMainFrame: boolean) => runInNewContext(js, {
      exports: {}, process: { isMainFrame },
      require: () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: ipc }),
    });
    load(false);
    expect(expose).not.toHaveBeenCalled();
    load(true);
    const unsubscribe = expose.mock.calls[0]![1].onStopSharing(cb);
    ipc.emit("kulo:stop-sharing", { sender: ipc });
    expect(cb).toHaveBeenCalledExactlyOnceWith(undefined);
    unsubscribe();
    expect(ipc.listenerCount("kulo:stop-sharing")).toBe(0);
  });

  it("refuses a camera grant that arrives while the window is hidden", async () => {
    const h = setup();
    const pending = h.request("media", ["video"]);
    h.window.isVisible.mockReturnValue(false);
    expect(await pending).toBe(false);
    expect(await h.request("media", ["video"])).toBe(false);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it("asks for the requested device only and preserves microphone access after camera denial", async () => {
    const h = setup();
    h.status.mockImplementation((kind) => kind === "camera" ? "not-determined" : "granted");
    expect(h.check("audio")).toBe(true);
    expect(h.check("video")).toBe(false);
    expect(h.ask).not.toHaveBeenCalled();
    h.ask.mockResolvedValueOnce(false);
    expect(await h.request("media", ["video"])).toBe(false);
    expect(await h.request("media", ["audio"])).toBe(true);
    expect(await h.request("media", ["video"])).toBe(true);
    expect(h.ask.mock.calls).toEqual([["camera"], ["microphone"], ["camera"]]);
    h.ask.mockRejectedValueOnce(new Error("permission unavailable"));
    expect(await h.request("media", ["video"])).toBe(false);
    const pending = h.request("media", ["video"]);
    h.wc.mainFrame = { origin };
    expect(await pending).toBe(false);
  });

  it("honors Windows denials without calling macOS permission APIs", async () => {
    const h = setup("win32");
    h.status.mockImplementation((kind) => kind === "camera" ? "denied" : "granted");
    expect(await h.request("media", ["video"])).toBe(false);
    expect(await h.request("media", ["audio"])).toBe(true);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("rejects untrusted frames, other windows, unknown and mixed requests before any picker", async () => {
    const h = setup();
    expect(h.check("video", { isMainFrame: false })).toBe(false);
    expect(h.check("video", {}, foreign)).toBe(false);
    expect(h.check("unknown")).toBe(false);
    for (const permission of ["media", "display-capture"] as const) {
      for (const patch of [{ isMainFrame: false }, { requestingUrl: foreign }, { securityOrigin: foreign }]) {
        expect(await h.request(permission, ["video"], patch)).toBe(false);
      }
      expect(await h.request(permission, ["video"], {}, { ...h.wc })).toBe(false);
      for (const types of [[], ["unknown"], ["audio", "video"]]) expect(await h.request(permission, types)).toBe(false);
    }
    expect(await h.request("display-capture", ["audio"])).toBe(false);
    expect(await h.request("display-capture", ["video"])).toBe(true);
    h.window.isVisible.mockReturnValue(false);
    expect(await h.request("display-capture", ["video"])).toBe(false);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.getSources).not.toHaveBeenCalled();
  });

  it("denies fallback screen capture without a trusted user gesture, including system audio", async () => {
    const h = setup();
    for (const patch of [
      { frame: null }, { frame: { origin } }, { securityOrigin: foreign },
      { userGesture: false }, { videoRequested: false }, { audioRequested: true },
    ]) expect(await h.display(patch)).toBeNull();
    expect(h.getSources).not.toHaveBeenCalled();
  });

  it("grants only the explicitly selected fallback source and never sends display audio", async () => {
    const h = setup();
    const selected = h.display();
    await Promise.resolve();
    expect(h.getSources).toHaveBeenCalledWith({ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 } });
    const [, items, close] = h.popup.mock.calls[0]!;
    expect(items[3]?.label).toBe("2. Window · Editor");
    close();
    items[3]!.click!({} as never, undefined, {} as never);
    expect(await selected).toEqual({ video: editor });
  });

  it("cancels a single-source picker, denies repeats and revalidates the owner after selection", async () => {
    const h = setup();
    h.getSources.mockResolvedValue([screen]);
    const pending = h.display();
    expect(await h.display()).toBeNull();
    h.popup.mock.calls[0]![2]();
    expect(await pending).toBeNull();
    const moved = h.display();
    await Promise.resolve();
    h.wc.mainFrame = { origin: foreign };
    h.popup.mock.calls[1]![1][2]!.click!({} as never, undefined, {} as never);
    expect(await moved).toBeNull();
  });

  it("denies when the platform source list fails or is empty", async () => {
    const h = setup();
    h.getSources.mockRejectedValueOnce(new Error("cancelled")).mockResolvedValueOnce([]);
    expect(await h.display()).toBeNull();
    expect(await h.display()).toBeNull();
    expect(h.popup).not.toHaveBeenCalled();
  });
});
