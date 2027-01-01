import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewInputEvent, isComputerPreviewTarget, isComputerPreviewUpdate,
  type ComputerPreviewInputEvent, type ComputerPreviewQuality, type ComputerPreviewTarget, type ComputerPreviewUpdate,
} from "@kulo/protocol";
import type { AgentCliInvocation, AgentCliRunner } from "./agent-cli.js";
import { asRecord, check, defined, isSafePort, rmTree, withNoFollowFd } from "./computer-browser-host.js";

interface Entry {
  target: ComputerPreviewTarget; listeners: Map<(u: ComputerPreviewUpdate) => void, ComputerPreviewQuality>;
  update: ComputerPreviewUpdate; ctrl: AbortController; socket?: WebSocket; starting?: boolean;
  capturing?: boolean; again?: boolean; binding?: string; timer?: NodeJS.Timeout; attempt?: number;
  qualityOverride?: ComputerPreviewQuality; streamPort?: number; lastUrl?: string; lastTitle?: string;
}
interface Options {
  rootDir: string; runner: AgentCliRunner;
  browserInvocation(id: string): Omit<AgentCliInvocation, "tool" | "timeoutMs" | "signal"> | undefined;
  browserDisconnectMessage?(id: string): string | undefined;
  onStreamPort?(id: string, port: number | undefined): void;
  desktopTarget(id: string): { app: string; windowId?: string } | undefined;
  desktopEnvironment(): NodeJS.ProcessEnv;
  queueDesktop(work: () => Promise<void>): void;
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const dim = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 16384 ? Math.trunc(v) : undefined);
const keyOf = (t: ComputerPreviewTarget) => `${t.tool}:${t.sessionId}`;
const fpsForQuality = (q: ComputerPreviewQuality): number => (q === "interactive" ? 15 : 5);
const cleanText = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && !v.includes("\0") ? v.slice(0, max) : undefined;
const readPng = (file: string) => withNoFollowFd(file, fs.constants.O_RDONLY, (fd) => {
  const st = fs.fstatSync(fd);
  check(st.isFile() && st.size >= 8 && st.size <= (COMPUTER_PREVIEW_MAX_DATA * 3) / 4, "Invalid preview");
  const bytes = fs.readFileSync(fd);
  check(bytes.subarray(0, 8).equals(PNG), "Invalid PNG");
  return bytes.toString("base64");
});

export class ComputerPreviewService {
  readonly #opts: Options;
  readonly #map = new Map<string, Entry>();
  constructor(options: Options) { this.#opts = options; }

  #effectiveQuality(e: Entry): ComputerPreviewQuality {
    if (e.qualityOverride) return e.qualityOverride;
    for (const q of e.listeners.values()) if (q === "interactive") return "interactive";
    return "mini";
  }

  #pushQuality(e: Entry): void {
    const ws = e.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify({ type: "config", maxFps: fpsForQuality(this.#effectiveQuality(e)) })); } catch { /* ignore */ }
  }

  subscribe(target: ComputerPreviewTarget, listener: (u: ComputerPreviewUpdate) => void, options?: { quality?: ComputerPreviewQuality }): () => void {
    check(isComputerPreviewTarget(target), "Invalid preview target");
    const key = keyOf(target), quality: ComputerPreviewQuality = options?.quality === "interactive" ? "interactive" : "mini";
    let e = this.#map.get(key);
    if (!e) {
      check(this.#map.size < 16, "Preview subscription limit reached");
      e = { target: { ...target }, listeners: new Map(), update: { state: "connecting" }, ctrl: new AbortController() };
      this.#map.set(key, e);
    }
    const prevFps = fpsForQuality(this.#effectiveQuality(e));
    e.listeners.set(listener, quality);
    listener(e.update);
    if (target.tool === "browser" && fpsForQuality(this.#effectiveQuality(e)) !== prevFps) this.#pushQuality(e);
    this.changed(target);
    return () => {
      e!.listeners.delete(listener);
      if (!e!.listeners.size && this.#map.get(key) === e) this.#dispose(key, e!);
      else if (target.tool === "browser") this.#pushQuality(e!);
    };
  }

  setQuality(target: ComputerPreviewTarget, quality: ComputerPreviewQuality): void {
    if (!isComputerPreviewTarget(target) || target.tool !== "browser" || (quality !== "mini" && quality !== "interactive")) return;
    const e = this.#map.get(keyOf(target));
    if (!e) return;
    e.qualityOverride = quality;
    this.#pushQuality(e);
  }

  changed(t: ComputerPreviewTarget): void {
    const e = this.#map.get(keyOf(t));
    if (e) t.tool === "browser" ? void this.#browser(e) : this.#desktop(e);
  }

  clearDesktop(id: string, state: "connecting" | "unavailable", detail?: { message?: string; permissionRequired?: "accessibility" | "screen" }): void {
    const e = this.#map.get(`desktop:${id}`);
    if (!e) return;
    e.binding = undefined;
    if (state === "unavailable") this.#unavail(e, detail?.message ?? "无法确认当前目标窗口", detail?.permissionRequired);
    else this.#pub(e, { state });
  }

  close(t: ComputerPreviewTarget): void {
    const key = keyOf(t), e = this.#map.get(key);
    if (!e) return;
    this.#pub(e, { state: "closed" });
    this.#dispose(key, e);
  }
  suspend(): void { for (const e of [...this.#map.values()]) this.close(e.target); }

  sendInput(t: ComputerPreviewTarget, ev: ComputerPreviewInputEvent): boolean {
    if (t.tool !== "browser" || !isComputerPreviewTarget(t) || !isComputerPreviewInputEvent(ev)) return false;
    const ws = this.#map.get(keyOf(t))?.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      const msgs = ev.type === "input_text" ? [...ev.text].map((text) => ({ type: "input_keyboard", eventType: "char", text })) : [ev];
      for (const m of msgs) { if (ws.readyState !== WebSocket.OPEN) return false; ws.send(JSON.stringify(m)); }
      return true;
    } catch { return false; }
  }

  #dispose(key: string, e: Entry): void {
    this.#map.delete(key);
    e.ctrl.abort();
    if (e.timer) clearTimeout(e.timer);
    e.socket?.terminate();
    e.listeners.clear();
    if (e.streamPort !== undefined) { e.streamPort = undefined; this.#opts.onStreamPort?.(e.target.sessionId, undefined); }
  }
  #pub(e: Entry, u: ComputerPreviewUpdate): void {
    if (e.ctrl.signal.aborted || !isComputerPreviewUpdate(u)) return;
    e.update = u;
    for (const l of e.listeners.keys()) l(u);
  }
  #unavail(e: Entry, message: string, permissionRequired?: "accessibility" | "screen"): void {
    this.#pub(e, { state: "unavailable", message, ...defined({ permissionRequired }) });
  }

  async #browser(e: Entry): Promise<void> {
    if (e.starting || e.socket || e.timer || e.ctrl.signal.aborted) return;
    const inv = this.#opts.browserInvocation(e.target.sessionId);
    if (!inv) return;
    e.starting = true;
    const disc = () => this.#opts.browserDisconnectMessage?.(e.target.sessionId) ?? "浏览器画面已断开";
    try {
      const raw = asRecord(await this.#opts.runner({
        ...inv, tool: "agent-browser", args: [...inv.args, "stream", "status"], signal: e.ctrl.signal, timeoutMs: 5000,
      }));
      if (e.ctrl.signal.aborted) return;
      const st = asRecord(raw?.data);
      if (raw?.success !== true || st?.enabled !== true || !isSafePort(st?.port)) {
        this.#unavail(e, "画面流不可用");
        return this.#reconnect(e);
      }
      e.streamPort = st.port;
      this.#opts.onStreamPort?.(e.target.sessionId, st.port);
      const initialFps = fpsForQuality(this.#effectiveQuality(e));
      const ws = new WebSocket(`ws://127.0.0.1:${st.port}/?pacing=ack&maxFps=${initialFps}`, {
        maxPayload: COMPUTER_PREVIEW_MAX_DATA + 16_384, handshakeTimeout: 5000, perMessageDeflate: false,
      });
      e.socket = ws;
      ws.on("open", () => {
        e.attempt = 0;
        this.#pushQuality(e);
      });
      ws.on("message", (bytes, bin) => {
        if (bin || e.ctrl.signal.aborted) return;
        let msg: Record<string, unknown> | undefined;
        try { msg = asRecord(JSON.parse(bytes.toString())); } catch { this.#unavail(e, "画面格式无效"); ws.terminate(); return; }
        if (msg?.type === "frame") {
          const meta = asRecord(msg.metadata), ts = meta?.timestamp;
          const u: ComputerPreviewUpdate = {
            state: "live",
            frame: {
              mimeType: "image/jpeg", data: typeof msg.data === "string" ? msg.data : "",
              capturedAt: typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? Math.trunc(ts) : Date.now(),
              ...defined({ deviceWidth: dim(meta?.deviceWidth), deviceHeight: dim(meta?.deviceHeight) }),
            },
            ...defined({ url: e.lastUrl, title: e.lastTitle }),
          };
          if (!isComputerPreviewUpdate(u)) { this.#unavail(e, "画面格式无效"); ws.terminate(); return; }
          this.#pub(e, u);
          if (Number.isSafeInteger(msg.seq) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ack", seq: msg.seq }));
        } else if (msg?.type === "url") {
          const url = cleanText(msg.url, 4096), title = cleanText(msg.title, 512);
          if (url !== undefined) e.lastUrl = url;
          if (title !== undefined) e.lastTitle = title;
          if (url !== undefined || title !== undefined) this.#pub(e, { state: "live", ...defined({ url: e.lastUrl, title: e.lastTitle }) });
        } else if (msg?.type === "tabs" && Array.isArray(msg.tabs)) {
          const active = msg.tabs.map(asRecord).find((t) => t?.active === true);
          const url = cleanText(active?.url, 4096), title = cleanText(active?.title, 512);
          if ((url && url !== e.lastUrl) || (title && title !== e.lastTitle)) {
            if (url !== undefined) e.lastUrl = url;
            if (title !== undefined) e.lastTitle = title;
            this.#pub(e, { state: "live", ...defined({ url: e.lastUrl, title: e.lastTitle }) });
          }
        } else if (msg?.type === "status" && msg.connected === false) this.#unavail(e, disc());
        else if (msg?.type === "status" && msg.connected === true && e.update.state === "unavailable") this.#pub(e, { state: "connecting" });
      });
      ws.on("error", () => this.#unavail(e, "画面连接失败"));
      ws.on("close", () => { if (e.socket === ws) e.socket = undefined; this.#unavail(e, disc()); this.#reconnect(e); });
    } catch { this.#unavail(e, "无法读取画面"); this.#reconnect(e); }
    finally { e.starting = false; }
  }

  #reconnect(e: Entry): void {
    if (e.ctrl.signal.aborted || e.timer || !this.#opts.browserInvocation(e.target.sessionId)) return;
    const ms = Math.min(5000, 500 * 2 ** Math.min(e.attempt ?? 0, 4));
    e.attempt = (e.attempt ?? 0) + 1;
    (e.timer = setTimeout(() => { e.timer = undefined; void this.#browser(e); }, ms)).unref();
  }

  #desktop(e: Entry): void {
    if (e.ctrl.signal.aborted) return;
    const t = this.#opts.desktopTarget(e.target.sessionId);
    if (!t) return;
    const b = `${t.app}\0${t.windowId ?? ""}`;
    if (e.binding !== b) { e.binding = b; this.#pub(e, { state: "connecting" }); }
    if (e.capturing) { e.again = true; return; }
    if (!t.windowId) { this.#unavail(e, "当前应用没有可预览的目标窗口"); return; }
    e.capturing = true;
    const same = () => { const c = this.#opts.desktopTarget(e.target.sessionId); return c?.app === t.app && c.windowId === t.windowId; };
    this.#opts.queueDesktop(async () => {
      let tmp: string | undefined;
      try {
        if (e.ctrl.signal.aborted || !same()) return;
        tmp = fs.mkdtempSync(path.join(this.#opts.rootDir, "preview-"));
        const file = path.join(tmp, "window.png");
        const raw = asRecord(await this.#opts.runner({
          tool: "agent-desktop", args: ["--session", e.target.sessionId, "screenshot", "--app", t.app, "--window-id", t.windowId!, file],
          cwd: this.#opts.rootDir, env: this.#opts.desktopEnvironment(), signal: e.ctrl.signal, timeoutMs: 5000,
        }));
        if (e.ctrl.signal.aborted) return;
        if (raw?.ok !== true) {
          const denied = asRecord(raw?.error)?.code === "PERM_DENIED";
          return this.#unavail(e, denied ? "需要录屏权限才能预览窗口" : "窗口无法截图", denied ? "screen" : undefined);
        }
        const data = readPng(file);
        if (same()) this.#pub(e, { state: "live", frame: { mimeType: "image/png", data, capturedAt: Date.now() } });
      } catch { this.#unavail(e, "无法读取窗口截图"); }
      finally { if (tmp) rmTree(tmp); e.capturing = false; if (e.again) { e.again = false; this.#desktop(e); } }
    });
  }
}
