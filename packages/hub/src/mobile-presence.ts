import {
  MOBILE_TOPIC_READ_LIMIT, MobilePresenceReportSchema,
  type ClientPresenceState, type ConnectionRoute, type DeviceConnectionMode,
  type MobileDevicePlatform, type MobilePresenceResponse, type MobileWatchLinkState,
} from "@kulo/protocol";
import { DeviceConnectionError } from "./device-helpers.js";

export const MOBILE_PRESENCE_LEASE_MS = 120_000;
const FOREGROUND_WINDOW_MS = 15_000;
const directModes = {
  lan: "direct-lan", tailscale: "direct-lan", public: "direct-public", p2p: "direct-public", relay: "direct-relay",
} as const satisfies Record<ConnectionRoute, DeviceConnectionMode>;

interface MobileIdentity {
  platform: MobileDevicePlatform;
  companionDeviceId?: string;
}

interface ClientState {
  presence: ClientPresenceState;
  activeAt: number;
  visibleTopicId?: string;
  seq?: number;
  route?: ConnectionRoute;
}

interface LinkEvidence {
  phoneId: string;
  state: "nearby" | "detached" | "unreachable";
  observedAt: number;
}

interface MobileRecord {
  connections: Set<ClientState>;
  lastSeenAt?: number;
  httpAt?: number;
  httpPresence?: ClientState;
  inferredRoute?: { route: ConnectionRoute; at: number };
  reportedRoute?: { route: ConnectionRoute; at: number };
  link?: LinkEvidence;
  phoneReport?: { phoneId: string; timestamp: number };
}

export interface MobilePresenceView {
  online: boolean;
  foreground: boolean;
  visibleTopicId?: string;
  connectionMode?: DeviceConnectionMode;
  lastSeenAt?: number;
}

type ReportResult = MobilePresenceResponse & { advancedTopicIds: string[]; readCursorDeviceIds: string[] };

function fresh(at: number | undefined, now: number): boolean {
  return at !== undefined && now < at + MOBILE_PRESENCE_LEASE_MS;
}

function validTopicId(value: unknown): value is string {
  return typeof value === "string" && /^[^\x00-\x20\x7f/\\]+$/u.test(value);
}

function clientState(state: unknown, visibleTopicId: unknown, seq: unknown, now: number): ClientState {
  if ((state !== "foreground" && state !== "background") ||
      (visibleTopicId !== undefined && !validTopicId(visibleTopicId)) ||
      (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))) {
    throw new DeviceConnectionError("Invalid client presence.", 400, "invalid_presence");
  }
  return { presence: state, visibleTopicId: state === "foreground" ? visibleTopicId : undefined, seq, activeAt: now };
}

function acceptPresence(previous: ClientState | undefined, next: ClientState): boolean {
  return next.seq === undefined || previous?.seq === undefined || next.seq > previous.seq;
}

function unauthorizedLink(): DeviceConnectionError {
  return new DeviceConnectionError("只能上报本设备及已绑定 Apple Watch 的连接状态。", 403, "mobile_companion_mismatch");
}

export class MobilePresenceRegistry {
  readonly #records = new Map<string, MobileRecord>();
  readonly #cursors = new Map<string, Map<string, number>>();

  constructor(
    private readonly identity: (id: string) => MobileIdentity | undefined,
    private readonly deviceIds: () => Iterable<string>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  #record(id: string): MobileRecord {
    let record = this.#records.get(id);
    if (!record) {
      record = { connections: new Set() };
      this.#records.set(id, record);
    }
    return record;
  }

  #requireIdentity(id: string): MobileIdentity {
    const identity = this.identity(id);
    if (!identity) throw new DeviceConnectionError("移动设备配对已失效。", 403, "mobile_pairing_required");
    return identity;
  }

  #phoneId(identity: MobileIdentity): string | undefined {
    const phoneId = identity.companionDeviceId;
    return identity.platform === "watchos" && phoneId && this.identity(phoneId)?.platform === "ios" ? phoneId : undefined;
  }

  #cursorOwner(id: string): string | undefined {
    const identity = this.identity(id);
    return identity ? this.#phoneId(identity) ?? id : undefined;
  }

  sharesCompanionGroup(left: string, right: string): boolean {
    const owner = this.#cursorOwner(left);
    return left !== right && owner !== undefined && owner === this.#cursorOwner(right);
  }

  #watchIds(phoneId: string): string[] {
    if (this.identity(phoneId)?.platform !== "ios") return [];
    return Array.from(this.deviceIds()).filter((id) => {
      const identity = this.identity(id);
      return identity?.platform === "watchos" && identity.companionDeviceId === phoneId;
    });
  }

  openConnection(id: string, initial: ClientPresenceState = "background", visibleTopicId?: string, route?: ConnectionRoute) {
    this.#requireIdentity(id);
    const now = this.now();
    // The connection query names a requested topic before the initial snapshot selects one.
    const state = clientState(initial, validTopicId(visibleTopicId) ? visibleTopicId : undefined, undefined, now);
    state.route = route;
    const record = this.#record(id);
    record.connections.add(state);
    record.lastSeenAt = now;
    return {
      activity: () => {
        if (!record.connections.has(state)) return;
        state.activeAt = record.lastSeenAt = this.now();
      },
      setPresence: (presence: unknown, topicId?: unknown, seq?: unknown): boolean => {
        const next = clientState(presence, topicId, seq, this.now());
        if (!record.connections.has(state) || !acceptPresence(state, next)) return false;
        next.seq ??= state.seq;
        Object.assign(state, next);
        record.lastSeenAt = state.activeAt;
        return true;
      },
      close: () => { record.connections.delete(state); },
    };
  }

  #touchHttp(record: MobileRecord, at: number, route?: ConnectionRoute): void {
    record.httpAt = record.lastSeenAt = at;
    if (route) record.inferredRoute = { route, at };
  }

  recordActivity(id: string, route?: ConnectionRoute): void {
    if (this.identity(id)) this.#touchHttp(this.#record(id), this.now(), route);
  }

  setPresence(id: string, presence: unknown, visibleTopicId?: unknown, seq?: unknown, route?: ConnectionRoute): boolean {
    this.#requireIdentity(id);
    const at = this.now();
    const next = clientState(presence, visibleTopicId, seq, at);
    const record = this.#record(id);
    this.#touchHttp(record, at, route);
    const previous = fresh(record.httpPresence?.activeAt, at) ? record.httpPresence : undefined;
    if (!acceptPresence(previous, next)) return false;
    next.seq ??= previous?.seq;
    record.httpPresence = next;
    return true;
  }

  #observeLink(watch: MobileRecord, phoneId: string, state: LinkEvidence["state"], at: number, resetDetached = false): void {
    const prior = watch.link;
    if (prior?.phoneId === phoneId) {
      if (at < prior.observedAt) return;
      // Losing WCSession reachability alone does not establish or refresh a Watch's independent path.
      if (state === "unreachable" && prior.state === "detached" && !resetDetached) return;
    }
    watch.link = { phoneId, state, observedAt: at };
    if (state === "nearby") watch.lastSeenAt = Math.max(watch.lastSeenAt ?? at, at);
  }

  #phoneReport(phoneId: string, link: MobileWatchLinkState, now: number, resetDetached: boolean): void {
    const timestamp = link.updatedAt ?? now;
    if (!fresh(timestamp, now) || timestamp > now + MOBILE_PRESENCE_LEASE_MS) return;
    const watch = this.#record(link.watchDeviceId);
    if (link.updatedAt !== undefined && watch.phoneReport?.phoneId === phoneId && timestamp <= watch.phoneReport.timestamp) return;
    watch.phoneReport = { phoneId, timestamp };
    const reachable = link.reachable && link.paired !== false && link.appInstalled !== false;
    this.#observeLink(watch, phoneId, reachable ? "nearby" : "unreachable", Math.min(timestamp, now), resetDetached);
  }

  report(id: string, input: unknown, inferredRoute?: ConnectionRoute): ReportResult {
    const identity = this.#requireIdentity(id);
    const parsed = MobilePresenceReportSchema.safeParse(input);
    if (!parsed.success) throw new DeviceConnectionError("移动设备在线状态格式无效。", 400, "invalid_presence");
    const report = parsed.data;
    const watchLink = report.watchLinkState;
    if (watchLink) {
      const watch = this.identity(watchLink.watchDeviceId);
      if (identity.platform !== "ios" || !watch || this.#phoneId(watch) !== id) throw unauthorizedLink();
    }
    if ((report.detachedDirect === true || report.companionLink) && identity.platform !== "watchos") throw unauthorizedLink();
    let relinkWatchId: string | undefined;
    if (identity.platform === "ios" && !watchLink && report.detachedDirect === false) {
      const watches = this.#watchIds(id);
      if (watches.length > 1) throw new DeviceConnectionError("请选择要更新连接状态的 Apple Watch。", 400, "mobile_companion_ambiguous");
      relinkWatchId = watches[0];
    }

    const now = this.now();
    const record = this.#record(id);
    this.#touchHttp(record, now, inferredRoute);
    if (report.transportRoute) record.reportedRoute = { route: report.transportRoute, at: now };
    if (report.presence) {
      const priorSeq = fresh(record.httpPresence?.activeAt, now) ? record.httpPresence?.seq : undefined;
      record.httpPresence = clientState(report.presence, report.visibleTopicId ?? undefined, priorSeq, now);
    } else if (report.visibleTopicId !== undefined && record.httpPresence?.presence === "foreground") {
      record.httpPresence.visibleTopicId = report.visibleTopicId ?? undefined;
    }
    const phoneId = this.#phoneId(identity);
    if (phoneId) {
      if (report.detachedDirect === true) this.#observeLink(record, phoneId, "detached", now);
      else if (report.companionLink?.phoneReachable === false) this.#observeLink(record, phoneId, "unreachable", now, report.detachedDirect === false);
      else if (report.companionLink || report.detachedDirect === false) this.#observeLink(record, phoneId, "nearby", now);
    }
    if (watchLink) this.#phoneReport(id, watchLink, now, report.detachedDirect === false);
    if (relinkWatchId) this.#observeLink(this.#record(relinkWatchId), id, "nearby", now);

    const owner = phoneId ?? id;
    const advancedTopicIds = this.#mergeCursors(owner, report.topicReadAt, now);
    const readCursorDeviceIds = advancedTopicIds.length ? [owner, ...this.#watchIds(owner)] : [];
    return { ok: true, topicReadAt: this.readCursors(id), advancedTopicIds, readCursorDeviceIds };
  }

  #mergeCursors(owner: string, update: Record<string, number> | undefined, receivedAt: number): string[] {
    if (!update) return [];
    const cursors = this.#cursors.get(owner) ?? new Map<string, number>();
    const advanced: string[] = [];
    for (const [topicId, value] of Object.entries(update)) {
      // A clock ahead of the Hub cannot establish a read of future notifications. Ignoring
      // that entry also keeps a repeated heartbeat from advancing it to each new receipt time.
      if (value > receivedAt || value <= (cursors.get(topicId) ?? 0)) continue;
      cursors.set(topicId, value);
      advanced.push(topicId);
    }
    if (cursors.size > MOBILE_TOPIC_READ_LIMIT) {
      const newest = [...cursors].sort(([idA, a], [idB, b]) => b - a || idA.localeCompare(idB));
      for (const [id] of newest.slice(MOBILE_TOPIC_READ_LIMIT)) cursors.delete(id);
    }
    if (advanced.length) this.#cursors.set(owner, cursors);
    return advanced.filter((id) => cursors.has(id));
  }

  readCursors(id: string): Record<string, number> {
    const owner = this.#cursorOwner(id);
    return Object.fromEntries(owner ? this.#cursors.get(owner) ?? [] : []);
  }

  topicReadAt(id: string, topicId: string): number | undefined {
    const owner = this.#cursorOwner(id);
    return owner ? this.#cursors.get(owner)?.get(topicId) : undefined;
  }

  isWatchConfirmedDetached(watchId: string, phoneId: string, now = this.now()): boolean {
    const identity = this.identity(watchId);
    const link = this.#records.get(watchId)?.link;
    return !!identity && this.#phoneId(identity) === phoneId && link?.phoneId === phoneId &&
      link.state === "detached" && fresh(link.observedAt, now);
  }

  view(id: string, now = this.now()): MobilePresenceView | undefined {
    const identity = this.identity(id);
    const record = this.#records.get(id);
    if (!identity || !record) return;
    const linked = record.link?.state === "nearby" && record.link.phoneId === this.#phoneId(identity) && fresh(record.link.observedAt, now);
    const online = linked || record.connections.size > 0 || fresh(record.httpAt, now);
    let foreground: ClientState | undefined;
    let inferred = fresh(record.inferredRoute?.at, now) ? record.inferredRoute : undefined;
    for (const state of [record.httpPresence, ...record.connections]) {
      if (!state) continue;
      if (state.route && (!inferred || state.activeAt >= inferred.at)) inferred = { route: state.route, at: state.activeAt };
      if (state.presence === "foreground" && now - state.activeAt < FOREGROUND_WINDOW_MS &&
          (!foreground || state.activeAt >= foreground.activeAt)) foreground = state;
    }
    const route = fresh(record.reportedRoute?.at, now) ? record.reportedRoute?.route : inferred?.route;
    const connectionMode = linked ? "companion-relay" : online && route ? directModes[route] : undefined;
    return { online, foreground: !!foreground, visibleTopicId: foreground?.visibleTopicId, connectionMode, lastSeenAt: record.lastSeenAt };
  }

  isOnline(id: string): boolean { return this.view(id)?.online === true; }

  isActivelyForeground(id: string, now = this.now()): boolean { return this.view(id, now)?.foreground === true; }

  remove(id: string): void {
    this.#records.get(id)?.connections.clear();
    this.#records.delete(id);
    this.#cursors.delete(id);
    for (const record of this.#records.values()) {
      if (record.link?.phoneId === id) delete record.link;
      if (record.phoneReport?.phoneId === id) delete record.phoneReport;
    }
  }

  reset(): void {
    for (const record of this.#records.values()) record.connections.clear();
    this.#records.clear();
    this.#cursors.clear();
  }
}
