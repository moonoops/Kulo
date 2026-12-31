import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloVoiceService } from "../packages/hub/src/voice-service.js";
import { KuloVoiceCalls, type VoiceCallSummaryInput } from "../packages/hub/src/voice-calls.js";
import { mintVoiceTurnIceServers, VOICE_TURN_TTL_SECONDS } from "../packages/hub/src/voice-turn.js";
import {
  isCloudLiveConfigEligibleForEdge, VoiceEdgeCoordinator,
} from "../packages/hub/src/voice-edge-coordinator.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import type { VoiceLiveConnection } from "../packages/hub/src/voice-live-adapters.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpsServer, connectWsClient } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial, startHttpWsPair } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

function makeSinePcm16(sampleRate: number, durationMs: number): Buffer {
  const samples = Math.round((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12_000), i * 2);
  }
  return buf;
}

class MockVoiceSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly textFrames: Record<string, unknown>[] = [];
  readonly binaryFrames: Buffer[] = [];
  send(data: string | Uint8Array, opts?: { binary?: boolean }) {
    if (opts?.binary || data instanceof Uint8Array) this.binaryFrames.push(Buffer.from(data));
    else this.textFrames.push(JSON.parse(String(data)));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

describe("Stage 3: External TURN validation, HMAC-SHA1 minting, secret masking & WebRTC iceServers", () => {
  it("validates turn:/turns: URLs strictly and blocks SSRF loopback/private/link-local addresses", () => {
    const ok = P.validateVoiceTurnUrls([
      "TURN:Turn.Example.COM:3478?transport=UDP",
      "turns:[3fff:1::1]:5349?transport=tcp",
      "turn:203.0.113.10:3478",
      "turn:turn.example.com:3478?transport=udp", // duplicate
    ]);
    expect(ok).toEqual({
      ok: true,
      urls: [
        "turn:turn.example.com:3478?transport=udp",
        "turns:[3fff:1::1]:5349?transport=tcp",
        "turn:203.0.113.10:3478",
      ],
    });

    const badCases = [
      "stun:stun.l.google.com:19302",
      "https://turn.example.com:443",
      "turn://turn.example.com:3478",
      "turn:user@turn.example.com:3478",
      "turn:turn.example.com:3478/path",
      "turn:turn.example.com:3478?foo=bar",
      "turn:127.0.0.1:3478",
      "turns:[::1]:5349",
      "turn:localhost:3478",
      "turn:10.0.0.5:3478",
      "turn:192.168.1.1:3478",
      "turn:172.16.0.1:3478",
      "turn:169.254.169.254:3478",
      "turn:[fe80::1]:3478",
      "turn:[fc00::1]:3478",
      "turn:[::ffff:127.0.0.1]:3478",
      "turn:[::ffff:10.0.0.1]:3478",
      "turn:100.64.0.1:3478",
      "turn:internal.local:3478",
      "turn:service.internal:3478",
      "turn:turn.example.com:0",
      "turn:turn.example.com:70000",
    ];
    for (const bad of badCases) {
      expect(P.validateVoiceTurnUrl(bad), bad).toMatchObject({ ok: false });
    }
    expect(P.validateVoiceTurnUrls([])).toMatchObject({ ok: false });
    expect(P.validateVoiceTurnUrls([], { allowEmpty: true })).toEqual({ ok: true, urls: [] });
  });

  it("mints RFC 5389/5766 HMAC-SHA1 ephemeral TURN credentials (10-min TTL) and static credentials", () => {
    const nowMs = 1_700_000_000_000;
    const secret = "super-secret-turn-hmac-key";
    const hmacServers = mintVoiceTurnIceServers(
      { urls: ["turns:turn.example.com:5349?transport=tcp"], authMode: "hmac", sharedSecret: secret },
      { nowMs, nonce: "fixednonce12" },
    );
    expect(hmacServers).toHaveLength(1);
    const expectedExpiry = Math.floor(nowMs / 1000) + VOICE_TURN_TTL_SECONDS;
    const expectedUser = `${expectedExpiry}:fixednonce12`;
    const expectedCred = createHmac("sha1", secret).update(expectedUser).digest("base64");
    expect(hmacServers![0]).toEqual({
      urls: ["turns:turn.example.com:5349?transport=tcp"],
      username: expectedUser,
      credential: expectedCred,
    });

    const staticServers = mintVoiceTurnIceServers({
      urls: ["turn:203.0.113.5:3478?transport=udp"],
      authMode: "static",
      username: "kulo-user",
      credential: "static-pass",
    });
    expect(staticServers).toEqual([{
      urls: ["turn:203.0.113.5:3478?transport=udp"],
      username: "kulo-user",
      credential: "static-pass",
    }]);

    // Defense-in-depth SSRF block during minting
    expect(mintVoiceTurnIceServers({
      urls: ["turn:127.0.0.1:3478"],
      authMode: "hmac",
      sharedSecret: secret,
    })).toBeUndefined();
  });

  it("persists TURN securely in KuloVoiceService without leaking secrets and injects iceServers on WebRTC calls only", async () => {
    const dir = useTempDir("kulo-voice-turn-");
    const { models, providerId, modelId } = createScriptedModels({ provider: "voice-test", modelId: "test" });
    const harness = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, BG);
    await harness.root(BG, { agent: { model: { provider: providerId, modelId } } });
    registerCleanup(() => harness.close(BG));
    const credentials = new FileCredentialStore(path.join(dir, "credentials.json"));
    const now = () => 1_750_000_000_000;
    const voice = new KuloVoiceService({
      harness, credentials, now,
      asr: { status: () => ({ status: "ready" }), prepare: async () => {}, transcribe: async () => "", close: () => {} },
    });
    registerCleanup(() => voice.close());
    await voice.initialize({ prepareAsr: false });

    const snap0 = await voice.snapshot();
    expect(snap0.call.turn).toBeUndefined();

    // Configure OpenAI gpt-live-1.2 + HMAC TURN
    const hmacSecret = "my-turn-shared-secret-value-123";
    const snap1 = await voice.configure({
      expectedRevision: snap0.revision,
      call: {
        enabled: true, provider: "openai", modelId: "gpt-live-1.2", voice: "marin", apiKey: "sk-live-test",
        turn: {
          urls: ["turns:turn.example.com:5349?transport=tcp"],
          authMode: "hmac",
          sharedSecret: hmacSecret,
        },
      },
    });
    expect(snap1.call.turn).toEqual({
      urls: ["turns:turn.example.com:5349?transport=tcp"],
      authMode: "hmac",
      hasSecret: true,
      hasCredential: false,
    });
    // Secret must NEVER appear in snapshot!
    expect(JSON.stringify(snap1)).not.toContain(hmacSecret);

    // Updating URLs without re-sending secret preserves stored secret
    const snap2 = await voice.configure({
      expectedRevision: snap1.revision,
      call: {
        enabled: true, provider: "openai", modelId: "gpt-live-1.2", voice: "marin",
        turn: {
          urls: ["turns:turn.example.com:5349?transport=tcp", "turn:turn.example.com:3478?transport=udp"],
          authMode: "hmac",
        },
      },
    });
    expect(snap2.call.turn?.hasSecret).toBe(true);
    expect(snap2.call.turn?.urls).toHaveLength(2);

    // KuloVoiceCalls attaches iceServers on WebRTC calls, NOT on WS calls
    const calls = new KuloVoiceCalls({
      voice,
      context: async () => ({ history: [], instructions: "be helpful" }),
      transcript: async () => true,
      delegate: async () => undefined,
      openLive: async () => ({
        inputSampleRate: 24_000, outputSampleRate: 24_000, closed: new Promise(() => {}),
        sendAudio: () => {}, setMuted: () => {}, sendTaskResult: () => {},
        sendContext: () => {}, sendNotification: () => {}, close: () => {},
      }),
    });
    registerCleanup(() => calls.close());

    const rtcSession = await calls.create({
      topicId: "root", clientId: "c1", principalId: "dev1", commandId: "cmd-rtc", webrtc: true, video: true,
    });
    expect(rtcSession.transport).toBe("webrtc");
    expect(rtcSession.iceServers).toHaveLength(1);
    expect(rtcSession.iceServers![0]!.urls).toEqual([
      "turns:turn.example.com:5349?transport=tcp",
      "turn:turn.example.com:3478?transport=udp",
    ]);
    expect(rtcSession.iceServers![0]!.username).toMatch(/^\d+:[A-Za-z0-9_-]+$/);
    const expectedCred = createHmac("sha1", hmacSecret).update(rtcSession.iceServers![0]!.username!).digest("base64");
    expect(rtcSession.iceServers![0]!.credential).toBe(expectedCred);
    await calls.end(rtcSession.id, "dev1");

    const wsSession = await calls.create({
      topicId: "root", clientId: "c1", principalId: "dev1", commandId: "cmd-ws", webrtc: false, audioCodecs: ["opus", "pcm16"],
    });
    expect(wsSession.transport).toBeUndefined();
    expect(wsSession.iceServers).toBeUndefined();
    await calls.end(wsSession.id, "dev1");

    // Clear TURN with null
    const snap3 = await voice.configure({
      expectedRevision: snap2.revision,
      call: { enabled: true, provider: "openai", modelId: "gpt-live-1.2", voice: "marin", turn: null },
    });
    expect(snap3.call.turn).toBeUndefined();
    expect(await voice.resolveTurnIceServers()).toBeUndefined();
  });
});

describe("Stage 4: Independent allowRelay / allowVoiceEdge, shared-port SNI multiplexing & Live Voice Edge", () => {
  it("validates allowVoiceEdge on NodePublicAccessConfig while preserving omitted default", () => {
    expect(P.normalizeNodePublicAccessConfig()).toEqual({ enabled: false, port: 7790 });
    expect(P.validateNodePublicAccessConfig({ enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true })).toEqual({
      ok: true,
      config: { enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true },
    });
    expect(P.validateNodePublicAccessConfig({ enabled: true, port: 7790, allowVoiceEdge: "yes" })).toMatchObject({ ok: false });
  });

  it("enforces cloud-only routing policy (never routes minicpmo or local/LAN baseUrl to overseas Edge)", () => {
    expect(isCloudLiveConfigEligibleForEdge({ provider: "openai" })).toBe(true);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "gemini" })).toBe(true);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "vertex" })).toBe(true);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).toBe(true);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "minicpmo" })).toBe(false);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "minicpmo", baseUrl: "https://api.modelbest.cn" })).toBe(false);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "openai", baseUrl: "http://127.0.0.1:8080/v1" })).toBe(false);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "openai", baseUrl: "https://192.168.1.50:8443/v1" })).toBe(false);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "gemini", baseUrl: "https://10.0.0.5/v1" })).toBe(false);
    expect(isCloudLiveConfigEligibleForEdge({ provider: "vertex", baseUrl: "https://gateway.local/v1" })).toBe(false);
  });

  it("isolates allowRelay and allowVoiceEdge and multiplexes SNI voice-edge.kulo.internal + blind L4 relay on the SAME port", async () => {
    const hubTls = createSelfSignedTlsMaterial({ cn: "hub.example" });
    const mockHub = await createMockHttpsServer({ key: hubTls.key, cert: hubTls.cert }, () => ({ body: "blind-relay-ok" }));
    const ingress = new E.PublicIngressManager({ firewall: false });
    const readyMsgs: Array<Omit<P.EnvVoiceEdgeReadyMessage, "type">> = [];
    const reports: P.EnvRelayStatusReport[] = [];
    const voiceEdge = new E.VoiceEdgeServer({
      publicIngress: ingress,
      openUpstream: async () => ({
        closed: new Promise(() => {}),
        sendAudio: () => {}, sendVideoFrame: () => {}, setMuted: () => {},
        sendTaskResult: () => {}, sendNotification: () => {}, sendContext: () => {}, close: () => {},
      }),
      onReady: (m) => readyMsgs.push(m),
      onEvent: () => {},
      onClosed: () => {},
    });
    const relay = new E.RelayServer({
      publicIngress: ingress,
      getWsRelayTarget: () => null,
      voiceEdge,
      onStatusChange: (r) => reports.push(r),
    });
    registerCleanup(async () => { await voiceEdge.close(); await relay.close(); await ingress.stop(); });

    const baseDir = {
      enabled: true, hubId: "hub-1", listenPort: 0, leaseExpiresAt: Date.now() + 60_000,
      expectedSpkiSHA256: hubTls.spkiSHA256, wsRelayPath: "/ws/relay" as const,
      maxConnections: 32, maxPerIpConnections: 16,
      directTargets: [{ transport: "lan" as const, host: "127.0.0.1", port: mockHub.port }],
    };

    // 1. allowRelay=true, allowVoiceEdge=false -> blind L4 relay ONLY; Voice Edge rejects openSession
    await relay.applyConfig({ ...baseDir, configRevision: 1, allowRelay: true, allowVoiceEdge: false });
    const port1 = ingress.listenPort!;
    expect(reports.at(-1)?.voiceEdgeReady).toBeUndefined();
    voiceEdge.openSession({
      type: "hub.voice_edge.open", callId: "call_denied", edgeToken: "a".repeat(32),
      provider: "gemini", modelId: "gemini-live-1", voice: "Kore", apiKey: "key",
      instructions: "", history: [], audioCodec: "opus", inputSampleRate: 16000, outputSampleRate: 24000, connectTimeoutMs: 5000,
    });
    expect(readyMsgs.at(-1)).toMatchObject({ callId: "call_denied", ok: false });
    const res1 = await E.pinnedFetch(`https://127.0.0.1:${port1}/`, {}, { expectedSpkiSHA256: hubTls.spkiSHA256 });
    expect(await res1.text()).toBe("blind-relay-ok");

    // 2. allowRelay=false, allowVoiceEdge=true -> Voice Edge ONLY; non-voice-edge SNI is rejected!
    await relay.applyConfig({ ...baseDir, configRevision: 2, listenPort: port1, allowRelay: false, allowVoiceEdge: true });
    expect(reports.at(-1)).toMatchObject({ state: "listening", voiceEdgeReady: true });
    expect(P.isValidSpkiSha256(reports.at(-1)?.voiceEdgeSpkiSHA256)).toBe(true);
    await expect(
      E.pinnedFetch(`https://127.0.0.1:${port1}/`, {}, { expectedSpkiSHA256: hubTls.spkiSHA256, timeoutMs: 2_000 }),
    ).rejects.toThrow();

    // 3. allowRelay=true, allowVoiceEdge=true -> BOTH share the SAME port via TLS ClientHello SNI!
    await relay.applyConfig({ ...baseDir, configRevision: 3, listenPort: port1, allowRelay: true, allowVoiceEdge: true });
    const edgeSpki = reports.at(-1)!.voiceEdgeSpkiSHA256!;
    expect(P.isValidSpkiSha256(edgeSpki)).toBe(true);

    // Blind relay request (non-voice-edge SNI) reaches Hub mock HTTPS server
    const res3 = await E.pinnedFetch(`https://127.0.0.1:${port1}/`, {}, { expectedSpkiSHA256: hubTls.spkiSHA256, servername: "hub.example" });
    expect(await res3.text()).toBe("blind-relay-ok");

    // Voice Edge SNI (voice-edge.kulo.internal) reaches VoiceEdgeServer with its own ephemeral SPKI cert!
    const tlsSock = tls.connect({
      host: "127.0.0.1", port: port1, servername: P.VOICE_EDGE_TLS_SNI, rejectUnauthorized: false,
    });
    await new Promise<void>((resolve, reject) => {
      tlsSock.once("secureConnect", () => resolve()).once("error", reject);
    });
    const peerCert = tlsSock.getPeerX509Certificate();
    expect(peerCert?.subject).toContain(P.VOICE_EDGE_TLS_SNI);
    tlsSock.destroy();
  });

  it("advertises no mobile relay route when allowRelay=false & allowVoiceEdge=true, while exposing Voice Edge candidate", async () => {
    const remote: P.InterconnectedDevice = {
      id: "edge-us", name: "US-Edge", kind: "reverse-ws", deviceKind: "computer", status: "online", rootDir: "/tmp",
      publicRelayCapable: true, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, customHost: "edge.example.com", allowRelay: false, allowVoiceEdge: true },
    };
    const local: P.InterconnectedDevice = { id: "hub-1", name: "Hub", kind: "local", deviceKind: "computer", status: "online", rootDir: "/tmp" };
    const sentDirs: P.HubRelayConfigDirective[] = [];
    const svc = new PublicEndpointsService({
      autoEnableIpv6: false,
      getLocalPublicIps: () => [],
      devices: {
        enabled: true, hubId: "hub-1", localNodeId: "hub-1", clusterEpoch: 1, primaryNodeId: "hub-1", preferredPrimaryNodeId: "hub-1",
        recordLocalMobileSpkiSHA256: () => {}, publishMobileEndpointRevision: () => 1, isActivePairedPrincipal: () => true,
      },
      env: {
        listEnvs: () => [{
          id: "edge-us", name: "US-Edge", kind: "reverse-ws", online: true, platform: "linux", arch: "x64", rootDir: "/tmp",
          executionKind: "pi-env", capabilities: [P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY],
          connectedAt: 1, lastSeenAt: 1, publicIps: ["3fff:1::99", "203.0.113.99"],
        }],
        sendRelayConfig: (_id, dir) => { sentDirs.push(dir); return true; },
        requestPublicProbe: vi.fn(),
      },
      connector: { status: async () => { throw new Error("should not require connector for voice-edge-only node"); }, activeListenPort: undefined },
      ingress: { setLocalHubTarget: async () => {}, clearLocalHubTarget: () => {}, releaseIdleListener: async () => {} },
      getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub-1", hubName: "Hub", currentDeviceId: "hub-1", hubUrls: [], devices: [local, remote] }),
    });
    registerCleanup(() => svc.close());

    await svc.syncRelayNode("edge-us");
    expect(sentDirs).toHaveLength(1);
    expect(sentDirs[0]).toMatchObject({ enabled: true, allowRelay: false, allowVoiceEdge: true });

    const edgeSpki = "c".repeat(64);
    svc.onRelayStatus("edge-us", {
      configRevision: sentDirs[0]!.configRevision, state: "listening", listenPort: 7790,
      activeConnections: 0, voiceEdgeReady: true, voiceEdgeSpkiSHA256: edgeSpki,
    });
    expect(svc.getNodeStatus("edge-us").state).toBe("ready");

    // Mobile metadata MUST NOT contain any relay route for edge-us!
    const meta = svc.buildMobileMetadata({ spkiSHA256: "a".repeat(64), candidates: [{ route: "lan", origin: "https://192.168.1.2:7789" }] });
    expect(meta.candidates.some((c) => c.route === "relay")).toBe(false);

    // Voice Edge candidate list MUST contain edge-us!
    expect(svc.listVoiceEdgeCandidates()).toEqual([{
      nodeId: "edge-us", nodeName: "US-Edge", origins: ["https://edge.example.com:7790"], spkiSHA256: edgeSpki, listenPort: 7790,
    }]);
  });

  it("completes full end-to-end Live Voice Edge media (binary Opus + delegation + single-use token + zero disk + Hub fallback)", async () => {
    const stateDir = useTempDir("kulo-voice-edge-nodisk-");
    const envManager = new E.EnvManager({ enableLocal: false, envTokens: { "edge-us": "edge-tok" } });
    await envManager.start();
    registerCleanup(() => envManager.close());

    const ingress = new E.PublicIngressManager({ firewall: false });
    const upstreamAudio: string[] = [];
    const upstreamTaskResults: Array<{ id: string; text: string }> = [];
    let upstreamHooks!: {
      onAudio: (b64: string, sr: number) => void;
      onEvent: (ev: P.VoiceEdgeControlEvent) => void;
      close: () => void;
    };

    const { url: envWsUrl } = await startHttpWsPair(() => {}, (ws) => { envManager.handleEnvWebSocket(ws); });
    const envWs = await connectWsClient(envWsUrl);
    registerCleanup(() => envWs.close());

    const voiceEdge = new E.VoiceEdgeServer({
      publicIngress: ingress,
      openUpstream: async (input) => {
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => { resolveClosed = r; });
        upstreamHooks = { onAudio: input.onAudio, onEvent: input.onEvent, close: resolveClosed };
        queueMicrotask(() => input.onEvent({ kind: "state", state: "listening" }));
        return {
          closed,
          sendAudio: (b64) => upstreamAudio.push(b64),
          sendVideoFrame: () => {},
          setMuted: () => {},
          sendTaskResult: (id, text) => upstreamTaskResults.push({ id, text }),
          sendNotification: () => {},
          sendContext: () => {},
          close: () => resolveClosed(),
        };
      },
      onReady: (m) => envWs.send({ type: "env.voice_edge.ready", ...m }),
      onEvent: (m) => envWs.send({ type: "env.voice_edge.event", ...m }),
      onClosed: (m) => envWs.send({ type: "env.voice_edge.closed", ...m }),
    });
    registerCleanup(async () => { await voiceEdge.close(); await ingress.stop(); });

    const { spkiSHA256: edgeSpki, listenPort } = await voiceEdge.enable(0);

    // Wire Env WS messages to VoiceEdgeServer
    envWs.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as P.HubToEnvControlMessage;
      if (msg.type === "hub.voice_edge.open") voiceEdge.openSession(msg);
      else if (msg.type === "hub.voice_edge.command") voiceEdge.handleCommand(msg);
      else if (msg.type === "hub.voice_edge.close") voiceEdge.closeSession(msg);
    });
    envWs.send({
      type: "env.register", envId: "edge-us", token: "edge-tok", name: "US-Edge", rootDir: stateDir,
      platform: "linux", arch: "x64", capabilities: [P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY],
    });
    await envWs.waitForJson((m) => m.type === "hub.registered");

    const coordinator = new VoiceEdgeCoordinator({
      env: envManager,
      listCandidates: () => [{
        nodeId: "edge-us", nodeName: "US-Edge", origins: [`https://127.0.0.1:${listenPort}`], spkiSHA256: edgeSpki, listenPort,
      }],
    });
    envManager.setVoiceEdgeHandlers(coordinator.envHandlers);
    registerCleanup(() => coordinator.close());

    const persistedTranscripts: string[] = [];
    const delegatedRequests: string[] = [];
    const summaries: VoiceCallSummaryInput[] = [];
    let hubOpenLiveCalls = 0;

    const voiceCalls = new KuloVoiceCalls({
      voice: { liveConfig: async () => ({ provider: "gemini", modelId: "gemini-live-1", voice: "Kore", apiKey: "edge-secret-key" }) },
      context: async () => ({ history: [], instructions: "be helpful" }),
      transcript: async (_t, ev) => { persistedTranscripts.push(`${ev.role}:${ev.text}`); return true; },
      delegate: async (req) => { delegatedRequests.push(req.text); return { ticketId: "t-edge-1" }; },
      summary: async (s) => { summaries.push(s); },
      openLive: async (input) => {
        hubOpenLiveCalls++;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => { resolveClosed = r; });
        const conn: VoiceLiveConnection = {
          inputSampleRate: 16_000, outputSampleRate: 24_000, closed,
          sendAudio: () => {}, setMuted: () => {}, sendTaskResult: () => {},
          sendContext: () => {}, sendNotification: () => {}, close: () => resolveClosed(),
        };
        queueMicrotask(() => input.onEvent({ type: "state", state: "listening" }));
        return conn;
      },
      voiceEdge: coordinator,
    });
    registerCleanup(() => voiceCalls.close());

    // 1. Create call -> Hub arms Voice Edge and returns session.edge
    const session = await voiceCalls.create({
      topicId: "root", clientId: "ios-1", principalId: "iphone-1", commandId: "cmd-edge-1", audioCodecs: ["opus", "pcm16"],
    });
    expect(session.audioCodec).toBe("opus");
    expect(session.edge).toMatchObject({
      origin: `https://127.0.0.1:${listenPort}`,
      spkiSHA256: edgeSpki,
      wsPath: `/api/voice/edge/${session.id}/socket`,
      connectTimeoutMs: 3_000,
      nodeId: "edge-us",
      nodeName: "US-Edge",
      sniHost: P.VOICE_EDGE_TLS_SNI,
    });

    // 2. Client dials Edge directly with pinned TLS + SNI voice-edge.kulo.internal + Bearer single-use token
    const edgeClient = E.createPinnedWebSocket(`wss://127.0.0.1:${listenPort}${session.edge!.wsPath}`, {
      expectedSpkiSHA256: edgeSpki,
      servername: P.VOICE_EDGE_TLS_SNI,
      headers: { Authorization: `Bearer ${session.edge!.token}` },
      timeoutMs: 5_000,
    });
    const clientTexts: Record<string, unknown>[] = [];
    const clientBins: Buffer[] = [];
    edgeClient.on("message", (data, isBin) => {
      const b = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBin) clientBins.push(b);
      else clientTexts.push(JSON.parse(b.toString("utf8")));
    });
    await new Promise<void>((res, rej) => edgeClient.once("open", () => res()).once("error", rej));
    await waitFor(() => clientTexts.some((m) => m.type === "state" && m.state === "listening"));

    // 3. Replaying the single-use edge token MUST fail!
    const replay = E.createPinnedWebSocket(`wss://127.0.0.1:${listenPort}${session.edge!.wsPath}?token=${encodeURIComponent(session.edge!.token)}`, {
      expectedSpkiSHA256: edgeSpki, servername: P.VOICE_EDGE_TLS_SNI, timeoutMs: 3_000,
    });
    await expect(new Promise<void>((res, rej) => replay.once("open", () => res()).once("error", rej))).rejects.toThrow();

    // 4. Client sends binary Opus audio directly to Edge -> decoded to PCM16 for upstream!
    const opusEnc = new E.VoiceOpusTranscoder({ inputSampleRate: 16_000, outputSampleRate: 16_000 });
    const [inPkt] = opusEnc.encodePcm16Chunk(makeSinePcm16(16_000, 20));
    opusEnc.close();
    edgeClient.send(P.encodeVoiceBinaryFrame({
      type: P.VoiceBinaryFrameType.AudioIn, playbackSeq: 0, durationMs: 20, payload: inPkt!.opus,
    }), { binary: true });
    await waitFor(() => upstreamAudio.length === 1);
    expect(Buffer.from(upstreamAudio[0]!, "base64").byteLength).toBe(640);

    // 5. Upstream sends 24kHz PCM16 audio -> Edge encodes to binary Opus directly to client!
    upstreamHooks.onAudio(makeSinePcm16(24_000, 40).toString("base64"), 24_000);
    await waitFor(() => clientBins.length === 2);
    expect(P.decodeVoiceBinaryFrame(clientBins[0]!).playbackSeq).toBe(1);
    expect(P.decodeVoiceBinaryFrame(clientBins[1]!).playbackSeq).toBe(2);

    // 6. Upstream emits transcript + delegation -> asynchronously relayed to Hub -> Hub executes delegate and sends task_result back to Edge!
    upstreamHooks.onEvent({ kind: "transcript", role: "user", text: "Check my calendar", final: true, id: "u1" });
    upstreamHooks.onEvent({ kind: "delegation", id: "del-1", text: "Check my calendar", delivery: "voice" });
    await waitFor(() => delegatedRequests.includes("Check my calendar"));
    await waitFor(() => upstreamTaskResults.some((r) => r.id === "del-1"));
    await waitFor(() => persistedTranscripts.includes("user:Check my calendar"));

    // 7. Close call -> Edge cleans up in-memory state, Hub persists summary, zero files written on Edge dir!
    edgeClient.send(JSON.stringify({ type: "close" }));
    await waitFor(() => voiceEdge.activeSessionCount === 0);
    await waitFor(() => summaries.length === 1);
    expect(summaries[0]!.delegatedTicketIds).toEqual(["t-edge-1"]);
    expect(fs.readdirSync(stateDir)).toEqual([]);
    expect(hubOpenLiveCalls).toBe(0);

    // 8. Client fallback to Hub wsPath when Edge is unreachable -> Hub cancels pending Edge slot & opens locally!
    const fallbackSession = await voiceCalls.create({
      topicId: "root", clientId: "ios-1", principalId: "iphone-1", commandId: "cmd-edge-fallback", audioCodecs: ["opus", "pcm16"],
    });
    expect(fallbackSession.edge).toBeDefined();
    expect(voiceEdge.activeSessionCount).toBe(1);

    const hubSock = new MockVoiceSocket();
    await voiceCalls.attach(fallbackSession.id, "iphone-1", hubSock as never);
    await waitFor(() => voiceEdge.activeSessionCount === 0); // Edge slot cancelled & wiped!
    expect(hubOpenLiveCalls).toBe(1);
    await voiceCalls.end(fallbackSession.id, "iphone-1");
  });

  it("verifies Voice-Edge-only remote nodes via TLS SNI + voiceEdgeSpkiSHA256 without requiring MobileConnector and keeps unroutable IPv6 as unverified_local", async () => {
    const ingress = new E.PublicIngressManager({ firewall: false });
    const voiceEdge = new E.VoiceEdgeServer({
      publicIngress: ingress,
      openUpstream: async () => ({
        closed: new Promise(() => {}),
        sendAudio: () => {}, sendVideoFrame: () => {}, setMuted: () => {},
        sendTaskResult: () => {}, sendNotification: () => {}, sendContext: () => {}, close: () => {},
      }),
      onReady: () => {},
      onEvent: () => {},
      onClosed: () => {},
    });
    const relay = new E.RelayServer({
      publicIngress: ingress,
      getWsRelayTarget: () => null,
      voiceEdge,
    });
    registerCleanup(async () => { await voiceEdge.close(); await relay.close(); await ingress.stop(); });

    const { spkiSHA256: edgeSpki, listenPort } = await voiceEdge.enable(0);

    const remoteV4: P.InterconnectedDevice = {
      id: "edge-us", name: "US-Edge", kind: "reverse-ws", deviceKind: "computer", status: "online", rootDir: "/tmp",
      publicRelayCapable: true, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, customHost: "edge.example.com", allowRelay: false, allowVoiceEdge: true },
    };
    const remoteV6: P.InterconnectedDevice = {
      id: "edge-v6", name: "EU-Edge-V6", kind: "reverse-ws", deviceKind: "computer", status: "online", rootDir: "/tmp",
      publicRelayCapable: true, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true },
    };
    const local: P.InterconnectedDevice = { id: "hub-1", name: "Hub", kind: "local", deviceKind: "computer", status: "online", rootDir: "/tmp" };

    const sentDirs = new Map<string, P.HubRelayConfigDirective>();
    const verifyCalls: Array<{ pin: string; servername?: string }> = [];
    let simulateRefused = false;
    const svc = new PublicEndpointsService({
      autoEnableIpv6: false,
      getLocalPublicIps: () => ["203.0.113.10"], // IPv4-only Hub
      lookup: async (host) => {
        if (host === "edge.example.com") return [{ address: "203.0.113.99", family: 4 }];
        if (host === "3fff:1::99") return [{ address: "3fff:1::99", family: 6 }];
        throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      },
      verifyPinned: async (target, pin, signal, opts) => {
        verifyCalls.push({ pin, servername: opts?.servername });
        if (target.host === "3fff:1::99") {
          throw Object.assign(new Error("connect EHOSTUNREACH 3fff:1::99:7790 - Local (:::0)"), { code: "EHOSTUNREACH" });
        }
        if (simulateRefused) {
          throw Object.assign(new Error("connect ECONNREFUSED 203.0.113.99:7790"), { code: "ECONNREFUSED" });
        }
        return E.verifyPinnedTarget(
          { host: "127.0.0.1", port: listenPort },
          pin,
          signal,
          { servername: opts?.servername, timeoutMs: opts?.timeoutMs },
        );
      },
      devices: {
        enabled: true, hubId: "hub-1", localNodeId: "hub-1", clusterEpoch: 1, primaryNodeId: "hub-1", preferredPrimaryNodeId: "hub-1",
        recordLocalMobileSpkiSHA256: () => {}, publishMobileEndpointRevision: () => 1, isActivePairedPrincipal: () => true,
      },
      env: {
        listEnvs: () => [
          {
            id: "edge-us", name: "US-Edge", kind: "reverse-ws", online: true, platform: "linux", arch: "x64", rootDir: "/tmp",
            executionKind: "pi-env", capabilities: [P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY],
            connectedAt: 1, lastSeenAt: 1, publicIps: ["203.0.113.99"],
          },
          {
            id: "edge-v6", name: "EU-Edge-V6", kind: "reverse-ws", online: true, platform: "linux", arch: "x64", rootDir: "/tmp",
            executionKind: "pi-env", capabilities: [P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY],
            connectedAt: 1, lastSeenAt: 1, publicIps: ["3fff:1::99"],
          },
        ],
        sendRelayConfig: (id, dir) => { sentDirs.set(id, dir); return true; },
        requestPublicProbe: vi.fn(),
      },
      connector: {
        status: async () => { throw new Error("connector.status MUST NOT be called for voice-edge-only nodes"); },
        activeListenPort: undefined,
      },
      ingress: { setLocalHubTarget: async () => {}, clearLocalHubTarget: () => {}, releaseIdleListener: async () => {} },
      getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub-1", hubName: "Hub", currentDeviceId: "hub-1", hubUrls: [], devices: [local, remoteV4, remoteV6] }),
    });
    registerCleanup(() => svc.close());

    await svc.syncRelayNode("edge-us");
    await svc.syncRelayNode("edge-v6");
    svc.onRelayStatus("edge-us", {
      configRevision: sentDirs.get("edge-us")!.configRevision, state: "listening", listenPort: 7790,
      activeConnections: 0, voiceEdgeReady: true, voiceEdgeSpkiSHA256: edgeSpki,
    });
    svc.onRelayStatus("edge-v6", {
      configRevision: sentDirs.get("edge-v6")!.configRevision, state: "listening", listenPort: 7790,
      activeConnections: 0, voiceEdgeReady: true, voiceEdgeSpkiSHA256: edgeSpki,
    });

    // 1. Force re-check on healthy Voice-Edge-only node succeeds against real PublicIngressManager + VoiceEdgeServer!
    const v4Status = await svc.verifyNodePublicAccess("edge-us", { force: true });
    expect(v4Status).toMatchObject({ state: "ready", effectiveOrigin: "https://edge.example.com:7790" });
    expect(typeof v4Status.verifiedAt).toBe("number");
    expect(verifyCalls.at(-1)).toEqual({ pin: edgeSpki, servername: P.VOICE_EDGE_TLS_SNI });
    expect(svc.listVoiceEdgeCandidates().map((c) => c.nodeId)).toContain("edge-us");

    // 2. Force re-check on IPv6 Voice-Edge-only node from IPv4-only Hub degrades to unverified_local & retains candidate!
    const v6Status = await svc.verifyNodePublicAccess("edge-v6", { force: true });
    expect(v6Status).toMatchObject({ state: "unverified_local", effectiveOrigin: "https://[3fff:1::99]:7790" });
    expect(svc.listVoiceEdgeCandidates().find((c) => c.nodeId === "edge-v6")?.origins).toEqual(["https://[3fff:1::99]:7790"]);

    // 3. Genuine unreachable port marks node unreachable and excludes origin from Voice Edge candidates!
    simulateRefused = true;
    const refusedStatus = await svc.verifyNodePublicAccess("edge-us", { force: true });
    expect(refusedStatus.state).toBe("unreachable");
    expect(refusedStatus.error).toContain("公网连接被拒绝");
    expect(svc.listVoiceEdgeCandidates().map((c) => c.nodeId)).not.toContain("edge-us");
  });

  it("handles Voice Edge video source client_input and avoids echoing upstream notices twice", async () => {
    const stateDir = useTempDir("kulo-voice-edge-video-");
    const envManager = new E.EnvManager({ enableLocal: false, envTokens: { "edge-us": "edge-tok" } });
    await envManager.start();
    registerCleanup(() => envManager.close());

    const ingress = new E.PublicIngressManager({ firewall: false });
    const upstreamContexts: string[] = [];
    let upstreamHooks!: { onEvent: (ev: P.VoiceEdgeControlEvent) => void; close: () => void };

    const { url: envWsUrl } = await startHttpWsPair(() => {}, (ws) => { envManager.handleEnvWebSocket(ws); });
    const envWs = await connectWsClient(envWsUrl);
    registerCleanup(() => envWs.close());

    const voiceEdge = new E.VoiceEdgeServer({
      publicIngress: ingress,
      openUpstream: async (input) => {
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => { resolveClosed = r; });
        upstreamHooks = { onEvent: input.onEvent, close: resolveClosed };
        queueMicrotask(() => input.onEvent({ kind: "state", state: "listening" }));
        return {
          closed,
          sendAudio: () => {},
          sendVideoFrame: () => {},
          setMuted: () => {},
          sendTaskResult: () => {},
          sendNotification: () => {},
          sendContext: (text) => upstreamContexts.push(text),
          close: () => resolveClosed(),
        };
      },
      onReady: (m) => envWs.send({ type: "env.voice_edge.ready", ...m }),
      onEvent: (m) => envWs.send({ type: "env.voice_edge.event", ...m }),
      onClosed: (m) => envWs.send({ type: "env.voice_edge.closed", ...m }),
    });
    registerCleanup(async () => { await voiceEdge.close(); await ingress.stop(); });

    const { spkiSHA256: edgeSpki, listenPort } = await voiceEdge.enable(0);

    envWs.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as P.HubToEnvControlMessage;
      if (msg.type === "hub.voice_edge.open") voiceEdge.openSession(msg);
      else if (msg.type === "hub.voice_edge.command") voiceEdge.handleCommand(msg);
      else if (msg.type === "hub.voice_edge.close") voiceEdge.closeSession(msg);
    });
    envWs.send({
      type: "env.register", envId: "edge-us", token: "edge-tok", name: "US-Edge", rootDir: stateDir,
      platform: "linux", arch: "x64", capabilities: [P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY],
    });
    await envWs.waitForJson((m) => m.type === "hub.registered");

    const coordinator = new VoiceEdgeCoordinator({
      env: envManager,
      listCandidates: () => [{
        nodeId: "edge-us", nodeName: "US-Edge", origins: [`https://127.0.0.1:${listenPort}`], spkiSHA256: edgeSpki, listenPort,
      }],
    });
    envManager.setVoiceEdgeHandlers(coordinator.envHandlers);
    registerCleanup(() => coordinator.close());

    const voiceCalls = new KuloVoiceCalls({
      voice: { liveConfig: async () => ({ provider: "gemini", modelId: "gemini-live-1", voice: "Kore", apiKey: "edge-secret-key" }) },
      context: async () => ({ history: [], instructions: "be helpful" }),
      transcript: async () => true,
      remember: async ({ text }) => text,
      delegate: async () => undefined,
      voiceEdge: coordinator,
    });
    registerCleanup(() => voiceCalls.close());

    const session = await voiceCalls.create({
      topicId: "root", clientId: "ios-1", principalId: "iphone-1", commandId: "cmd-edge-video",
      video: true, audioCodecs: ["opus", "pcm16"],
    });
    expect(session.videoTransport).toBe("frames");
    expect(session.edge).toBeDefined();

    const edgeClient = E.createPinnedWebSocket(`wss://127.0.0.1:${listenPort}${session.edge!.wsPath}`, {
      expectedSpkiSHA256: edgeSpki,
      servername: P.VOICE_EDGE_TLS_SNI,
      headers: { Authorization: `Bearer ${session.edge!.token}` },
      timeoutMs: 5_000,
    });
    const clientTexts: Record<string, unknown>[] = [];
    edgeClient.on("message", (data, isBin) => {
      if (!isBin) clientTexts.push(JSON.parse(Buffer.from(data as Buffer).toString("utf8")));
    });
    await new Promise<void>((res, rej) => edgeClient.once("open", () => res()).once("error", rej));
    await waitFor(() => clientTexts.some((m) => m.type === "state" && m.state === "listening"));

    // 1. Client toggles video source -> Hub updates c.sharing & VoiceCallTools.source("camera")
    edgeClient.send(JSON.stringify({ type: "video", source: "camera" }));
    await waitFor(() => upstreamContexts.some((txt) => txt.includes("sharing their camera")));

    // Subsequent visual delegation emits a single frame.request with source: "camera"
    upstreamHooks.onEvent({ kind: "delegation", id: "del-vid-1", text: "看看桌上有什么", delivery: "voice" });
    await waitFor(() => clientTexts.some((m) => m.type === "frame.request" && m.source === "camera"));

    // 2. Upstream notice is sent directly by Edge once (NOT echoed back by Hub),
    // while Hub-originated notice (via remember) IS sent once via sendClientEvent.
    upstreamHooks.onEvent({ kind: "notice", message: "edge-upstream-only-notice" });
    edgeClient.send(JSON.stringify({ type: "remember", text: "remembered-note-1" }));
    await waitFor(() => clientTexts.some((m) => m.type === "notice" && m.message === "已在本话题记住这条文字。"));

    expect(clientTexts.filter((m) => m.type === "notice" && m.message === "edge-upstream-only-notice")).toHaveLength(1);
    expect(clientTexts.filter((m) => m.type === "notice" && m.message === "已在本话题记住这条文字。")).toHaveLength(1);

    edgeClient.send(JSON.stringify({ type: "close" }));
    await waitFor(() => voiceEdge.activeSessionCount === 0);
  });
});
