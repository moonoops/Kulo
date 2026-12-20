import type { BrowserWindow, DesktopCapturer, DesktopCapturerSource, MenuItemConstructorOptions, Session, SystemPreferences, WebContents } from "electron";
import type { DesktopLocale } from "./desktop-preferences.js";

interface MediaOptions {
  platform: NodeJS.Platform;
  owner(): BrowserWindow | undefined;
  trusted(origin: string | undefined): boolean;
  locale(): DesktopLocale | undefined;
  systemPreferences: Pick<SystemPreferences, "getMediaAccessStatus" | "askForMediaAccess">;
  desktopCapturer: Pick<DesktopCapturer, "getSources">;
  popup(window: BrowserWindow, items: MenuItemConstructorOptions[], onClose: () => void): void;
  log(message: string): void;
}

type MediaSession = Pick<Session, "setPermissionCheckHandler" | "setPermissionRequestHandler" | "setDisplayMediaRequestHandler">;
const device = (type?: string) => type === "video" ? "camera" : type === "audio" ? "microphone" : undefined;
const allowOther = (permission: string) => permission === "fullscreen" || permission === "clipboard-sanitized-write";

function pickDisplaySource(opts: MediaOptions, window: BrowserWindow, sources: DesktopCapturerSource[]) {
  const en = opts.locale() === "en";
  return new Promise<DesktopCapturerSource | null>((resolve) => {
    const items: MenuItemConstructorOptions[] = [
      { label: en ? "Share a screen or window" : "共享屏幕或窗口", enabled: false },
      { type: "separator" },
    ];
    for (const [index, source] of sources.entries()) {
      const kind = source.id.startsWith("screen:") ? (en ? "Screen" : "屏幕") : (en ? "Window" : "窗口");
      const name = source.name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 100);
      const title = opts.platform === "darwin" ? name : name.replaceAll("&", "&&");
      items.push({ label: `${index + 1}. ${kind}${title ? ` · ${title}` : ""}`, click: () => resolve(source) });
    }
    items.push({ type: "separator" }, { label: en ? "Cancel" : "取消", click: () => resolve(null) });
    // Native menus can close before dispatching the selected item's click.
    opts.popup(window, items, () => setImmediate(() => resolve(null)));
  });
}

export function configureDesktopMediaPermissions(session: MediaSession, opts: MediaOptions) {
  const { platform, systemPreferences, trusted } = opts;
  const isMain = (wc: WebContents | null, url: string | undefined, main: boolean) =>
    Boolean(main && wc && wc === opts.owner()?.webContents && !wc.isDestroyed() && trusted(url) && trusted(wc.mainFrame?.origin));
  const canUse = (type?: string) => {
    const kind = device(type);
    if (!kind) return false;
    if (platform !== "darwin" && platform !== "win32") return true;
    const state = systemPreferences.getMediaAccessStatus(kind);
    return platform === "darwin" ? state === "granted" : state !== "denied" && state !== "restricted";
  };

  session.setPermissionCheckHandler((wc, permission, origin, details) =>
    isMain(wc, origin, details.isMainFrame) && (!details.securityOrigin || trusted(details.securityOrigin)) &&
    (permission === "media" ? canUse(details.mediaType) : allowOther(permission)));

  session.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (!isMain(wc, details.requestingUrl, details.isMainFrame)) return cb(false);
    if (permission !== "media" && permission !== "display-capture") return cb(allowOther(permission));
    if (!("mediaTypes" in details) || details.mediaTypes?.length !== 1 || !trusted(details.securityOrigin)) return cb(false);
    const type = details.mediaTypes[0];
    if (type === "video" && !opts.owner()?.isVisible()) return cb(false);
    // Electron's system picker bypasses setDisplayMediaRequestHandler, so gate it here, too.
    if (permission === "display-capture") return cb(type === "video");
    const kind = device(type);
    if (!kind) return cb(false);
    if (platform !== "darwin") return cb(canUse(type));
    const frame = wc.mainFrame;
    void systemPreferences.askForMediaAccess(kind).then(
      (granted) => cb(granted && isMain(wc, details.requestingUrl, details.isMainFrame) && frame === wc.mainFrame &&
        (type !== "video" || Boolean(opts.owner()?.isVisible()))),
      () => { opts.log("申请系统媒体权限失败。"); cb(false); },
    );
  });

  let picking = false;
  session.setDisplayMediaRequestHandler((request, cb) => {
    const window = opts.owner();
    if (!window || picking || !request.userGesture || !request.videoRequested || request.audioRequested) return cb(null);
    const current = () => window === opts.owner() && window.isVisible() && !window.webContents.isDestroyed() &&
      request.frame !== null && request.frame === window.webContents.mainFrame &&
      trusted(request.securityOrigin) && trusted(request.frame.origin);
    if (!current()) return cb(null);
    picking = true;
    const choose = async () => {
      const sources = await opts.desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 } });
      if (!current() || !sources.length) return null;
      const selected = await pickDisplaySource(opts, window, sources);
      return selected && current() ? { video: selected } : null;
    };
    void choose().then(
      (streams) => { picking = false; cb(streams); },
      () => { picking = false; opts.log("屏幕共享选择器不可用或已取消。"); cb(null); },
    );
  }, { useSystemPicker: true });
}
