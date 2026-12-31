import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocketServer } from "ws";
import {
  decodeServiceFrame,
  decodeServiceRequest,
  encodeNoiseFrames,
  encodeServiceFrameResponse,
  encodeServiceResponse,
  MuseNoiseTransport,
  MuseNoiseXXInitiator,
  MuseNoiseXXResponder,
  NoiseFrameDecoder,
} from "../packages/hub/src/remote-agents/muse-noise.js";
import { parseMuseSdkConfigPatch } from "../packages/hub/src/remote-agents/muse-link-client.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function startTestHub() {
  const fixture = await createHubFixture({
    enableLocalEnv: false,
    http: true,
    hubInit: { remoteAgentAllowPrivateNetwork: true },
  });
  const base = fixture.server!.localUrl;
  const ownerHeaders = {
    authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
    origin: base,
    "content-type": "application/json",
  };
  return { hub: fixture.hub, srv: fixture.server!, base, ownerHeaders };
}

describe("Meta Muse Hybrid Mode (official meta/muse-gadget-sdk outbound + MCP inbound)", () => {
  it("completes Noise_XX_25519_AESGCM_SHA256 handshake and streams >64 KiB BodyChunk payloads", () => {
    const initiator = new MuseNoiseXXInitiator();
    const responder = new MuseNoiseXXResponder();
    initiator.initialize();
    responder.initialize();

    const m1 = initiator.writeMessage1();
    const m2 = responder.readMessage1AndWriteMessage2(m1);
    initiator.readMessage2(m2);
    const m3 = initiator.writeMessage3();
    responder.readMessage3(m3);

    const [iSend, iRecv] = initiator.split();
    const [rSend, rRecv] = responder.split();
    const client = new MuseNoiseTransport(iSend, iRecv);
    const decoder = new NoiseFrameDecoder();
    const decodeClientFrame = (ct: Buffer) => {
      const plain = rRecv.decryptWithAd(Buffer.alloc(0), ct);
      const assembled = decoder.decode(plain);
      if (!assembled) return null;
      const { payload } = decodeServiceRequest(assembled);
      return decodeServiceFrame(payload);
    };

    // Inline request <= 64 KiB
    const smallBody = Buffer.from(JSON.stringify({ message: "hello muse" }), "utf8");
    const enc = client.encryptHttpRequest("POST", "/chat/stream", smallBody, [{ key: "Content-Type", value: "application/json" }]);
    let reqFrame: ReturnType<typeof decodeClientFrame> = null;
    for (const f of enc.frames) reqFrame = decodeClientFrame(f);
    expect(reqFrame?.kind).toBe("request");
    if (reqFrame?.kind === "request") {
      expect(reqFrame.value.verb).toBe("POST");
      expect(reqFrame.value.path).toBe("/chat/stream");
      expect(reqFrame.value.body.toString("utf8")).toBe(smallBody.toString("utf8"));
      expect(reqFrame.value.endBody).toBe(true);
    }

    // Streamed request > 64 KiB (e.g., 90 KiB image payload)
    const bigBody = Buffer.alloc(90 * 1024, 0x41);
    const started = client.startStreamRequest("POST", "/chat/stream", [{ key: "Content-Type", value: "application/json" }]);
    const receivedParts: Buffer[] = [];
    for (const f of started.frames) {
      const dec = decodeClientFrame(f);
      if (dec?.kind === "request") {
        expect(dec.value.endBody).toBe(false);
        receivedParts.push(dec.value.body);
      }
    }
    for (let off = 0; off < bigBody.length; off += 16 * 1024) {
      const chunk = bigBody.subarray(off, off + 16 * 1024);
      const endBody = off + chunk.length >= bigBody.length;
      for (const f of client.encryptBodyChunk(started.streamId, chunk, endBody)) {
        const dec = decodeClientFrame(f);
        if (dec?.kind === "body_chunk") {
          receivedParts.push(dec.value.data);
          expect(dec.value.endBody).toBe(endBody);
        }
      }
    }
    expect(Buffer.concat(receivedParts).equals(bigBody)).toBe(true);

    // Server -> Client ServiceResponse round-trip
    const respBytes = encodeServiceResponse(encodeServiceFrameResponse(started.streamId, {
      status: 200,
      headers: [],
      body: Buffer.from("ok", "utf8"),
      endBody: true,
    }));
    const respFrames = encodeNoiseFrames(respBytes).map((c) => rSend.encryptWithAd(Buffer.alloc(0), c));
    let clientDec: ReturnType<MuseNoiseTransport["decryptFrame"]> = null;
    for (const f of respFrames) clientDec = client.decryptFrame(f);
    expect(clientDec?.kind).toBe("response");
    if (clientDec?.kind === "response") {
      expect(clientDec.value.status).toBe(200);
      expect(clientDec.value.body.toString("utf8")).toBe("ok");
    }
  });

  it("enforces Meta Muse official host allowlist when private network is disabled", () => {
    expect(() => parseMuseSdkConfigPatch({
      pairingJson: JSON.stringify({
        access_token: "hatch_access:abc",
        refresh_token: "hatch_refresh:def",
        node_id: "node-1",
        api_url_v2: "https://evil.example.com",
      }),
      allowPrivateNetwork: false,
    })).toThrow(/官方允许列表/);

    expect(() => parseMuseSdkConfigPatch({
      pairingJson: JSON.stringify({
        access_token: "hatch_access:abc",
        refresh_token: "hatch_refresh:def",
        node_id: "node-1",
        noise_host: "evil.example.com",
      }),
      allowPrivateNetwork: false,
    })).toThrow(/官方允许列表/);
  });

  it("delivers text + images via Muse Link SDK (with 401 token refresh + 503 VM wake) and receives replies via MCP", async () => {
    const { hub, base, ownerHeaders } = await startTestHub();
    await fetch(`${base}/api/remote-agents/bridge/ingress`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ mode: "custom_https", publicBaseUrl: base }),
    });

    // Mock Muse Device API + Noise XX WebSocket server
    let activeAccessToken = "hatch_access:initial-expired";
    let activeRefreshToken = "hatch_refresh:initial-refresh";
    const rotatedAccessToken = "hatch_access:rotated-live";
    const rotatedRefreshToken = "hatch_refresh:rotated-refresh";
    const vmAuthToken = "vm_auth_secret_token_123";
    let fetchVmsCount = 0;
    let refreshCount = 0;
    let wakeCount = 0;
    let wsUpgrades = 0;
    let refreshBodySeen: Record<string, unknown> | undefined;
    const chatStreamPayloads: Array<Record<string, unknown>> = [];

    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/fetch_vms" && req.method === "GET") {
          fetchVmsCount += 1;
          if (req.headers.authorization !== `Bearer ${rotatedAccessToken}`) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "token_expired" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            vm_list: [
              { vm_id: "vm_muse_1", vm_auth_token: vmAuthToken, default: true },
            ],
          }));
          return;
        }
        if (pathname === "/device_token/refresh" && req.method === "POST") {
          refreshCount += 1;
          if (req.headers.authorization !== `Bearer ${activeRefreshToken}`) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "bad_refresh" }));
            return;
          }
          refreshBodySeen = JSON.parse(bodyStr) as Record<string, unknown>;
          activeAccessToken = rotatedAccessToken;
          activeRefreshToken = rotatedRefreshToken;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            payload: { access_token: rotatedAccessToken, refresh_token: rotatedRefreshToken },
          }));
          return;
        }
        if (pathname === "/vm/wake" && req.method === "POST") {
          wakeCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    const wss = new WebSocketServer({ noServer: true });
    mockServer.on("upgrade", (req, socket, head) => {
      wsUpgrades += 1;
      if (wsUpgrades === 1) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      if (req.headers.authorization !== `Bearer ${vmAuthToken}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const responder = new MuseNoiseXXResponder();
        responder.initialize();
        const decoder = new NoiseFrameDecoder();
        let stage: 1 | 2 | 3 = 1;
        let serverSend: ReturnType<MuseNoiseXXResponder["split"]>[0] | null = null;
        let serverRecv: ReturnType<MuseNoiseXXResponder["split"]>[1] | null = null;
        let activeStreamId = 0;
        const bodyParts: Buffer[] = [];
        const sendOk = () => {
          if (!serverSend) return;
          const respBytes = encodeServiceResponse(encodeServiceFrameResponse(activeStreamId, {
            status: 200,
            headers: [],
            body: Buffer.from("data: ok\n\n", "utf8"),
            endBody: true,
          }));
          for (const frame of encodeNoiseFrames(respBytes).map((c) => serverSend!.encryptWithAd(Buffer.alloc(0), c))) {
            ws.send(frame, { binary: true });
          }
        };

        ws.on("message", (data, isBinary) => {
          if (!isBinary) return;
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (stage === 1) {
            ws.send(responder.readMessage1AndWriteMessage2(buf), { binary: true });
            stage = 2;
            return;
          }
          if (stage === 2) {
            responder.readMessage3(buf);
            [serverSend, serverRecv] = responder.split();
            stage = 3;
            return;
          }
          if (!serverRecv) return;
          const plain = serverRecv.decryptWithAd(Buffer.alloc(0), buf);
          const assembled = decoder.decode(plain);
          if (!assembled) return;
          const { payload } = decodeServiceRequest(assembled);
          const dec = decodeServiceFrame(payload);
          if (!dec) return;
          if (dec.kind === "request") {
            activeStreamId = dec.streamId;
            if (dec.value.body.length) bodyParts.push(dec.value.body);
            if (dec.value.endBody) {
              chatStreamPayloads.push(JSON.parse(Buffer.concat(bodyParts).toString("utf8")) as Record<string, unknown>);
              sendOk();
            }
          } else if (dec.kind === "body_chunk") {
            if (dec.value.data.length) bodyParts.push(dec.value.data);
            if (dec.value.endBody) {
              chatStreamPayloads.push(JSON.parse(Buffer.concat(bodyParts).toString("utf8")) as Record<string, unknown>);
              sendOk();
            }
          }
        });
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => {
      wss.close();
      mockServer.close(() => resolve());
    }));
    const port = (mockServer.address() as AddressInfo).port;
    const mockOrigin = `http://127.0.0.1:${port}`;
    const mockNoiseHost = `127.0.0.1:${port}`;

    // 1. Connect Meta Muse
    const connectRes = await fetch(`${base}/api/remote-agents/bots/connect`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ agentKind: "muse", displayName: "我的 Muse" }),
    });
    expect(connectRes.status).toBe(200);
    const { bot, guide } = (await connectRes.json()) as {
      bot: { accountId: string; mcpUrl: string; deliveryMode?: string };
      guide: { bearerToken?: string; setupPrompt?: string; wakeupPrompt?: string };
    };
    expect(bot.accountId).toBe("muse");
    expect(guide.setupPrompt).toContain("Create a Custom Connector");
    expect(guide.wakeupPrompt).toBeUndefined();

    // 2. Save official Muse Link SDK credentials (secrets never leaked)
    const pairingPayload = JSON.stringify({
      access_token: activeAccessToken,
      refresh_token: activeRefreshToken,
      node_id: "muse-node-1",
      api_url_v2: mockOrigin,
      noise_host: mockNoiseHost,
    });
    const sdkToken = "mgst_test_sdk_token_secret";
    const patchRes = await fetch(`${base}/api/remote-agents/bots/muse`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({
        musePairingJson: pairingPayload,
        museSdkToken: sdkToken,
        museSessionId: "sess-home",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain(activeAccessToken);
    expect(patchText).not.toContain(activeRefreshToken);
    expect(patchText).not.toContain(sdkToken);
    expect(JSON.parse(patchText)).toMatchObject({
      hasMuseSdk: true,
      museSdkNodeId: "muse-node-1",
      museSdkSessionId: "sess-home",
      museSdkHasToken: true,
      deliveryMode: "push_sdk",
    });

    // 3. Validate attachment restrictions: reject non-image & >2 MiB image
    const pngUpload = hub.uploads.saveUpload({ name: "shot.png", mimeType: "image/png", bytes: TINY_PNG });
    const pdfUpload = hub.uploads.saveUpload({ name: "doc.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.4\n") });
    const hugePng = hub.uploads.saveUpload({
      name: "huge.png",
      mimeType: "image/png",
      bytes: Buffer.concat([TINY_PNG, Buffer.alloc(2 * 1024 * 1024 + 64, 0x00)]),
    });

    const badMimeRes = await fetch(`${base}/api/remote-agents/bots/muse/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "看这份 PDF", attachmentIds: [pdfUpload.id] }),
    });
    expect(badMimeRes.status).toBe(400);
    expect(await badMimeRes.json()).toMatchObject({ code: "muse_sdk_unsupported_file" });

    const tooLargeRes = await fetch(`${base}/api/remote-agents/bots/muse/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "大图", attachmentIds: [hugePng.id] }),
    });
    expect(tooLargeRes.status).toBe(413);
    expect(await tooLargeRes.json()).toMatchObject({ code: "muse_sdk_file_too_large" });

    // 4. Send text + valid PNG image -> triggers 401 token refresh, 503 VM wake, Noise XX handshake, /chat/stream
    const sendRes = await fetch(`${base}/api/remote-agents/bots/muse/messages`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ text: "帮我看看这张图", attachmentIds: [pngUpload.id] }),
    });
    expect(sendRes.status).toBe(200);
    const { message: userMsg } = (await sendRes.json()) as {
      message: { id: string; taskId: string; status: string; artifacts?: Array<{ name: string; url?: string }> };
    };
    expect(userMsg.artifacts).toEqual([{ name: "shot.png", mimeType: "image/png", url: `/api/uploads/${pngUpload.id}` }]);

    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && chatStreamPayloads.length < 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(refreshCount).toBe(1);
    expect(refreshBodySeen).toEqual({ device_id: "muse-node-1", sdk_token: sdkToken });
    expect(fetchVmsCount).toBe(2);
    expect(wakeCount).toBe(1);
    expect(wsUpgrades).toBe(2);
    expect(chatStreamPayloads).toHaveLength(1);
    const sent = chatStreamPayloads[0]!;
    expect(sent.device_id).toBe("muse-node-1");
    expect(sent.session_id).toBe("sess-home");
    expect(String(sent.message)).toContain(`reply_to_task_id=${userMsg.taskId}`);
    expect(String(sent.message)).toContain("帮我看看这张图");
    expect(sent.items).toEqual([
      { type: "text", text: sent.message },
      {
        type: "image",
        mime_type: "image/png",
        filename: "shot.png",
        data_base64: TINY_PNG.toString("base64"),
      },
    ]);

    // Wait briefly for post-delivery durable status update
    const deliveredDeadline = Date.now() + 2_000;
    let statusAfterPush = "queued";
    while (Date.now() < deliveredDeadline && statusAfterPush !== "delivered") {
      await new Promise((r) => setTimeout(r, 25));
      const ml = (await (await fetch(`${base}/api/remote-agents/bots/muse/messages`, { headers: ownerHeaders })).json()) as {
        messages: Array<{ id: string; status: string }>;
      };
      statusAfterPush = ml.messages.find((m) => m.id === userMsg.id)?.status ?? "queued";
    }
    expect(statusAfterPush).toBe("delivered");

    const botsAfterPush = (await (await fetch(`${base}/api/remote-agents/bots`, { headers: ownerHeaders })).json()) as {
      bots: Array<{ accountId: string; lastPushAt?: number; lastPushError?: string }>;
    };
    expect(botsAfterPush.bots.find((b) => b.accountId === "muse")?.lastPushAt).toBeGreaterThan(0);
    expect(botsAfterPush.bots.find((b) => b.accountId === "muse")?.lastPushError).toBeUndefined();

    // 5. Muse replies via MCP post_message(reply_to_task_id) with rich artifact
    const mcpReply = await fetch(bot.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guide.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "post_message",
          arguments: {
            text: "收到截图，这是一个 1x1 透明 PNG。",
            reply_to_task_id: userMsg.taskId,
            artifacts: [{ name: "report.md", mimeType: "text/markdown", text: "# Analysis\nOK" }],
          },
        },
      }),
    });
    expect(mcpReply.status).toBe(200);
    const msgList = (await (await fetch(`${base}/api/remote-agents/bots/muse/messages`, { headers: ownerHeaders })).json()) as {
      messages: Array<{ direction: string; status: string; text: string }>;
    };
    expect(msgList.messages.map((m) => [m.direction, m.status])).toEqual([
      ["user", "replied"],
      ["bot", "replied"],
    ]);

    // 6. Clearing Muse Link SDK reverts deliveryMode to poll
    const clearRes = await fetch(`${base}/api/remote-agents/bots/muse`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ clearMuseSdk: true }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { hasMuseSdk?: boolean; deliveryMode?: string };
    expect(cleared.hasMuseSdk).toBeUndefined();
    expect(cleared.deliveryMode).toBe("poll");
  });
});
