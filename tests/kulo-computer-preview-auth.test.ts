import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPUTER_PREVIEW_INPUT_MAX_BYTES, type ComputerPreviewInputEvent, type ComputerUseResult } from "@kulo/protocol";
import { makeEnvDescriptor, makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture, sendAndWait, textTurn, toolResults, toolTurn } from "./helpers/hub-harness.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { stubMockMobileConnector } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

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

describe("Computer preview server-side auth (I3), payload limits, TURN 403 (T5) & surface REST routes", () => {
  it("enforces I3 mobile read-only, desktop interactive input, 4096B payload limit & official TURN 403 (T5 Option A)", async () => {
    const stateDir = useTempDir("kulo-prev-auth-");
    const phone = makePairedPeer("ios-phone-1", "ios", { name: "iPhone" });
    const desktopPeer = makePairedPeer("mac-peer-1", "darwin", { name: "MacBook Pro" });
    writeDevicesJson(stateDir, [phone, desktopPeer], [], "hub-prev-auth");
    const connector = stubMockMobileConnector({
      hubId: "hub-prev-auth",
      spkiSHA256: "a".repeat(64),
      candidates: [{ route: "lan", origin: "https://10.0.0.5:7789" }],
      tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
    });
    registerCleanup(() => { for (const spy of connector.spies) spy.mockRestore(); });

    const fx = await createHubFixture({ http: true, enableLocalEnv: true, config: { stateDir } });
    const { hub } = fx;
    const localEnv = makeEnvDescriptor({ id: "local", name: "MacMini", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"] });
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? localEnv : undefined));
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([localEnv]);
    const sendInputSpy = vi.spyOn(hub.envManager, "sendComputerPreviewInput").mockReturnValue(true);
    const setQualitySpy = vi.spyOn(hub.envManager, "setComputerPreviewQuality").mockImplementation(() => {});
    vi.spyOn(hub.envManager, "subscribeComputerPreview").mockImplementation((_envId, _target, listener) => {
      listener({ state: "live", frame: { mimeType: "image/jpeg", data: "/9j/2Q==", capturedAt: Date.now() } });
      return () => {};
    });
    vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_envId, req): Promise<ComputerUseResult> => ({
      tool: req.tool, action: req.action, ...("sessionId" in req ? { sessionId: req.sessionId } : {}),
      platform: "darwin", ok: true, data: { url: "https://example.com", title: "Example" },
    }));

    // Create an active browser surface on topic "root" (no handoff lock!)
    await hub._rt.computer.service.execute("browser", { action: "open", url: "https://example.com" }, {
      scope: "main", topicId: "root", actorId: "main:1",
    });
    const desktopViews = await hub.listComputerPreviews("root");
    expect(desktopViews).toHaveLength(1);
    expect(desktopViews[0]).toMatchObject({ tool: "browser", name: "main", interactive: true });
    const surfaceId = desktopViews[0]!.id;

    // Mobile principal listing always marks interactive: false
    const mobileViews = await hub.listComputerPreviews("root", { isMobile: true });
    expect(mobileViews).toMatchObject([{ id: surfaceId, tool: "browser", interactive: false }]);
    expect(await hub.sendComputerPreviewInput(surfaceId, "root", { type: "input_text", text: "blocked" }, { isMobile: true })).toBe(false);
    expect(sendInputSpy).not.toHaveBeenCalled();

    const previewWsUrl = `${fx.server!.clientWsUrl.replace(/\/ws\/client$/, "/ws/computer-preview")}?topicId=root`;
    const baseUrl = fx.server!.url;

    // 1. Official TURN relay returns HTTP 403 (T5 Option A) for both normal and text_only modes
    const connectorHdr = (extra: Record<string, string>) => ({
      "x-kulo-connector": connector.getToken(),
      "x-forwarded-proto": "https",
      authorization: `Bearer ${phone.clientToken}`,
      ...extra,
    });
    const turnNormal = await rawHttpUpgrade(`${baseUrl}/ws/computer-preview?topicId=root`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "turn",
      "x-kulo-connector-turn-policy": "normal",
    }));
    expect(turnNormal.status).toBe(403);
    expect(turnNormal.headers["x-kulo-error-code"]).toBe("turn_media_restricted");

    const turnTextOnly = await rawHttpUpgrade(`${baseUrl}/ws/computer-preview?topicId=root`, connectorHdr({
      "x-kulo-connector-route": "p2p",
      "x-kulo-connector-p2p-path": "turn",
      "x-kulo-connector-turn-policy": "text_only",
    }));
    expect(turnTextOnly.status).toBe(403);
    expect(turnTextOnly.headers["x-kulo-error-code"]).toBe("turn_text_only_mode");

    // 2. Mobile principal over LAN/direct WS: receives interactive:false, input is rejected server-side with preview.error
    const mobileWs = await connectWsClient<{ type: string; sessions?: Array<{ id: string; interactive: boolean }>; message?: string }>(
      previewWsUrl,
      { token: phone.clientToken },
    );
    const mobileSessMsg = await mobileWs.waitForJson((m) => m.type === "preview.sessions");
    expect(mobileSessMsg.sessions).toMatchObject([{ id: surfaceId, interactive: false }]);
    const markBeforeInput = mobileWs.mark();
    mobileWs.send({ type: "preview.input", id: surfaceId, event: { type: "input_text", text: "mobile-attempt" } });
    const errMsg = await mobileWs.waitForJson((m) => m.type === "preview.error", { after: markBeforeInput });
    expect(errMsg.message).toContain("只读");
    expect(sendInputSpy).not.toHaveBeenCalled();
    await mobileWs.close();

    // 3. Desktop principal WS: receives interactive:true without handoff, sends click/text & switches quality to "interactive"
    const desktopWs = await connectWsClient<{ type: string; sessions?: Array<{ id: string; interactive: boolean }> }>(
      previewWsUrl,
      { token: desktopPeer.clientToken },
    );
    const desktopSessMsg = await desktopWs.waitForJson((m) => m.type === "preview.sessions");
    expect(desktopSessMsg.sessions).toMatchObject([{ id: surfaceId, interactive: true }]);

    desktopWs.send({ type: "preview.quality", id: surfaceId, quality: "interactive" });
    await waitFor(() => setQualitySpy.mock.calls.some(([, , q]) => q === "interactive"));

    const mouseEv: ComputerPreviewInputEvent = { type: "input_mouse", eventType: "mousePressed", x: 120, y: 240, button: "left", clickCount: 1 };
    desktopWs.send({ type: "preview.input", id: surfaceId, event: mouseEv });
    await waitFor(() => sendInputSpy.mock.calls.length === 1);
    expect(sendInputSpy.mock.calls[0]?.[2]).toEqual(mouseEv);

    // 4. Payload size boundary: multi-byte Chinese text near 1.5KB (well over old 1024B limit, within 4096B) succeeds!
    const cjkText = "中文输入测试".repeat(80); // 480 chars (~1440 UTF-8 bytes) — accepted up to 512 chars / 4096B payload
    const textMsg = JSON.stringify({ type: "preview.input", id: surfaceId, event: { type: "input_text", text: cjkText } });
    expect(Buffer.byteLength(textMsg, "utf8")).toBeGreaterThan(1024);
    expect(Buffer.byteLength(textMsg, "utf8")).toBeLessThanOrEqual(COMPUTER_PREVIEW_INPUT_MAX_BYTES);
    desktopWs.send(JSON.parse(textMsg));
    await waitFor(() => sendInputSpy.mock.calls.length === 2);
    expect(sendInputSpy.mock.calls[1]?.[2]).toEqual({ type: "input_text", text: cjkText });

    // Oversized payload (> 4096 bytes) closes the WS socket cleanly
    const overPayload = JSON.stringify({ type: "preview.input", id: surfaceId, event: { type: "input_text", text: "a".repeat(4200) } });
    expect(Buffer.byteLength(overPayload, "utf8")).toBeGreaterThan(COMPUTER_PREVIEW_INPUT_MAX_BYTES);
    const closedP = new Promise<number>((resolve) => desktopWs.ws.once("close", (code) => resolve(code)));
    desktopWs.ws.send(overPayload);
    const closeCode = await closedP;
    expect([1008, 1009]).toContain(closeCode);
  });

  it("handles POST /api/computer-surfaces/:id/complete-user-request (main & worker) and /close with 404 checks", async () => {
    let mainWoke = false;
    let steeredText = "";
    const fx = await createHubFixture({
      http: true,
      enableLocalEnv: true,
      orchestrator: (tctx) => {
        const texts = JSON.stringify(tctx.messages);
        if (texts.includes("已完成：请扫码登录")) {
          mainWoke = true;
          return textTurn("已继续");
        }
        return textTurn("ok");
      },
      config: { roles: {}, externalClients: {} },
    });
    const { hub } = fx;
    const localEnv = makeEnvDescriptor({ id: "local", name: "MacMini", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"] });
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? localEnv : undefined));
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([localEnv]);
    const cuSpy = vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_envId, req): Promise<ComputerUseResult> => ({
      tool: req.tool, action: req.action, ...("sessionId" in req ? { sessionId: req.sessionId } : {}),
      platform: "darwin", ok: true, data: { url: "https://example.com" },
    }));

    // 1. Main-chat surface request_user -> POST /api/computer-surfaces/:id/complete-user-request wakes main chat
    await hub._rt.computer.service.execute("browser", { action: "open", url: "https://example.com" }, {
      scope: "main", topicId: "root", conversationId: Number(hub.rootConversation.id), actorId: "main:1",
    });
    const reqRes = await hub._rt.computer.service.execute("browser", { action: "request_user", reason: "请扫码登录" }, {
      scope: "main", topicId: "root", conversationId: Number(hub.rootConversation.id), actorId: "main:1",
    }) as { surfaceId: string };
    const surfaceId = reqRes.surfaceId;

    // Wrong topicId or missing surfaceId returns 404
    expect((await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/complete-user-request`, { topicId: "wrong-topic" }, { token: ADMIN })).status).toBe(404);
    expect((await fx.api!.post("/api/computer-surfaces/nonexistent/complete-user-request", { topicId: "root" }, { token: ADMIN })).status).toBe(404);
    expect((await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/complete-user-request`, {}, { token: ADMIN })).status).toBe(400);

    const completeMain = await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/complete-user-request`, { topicId: "root" }, { token: ADMIN });
    expect(completeMain.status).toBe(200);
    expect(completeMain.data).toEqual({ ok: true });
    await waitFor(() => mainWoke, 10_000);
    expect((await hub.listComputerPreviews("root"))[0]?.userRequest).toBeUndefined();

    // 2. POST /api/computer-surfaces/:id/close closes the surface & notifies env
    const closeWrong = await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/close`, { topicId: "wrong-topic" }, { token: ADMIN });
    expect(closeWrong.status).toBe(404);
    const closeOk = await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/close`, { topicId: "root" }, { token: ADMIN });
    expect(closeOk.status).toBe(200);
    expect(closeOk.data).toEqual({ ok: true });
    expect(await hub.listComputerPreviews("root")).toEqual([]);
    expect(cuSpy.mock.calls.some(([, r]) => r.action === "close")).toBe(true);
    expect((await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(surfaceId)}/close`, { topicId: "root" }, { token: ADMIN })).status).toBe(404);

    // 3. Worker surface request_user -> POST /complete-user-request steers the worker ticket
    const member = await saveFixtureMember(hub);
    installMockExternalWorker(hub, {
      kind: "opencode",
      confirmSelectedModel: true,
      onRun: async (x) => {
        if (x.req.runEpoch === 1) {
          await x.callHubTool(hub, "kulo_browser", { action: "open", url: "https://example.com/auth" });
          await x.callHubTool(hub, "kulo_browser", { action: "request_user", reason: "输入短信验证码" });
          await x.callHubTool(hub, "kulo_task_report", { state: "blocked", summary: "等待验证码", question: "请在预览中输入验证码后点击完成" });
          x.finish("completed");
        } else {
          steeredText = x.req.prompt;
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "登录完成" });
          x.finish("completed");
        }
      },
    });
    const card = await hub.dispatchTicket({ commandId: "w-req-user", title: "Auth", goal: "Sign in", scope: "browser", memberId: member.id, envId: "local" });
    await waitFor(async () => (await hub.listComputerPreviews("root")).some((p) => p.ownerTicketId === card.id && p.userRequest?.reason === "输入短信验证码"), 10_000);
    const workerSurf = (await hub.listComputerPreviews("root")).find((p) => p.ownerTicketId === card.id)!;
    const completeWorker = await fx.api!.post(`/api/computer-surfaces/${encodeURIComponent(workerSurf.id)}/complete-user-request`, { topicId: "root" }, { token: ADMIN });
    expect(completeWorker.status).toBe(200);
    await waitFor(() => steeredText.includes("输入短信验证码"), 10_000);
    expect(steeredText).toContain("kulo_browser(action='snapshot')");
    // Verify main chat helper import usage cleanly
    void sendAndWait; void toolResults; void toolTurn;
  }, 30_000);
});
