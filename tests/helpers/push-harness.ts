import { createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { expect, vi } from "vitest";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard } from "@kulo/env";
import {
  ApnsPushConfigViewSchema, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, PushE2eeInnerPayloadSchema,
  PushRelaySendRequestSchema, notificationCollapseId,
  type MobilePushE2eeRegistration, type MobilePushRegisterRequest,
  type MobilePushRelayRegistration, type PushRelaySendRequest,
  type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import type { ApnsRelaySendInput, ApnsRelaySendResult } from "../../packages/hub/src/apns-relay-sender.js";
import { ApnsRelayStore } from "../../packages/hub/src/apns-relay-store.js";
import { createApnsRuntime, type ApnsRuntimeOptions, type PushAlertInput } from "../../packages/hub/src/apns-runtime.js";
import { resolveClusterPaths } from "../../packages/hub/src/cluster-lifecycle.js";
import {
  ClusterSyncService, ensureLocalClusterKeys, StandbyReplicator, type ClusterSyncServiceOptions,
} from "../../packages/hub/src/cluster-sync.js";
import { createStandbyVaultNamespace, LocalConnectionVault } from "../../packages/hub/src/connection-vault.js";
import { handleApnsRoutes } from "../../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../../packages/hub/src/http/authority.js";
import { MobilePresenceRegistry } from "../../packages/hub/src/mobile-presence.js";
import { PushPrivacyTracker } from "../../packages/hub/src/push-privacy.js";
import { createTestVault, MemoryKeyStore } from "./domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./hub-auth.js";
import { registerCleanup, useTempDir } from "./temp-env.js";

export const PUSH_EPOCH = 1_800_000_000_000;
export const PUSH_DAY_MS = 86_400_000;
export const PUSH_OK_SEND: ApnsRelaySendResult = { ok: true, status: 200 };
export const PUSH_BAD_TOKEN: ApnsRelaySendResult = { ok: false, status: 400, reason: "BadDeviceToken" };

export const makeApnsToken = (byte: number) => Buffer.alloc(32, byte).toString("hex");

export const makeApnsGrant = (
  tag: string,
  gen = 1,
  origin = KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  expiresAt = PUSH_EPOCH + 90 * PUSH_DAY_MS,
): MobilePushRelayRegistration => ({
  origin,
  grantGeneration: gen,
  expiresAt,
  relayToken: "kpr1.fixture." + createHash("sha384").update(`grant/${tag}/${gen}`).digest("base64url"),
});

export const makeApnsE2eeKey = (
  tag: string,
  kv = 1,
  kid = `kid-${tag}-${kv}`,
): MobilePushE2eeRegistration => ({
  kid,
  keyVersion: kv,
  pushKeyB64Url: createHash("sha256").update(`key/${tag}/${kv}`).digest("base64url"),
});

export const makeRandomE2eeKey = (kid = "first-kid", keyVersion = 1): MobilePushE2eeRegistration => ({
  alg: "A256GCM",
  kid,
  keyVersion,
  pushKeyB64Url: randomBytes(32).toString("base64url"),
});

export const storedE2eeKey = (k: MobilePushE2eeRegistration) => ({
  pushKeySecret: k.pushKeyB64Url,
  kid: k.kid,
  keyVersion: String(k.keyVersion),
});

export const makeNativePushReg = (
  apnsToken: string,
  patch: Partial<MobilePushRegisterRequest> = {},
): MobilePushRegisterRequest => ({
  apnsToken,
  bundleId: "io.kulo.app",
  environment: "sandbox",
  locale: "en",
  ...patch,
});

export function openPushPayload(req: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  if (!req.enc) throw new Error("Expected encrypted relay payload");
  const sealed = Buffer.from(req.enc.ct, "base64url");
  const dec = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(key.pushKeyB64Url, "base64url"),
    Buffer.from(req.enc.iv, "base64url"),
  );
  const aad = ["kulo.push.e2ee.v1", req.enc.kid, String(req.enc.kv), req.notificationId, req.collapseIdHash].join("\0");
  dec.setAAD(Buffer.from(aad));
  dec.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([dec.update(sealed.subarray(0, -16)), dec.final()]).toString("utf8");
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(plain));
}

export function blindPushId(
  kind: "hub" | "blocked",
  rawId: string,
  key: MobilePushE2eeRegistration,
): string {
  const derived = hkdfSync("sha256", Buffer.from(key.pushKeyB64Url, "base64url"), "kulo.push.id.v1", "collapse", 32);
  const digest = createHmac("sha256", Buffer.from(derived)).update(`${kind}\0${rawId}`).digest("hex").slice(0, 48);
  return `${kind}.h.${digest}`;
}

export async function invokeApnsRoute(opts: {
  actor: string;
  route: string;
  method?: string;
  data?: Record<string, unknown>;
  useV2?: boolean;
  remoteAddress?: string;
  tls?: boolean;
  runtime: Parameters<typeof handleApnsRoutes>[1]["runtime"];
  devices: Parameters<typeof resolveHubRequestAuthority>[0]["devices"];
  testReqs: Map<string, number>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const socket = opts.tls ? new TLSSocket(new Socket(), { isServer: true }) : new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: opts.remoteAddress ?? "127.0.0.1" });
  const url = new URL("/api/mobile/push/" + opts.route, "https://hub.example.test");
  const r = new http.IncomingMessage(socket);
  r.method = opts.method ?? "GET";
  const tok = opts.actor === "host" ? HUB_TEST_ADMIN_TOKEN : `${opts.actor}-test-client`;
  r.headers = {
    host: url.host,
    authorization: `Bearer ${tok}`,
    ...(opts.useV2 ? { "x-kulo-push-protocol": "2" } : {}),
  };
  const res = new http.ServerResponse(r);
  const authority = resolveHubRequestAuthority({
    req: r, parsedUrl: url, hubAdminToken: HUB_TEST_ADMIN_TOKEN,
    devices: opts.devices, isMobileConnector: opts.actor !== "host", requestOrigin: () => url.origin,
  });
  try {
    let reply: { status: number; body: Record<string, unknown> } | undefined;
    const handled = await handleApnsRoutes(
      {
        req: r, res, authority, parsedUrl: url, pathname: url.pathname,
        readJsonObject: async () => opts.data ?? {},
        sendJson: (_res, status, body) => {
          reply = { status, body: JSON.parse(JSON.stringify(body)) };
        },
      },
      {
        runtime: opts.runtime,
        mobileTestRequests: opts.testReqs,
        requireMobileConnector: () => {
          expect(authority.isVerifiedMobileConnector).toBe(true);
        },
      },
    );
    expect(handled).toBe(true);
    expect(res.getHeader("cache-control")).toContain("no-store");
    return reply!;
  } catch (e) {
    if (e instanceof Error && "status" in e && typeof e.status === "number" && "code" in e) {
      return { status: e.status, body: { code: e.code } as Record<string, unknown> };
    }
    throw e;
  } finally {
    socket.destroy();
  }
}

export async function createNativePushFixture(opts: {
  stateDir?: string;
  hubId?: string;
  epoch?: number;
  relayOrigin?: string;
  agentName?: string;
  locked?: boolean;
  on?: boolean;
  devs?: readonly ("phone" | "watch" | "tablet")[];
  preview?: "none" | "title" | "full";
  localVault?: ApnsRuntimeOptions["connectionManager"]["localVault"];
  relayStore?: ApnsRelayStore;
  relaySender?: ApnsRuntimeOptions["relaySender"];
  initialMobs?: string[];
  extraMobs?: string[];
  initialSecrets?: string[];
  redactMarker?: string;
  tickets?: TicketCardView[];
  topics?: TopicSummary[];
  sharesBadgeOwner?: ApnsRuntimeOptions["sharesBadgeOwner"];
  onPersist?: ApnsRuntimeOptions["onPersist"];
  subscribe?: boolean;
  trackDispatch?: boolean;
  chatMessageSource?: (id: string) => { name: string };
  makeReg?: (id: "phone" | "watch" | "tablet") => MobilePushRegisterRequest;
} = {}) {
  const mobiles = ["phone", "watch", "tablet"] as const;
  const hubId = opts.hubId ?? "integration-private-hub";
  const relayOrigin = opts.relayOrigin ?? "https://relay.example.test";
  const stateDir = opts.stateDir ?? useTempDir("kulo-push-int-");
  const clock = {
    now: opts.epoch ?? PUSH_EPOCH,
    barrier: false,
    ticketBoard: opts.tickets ?? [] as TicketCardView[],
    topicList: opts.topics ?? [] as TopicSummary[],
  };
  const ks = new MemoryKeyStore(stateDir);
  ks.locked = opts.locked === true;
  const vault = new LocalConnectionVault({ stateDir, keyStore: ks });
  const known = new Set<string>(opts.initialSecrets ?? []);
  const marker = opts.redactMarker ?? "[redacted]";
  const cm = {
    localVault: opts.localVault ?? vault,
    rememberSecrets: (vs: readonly string[]) => vs.filter(Boolean).forEach((v) => known.add(v)),
    redact: (s: string) => [...known].reduce((t, v) => (v ? t.replaceAll(v, marker) : t), s),
  };
  const relayStore = opts.relayStore ?? new ApnsRelayStore({
    stateDir, relayOrigin, connectionManager: cm, now: () => clock.now,
  });
  const privacy = new PushPrivacyTracker({ stateDir, now: () => clock.now });
  const regIds = new Set<string>([...(opts.initialMobs ?? mobiles), ...(opts.extraMobs ?? [])]);
  const ids = new Map<string, { platform: "ios" | "watchos"; companionDeviceId?: string }>([
    ["watch", { platform: "watchos", companionDeviceId: "phone" }],
  ]);
  const mobId = (id: string) => (regIds.has(id) ? ids.get(id) ?? { platform: "ios" as const } : undefined);
  const presence = new MobilePresenceRegistry(mobId, () => [...regIds], () => clock.now);
  const devices = {
    enabled: true, localNodeId: "host",
    isLocalPrincipal: (id: string) => id === "host",
    isSshPrincipal: () => false,
    isMobilePrincipal: (id: string) => !!mobId(id),
    isActivePairedPrincipal: (id: string) => !!mobId(id),
    authenticateClient: (b: string | undefined) => [...regIds].find((id) => b === `${id}-test-client`),
    mobileIdentity: mobId, mobilePresence: presence,
    listMobileDeviceIds: () => [...regIds],
    ...(opts.chatMessageSource ? { chatMessageSource: opts.chatMessageSource } : {}),
  };
  const relay = {
    rotate: vi.fn(), close: vi.fn(),
    send: vi.fn(async (_i: ApnsRelaySendInput): Promise<ApnsRelaySendResult> => PUSH_OK_SEND),
  };
  let events!: Parameters<NonNullable<ApnsRuntimeOptions["subscribe"]>>[0];
  const runtime = createApnsRuntime({
    stateDir, hubId, devices, connectionManager: cm, relayStore, privacy,
    relaySender: opts.relaySender ?? relay, now: () => clock.now,
    getCurrentTicketBoard: () => ({ tickets: clock.ticketBoard }),
    listTopics: async () => clock.topicList,
    isHandoverBarrierActive: () => clock.barrier,
    sharesBadgeOwner: opts.sharesBadgeOwner,
    onPersist: opts.onPersist,
    getSettings: () => ({ blocks: { presentation: { value: { agentName: opts.agentName ?? "Kulo" } } } }),
    ...(opts.subscribe ? {
      subscribe: (fn) => {
        events = fn;
        return vi.fn();
      },
    } : {}),
  });
  registerCleanup(() => runtime.close());
  await runtime.ready;
  const pending = new Set<Promise<unknown>>();
  if (opts.trackDispatch) {
    const orig = runtime.dispatchAlert.bind(runtime);
    vi.spyOn(runtime, "dispatchAlert").mockImplementation((...args) => {
      const p = orig(...args);
      pending.add(p);
      void p.finally(() => pending.delete(p));
      return p;
    });
  }
  const flush = async () => {
    while (pending.size > 0) await Promise.all([...pending]);
    await nextTurn();
  };
  const testReqs = new Map<string, number>();
  const req = (
    actor: "phone" | "watch" | "tablet" | "host", route: string, method = "GET",
    data: Record<string, unknown> = {}, useV2 = false,
  ) => invokeApnsRoute({ actor, route, method, data, useV2, runtime, devices, testReqs });
  const ok = async (
    actor: "phone" | "watch" | "tablet" | "host", route: string, method = "GET",
    data: Record<string, unknown> = {}, useV2 = false,
  ) => {
    const r = await req(actor, route, method, data, useV2);
    expect(r.status, String(r.body.code ?? route)).toBe(200);
    return r.body;
  };
  const cfg = async (c?: Record<string, unknown>) =>
    ApnsPushConfigViewSchema.parse(await ok("host", "config", c ? "PUT" : "GET", c));
  const reg = (id: "phone" | "watch" | "tablet", d?: MobilePushRegisterRequest) =>
    ok(id, "register", "POST", (d ?? opts.makeReg?.(id) ?? makeNativePushReg(makeApnsToken(mobiles.indexOf(id) + 1))) as Record<string, unknown>);
  const st = (id: "phone" | "watch" | "tablet" = "phone", useV2 = true) => ok(id, "status", "GET", {}, useV2);
  let seq = 0;
  const dispatch = (ov: Partial<PushAlertInput> = {}) => {
    const eventId = `private-notice-${++seq}`;
    return runtime.dispatchAlert({
      eventId, category: "reply_completed", createdAt: clock.now,
      collapseId: notificationCollapseId("hub", eventId),
      destination: { kind: "topic", hubId, topicId: "private-topic" },
      ...ov,
    });
  };
  const wires = () => relay.send.mock.calls.map(([i]) => PushRelaySendRequestSchema.parse(i.request));
  if (opts.on !== undefined || opts.preview !== undefined) {
    await cfg({
      ...(opts.on !== undefined ? { pushRelayEnabled: opts.on } : {}),
      ...(opts.preview !== undefined ? { contentPreview: opts.preview } : {}),
    });
  }
  for (const d of opts.devs ?? []) await reg(d);
  return {
    stateDir, clock, ks, vault, cm, relayStore, privacy, presence, devices,
    relay, runtime, req, ok, cfg, reg, st, dispatch, wires, regIds, ids, flush,
    get events() {
      return events;
    },
  };
}

export async function createClusterSyncFixture(opts: {
  overlapIdentity?: boolean;
  hubId?: string;
  syncToken?: string;
  serviceOverrides?: Partial<ClusterSyncServiceOptions>;
} = {}) {
  const root = useTempDir("kulo-cluster-sync-");
  const primary = resolveClusterPaths(path.join(root, "primary"));
  const standby = resolveClusterPaths(path.join(root, "standby"));
  const { keyStore: pKs, vault: pVault } = createTestVault({ stateDir: primary.hubStateDir, seed: primary.hubStateDir });
  const sKs = new MemoryKeyStore();
  const [pKeys, sKeys] = await Promise.all([
    ensureLocalClusterKeys({ ...primary, keyStore: pKs }),
    ensureLocalClusterKeys({ ...standby, keyStore: sKs }),
  ]);
  const cHubId = opts.hubId ?? randomUUID();
  const syncTok = opts.syncToken ?? randomUUID();
  const createService = (over: Partial<ClusterSyncServiceOptions> = {}) => {
    const s = new ClusterSyncService({
      stateDir: primary.hubStateDir, getHubId: () => cHubId, getClusterEpoch: () => 1,
      getPrimaryNodeId: () => "primary", hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => (opts.overlapIdentity ? primary.hubStateDir : path.join(primary.hubStateDir, "identity")),
      readVaultEntries: () => pVault.entries(), getSenderKeys: () => pKeys,
      resolveStandbyPublicKey: (id) => (id === "standby" ? sKeys.x25519PublicKey : undefined),
      notifySyncAvailable: () => {}, ...opts.serviceOverrides, ...over,
    });
    registerCleanup(() => s.close());
    return s;
  };
  const service = createService();
  const peer = new StandbyReplicator({
    ...standby, hubId: cHubId, nodeId: "standby", syncToken: syncTok, keyStore: sKs,
    getPrimaryUrl: () => "https://primary.invalid", getPrimaryNodeId: () => "primary", getClusterEpoch: () => 1,
    getPrimaryIdentityPublicKey: () => pKeys.ed25519PublicKey, getNodeKeys: async () => sKeys,
  });
  registerCleanup(() => peer.stop());
  const requests: string[] = [];
  const guard = new ClusterNonceGuard();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const u = new URL(String(input));
    const auth = guard.verifyAndConsume({
      headerValue: new Headers(init?.headers).get(CLUSTER_AUTH_HEADER) ?? undefined, method: init?.method ?? "GET",
      pathWithQuery: u.pathname + u.search, body: typeof init?.body === "string" ? init.body : undefined,
      resolveSecret: (id) => (id === "standby" ? syncTok : undefined),
    });
    if (!auth.ok) throw new Error("Invalid cluster request: " + auth.reason);
    requests.push(u.pathname);
    const gen = Number(u.searchParams.get("generation"));
    if (u.pathname === "/api/cluster/sync/manifest") return Response.json(await service.serveManifest(auth.nodeId, auth.nonce));
    if (u.pathname === "/api/cluster/sync/vault") return Response.json(await service.serveVault(auth.nodeId, auth.nonce, gen));
    if (u.pathname === "/api/cluster/sync/sqlite-pages") {
      return Response.json(await service.serveSqlitePages(auth.nodeId, auth.nonce, JSON.parse(String(init?.body))));
    }
    if (u.pathname === "/api/cluster/sync/file") {
      return Response.json(await service.serveFile(auth.nodeId, auth.nonce, {
        generation: gen, relPath: u.searchParams.get("path")!, offset: Number(u.searchParams.get("offset")),
        ...(u.searchParams.has("length") && { length: Number(u.searchParams.get("length")) }),
      }));
    }
    throw new Error("Unexpected route: " + u.pathname);
  });
  const repVault = () => new LocalConnectionVault({
    stateDir: peer.replicaDir, keyStore: sKs, namespaceOverride: createStandbyVaultNamespace(standby.dataDir),
  });
  return {
    root, primary, pKeys, pVault, standby, sKeys, sKs, cHubId, syncTok,
    service, createService, peer, requests, repVault,
  };
}
