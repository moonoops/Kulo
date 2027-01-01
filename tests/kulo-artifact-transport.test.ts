import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EnvManager } from "@kulo/env";
import {
  ARTIFACT_PREVIEW_CAPABILITY as capability, ARTIFACT_PREVIEW_MAX_HTML_BYTES,
  ARTIFACT_PREVIEW_MAX_REQUEST, ARTIFACT_PREVIEW_MAX_RESULT,
  STREAM_RESUME_CAPABILITY, type ArtifactPreviewRequest, type ArtifactPreviewResult, type HubToEnvControlMessage,
} from "@kulo/protocol";
import { createEnvWsHost, startEnvAgent, type WsTestClient } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const renderer = vi.hoisted(() => ({
  artifactPreviewAvailable: vi.fn<() => boolean>(),
  renderArtifactPreview: vi.fn<(request: ArtifactPreviewRequest, signal?: AbortSignal) => Promise<ArtifactPreviewResult>>(),
}));
vi.mock("../packages/env/src/artifact-preview.js", () => renderer);

const request = { html: "<p>Preview</p>", widths: [360], motion: false, images: false };
const result: ArtifactPreviewResult = {
  version: 1, views: [{ width: 360, height: 640, contentWidth: 480, pageErrors: 1, blocked: 2 }],
};
const mismatched = { ...result, views: [{ ...result.views[0]!, width: 720 }] };
const render = renderer.renderArtifactPreview;

beforeEach(() => {
  stubEnv({ KULO_COMPUTER_USE: "browser" });
  renderer.artifactPreviewAvailable.mockReset().mockReturnValue(true);
  render.mockReset().mockResolvedValue(result);
});

async function localEnv() {
  const manager = new EnvManager({ localRootDir: useTempDir("artifact-local") });
  registerCleanup(() => manager.close());
  await manager.start();
  return manager;
}

async function pairedEnv(onConnect?: (socket: WebSocket) => void) {
  const host = await createEnvWsHost({ peer: "fixture" }, { workerEnvIds: ["peer"] });
  if (onConnect) {
    const attach = host.manager.handleEnvWebSocket.bind(host.manager);
    vi.spyOn(host.manager, "handleEnvWebSocket").mockImplementation((socket, transport) => {
      onConnect(socket);
      return attach(socket, transport);
    });
  }
  const agent = await startEnvAgent({
    rootDir: useTempDir("artifact-peer"), envId: "peer", authToken: "fixture", hubUrl: host.url,
    capabilities: [capability], reconnect: false,
  });
  return { manager: host.manager, agent };
}

function holdRender() {
  const started = createDeferred<AbortSignal>();
  render.mockImplementationOnce(async (_req, signal) => {
    started.resolve(signal!);
    await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
    return result; // Late success must not be exposed after cancellation.
  });
  return started.promise;
}

async function nextRequest(manager: EnvManager, client: WsTestClient<HubToEnvControlMessage>) {
  const after = client.mark();
  const pending = manager.requestArtifactPreview("peer", request);
  const frame = await client.waitForJson<Extract<HubToEnvControlMessage, { type: "hub.artifact_preview_request" }>>(
    m => m.type === "hub.artifact_preview_request", { after });
  expect(frame.request).toEqual(request);
  return { pending, reply: { type: "env.artifact_preview_result", requestId: frame.requestId } };
}

describe("isolated artifact preview transport", () => {
  it("refuses a missing or old Env without sending HTML to the general browser", async () => {
    const host = await createEnvWsHost({ old: "fixture" }, { workerEnvIds: ["old"] });
    await expect(host.manager.requestArtifactPreview("missing", request)).rejects.toThrow("offline");
    const peer = await host.connect("old", "fixture", ["agent-browser", "agent-browser-v2"]);
    await expect(host.manager.requestArtifactPreview("old", request)).rejects.toThrow("unavailable");
    expect(JSON.stringify(peer.messages)).not.toContain(request.html);
  });

  it("hides the capability and refuses an authenticated but unapproved worker", async () => {
    const host = await createEnvWsHost({ peer: "fixture" });
    const peer = await host.connect("peer", "fixture", [capability]);
    expect(host.manager.getEnvDescriptor("peer")?.capabilities).not.toContain(capability);
    await expect(host.manager.requestArtifactPreview("peer", request)).rejects.toThrow("unavailable");
    host.manager.setDeviceCredential("peer", "fixture");
    expect(host.manager.getEnvDescriptor("peer")?.capabilities).toContain(capability);
    const { pending, reply } = await nextRequest(host.manager, peer);
    peer.send({ ...reply, result });
    await expect(pending).resolves.toEqual(result);
  });

  it.each(["disabled", "missing"] as const)("does not advertise a %s renderer even if supplied as an extra capability", async reason => {
    if (reason === "disabled") stubEnv({ KULO_COMPUTER_USE: "desktop" });
    else renderer.artifactPreviewAvailable.mockReturnValue(false);
    const local = await localEnv();
    const { manager } = await pairedEnv();
    for (const [host, id] of [[local, "local"], [manager, "peer"]] as const) {
      expect(host.getEnvDescriptor(id)?.capabilities).not.toContain(capability);
      await expect(host.requestArtifactPreview(id, request)).rejects.toThrow("unavailable");
    }
    expect(render).not.toHaveBeenCalled();
  });

  it("runs a frozen local snapshot and checks its input and output before exposing either", async () => {
    const manager = await localEnv();
    expect(manager.getEnvDescriptor("local")?.capabilities).toContain(capability);
    const input = structuredClone(request);
    const pending = manager.requestArtifactPreview("local", input);
    input.html = "Changed later";
    input.widths[0] = 720;
    await expect(pending).resolves.toEqual(result);
    expect(render).toHaveBeenCalledWith(request, expect.any(AbortSignal));
    const bad = [
      { ...request, html: "界".repeat(Math.ceil(ARTIFACT_PREVIEW_MAX_HTML_BYTES / 3)) },
      { ...request, url: "file:///local.html" }, { ...request, widths: [0] },
    ];
    for (const input of bad) await expect(manager.requestArtifactPreview("local", input)).rejects.toThrow("invalid_request");
    expect(render).toHaveBeenCalledTimes(1);
    render.mockResolvedValueOnce(mismatched);
    await expect(manager.requestArtifactPreview("local", request)).rejects.toThrow("invalid_result");
    renderer.artifactPreviewAvailable.mockReturnValue(false);
    await expect(manager.requestArtifactPreview("local", request)).rejects.toThrow("unavailable");
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("aborts before dispatch, in flight and when the local manager shuts down", async () => {
    const manager = await localEnv();
    await expect(manager.requestArtifactPreview("local", request, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(render).not.toHaveBeenCalled();
    const started = holdRender();
    const abort = new AbortController();
    const pending = manager.requestArtifactPreview("local", request, abort.signal);
    const signal = await started;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signal.aborted).toBe(true);
    const next = holdRender();
    const closing = expect(manager.requestArtifactPreview("local", request)).rejects.toThrow(/closed/);
    const closingSignal = await next;
    await manager.close();
    await closing;
    expect(closingSignal.aborted).toBe(true);
  });

  it("crosses a real Env socket, reports busy during rendering, and propagates cancellation and disconnect", async () => {
    const { manager, agent } = await pairedEnv();
    expect(manager.getEnvDescriptor("peer")?.capabilities).toContain(capability);
    await expect(manager.requestArtifactPreview("peer", request)).resolves.toEqual(result);
    expect(render).toHaveBeenCalledWith(request, expect.any(AbortSignal));
    const started = holdRender();
    const controller = new AbortController();
    const pending = manager.requestArtifactPreview("peer", request, controller.signal);
    const signal = await started;
    expect(agent.hasActiveExecution).toBe(true);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => signal.aborted && !agent.hasActiveExecution);
    const next = holdRender();
    const disconnect = expect(manager.requestArtifactPreview("peer", request)).rejects.toThrow(/disconnected/);
    const second = await next;
    await agent.stop();
    await disconnect;
    expect(second.aborted).toBe(true);
    await expect(manager.requestArtifactPreview("peer", request)).rejects.toThrow("offline");
  });

  it("checks raw requests at the Env, suppresses duplicate work and withholds invalid renderer output", async () => {
    const replies = new Map<string, { error?: string; result?: unknown }>();
    let socket!: WebSocket;
    const { agent } = await pairedEnv(ws => {
      socket = ws;
      ws.on("message", data => {
        const message = JSON.parse(data.toString("utf8"));
        if (message.type === "env.artifact_preview_result") replies.set(message.requestId, message);
      });
    });
    const frame = (n: number, req = request) => ({
      type: "hub.artifact_preview_request", requestId: String(n).padStart(32, "0"), request: req,
    });
    const reply = (n: number) => waitFor(() => replies.get(frame(n).requestId));
    const withPath = { ...request, path: "/host.html" };
    socket.send(JSON.stringify(frame(1, withPath)));
    const raw = JSON.stringify(frame(2, { ...request, html: "草稿" }));
    socket.send(" ".repeat(ARTIFACT_PREVIEW_MAX_REQUEST - Buffer.byteLength(raw) + 1) + raw);
    expect((await reply(1)).error).toContain("invalid_request");
    expect((await reply(2)).error).toContain("invalid_request");
    expect(render).not.toHaveBeenCalled();
    render.mockResolvedValueOnce(mismatched);
    socket.send(JSON.stringify(frame(3)));
    expect(await reply(3)).toMatchObject({ error: expect.stringContaining("artifact_preview_") });
    expect(replies.get(frame(3).requestId)).not.toHaveProperty("result");
    const first = holdRender(), second = holdRender();
    for (const n of [4, 4, 5, 6]) socket.send(JSON.stringify(frame(n)));
    expect((await reply(6)).error).toContain("busy");
    expect(render).toHaveBeenCalledTimes(3);
    const signals = await Promise.all([first, second]);
    for (const n of [4, 5]) socket.send(JSON.stringify({ type: "hub.artifact_preview_cancel", requestId: frame(n).requestId }));
    await waitFor(() => signals.every(s => s.aborted) && !agent.hasActiveExecution);
    socket.send(JSON.stringify(frame(7)));
    expect((await reply(7)).result).toEqual(result);
    for (const n of [4, 5]) expect(replies.has(frame(n).requestId)).toBe(false);
  });

  it("releases local capacity after timeout and discards results after an execution mode change", async () => {
    const manager = await localEnv();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = holdRender(), second = holdRender();
      const pending = [1, 2].map(() => expect(manager.requestArtifactPreview("local", request)).rejects.toThrow("timeout"));
      const signals = await Promise.all([first, second]);
      await expect(manager.requestArtifactPreview("local", request)).rejects.toThrow("busy");
      await vi.advanceTimersByTimeAsync(25_000);
      await Promise.all(pending);
      expect(signals.every(s => s.aborted)).toBe(true);
    } finally { vi.useRealTimers(); }
    const next = holdRender();
    const pending = manager.requestArtifactPreview("local", request);
    const signal = await next;
    manager.setExecutionTrustMode(manager.getExecutionTrustMode() === "trusted" ? "sandboxed" : "trusted");
    await expect(pending).rejects.toThrow("unavailable");
    expect(signal.aborted).toBe(true);
  });

  it("validates the reply against the originating socket, request and byte budget", async () => {
    const host = await createEnvWsHost({ peer: "fixture", other: "second" }, { capabilities: [capability], workerEnvIds: ["peer", "other"] });
    const peer = await host.connect("peer", "fixture");
    const other = await host.connect("other", "second");
    const first = await nextRequest(host.manager, peer);
    other.send({ ...first.reply, result: { ...result, views: [{ ...result.views[0], contentWidth: 720 }] } });
    peer.send({ ...first.reply, result });
    await expect(first.pending).resolves.toEqual(result);
    for (const content of [
      { result: mismatched }, { result, extra: "ignored" },
      { result, error: "page produced private text" },
    ]) {
      const { pending, reply } = await nextRequest(host.manager, peer);
      peer.send({ ...reply, ...content });
      await expect(pending).rejects.toThrow(/artifact_preview_(invalid_result|failed)$/);
    }
    const { pending, reply } = await nextRequest(host.manager, peer);
    const raw = JSON.stringify({ ...reply, result });
    peer.sendRaw(" ".repeat(ARTIFACT_PREVIEW_MAX_RESULT - Buffer.byteLength(raw) + 1) + raw);
    await expect(pending).rejects.toThrow("invalid_result");
  });

  it("drops authorization on lease change and during stream-reconnect grace", async () => {
    const host = await createEnvWsHost({ peer: "fixture" }, { capabilities: [capability, STREAM_RESUME_CAPABILITY], workerEnvIds: ["peer"] });
    const peer = await host.connect("peer", "fixture");
    const current = await nextRequest(host.manager, peer);
    const interrupted = expect(current.pending).rejects.toThrow("disconnected");
    peer.ws.terminate();
    await interrupted;
    expect(host.manager.getConnectionState("peer")).toBe("reconnecting");
    expect(host.manager.getEnvDescriptor("peer")?.capabilities).not.toContain(capability);
    await expect(host.manager.requestArtifactPreview("peer", request)).rejects.toThrow();
    const fresh = await host.connect("peer", "fixture");
    const next = await nextRequest(host.manager, fresh);
    host.manager.setDeviceConnectionLease("peer", "next");
    await expect(next.pending).rejects.toThrow("lease");
    expect(host.manager.getEnvDescriptor("peer")?.capabilities).not.toContain(capability);
  });
});
