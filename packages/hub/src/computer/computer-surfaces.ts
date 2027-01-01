import * as P from "@kulo/protocol";
import { sha256 } from "../capability-helpers.js";
import { compact } from "../core/validation.js";

export const DEFAULT_SURFACE_IDLE_TTL_MS = 20 * 60_000;
export const MAX_MANAGED_SURFACES_PER_ENV = 4;

export interface ComputerSurfaceRecord {
  id: string;
  topicId: string;
  tool: P.ComputerUseTool;
  name: string;
  envId: string;
  sessionId: string;
  mode?: P.BrowserSurfaceMode;
  profile?: P.BrowserProfileMode;
  ownerTicketId?: string;
  conversationId?: number;
  state: P.ComputerSurfaceState;
  url?: string;
  title?: string;
  app?: string;
  permissionRequired?: "accessibility" | "screen";
  lastActor?: P.ComputerSurfaceActor;
  lastAgentCallAt?: number;
  lastAgentActorId?: string;
  pendingUserActivity?: P.ComputerUserActivity;
  userRequest?: P.ComputerSurfaceUserRequest;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  viewerCount: number;
  desktopViewerCount: number;
  deferredTicketClose?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface CompactSurfaceSummary {
  id: string;
  tool: P.ComputerUseTool;
  name: string;
  deviceName: string;
  state: P.ComputerSurfaceState;
  mode?: P.BrowserSurfaceMode;
  url?: string;
  host?: string;
  app?: string;
  userRequest?: { reason: string };
  hasUserRequest?: boolean;
  userRequestReason?: string;
}

export interface ComputerSurfaceRegistryDeps {
  getEnvDescriptor(envId: string): P.EnvNodeDescriptor | undefined;
  closeEnvSession(envId: string, tool: P.ComputerUseTool, sessionId: string): Promise<void>;
  persistTopicSurfaces?(topicId: string, surfaces: P.PersistedComputerSurface[]): Promise<void>;
  onSurfacesChanged?(topicId: string, views: P.ComputerSurfaceView[], compactSummary: CompactSurfaceSummary[]): void;
  onResolveUserRequest?(surface: Readonly<ComputerSurfaceRecord>, resolved: P.ComputerSurfaceUserRequest): Promise<void>;
  idleTtlMs?: number;
  now?: () => number;
}

export interface ResolveOrCreateSurfaceInput {
  topicId: string;
  tool: P.ComputerUseTool;
  name: string;
  envId: string;
  mode?: P.BrowserSurfaceMode;
  profile?: P.BrowserProfileMode;
  ownerTicketId?: string;
  conversationId?: number;
  app?: string;
}

export type ResolveOrCreateSurfaceResult =
  | { ok: true; surface: ComputerSurfaceRecord; created: boolean; evicted?: P.ComputerEvictedSurface[] }
  | { ok: false; code: "SESSION_LIMIT"; message: string; surfaces: P.ComputerSurfaceView[] };

const SESSION_NAME_INVALID_RE = /[\x00-\x1f\x7f]/g;

export function sanitizeSurfaceName(raw: string): string {
  const clean = raw.replace(SESSION_NAME_INVALID_RE, "").trim().slice(0, 64);
  return clean || "main";
}

export function defaultSurfaceName(opts: {
  tool: P.ComputerUseTool;
  mode?: P.BrowserSurfaceMode;
  scope: "main" | "worker";
  ticketId?: string;
  explicitSession?: string;
}): string {
  const explicit = opts.explicitSession?.replace(SESSION_NAME_INVALID_RE, "").trim();
  if (explicit) return explicit.slice(0, 64);
  if (opts.tool === "desktop") return "desktop";
  if (opts.mode === "live") return "live";
  if (opts.scope === "worker" && opts.ticketId) return `task-${opts.ticketId}`.slice(0, 64);
  return "main";
}

export function surfaceIdFor(topicId: string, tool: P.ComputerUseTool, name: string): string {
  return `surf-${sha256(JSON.stringify([topicId, tool, name])).slice(0, 20)}`;
}

export function surfaceSessionIdFor(
  topicId: string, tool: P.ComputerUseTool, name: string, envId: string, mode?: P.BrowserSurfaceMode, generation = 0,
): string {
  return `kulo-${sha256(JSON.stringify([topicId, tool, name, envId, mode ?? "", generation])).slice(0, 28)}`;
}

function extractUrlHost(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** Topic-scoped unified registry for BrowserSurface and DesktopSurface instances. */
export class ComputerSurfaceRegistry {
  readonly #deps: ComputerSurfaceRegistryDeps;
  readonly #byId = new Map<string, ComputerSurfaceRecord>();
  readonly #byTopicKey = new Map<string, string>();
  readonly #idleTtlMs: number;
  #generation = 0;

  constructor(deps: ComputerSurfaceRegistryDeps) {
    this.#deps = deps;
    this.#idleTtlMs = deps.idleTtlMs ?? DEFAULT_SURFACE_IDLE_TTL_MS;
  }

  #now() { return this.#deps.now ? this.#deps.now() : Date.now(); }
  #key(topicId: string, tool: P.ComputerUseTool, name: string) { return `${topicId}\0${tool}\0${name}`; }

  #deviceName(envId: string) {
    return this.#deps.getEnvDescriptor(envId)?.name ?? envId;
  }

  #toView(s: ComputerSurfaceRecord): P.ComputerSurfaceView {
    const base: P.ComputerSurfaceBase = compact({
      id: s.id,
      topicId: s.topicId,
      name: s.name,
      envId: s.envId,
      deviceName: this.#deviceName(s.envId),
      ownerTicketId: s.ownerTicketId,
      lastActor: s.lastActor ? { ...s.lastActor } : undefined,
      userRequest: s.userRequest ? { ...s.userRequest, requestedBy: { ...s.userRequest.requestedBy } } : undefined,
      state: s.state,
    });
    if (s.tool === "browser") {
      return compact({
        ...base,
        tool: "browser" as const,
        mode: s.mode ?? "managed",
        profile: s.profile ?? (s.mode === "live" ? "user" : "ephemeral"),
        url: s.url,
        title: s.title,
      });
    }
    return compact({
      ...base,
      tool: "desktop" as const,
      app: s.app,
      permissionRequired: s.permissionRequired,
    });
  }

  #toCompact(s: ComputerSurfaceRecord): CompactSurfaceSummary {
    const safeUrl = s.tool === "browser" && s.url ? (() => {
      try {
        const u = new URL(s.url);
        return `${u.origin}${u.pathname}`.slice(0, 160);
      } catch {
        return s.url.slice(0, 160);
      }
    })() : undefined;
    const reason = s.userRequest?.reason.slice(0, 120);
    return compact({
      id: s.id,
      tool: s.tool,
      name: s.name,
      deviceName: this.#deviceName(s.envId),
      state: s.state,
      mode: s.tool === "browser" ? (s.mode ?? "managed") : undefined,
      url: safeUrl,
      host: s.tool === "browser" ? extractUrlHost(s.url) : undefined,
      app: s.tool === "desktop" ? s.app : undefined,
      userRequest: reason ? { reason } : undefined,
      hasUserRequest: s.userRequest ? true : undefined,
      userRequestReason: reason,
    });
  }

  #toPersisted(s: ComputerSurfaceRecord): P.PersistedComputerSurface {
    return compact({
      id: s.id,
      tool: s.tool,
      name: s.name,
      envId: s.envId,
      sessionId: s.sessionId,
      mode: s.mode,
      profile: s.profile,
      ownerTicketId: s.ownerTicketId,
      app: s.app,
      url: s.url,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    });
  }

  #notify(topicId: string, persist = false) {
    const active = this.list(topicId);
    if (persist && this.#deps.persistTopicSurfaces) {
      void this.#deps.persistTopicSurfaces(topicId, active.map((s) => this.#toPersisted(s))).catch(() => {});
    }
    if (this.#deps.onSurfacesChanged) {
      this.#deps.onSurfacesChanged(
        topicId,
        active.map((s) => this.#toView(s)),
        active.map((s) => this.#toCompact(s)),
      );
    }
  }

  #armIdleTimer(s: ComputerSurfaceRecord) {
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = undefined;
    }
    // Never auto-close while a user is viewing or a userRequest is active.
    if (s.state === "closed" || s.viewerCount > 0 || s.desktopViewerCount > 0 || s.userRequest) return;
    const ttl = this.#idleTtlMs;
    if (ttl <= 0) return;
    s.idleTimer = setTimeout(() => {
      s.idleTimer = undefined;
      const live = this.#byId.get(s.id);
      if (!live || live !== s || live.viewerCount > 0 || live.desktopViewerCount > 0 || live.userRequest) return;
      void this.close(live.id, { sendEnvClose: true });
    }, ttl);
    s.idleTimer.unref?.();
  }

  hydrate(byTopic: Readonly<Record<string, readonly P.PersistedComputerSurface[] | undefined>>): void {
    const now = this.#now();
    for (const [topicId, list] of Object.entries(byTopic)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || (item.tool !== "browser" && item.tool !== "desktop") || !item.name || !item.envId || !item.sessionId) continue;
        const name = sanitizeSurfaceName(item.name);
        const id = surfaceIdFor(topicId, item.tool, name);
        if (this.#byId.has(id)) continue;
        const online = Boolean(this.#deps.getEnvDescriptor(item.envId)?.online);
        const rec: ComputerSurfaceRecord = {
          id,
          topicId,
          tool: item.tool,
          name,
          envId: item.envId,
          sessionId: item.sessionId,
          ...(item.tool === "browser" ? {
            mode: item.mode ?? "managed",
            profile: item.profile ?? (item.mode === "live" ? "user" : "ephemeral"),
          } : {}),
          ...(item.ownerTicketId ? { ownerTicketId: item.ownerTicketId } : {}),
          state: online ? "ready" : "error",
          ...(item.url ? { url: item.url } : {}),
          ...(item.app ? { app: item.app } : {}),
          createdAt: item.createdAt ?? now,
          updatedAt: item.updatedAt ?? now,
          lastActivityAt: item.updatedAt ?? now,
          viewerCount: 0,
          desktopViewerCount: 0,
        };
        this.#byId.set(id, rec);
        this.#byTopicKey.set(this.#key(topicId, rec.tool, rec.name), id);
        this.#armIdleTimer(rec);
      }
    }
  }

  get(id: string): ComputerSurfaceRecord | undefined {
    return this.#byId.get(id);
  }

  getByName(topicId: string, tool: P.ComputerUseTool, name: string): ComputerSurfaceRecord | undefined {
    const id = this.#byTopicKey.get(this.#key(topicId, tool, sanitizeSurfaceName(name)));
    return id ? this.#byId.get(id) : undefined;
  }

  latestForTool(topicId: string, tool: P.ComputerUseTool): ComputerSurfaceRecord | undefined {
    return this.list(topicId)
      .filter((s) => s.tool === tool)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
  }

  list(topicId: string): ComputerSurfaceRecord[] {
    const out: ComputerSurfaceRecord[] = [];
    for (const s of this.#byId.values()) {
      if (s.state === "closed") continue;
      if (topicId === "*" || s.topicId === topicId) out.push(s);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  listViews(topicId: string): P.ComputerSurfaceView[] {
    return this.list(topicId).map((s) => this.#toView(s));
  }

  listCompactSummaries(topicId: string): CompactSurfaceSummary[] {
    return this.list(topicId).map((s) => this.#toCompact(s));
  }

  recentlyUsedEnvIds(topicId?: string): string[] {
    const rows = topicId ? this.list(topicId) : this.list("*");
    const sorted = [...rows].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return [...new Set(sorted.map((s) => s.envId))];
  }

  async resolveOrCreate(input: ResolveOrCreateSurfaceInput): Promise<ResolveOrCreateSurfaceResult> {
    const name = sanitizeSurfaceName(input.name);
    const existing = this.getByName(input.topicId, input.tool, name);
    if (existing && existing.envId === input.envId && (input.tool !== "browser" || existing.mode === (input.mode ?? "managed"))) {
      existing.deferredTicketClose = false;
      if (input.conversationId !== undefined) existing.conversationId = input.conversationId;
      this.#armIdleTimer(existing);
      return { ok: true, surface: existing, created: false };
    }
    if (existing) {
      await this.close(existing.id, { sendEnvClose: true });
    }

    const mode: P.BrowserSurfaceMode | undefined = input.tool === "browser" ? (input.mode ?? "managed") : undefined;
    const evicted: P.ComputerEvictedSurface[] = [];
    if (input.tool === "browser" && mode === "managed") {
      const managedOnEnv = [...this.#byId.values()].filter(
        (s) => s.state !== "closed" && s.tool === "browser" && s.mode === "managed" && s.envId === input.envId,
      );
      if (managedOnEnv.length >= MAX_MANAGED_SURFACES_PER_ENV) {
        const needed = managedOnEnv.length - MAX_MANAGED_SURFACES_PER_ENV + 1;
        const evictable = managedOnEnv
          .filter((s) => s.viewerCount === 0 && s.desktopViewerCount === 0 && !s.userRequest)
          .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        if (evictable.length < needed) {
          return {
            ok: false,
            code: "SESSION_LIMIT",
            message: `设备「${this.#deviceName(input.envId)}」已达到 ${MAX_MANAGED_SURFACES_PER_ENV} 个托管浏览器进程上限，且全部正在使用或被查看。请先关闭其中一个会话，或指定其他设备。`,
            surfaces: managedOnEnv.map((s) => this.#toView(s)),
          };
        }
        for (const victim of evictable.slice(0, needed)) {
          evicted.push(compact({ id: victim.id, name: victim.name, sessionId: victim.sessionId, url: victim.url }));
          await this.close(victim.id, { sendEnvClose: true });
        }
      }
    }

    const now = this.#now();
    const id = surfaceIdFor(input.topicId, input.tool, name);
    const sessionId = surfaceSessionIdFor(input.topicId, input.tool, name, input.envId, mode, ++this.#generation);
    const surface: ComputerSurfaceRecord = compact({
      id,
      topicId: input.topicId,
      tool: input.tool,
      name,
      envId: input.envId,
      sessionId,
      mode,
      profile: input.tool === "browser" ? (input.profile ?? (mode === "live" ? "user" : "ephemeral")) : undefined,
      ownerTicketId: input.ownerTicketId,
      conversationId: input.conversationId,
      app: input.app,
      state: "opening" as const,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      viewerCount: 0,
      desktopViewerCount: 0,
    });
    this.#byId.set(id, surface);
    this.#byTopicKey.set(this.#key(input.topicId, input.tool, name), id);
    this.#armIdleTimer(surface);
    this.#notify(input.topicId, true);
    return compact({ ok: true as const, surface, created: true, evicted: evicted.length ? evicted : undefined });
  }

  touch(
    id: string,
    patch: {
      state?: P.ComputerSurfaceState;
      url?: string;
      title?: string;
      app?: string;
      profile?: P.BrowserProfileMode;
      permissionRequired?: "accessibility" | "screen" | null;
      lastActor?: P.ComputerSurfaceActor;
      agentCall?: { actorId: string; at: number };
      conversationId?: number;
    } = {},
    opts: { silentActivity?: boolean; persist?: boolean } = {},
  ): ComputerSurfaceRecord | undefined {
    const s = this.#byId.get(id);
    if (!s || s.state === "closed") return undefined;
    const now = this.#now();
    let changed = false;
    let shouldPersist = Boolean(opts.persist);

    if (patch.state !== undefined && s.state !== patch.state) { s.state = patch.state; changed = true; }
    if (patch.url !== undefined && s.url !== patch.url) { s.url = patch.url; changed = true; shouldPersist = true; }
    if (patch.title !== undefined && s.title !== patch.title) { s.title = patch.title; changed = true; }
    if (patch.app !== undefined && s.app !== patch.app) { s.app = patch.app; changed = true; shouldPersist = true; }
    if (patch.profile !== undefined && s.profile !== patch.profile) { s.profile = patch.profile; changed = true; shouldPersist = true; }
    if (patch.permissionRequired !== undefined) {
      const nextPerm = patch.permissionRequired === null ? undefined : patch.permissionRequired;
      if (s.permissionRequired !== nextPerm) { s.permissionRequired = nextPerm; changed = true; }
    }
    if (patch.conversationId !== undefined) s.conversationId = patch.conversationId;
    if (patch.lastActor) { s.lastActor = patch.lastActor; changed = true; }
    if (patch.agentCall) {
      s.deferredTicketClose = false;
      s.lastAgentCallAt = patch.agentCall.at;
      s.lastAgentActorId = patch.agentCall.actorId;
    }
    s.updatedAt = now;
    if (!opts.silentActivity) {
      s.lastActivityAt = now;
      this.#armIdleTimer(s);
    }
    if (changed || shouldPersist) this.#notify(s.topicId, shouldPersist);
    return s;
  }

  markUserActivity(id: string, principalId?: string): ComputerSurfaceRecord | undefined {
    const s = this.#byId.get(id);
    if (!s || s.state === "closed") return undefined;
    const now = this.#now();
    s.lastActor = { kind: "user", id: principalId?.trim() || "user", at: now };
    s.pendingUserActivity = s.pendingUserActivity
      ? { since: s.pendingUserActivity.since, inputs: s.pendingUserActivity.inputs + 1, lastAt: now }
      : { since: now, inputs: 1, lastAt: now };
    s.lastActivityAt = now;
    s.updatedAt = now;
    this.#armIdleTimer(s);
    this.#notify(s.topicId, false);
    return s;
  }

  consumeUserActivity(id: string): P.ComputerUserActivity | undefined {
    const s = this.#byId.get(id);
    if (!s?.pendingUserActivity) return undefined;
    const activity = { ...s.pendingUserActivity };
    s.pendingUserActivity = undefined;
    return activity;
  }

  markViewerChange(id: string, delta: 1 | -1, opts?: { isMobile?: boolean }): void {
    const s = this.#byId.get(id);
    if (!s || s.state === "closed") return;
    s.viewerCount = Math.max(0, s.viewerCount + delta);
    if (!opts?.isMobile) s.desktopViewerCount = Math.max(0, s.desktopViewerCount + delta);
    if (s.viewerCount === 0 && s.deferredTicketClose && !s.userRequest) {
      void this.close(s.id, { sendEnvClose: true });
      return;
    }
    this.#armIdleTimer(s);
  }

  requestUser(
    id: string,
    input: { reason: string; requestedBy: { scope: "main" | "worker"; ticketId?: string } },
  ): ComputerSurfaceRecord | undefined {
    const s = this.#byId.get(id);
    if (!s || s.state === "closed") return undefined;
    const now = this.#now();
    s.userRequest = {
      reason: input.reason.trim().slice(0, 400),
      at: now,
      requestedBy: compact({ scope: input.requestedBy.scope, ticketId: input.requestedBy.ticketId }),
    };
    s.updatedAt = now;
    s.lastActivityAt = now;
    this.#armIdleTimer(s); // clears idle timer while userRequest is active
    this.#notify(s.topicId, false);
    return s;
  }

  async resolveUserRequest(id: string, topicId: string): Promise<{ ok: boolean; surface?: ComputerSurfaceRecord }> {
    const s = this.#byId.get(id);
    if (!s || s.state === "closed" || (topicId !== "*" && s.topicId !== topicId)) {
      return { ok: false };
    }
    const resolved = s.userRequest;
    s.userRequest = undefined;
    if (resolved?.requestedBy.scope === "worker") s.deferredTicketClose = false;
    s.updatedAt = this.#now();
    s.lastActivityAt = s.updatedAt;
    this.#armIdleTimer(s);
    this.#notify(s.topicId, false);
    if (resolved && this.#deps.onResolveUserRequest) {
      await this.#deps.onResolveUserRequest(s, resolved);
    }
    if (s.deferredTicketClose && s.viewerCount === 0 && !s.userRequest) {
      void this.close(s.id, { sendEnvClose: true });
    }
    return { ok: true, surface: s };
  }

  async close(id: string, opts: { topicId?: string; sendEnvClose?: boolean } = {}): Promise<boolean> {
    const s = this.#byId.get(id);
    if (!s) return false;
    if (opts.topicId && opts.topicId !== "*" && s.topicId !== opts.topicId) return false;
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = undefined;
    }
    s.state = "closed";
    this.#byId.delete(id);
    const key = this.#key(s.topicId, s.tool, s.name);
    if (this.#byTopicKey.get(key) === id) this.#byTopicKey.delete(key);
    this.#notify(s.topicId, true);
    if (opts.sendEnvClose !== false && this.#deps.getEnvDescriptor(s.envId)?.online) {
      // Note: for `mode: "live"`, Env's `close` action detaches only and never closes the user's Chrome.
      await this.#deps.closeEnvSession(s.envId, s.tool, s.sessionId).catch(() => {});
    }
    return true;
  }

  onTicketEnded(ticketId: string, opts: { park?: boolean } = {}): Array<Promise<void>> {
    const tasks: Array<Promise<void>> = [];
    for (const s of [...this.#byId.values()]) {
      if (s.ownerTicketId !== ticketId) continue;
      if (opts.park) continue; // Keep surface alive while ticket is parked/waiting.
      if (s.userRequest || s.viewerCount > 0 || s.desktopViewerCount > 0) {
        s.deferredTicketClose = true;
        continue;
      }
      tasks.push(this.close(s.id, { sendEnvClose: true }).then(() => undefined));
    }
    return tasks;
  }

  onEnvOffline(envId: string): void {
    const touchedTopics = new Set<string>();
    const now = this.#now();
    for (const s of this.#byId.values()) {
      if (s.envId !== envId || s.state === "closed") continue;
      if (s.state !== "error") {
        s.state = "error";
        s.updatedAt = now;
        touchedTopics.add(s.topicId);
      }
    }
    for (const tid of touchedTopics) this.#notify(tid, false);
  }

  async closeTopic(topicId: string, sendEnvClose = true): Promise<void> {
    const targets = [...this.#byId.values()].filter((s) => s.topicId === topicId);
    await Promise.allSettled(targets.map((s) => this.close(s.id, { sendEnvClose })));
  }

  async closeByConversation(conversationId: number, sendEnvClose = true): Promise<void> {
    const targets = [...this.#byId.values()].filter((s) => s.conversationId === conversationId);
    await Promise.allSettled(targets.map((s) => this.close(s.id, { sendEnvClose })));
  }

  async closeAll(sendEnvClose = true): Promise<void> {
    const targets = [...this.#byId.values()];
    await Promise.allSettled(targets.map((s) => this.close(s.id, { sendEnvClose })));
  }
}
