import { EventEmitter } from "node:events";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { OFFICIAL_TURN_MAX_ATTACHMENT_BYTES, type DeviceTransport } from "@kulo/protocol";
import { KuloHttpError } from "../packages/hub/src/core/errors.js";
import {
  assertTurnDownloadAllowed, assertTurnUploadAllowed, assertTurnVoiceCallCreateAllowed,
  isOfficialTurnTextOnly, isOfficialTurnTransport, limitAsyncByteStream, turnAttachmentMaxBytes,
} from "../packages/hub/src/http/turn-media-policy.js";
import { KuloVoiceCalls } from "../packages/hub/src/voice-calls.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { stubMockMobileConnector } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

function rawHttpUpgrade(url: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    req.on("error", reject);
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: res.headers });
    });
    req.end();
  });
}

describe("official TURN media tiering policy", () => {
  it("leaves non-TURN routes unrestricted and enforces normal vs text_only limits on TURN", async () => {
    const directRoutes: DeviceTransport[] = [
      {}, { transportRoute: "lan" }, { transportRoute: "public" },
      { transportRoute: "p2p", p2pPath: "direct" }, { transportRoute: "relay", relayNodeId: "vps-1" },
      { transportRoute: "tailscale" },
    ];
    for (const t of directRoutes) {
      expect(isOfficialTurnTransport(t)).toBe(false);
      expect(isOfficialTurnTextOnly(t)).toBe(false);
      expect(turnAttachmentMaxBytes(t)).toBeUndefined();
      expect(assertTurnVoiceCallCreateAllowed(t)).toEqual({ disallowVideo: false });
      expect(() => assertTurnUploadAllowed(t, 200 * 1024 * 1024)).not.toThrow();
      expect(() => assertTurnDownloadAllowed(t, 200 * 1024 * 1024, false)).not.toThrow();
    }

    const turnNormal: DeviceTransport = { transportRoute: "p2p", p2pPath: "turn", turnPolicyMode: "normal" };
    expect(isOfficialTurnTransport(turnNormal)).toBe(true);
    expect(isOfficialTurnTextOnly(turnNormal)).toBe(false);
    expect(turnAttachmentMaxBytes(turnNormal)).toBe(OFFICIAL_TURN_MAX_ATTACHMENT_BYTES);
    expect(assertTurnVoiceCallCreateAllowed(turnNormal)).toEqual({ disallowVideo: true });
    expect(() => assertTurnUploadAllowed(turnNormal, OFFICIAL_TURN_MAX_ATTACHMENT_BYTES)).not.toThrow();
    expect(() => assertTurnUploadAllowed(turnNormal, OFFICIAL_TURN_MAX_ATTACHMENT_BYTES + 1)).toThrowError(KuloHttpError);
    expect(() => assertTurnDownloadAllowed(turnNormal, OFFICIAL_TURN_MAX_ATTACHMENT_BYTES + 1, true)).not.toThrow();
    expect(() => assertTurnDownloadAllowed(turnNormal, OFFICIAL_TURN_MAX_ATTACHMENT_BYTES + 1, false)).toThrowError(KuloHttpError);

    const turnTextOnly: DeviceTransport = { transportRoute: "p2p", p2pPath: "turn", turnPolicyMode: "text_only" };
    expect(isOfficialTurnTextOnly(turnTextOnly)).toBe(true);
    expect(turnAttachmentMaxBytes(turnTextOnly)).toBe(0);
    expect(() => assertTurnUploadAllowed(turnTextOnly, 1)).toThrowError(/仅文字/);
    expect(() => assertTurnDownloadAllowed(turnTextOnly, 1, true)).toThrowError(/仅文字/);
    expect(() => assertTurnVoiceCallCreateAllowed(turnTextOnly)).toThrowError(/仅文字/);

    // Streaming chunk byte cap rejects chunked uploads with no Content-Length.
    async function* chunks() {
      yield Buffer.alloc(60);
      yield Buffer.alloc(60);
    }
    const collected: Buffer[] = [];
    await expect((async () => {
      for await (const c of limitAsyncByteStream(chunks(), 100, () => new KuloHttpError(403, "turn_media_restricted", "over"))) {
        collected.push(c);
      }
    })()).rejects.toMatchObject({ status: 403, code: "turn_media_restricted" });
    expect(collected).toHaveLength(1);
  });

  it("blocks computer-preview WS, large attachments, and text_only voice calls over official TURN on live Hub", async () => {
    const stateDir = useTempDir();
    const phone = makePairedPeer("phone-1", "ios");
    writeDevicesJson(stateDir, [phone], [], "fixture-hub");
    const connector = stubMockMobileConnector({
      hubId: "fixture-hub", spkiSHA256: "a".repeat(64),
      candidates: [{ route: "lan", origin: "https://10.0.0.5:7789" }],
      tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
    });
    registerCleanup(() => { for (const spy of connector.spies) spy.mockRestore(); });
    const fixture = await createHubFixture({ http: true, config: { stateDir } });
    const baseUrl = fixture.server!.url;
    const connectorHdr = (extra: Record<string, string>) => ({
      "x-kulo-connector": connector.getToken(),
      "x-forwarded-proto": "https",
      authorization: `Bearer ${phone.clientToken}`,
      ...extra,
    });

    // 1. Live desktop preview WS is blocked on official TURN (normal & text_only), allowed on direct P2P.
    const turnPreview = await rawHttpUpgrade(`${baseUrl}/ws/computer-preview?topicId=root`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "turn",
      "x-kulo-connector-turn-policy": "normal",
    }));
    expect(turnPreview.status).toBe(403);
    expect(turnPreview.headers["x-kulo-error-code"]).toBe("turn_media_restricted");

    const textOnlyPreview = await rawHttpUpgrade(`${baseUrl}/ws/computer-preview?topicId=root`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "turn",
      "x-kulo-connector-turn-policy": "text_only",
    }));
    expect(textOnlyPreview.status).toBe(403);
    expect(textOnlyPreview.headers["x-kulo-error-code"]).toBe("turn_text_only_mode");

    const directPreview = await rawHttpUpgrade(`${baseUrl}/ws/computer-preview?topicId=root`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "direct",
    }));
    expect(directPreview.status).toBe(101);

    // 2. Attachments: small upload succeeds over TURN normal, blocked over TURN text_only; /meta stays readable.
    const smallPayload = Buffer.from("hello-small-turn-attachment");
    const uploadNormal = await fetch(`${baseUrl}/api/uploads?name=note.txt&mimeType=text/plain`, {
      method: "POST",
      headers: connectorHdr({
        "content-type": "text/plain",
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "normal",
      }),
      body: smallPayload,
    });
    expect(uploadNormal.status).toBe(201);
    const { attachment } = (await uploadNormal.json()) as { attachment: { id: string } };

    const uploadTextOnly = await fetch(`${baseUrl}/api/uploads?name=note2.txt&mimeType=text/plain`, {
      method: "POST",
      headers: connectorHdr({
        "content-type": "text/plain",
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "text_only",
      }),
      body: smallPayload,
    });
    expect(uploadTextOnly.status).toBe(403);
    expect((await uploadTextOnly.json()) as Record<string, unknown>).toMatchObject({ code: "turn_text_only_mode" });

    // Download over TURN normal succeeds (small file), blocked over TURN text_only, while /meta remains 200.
    const dlNormal = await fetch(`${baseUrl}/api/uploads/${attachment.id}`, {
      headers: connectorHdr({
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "normal",
      }),
    });
    expect(dlNormal.status).toBe(200);
    expect(await dlNormal.text()).toBe("hello-small-turn-attachment");

    const dlTextOnly = await fetch(`${baseUrl}/api/uploads/${attachment.id}`, {
      headers: connectorHdr({
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "text_only",
      }),
    });
    expect(dlTextOnly.status).toBe(403);
    expect((await dlTextOnly.json()) as Record<string, unknown>).toMatchObject({ code: "turn_text_only_mode" });

    const metaTextOnly = await fetch(`${baseUrl}/api/uploads/${attachment.id}/meta`, {
      headers: connectorHdr({
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "text_only",
      }),
    });
    expect(metaTextOnly.status).toBe(200);

    // Oversized Content-Length upload (> 20 MiB) is rejected on TURN normal with 403 turn_media_restricted.
    const bigUpload = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const parsed = new URL(`${baseUrl}/api/uploads?name=movie.mp4&mimeType=video/mp4`);
      const req = http.request({
        host: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          ...connectorHdr({
            "content-type": "video/mp4",
            "content-length": String(OFFICIAL_TURN_MAX_ATTACHMENT_BYTES + 1024),
            "x-kulo-connector-route": "p2p",
            "x-kulo-connector-p2p-path": "turn",
            "x-kulo-connector-turn-policy": "normal",
          }),
        },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8") }));
      });
      req.on("error", () => { /* server closes early after 403 */ });
      req.write(Buffer.alloc(64));
      req.end();
    });
    expect(bigUpload.status).toBe(403);
    expect(JSON.parse(bigUpload.body)).toMatchObject({ code: "turn_media_restricted" });

    // 3. Voice call creation & WS upgrade blocked under TURN text_only mode.
    const voiceTextOnly = await fetch(`${baseUrl}/api/voice/calls`, {
      method: "POST",
      headers: connectorHdr({
        "content-type": "application/json",
        "x-kulo-connector-route": "p2p",
        "x-kulo-connector-p2p-path": "turn",
        "x-kulo-connector-turn-policy": "text_only",
      }),
      body: JSON.stringify({ topicId: "root", clientId: "mob-1", commandId: "cmd-1" }),
    });
    expect(voiceTextOnly.status).toBe(403);
    expect((await voiceTextOnly.json()) as Record<string, unknown>).toMatchObject({ code: "turn_text_only_mode" });

    const voiceWsTextOnly = await rawHttpUpgrade(`${baseUrl}/api/voice/calls/call_fake/socket`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "turn",
      "x-kulo-connector-turn-policy": "text_only",
    }));
    expect(voiceWsTextOnly.status).toBe(403);
    expect(voiceWsTextOnly.headers["x-kulo-error-code"]).toBe("turn_text_only_mode");
  });

  it("blocks WebRTC video offer and camera sharing when KuloVoiceCalls has disallowVideo (official TURN normal)", async () => {
    let openedLive = 0;
    const makeCalls = () => new KuloVoiceCalls({
      voice: {
        liveConfig: async () => ({
          provider: "openai", modelId: "gpt-live-1.2", voice: "alloy", apiKey: "sk-test",
        }),
      },
      context: async () => ({ history: [], instructions: "test" }),
      transcript: async () => true,
      delegate: async () => undefined,
      openLive: async () => {
        openedLive++;
        return {
          closed: new Promise<void>(() => {}),
          sendAudio: () => {},
          setMuted: () => {},
          sendContext: () => {},
          sendNotification: () => {},
          sendTaskResult: () => {},
          close: () => {},
        };
      },
    });
    const validSdp = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n";

    // 1. Direct video offer over TURN is blocked without opening upstream live session.
    const calls1 = makeCalls();
    const s1 = await calls1.create({
      topicId: "root", clientId: "mob-1", principalId: "phone-1", commandId: "cmd-turn-vid",
      webrtc: true, disallowVideo: true,
    });
    expect(s1.transport).toBe("webrtc");
    const sent1: Array<Record<string, unknown>> = [];
    const sock1 = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, bufferedAmount: 0, ping() {},
      send(data: string) { sent1.push(JSON.parse(data) as Record<string, unknown>); },
      close() { this.readyState = 3; },
    });
    await calls1.attach(s1.id, "phone-1", sock1 as never);
    sock1.emit("message", Buffer.from(JSON.stringify({ type: "webrtc.offer", sdp: validSdp, mode: "video" })), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(openedLive).toBe(0);
    expect(sent1).toContainEqual(expect.objectContaining({ type: "error", code: "turn_media_restricted" }));
    await calls1.close();

    // 2. Audio-only offer succeeds over TURN normal, but switching camera/screen on mid-call is blocked.
    const calls2 = makeCalls();
    const s2 = await calls2.create({
      topicId: "root", clientId: "mob-1", principalId: "phone-1", commandId: "cmd-turn-aud",
      webrtc: true, disallowVideo: true,
    });
    const sent2: Array<Record<string, unknown>> = [];
    const sock2 = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, bufferedAmount: 0, ping() {},
      send(data: string) { sent2.push(JSON.parse(data) as Record<string, unknown>); },
      close() { this.readyState = 3; },
    });
    await calls2.attach(s2.id, "phone-1", sock2 as never);
    sock2.emit("message", Buffer.from(JSON.stringify({ type: "webrtc.offer", sdp: validSdp, mode: "voice" })), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(openedLive).toBe(1);
    sock2.emit("message", Buffer.from(JSON.stringify({ type: "video", source: "camera" })), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent2).toContainEqual(expect.objectContaining({ type: "error", code: "turn_media_restricted" }));
    await calls2.close();
  });
});
