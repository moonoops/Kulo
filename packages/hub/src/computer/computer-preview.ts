import type * as P from "@kulo/protocol";
import { compact } from "../core/validation.js";
import type { ComputerSurfaceRecord, ComputerSurfaceRegistry } from "./computer-surfaces.js";

export interface ComputerPreviewEnvPort {
  getEnvDescriptor(envId: string): P.EnvNodeDescriptor | undefined;
  subscribeComputerPreview(
    envId: string,
    target: P.ComputerPreviewTarget,
    listener: (update: P.ComputerPreviewUpdate) => void,
    options?: { quality?: P.ComputerPreviewQuality },
  ): () => void;
  setComputerPreviewQuality?(
    envId: string,
    target: P.ComputerPreviewTarget,
    quality: P.ComputerPreviewQuality,
  ): void;
  sendComputerPreviewInput(
    envId: string,
    target: P.ComputerPreviewTarget,
    event: P.ComputerPreviewInputEvent,
  ): boolean | Promise<boolean>;
}

export interface ComputerPreviewControllerDeps {
  registry: ComputerSurfaceRegistry;
  env: ComputerPreviewEnvPort;
  isEnabled(tool: P.ComputerUseTool): boolean;
  isClosed(): boolean;
  isTopicActive(topicId: string): Promise<boolean>;
}

export interface PreviewListOptions {
  isMobile?: boolean;
}

export interface PreviewSubscribeOptions {
  quality?: P.ComputerPreviewQuality;
  isMobile?: boolean;
}

export interface PreviewInputOptions {
  isMobile?: boolean;
  principalId?: string;
}

/**
 * Live preview & interactive input controller backed directly by `ComputerSurfaceRegistry`.
 * Enforces I3 (mobile/watch principals are strictly read-only) while allowing desktop clients
 * to click, type, and paste directly on browser surfaces without any handoff lock.
 */
export class ComputerPreviewController {
  constructor(private readonly d: ComputerPreviewControllerDeps) {}

  #isSurfaceLive(s: ComputerSurfaceRecord | undefined, topicId: string): s is ComputerSurfaceRecord {
    if (!s || s.state === "closed") return false;
    if (topicId !== "*" && s.topicId !== topicId) return false;
    if (!this.d.isEnabled(s.tool)) return false;
    const env = this.d.env.getEnvDescriptor(s.envId);
    return Boolean(env?.online && env.capabilities.includes(`agent-${s.tool}`));
  }

  async listComputerPreviews(topicId: string, opts?: PreviewListOptions): Promise<P.ComputerPreviewSessionView[]> {
    if (this.d.isClosed() || !topicId || topicId.length > 256) return [];
    if (topicId !== "*" && !(await this.d.isTopicActive(topicId))) return [];
    const isMobile = Boolean(opts?.isMobile);
    const views: P.ComputerPreviewSessionView[] = [];
    for (const s of this.d.registry.list(topicId)) {
      if (!this.#isSurfaceLive(s, topicId)) continue;
      const env = this.d.env.getEnvDescriptor(s.envId)!;
      views.push(compact({
        id: s.id,
        topicId: s.topicId,
        tool: s.tool,
        name: s.name,
        envId: env.id,
        deviceName: env.name,
        state: s.state,
        // I3: desktop browsers are always interactive; mobile/watch and desktop-GUI surfaces stay read-only.
        interactive: s.tool === "browser" && !isMobile,
        mode: s.tool === "browser" ? (s.mode ?? "managed") : undefined,
        profile: s.tool === "browser" ? (s.profile ?? (s.mode === "live" ? "user" : "ephemeral")) : undefined,
        url: s.url,
        title: s.title,
        app: s.app,
        permissionRequired: s.permissionRequired,
        ownerTicketId: s.ownerTicketId,
        ticketId: s.ownerTicketId,
        userRequest: s.userRequest ? { ...s.userRequest, requestedBy: { ...s.userRequest.requestedBy } } : undefined,
        lastActor: s.lastActor ? { ...s.lastActor } : undefined,
      }));
    }
    return views.slice(0, 16);
  }

  async subscribeComputerPreview(
    id: string,
    topicId: string,
    listener: (update: P.ComputerPreviewUpdate) => void,
    opts?: PreviewSubscribeOptions,
  ): Promise<() => void> {
    if (this.d.isClosed() || (topicId !== "*" && !(await this.d.isTopicActive(topicId)))) {
      throw new Error("操作预览已失效。");
    }
    const surface = this.d.registry.get(id);
    if (!this.#isSurfaceLive(surface, topicId)) throw new Error("操作预览已失效。");

    let closed = false;
    let checking = false;
    let latest: P.ComputerPreviewUpdate | undefined;
    let unsub = () => {};

    this.d.registry.markViewerChange(id, 1, { isMobile: opts?.isMobile });

    const dispose = () => {
      if (closed) return;
      closed = true;
      latest = undefined;
      unsub();
      this.d.registry.markViewerChange(id, -1, { isMobile: opts?.isMobile });
    };

    const flush = async () => {
      checking = true;
      try {
        while (!closed && latest) {
          const cur = this.d.registry.get(id);
          if (!this.#isSurfaceLive(cur, topicId) || (topicId !== "*" && !(await this.d.isTopicActive(topicId)))) {
            if (!closed) listener({ state: "closed" });
            return dispose();
          }
          if (closed) break;
          const update = latest;
          latest = undefined;
          if (update.url !== undefined || update.title !== undefined || update.permissionRequired !== undefined) {
            this.d.registry.touch(
              id,
              compact({
                url: update.url,
                title: update.title,
                permissionRequired: update.permissionRequired,
              }),
              { silentActivity: true },
            );
          }
          listener(update);
        }
      } catch {
        if (!closed) listener({ state: "unavailable", message: "操作预览暂不可用。" });
        dispose();
      } finally {
        checking = false;
      }
    };

    unsub = this.d.env.subscribeComputerPreview(
      surface.envId,
      { tool: surface.tool, sessionId: surface.sessionId },
      (update) => {
        if (closed) return;
        latest = update;
        if (!checking) void flush();
      },
      opts?.quality ? { quality: opts.quality } : undefined,
    );
    if (closed) unsub();
    return dispose;
  }

  setComputerPreviewQuality(id: string, topicId: string, quality: P.ComputerPreviewQuality): boolean {
    if (this.d.isClosed()) return false;
    const surface = this.d.registry.get(id);
    if (!this.#isSurfaceLive(surface, topicId)) return false;
    this.d.env.setComputerPreviewQuality?.(surface.envId, { tool: surface.tool, sessionId: surface.sessionId }, quality);
    return true;
  }

  async sendComputerPreviewInput(
    id: string,
    topicId: string,
    event: P.ComputerPreviewInputEvent,
    opts?: PreviewInputOptions,
  ): Promise<boolean> {
    // I3 server-side invariant: mobile/watch clients are strictly view-only.
    if (opts?.isMobile || this.d.isClosed() || !this.d.isEnabled("browser")) return false;
    if (topicId !== "*" && !(await this.d.isTopicActive(topicId))) return false;
    const surface = this.d.registry.get(id);
    if (!this.#isSurfaceLive(surface, topicId) || surface.tool !== "browser") return false;
    const ok = await this.d.env.sendComputerPreviewInput(
      surface.envId,
      { tool: "browser", sessionId: surface.sessionId },
      event,
    );
    if (ok) this.d.registry.markUserActivity(id, opts?.principalId);
    return ok;
  }
}
