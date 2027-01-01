import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { describe, expect, it, onTestFinished } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as F from "@kulo/edge-core/test-fixtures";
import * as P from "@kulo/protocol";
import {
  NodeBridgeTunnelBroker,
  createConfiguredNodeBridgeRelayServer,
} from "../packages/bridge-relay/src/adapters/node-server.js";
import { NodeBridgeWebSocket } from "../packages/bridge-relay/src/adapters/node-ws.js";
import { extractAgentDispatchIntent, resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import { MCP_PRESET_CATALOG } from "../packages/hub/src/mcp-presets.js";
import { isTicketWake, relayIsCurrent } from "../packages/hub/src/main-brain-relay.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { resumePrecutoverRemote } from "./helpers/precutover.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { waitFor } from "./helpers/temp-env.js";

const SEAL_SETTING = `k1:${F.fillB64(0x33, true)}`;

async function startMockHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void Promise.resolve(handler(req, Buffer.concat(chunks).toString("utf8"), res)).catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function addRemoteRole(
  hub: Awaited<ReturnType<typeof createHubFixture>>["hub"],
  roleId: string,
  label: string,
  binding: P.ExternalAgentBinding,
) {
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    const clientId = P.externalClientConnectionId(binding);
    doc.externalClients ??= {};
    doc.externalClients[clientId] = {
      ...binding,
      id: clientId,
      label,
      verifiedAt: Date.now(),
      models: [],
      updatedAt: Date.now(),
    };
    doc.roles[roleId] = {
      id: roleId,
      label,
      whenToUse: `Cloud/Remote ${label}`,
      prompt: `Handle tasks with ${label}.`,
      enabled: true,
      externalClientId: clientId,
      external: { ...binding, verifiedAt: Date.now() },
    };
    doc.revisions.roles += 1;
  }, BG);
  await hub.refreshLiveSettings(BG);
}

describe("Kulo Agent Relay — Phase 1 + Phase 2 + Phase 3", () => {
  it("Phase 1: Hub Remote Plane + Tier 0 cloud drivers (Gemini Deep Research, Jules, Manus, Perplexity, A2A) + MCP presets", async () => {
    // 1. Verify Phase 1 MCP presets
    const presetIds = new Set(MCP_PRESET_CATALOG.map((p) => p.id));
    for (const id of ["perplexity", "notebooklm", "google-workspace", "devin-mcp", "coze"]) {
      expect(presetIds.has(id)).toBe(true);
    }

    // 2. Verify routing & availability with ZERO online local Env nodes
    const cloudRoles: Record<string, P.RolePreset> = {
      ...P.defaultRolePresets(),
      "gemini-dr": {
        id: "gemini-dr",
        label: "Gemini Deep Research",
        whenToUse: "Deep research",
        prompt: "Research",
        enabled: true,
        external: { kind: "gemini-deep-research", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub", verifiedAt: 100 },
      },
      "manus-cloud": {
        id: "manus-cloud",
        label: "Manus",
        whenToUse: "Autonomous web tasks",
        prompt: "Run Manus",
        enabled: true,
        external: { kind: "manus", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub", verifiedAt: 100 },
      },
    };
    expect(P.hasAvailableExternalWorker(cloudRoles, {}, new Set())).toBe(true);
    const intentDr = extractAgentDispatchIntent("请让 @Gemini Deep Research 调研 WebGPU 推理现状", cloudRoles, [], {});
    expect(intentDr?.targets[0]?.kind).toBe("gemini-deep-research");
    const chosen = resolveAgentDispatch({
      roles: cloudRoles,
      externalClients: {},
      intent: intentDr,
      onlineEnvIds: new Set(),
      trustedManual: true,
    });
    expect(chosen.role).toBe("gemini-dr");

    // 3. Mock HTTP server implementing all 5 Phase 1 cloud APIs
    let geminiPolls = 0;
    let julesApproved = false;
    let manusWebhookReceivedUrl = "";
    let manusPolls = 0;
    let perplexityPolls = 0;
    let a2aPolls = 0;

    const mockApi = await startMockHttpServer((req, body, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      const json = body ? JSON.parse(body) as Record<string, unknown> : {};

      // Gemini Deep Research (v1beta/interactions)
      if (req.method === "GET" && p === "/gemini/v1beta/models") {
        expect(req.headers["x-goog-api-key"]).toBe("gem-test-key");
        return sendJson(res, 200, { models: [{ name: "models/deep-research-pro-preview-12-2025" }] });
      }
      if (req.method === "POST" && p === "/gemini/v1beta/interactions") {
        expect(json.background).toBe(true);
        return sendJson(res, 200, { id: "inter-101", status: "in_progress" });
      }
      if (req.method === "GET" && p === "/gemini/v1beta/interactions/inter-101") {
        geminiPolls += 1;
        if (geminiPolls < 2) return sendJson(res, 200, { id: "inter-101", status: "in_progress" });
        return sendJson(res, 200, {
          id: "inter-101",
          status: "completed",
          outputs: [{ text: "Gemini Deep Research Report: WebGPU adoption grew 3x." }],
        });
      }

      // Google Jules (v1alpha/sessions)
      if (req.method === "GET" && p === "/jules/v1alpha/sources") {
        expect(req.headers["x-goog-api-key"]).toBe("jules-test-key");
        return sendJson(res, 200, { sources: [{ name: "sources/github/owner/repo" }] });
      }
      if (req.method === "POST" && p === "/jules/v1alpha/sessions") {
        return sendJson(res, 200, { name: "sessions/jules-42", id: "jules-42", state: "AWAITING_PLAN_APPROVAL" });
      }
      if (req.method === "POST" && p === "/jules/v1alpha/sessions/jules-42:approvePlan") {
        julesApproved = true;
        return sendJson(res, 200, {});
      }
      if (req.method === "GET" && p === "/jules/v1alpha/sessions/jules-42") {
        if (!julesApproved) {
          return sendJson(res, 200, { name: "sessions/jules-42", state: "AWAITING_PLAN_APPROVAL" });
        }
        return sendJson(res, 200, {
          name: "sessions/jules-42",
          state: "COMPLETED",
          outputs: [{ pullRequest: { url: "https://github.com/owner/repo/pull/99", title: "Fix race" } }],
        });
      }
      if (req.method === "GET" && p === "/jules/v1alpha/sessions/jules-42/activities") {
        return sendJson(res, 200, { activities: [{ planGenerated: { plan: { steps: [{ title: "Patch lock" }] } } }] });
      }

      // Manus v2 Task API
      if (req.method === "GET" && p === "/manus/v2/task.list") {
        expect(req.headers.api_key).toBe("manus-test-key");
        return sendJson(res, 200, { tasks: [] });
      }
      if (req.method === "POST" && p === "/manus/v2/task.create") {
        if (typeof json.webhook_url === "string") manusWebhookReceivedUrl = json.webhook_url;
        return sendJson(res, 200, { task_id: "manus-77", status: "running" });
      }
      if (req.method === "GET" && p === "/manus/v2/task.detail") {
        manusPolls += 1;
        return sendJson(res, 200, {
          task_id: "manus-77",
          status: manusPolls >= 1 ? "completed" : "running",
          output: { text: "Manus deliverable summary", files: [{ name: "notes.md", content: "# Manus Notes" }] },
        });
      }

      // Perplexity Async API
      if (req.method === "POST" && p === "/pplx/async/chat/completions") {
        expect(req.headers.authorization).toBe("Bearer pplx-test-key");
        return sendJson(res, 200, { id: "pplx-88", status: "IN_PROGRESS" });
      }
      if (req.method === "GET" && p === "/pplx/async/chat/completions/pplx-88") {
        perplexityPolls += 1;
        return sendJson(res, 200, {
          id: "pplx-88",
          status: perplexityPolls >= 1 ? "COMPLETED" : "IN_PROGRESS",
          response: {
            choices: [{ message: { content: "Perplexity findings with citations." } }],
            citations: ["https://example.com/report"],
          },
        });
      }

      // A2A AgentCard + JSON-RPC
      if (req.method === "GET" && (p === "/.well-known/agent-card.json" || p === "/a2a/.well-known/agent-card.json")) {
        return sendJson(res, 200, {
          name: "Custom A2A Analyst",
          version: "1.2.0",
          url: `${mockApi.baseUrl}/a2a/rpc`,
          capabilities: { streaming: false },
        });
      }
      if (req.method === "POST" && p === "/a2a/rpc") {
        const rpc = json as { id: string; method: string };
        if (rpc.method === "tasks/send") {
          return sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { id: "a2a-task-1", status: { state: "working" } },
          });
        }
        if (rpc.method === "tasks/get") {
          a2aPolls += 1;
          return sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              id: "a2a-task-1",
              status: {
                state: a2aPolls >= 1 ? "completed" : "working",
                message: { parts: [{ kind: "text", text: "A2A Analysis Complete." }] },
              },
              artifacts: [{
                name: "analysis.txt",
                parts: [{ kind: "file", file: { name: "analysis.txt", mimeType: "text/plain", bytes: Buffer.from("A2A artifact body", "utf8").toString("base64") } }],
              }],
            },
          });
        }
      }
      sendJson(res, 404, { error: `Unhandled mock route: ${req.method} ${p}` });
    });

    const fixture = await createHubFixture({
      enableLocalEnv: false,
      hubInit: { remoteAgentAllowPrivateNetwork: true },
      orchestrator: "Received remote worker result.",
    });
    const { hub } = fixture;

    // Store secrets exclusively in LocalConnectionVault
    await hub.remoteAgents.saveVaultCredential("remote-agent:gemini-dr", { apiKey: "gem-test-key", origin: mockApi.baseUrl });
    await hub.remoteAgents.saveVaultCredential("remote-agent:jules", { apiKey: "jules-test-key", origin: mockApi.baseUrl });
    await hub.remoteAgents.saveVaultCredential("remote-agent:manus", { apiKey: "manus-test-key", origin: mockApi.baseUrl });
    await hub.remoteAgents.saveVaultCredential("remote-agent:pplx", { apiKey: "pplx-test-key", origin: mockApi.baseUrl });

    const geminiBinding: P.ExternalAgentBinding = {
      kind: "gemini-deep-research",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/gemini`,
      credentialRef: "remote-agent:gemini-dr",
      privacyTier: "public_safe",
    };
    const a2aBinding: P.ExternalAgentBinding = {
      kind: "a2a",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/a2a`,
      agentRef: "analyst",
      privacyTier: "public_safe",
    };

    // Origin mismatch protection: key pinned to mockApi.baseUrl must NOT be sent to a different origin!
    await expect(
      hub.remoteAgents.probeBinding({
        ...geminiBinding,
        endpointUrl: "https://evil.example.com",
      }),
    ).rejects.toThrow(/域名与当前接口地址不一致/);

    // Probe valid bindings
    const gemProbe = await hub.remoteAgents.probeBinding(geminiBinding);
    expect(gemProbe.ok).toBe(true);
    const a2aProbe = await hub.remoteAgents.probeBinding(a2aBinding);
    expect(a2aProbe.ok).toBe(true);
    expect(a2aProbe.version).toBe("1.2.0");

    // Resume persisted pre-upgrade Hub tickets for Gemini Deep Research + A2A (zero local Env nodes online!)
    await addRemoteRole(hub, "gemini-dr", "Gemini Deep Research", geminiBinding);
    await addRemoteRole(hub, "a2a-analyst", "Custom A2A Analyst", a2aBinding);

    const drCard = await resumePrecutoverRemote(hub, {
      commandId: "cmd-dr-1",
      title: "Research WebGPU",
      goal: "Summarize WebGPU inference benchmarks",
      scope: "Public benchmarks only",
      role: "gemini-dr",
    });
    expect(drCard.envId).toBe(P.HUB_REMOTE_ENV_ID);

    const a2aCard = await resumePrecutoverRemote(hub, {
      commandId: "cmd-a2a-1",
      title: "A2A Financial Review",
      goal: "Run A2A analyst",
      scope: "Public quarterly report",
      role: "a2a-analyst",
    });

    await waitFor(async () => {
      const snap = await hub.harness.snapshot(KuloStateDoc, BG);
      return snap?.tickets?.[drCard.id]?.status === "ready" && snap?.tickets?.[a2aCard.id]?.status === "ready";
    }, 12_000);

    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.tickets?.[drCard.id]?.latestReport?.deliverable).toContain("WebGPU adoption grew 3x");
    const a2aTicket = state?.tickets?.[a2aCard.id];
    expect(a2aTicket?.latestReport?.deliverable).toContain("A2A Analysis Complete");
    expect(a2aTicket?.latestReport?.attachments?.length).toBeGreaterThanOrEqual(1);

    // Verify Jules approvePlan flow via RemoteAgentService
    const julesBinding: P.ExternalAgentBinding = {
      kind: "google-jules",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/jules`,
      credentialRef: "remote-agent:jules",
      agentRef: "sources/github/owner/repo",
    };
    const jStart = await hub.remoteAgents.request({
      operation: "run",
      binding: julesBinding,
      taskId: "t-jules",
      runEpoch: 1,
      requestId: "req-jules-1",
      prompt: "Fix race condition",
      cwd: "/remote",
    });
    expect(jStart.type === "run" && jStart.run.state).toBe("waiting");
    const jSteer = await hub.remoteAgents.request({
      operation: "steer",
      runId: "req-jules-1",
      prompt: "approve",
    });
    expect(jSteer.type === "run" && jSteer.run.state).toBe("running");
    expect(julesApproved).toBe(true);
    // Force immediate poll by advancing inspect after small wait or direct poll check
    await new Promise((r) => setTimeout(r, 50));
    const jProbe = await hub.remoteAgents.probeBinding(julesBinding);
    expect(jProbe.ok).toBe(true);

    // Verify Perplexity & Manus (including Manus webhook auto-upgrade when public ingress is configured)
    await hub.remoteAgents.configureIngress({
      mode: "custom_https",
      publicBaseUrl: "https://hub-public.example.com",
    });
    const manusBinding: P.ExternalAgentBinding = {
      kind: "manus",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/manus`,
      credentialRef: "remote-agent:manus",
    };
    const mRun = await hub.remoteAgents.request({
      operation: "run",
      binding: manusBinding,
      taskId: "t-manus",
      runEpoch: 1,
      requestId: "req-manus-1",
      prompt: "Draft market overview",
      cwd: "/remote",
    });
    expect(mRun.type === "run" && mRun.run.state).toBe("running");
    expect(manusWebhookReceivedUrl).toBe("https://hub-public.example.com/_bridge/personal/webhook/manus");

    const pplxBinding: P.ExternalAgentBinding = {
      kind: "perplexity",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/pplx`,
      credentialRef: "remote-agent:pplx",
    };
    const pRun = await hub.remoteAgents.request({
      operation: "run",
      binding: pplxBinding,
      taskId: "t-pplx",
      runEpoch: 1,
      requestId: "req-pplx-1",
      prompt: "Latest TypeScript 5.9 features",
      cwd: "/remote",
    });
    expect(pRun.type === "run" && pRun.run.state).toBe("running");
  });

  it("Phase 2: Personal Bridge MCP + Events (Dots attention->park->settle), Grok whsec_ webhook, Muse polling, Workspace Studio, and auth/privacy isolation", async () => {
    const receivedEvents: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const listener = await startMockHttpServer((req, body, res) => {
      receivedEvents.push({ url: req.url ?? "", headers: req.headers, body });
      sendJson(res, 200, { ok: true });
    });

    const fixture = await createHubFixture({
      enableLocalEnv: false,
      http: true,
      hubInit: { remoteAgentAllowPrivateNetwork: true },
      orchestrator: "Got personal bot update.",
    });
    const { hub, server } = fixture;
    const baseUrl = server!.localUrl;

    // Configure ingress pointing to our local Hub HTTP server so signed artifact URLs resolve directly
    await hub.remoteAgents.configureIngress({
      mode: "cloudflare_tunnel",
      publicBaseUrl: baseUrl,
    });

    // Provision Dots, Grok Bot, and Muse accounts via owner API
    const createAccount = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/remote-agents/bridge/accounts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
          origin: baseUrl,
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { account: P.PersonalBridgeAccountView; bearerToken?: string };
    };

    const dotsCreated = await createAccount({
      accountId: "dots:default",
      agentKind: "dots",
      label: "My ChatGPT Dots",
      rotateToken: true,
    });
    expect(dotsCreated.bearerToken?.startsWith("kulo_pb_")).toBe(true);

    const grokSigningSecret = `whsec_${randomBytes(24).toString("base64")}`;
    await hub.remoteAgents.saveVaultCredential("remote-bridge:wh-grok", {
      url: `${listener.baseUrl}/grok-hook`,
      signingSecret: grokSigningSecret,
    });
    const grokCreated = await createAccount({
      accountId: "grok-bot:default",
      agentKind: "grok-bot",
      label: "My Grok Bot",
      rotateToken: true,
      webhookUrl: `${listener.baseUrl}/grok-hook`,
      webhookSecret: grokSigningSecret,
    });

    const museCreated = await createAccount({
      accountId: "muse:default",
      agentKind: "muse",
      label: "My Meta Muse",
      rotateToken: true,
    });

    // Auth Domain Isolation Check 1: Hub admin token MUST be rejected by /_bridge/personal/mcp
    const adminRejected = await fetch(`${baseUrl}/_bridge/personal/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(adminRejected.status).toBe(401);

    // Auth Domain Isolation Check 2: Personal Bridge token MUST be rejected by /api/settings
    const bridgeRejectedOnApi = await fetch(`${baseUrl}/api/settings`, {
      headers: { authorization: `Bearer ${dotsCreated.bearerToken!}` },
    });
    expect(bridgeRejectedOnApi.status).toBe(401);

    const callBridgeMcp = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/_bridge/personal/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 10_000), method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    // Verify all 5 RFC tools exposed over Streamable HTTP MCP
    const toolsRes = await callBridgeMcp(dotsCreated.bearerToken!, "tools/list");
    const toolNames = ((toolsRes.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining([
      "poll_my_tasks", "claim_task", "update_progress", "request_attention", "submit_result",
    ]));

    // --- OpenAI Dots Full Sequence ---
    // 1. Dots subscribes via MCP 2.0 events/subscribe
    const subRes = await callBridgeMcp(dotsCreated.bearerToken!, "events/subscribe", {
      events: ["task.available", "task.cancelled"],
      callback_url: `${listener.baseUrl}/dots-events`,
      signing_secret: "dots-sub-secret-123",
    });
    expect(subRes.result?.subscription_id).toBeTruthy();

    // 2. Register Dots role on Hub Remote Plane and upload a task attachment
    const dotsBinding: P.ExternalAgentBinding = {
      kind: "dots",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      bridgeTransport: "remote_bridge",
      bridgeAccountId: "dots:default",
      privacyTier: "public_safe",
    };
    await addRemoteRole(hub, "dots-remote", "ChatGPT Dots", dotsBinding);
    const inputUpload = hub.uploads.saveUpload({
      name: "travel-brief.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("Prefer direct flights to Tokyo in April.", "utf8"),
      ownerId: "user:test",
    });
    hub.uploads.bindAttachments([inputUpload], `conversation:${Number(hub.rootConversation.id)}`, "user:test");

    const dotsTicket = await resumePrecutoverRemote(hub, {
      commandId: "cmd-dots-1",
      title: "Book Tokyo Flight Options",
      goal: "Find 3 direct flight options and hold the best one",
      scope: "Personal travel assistant",
      role: "dots-remote",
      attachmentIds: [inputUpload.id],
    });

    // 3. Wait for Hub to push `task.available` to Dots's MCP event callback
    await waitFor(() => receivedEvents.some((e) => e.url === "/dots-events"), 5_000);
    const dotsEvent = receivedEvents.find((e) => e.url === "/dots-events")!;
    const dotsEventPayload = JSON.parse(dotsEvent.body) as { event: string; task_id: string; run_id: string };
    expect(dotsEventPayload.event).toBe("task.available");
    expect(dotsEventPayload.task_id).toBe(dotsTicket.id);

    // 4. Dots claims the task and downloads the signed artifact
    const claimRes = await callBridgeMcp(dotsCreated.bearerToken!, "tools/call", {
      name: "claim_task",
      arguments: { task_id: dotsEventPayload.task_id },
    });
    const claimed = JSON.parse(((claimRes.result?.content as Array<{ text: string }>)[0]!).text) as {
      task: P.PersonalBridgeTaskEnvelope;
    };
    expect(claimed.task.taskId).toBe(dotsTicket.id);
    expect(claimed.task.artifacts.length).toBe(1);
    const artDownload = await fetch(claimed.task.artifacts[0]!.url);
    expect(artDownload.status).toBe(200);
    expect(await artDownload.text()).toBe("Prefer direct flights to Tokyo in April.");

    // 5. Dots requests user attention -> ticket parks into waiting(reason="user") with blocked report!
    await callBridgeMcp(dotsCreated.bearerToken!, "tools/call", {
      name: "request_attention",
      arguments: {
        task_id: dotsEventPayload.task_id,
        reason: "waiting_approval",
        detail: "Please confirm booking NH801 ($1,120) in ChatGPT Dots.",
        action_url: "https://chatgpt.com/dots/approval/123",
      },
    });
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[dotsTicket.id];
      return tk?.status === "waiting" && tk.waiting?.reason === "user";
    }, 6_000);

    const parkedTk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[dotsTicket.id];
    expect(parkedTk?.latestReport?.state).toBe("blocked");
    expect(parkedTk?.waiting?.detail).toContain("NH801");

    // 6. User approves in Dots -> Dots submits final result -> parked ticket settles to ready + artifact!
    await callBridgeMcp(dotsCreated.bearerToken!, "tools/call", {
      name: "submit_result",
      arguments: {
        task_id: dotsEventPayload.task_id,
        state: "ready",
        summary: "Booked NH801 direct flight to Tokyo.",
        deliverable: "Confirmation #NH-998811 (Apr 12, NRT).",
        artifacts: [{ name: "itinerary.md", mimeType: "text/markdown", text: "# Tokyo Itinerary\nNH801" }],
      },
    });
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[dotsTicket.id];
      return tk?.status === "ready";
    }, 6_000);

    const settledDots = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[dotsTicket.id];
    expect(settledDots?.latestReport?.deliverable).toContain("NH-998811");
    expect(settledDots?.latestReport?.attachments?.length).toBeGreaterThanOrEqual(1);
    const ready = async () => (await hub.rootConversation.entries({}, 100, undefined, BG)).items
      .find(e => WorkerRelayEntry.is(e) && e.data.ticketId === dotsTicket.id && e.data.state === "ready");
    await waitFor(async () => Boolean(await ready()), 3_000);
    expect((await ready())?.data).toMatchObject({
      runEpoch: settledDots!.runEpoch, relayKey: settledDots!.finalRelay!.key, deliverableRevision: expect.any(String),
      pendingAssets: settledDots!.latestReport!.attachments!.map(a => a.id),
    });
    const remoteWake = `kulo:remote-relay:${dotsTicket.id}:${settledDots!.runEpoch}:${settledDots!.finalRelay!.key}`;
    const cid = Number(hub.rootConversation.id);
    expect(await relayIsCurrent(hub.harness, cid, remoteWake)).toBe(true);
    expect(await relayIsCurrent(hub.harness, cid, remoteWake + "stale")).toBe(false);
    expect(await relayIsCurrent(hub.harness, cid + 1, remoteWake)).toBe(false);
    expect(isTicketWake(remoteWake)).toBe(true);

    // --- Grok Bot Standard Webhooks (`whsec_`) verification ---
    const grokBinding: P.ExternalAgentBinding = {
      kind: "grok-bot",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      bridgeTransport: "remote_bridge",
      bridgeAccountId: "grok-bot:default",
      webhookRef: "remote-bridge:wh-grok",
      privacyTier: "public_safe",
    };
    await addRemoteRole(hub, "grok-remote", "Grok Bot", grokBinding);
    const grokTicket = await resumePrecutoverRemote(hub, {
      commandId: "cmd-grok-1",
      title: "Track X Sentiment",
      goal: "Summarize X posts on Kulo",
      scope: "Public posts",
      role: "grok-remote",
    });

    await waitFor(() => receivedEvents.some((e) => e.url === "/grok-hook"), 5_000);
    const grokHook = receivedEvents.find((e) => e.url === "/grok-hook")!;
    const msgId = String(grokHook.headers["webhook-id"] ?? "");
    const msgTs = String(grokHook.headers["webhook-timestamp"] ?? "");
    const msgSig = String(grokHook.headers["webhook-signature"] ?? "");
    expect(msgId).toBeTruthy();
    expect(msgSig.startsWith("v1,")).toBe(true);
    const keyBytes = Buffer.from(grokSigningSecret.slice("whsec_".length), "base64");
    const expectedSig = `v1,${createHmac("sha256", keyBytes).update(`${msgId}.${msgTs}.${grokHook.body}`).digest("base64")}`;
    expect(msgSig).toBe(expectedSig);

    // Complete Grok ticket via MCP
    const grokPayload = JSON.parse(grokHook.body) as { task_id: string };
    await callBridgeMcp(grokCreated.bearerToken!, "tools/call", { name: "claim_task", arguments: { task_id: grokPayload.task_id } });
    await callBridgeMcp(grokCreated.bearerToken!, "tools/call", {
      name: "submit_result",
      arguments: { task_id: grokPayload.task_id, state: "ready", summary: "Sentiment positive", deliverable: "X sentiment: 92% positive." },
    });
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[grokTicket.id]?.status === "ready", 6_000);

    // --- Meta Muse Pull-only Polling Loop ---
    const museBinding: P.ExternalAgentBinding = {
      kind: "muse",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      bridgeTransport: "remote_bridge",
      bridgeAccountId: "muse:default",
      privacyTier: "public_safe",
    };
    await addRemoteRole(hub, "muse-remote", "Meta Muse", museBinding);
    const museTicket = await resumePrecutoverRemote(hub, {
      commandId: "cmd-muse-1",
      title: "Draft Weekend Plan",
      goal: "Suggest weekend cycling route",
      scope: "Personal",
      role: "muse-remote",
    });
    await waitFor(async () => {
      const poll = await callBridgeMcp(museCreated.bearerToken!, "tools/call", { name: "poll_my_tasks", arguments: {} });
      const data = JSON.parse(((poll.result?.content as Array<{ text: string }>)[0]!).text) as { tasks: Array<{ task_id: string }> };
      return data.tasks.some((t) => t.task_id === museTicket.id);
    }, 5_000);
    await callBridgeMcp(museCreated.bearerToken!, "tools/call", { name: "claim_task", arguments: { task_id: museTicket.id } });
    await callBridgeMcp(museCreated.bearerToken!, "tools/call", {
      name: "update_progress",
      arguments: { task_id: museTicket.id, summary: "Checking trail weather" },
    });
    await callBridgeMcp(museCreated.bearerToken!, "tools/call", {
      name: "submit_result",
      arguments: { task_id: museTicket.id, state: "ready", summary: "Route ready", deliverable: "Coastal 40km loop." },
    });
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[museTicket.id]?.status === "ready", 6_000);

    // --- Google Workspace Studio inbound webhook ---
    await hub.remoteAgents.saveVaultCredential("remote-bridge:inbound:workspace-studio", { secret: "ws-studio-hmac-key" });
    const wsPayload = JSON.stringify({ event: "workspace.flow_completed", summary: "Synced Q4 spreadsheet" });
    const wsSig = createHmac("sha256", "ws-studio-hmac-key").update(wsPayload).digest("hex");
    const wsBad = await fetch(`${baseUrl}/_bridge/personal/webhook/workspace-studio`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kulo-webhook-signature": "sha256=deadbeef" },
      body: wsPayload,
    });
    expect(wsBad.status).toBe(401);
    const wsOk = await fetch(`${baseUrl}/_bridge/personal/webhook/workspace-studio`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kulo-webhook-signature": `sha256=${wsSig}` },
      body: wsPayload,
    });
    expect(wsOk.status).toBe(200);

    // --- Privacy Guard: public_safe hard-blocks PEM keys & known secrets ---
    await expect(
      hub.remoteAgents.request({
        operation: "run",
        binding: museBinding,
        taskId: "t-secret-block",
        runEpoch: 1,
        requestId: "req-secret-block",
        prompt: "Here is my key:\n-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG\n-----END PRIVATE KEY-----",
        cwd: "/remote",
      }),
    ).rejects.toThrow(/私钥|敏感|public_safe/);
  });

  it("Phase 3: Cloud engineering drivers (Claude Managed, Cursor Cloud, Devin) + zero-public-IP Official Relay tunnel end-to-end", async () => {
    let claudeSentMsg = false;
    let cursorFollowUp = false;
    let devinSentMsg = false;

    const mockApi = await startMockHttpServer((req, body, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      const json = body ? JSON.parse(body) as Record<string, unknown> : {};

      // Claude Managed Agents
      if (req.method === "GET" && p === "/anthropic/v1/agents") {
        expect(req.headers["x-api-key"]).toBe("ant-test-key");
        return sendJson(res, 200, { data: [{ id: "agent_01" }] });
      }
      if (req.method === "POST" && p === "/anthropic/v1/sessions") {
        return sendJson(res, 200, { id: "sess-claude-1", status: "running" });
      }
      if (req.method === "POST" && p === "/anthropic/v1/sessions/sess-claude-1/events") {
        claudeSentMsg = true;
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET" && p === "/anthropic/v1/sessions/sess-claude-1") {
        return sendJson(res, 200, { id: "sess-claude-1", status: claudeSentMsg ? "idle" : "running" });
      }
      if (req.method === "GET" && p === "/anthropic/v1/sessions/sess-claude-1/events") {
        return sendJson(res, 200, {
          data: [{ type: "agent.message", content: [{ type: "text", text: "Claude Managed refactoring complete." }] }],
        });
      }

      // Cursor Cloud Agents API v1
      if (req.method === "GET" && p === "/cursor/v1/agents") {
        return sendJson(res, 200, { agents: [] });
      }
      if (req.method === "POST" && p === "/cursor/v1/agents") {
        expect(json.prompt).toBeTruthy();
        return sendJson(res, 200, { id: "cur-agent-1", status: "RUNNING" });
      }
      if (req.method === "POST" && p === "/cursor/v1/agents/cur-agent-1/followup") {
        cursorFollowUp = true;
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET" && p === "/cursor/v1/agents/cur-agent-1") {
        return sendJson(res, 200, {
          id: "cur-agent-1",
          status: cursorFollowUp ? "FINISHED" : "RUNNING",
          summary: "Cursor Cloud PR opened",
          target: { prUrl: "https://github.com/org/app/pull/42" },
        });
      }

      // Devin API v3
      if (req.method === "GET" && p === "/devin/v3/sessions") {
        expect(req.headers.authorization).toBe("Bearer devin-test-key");
        return sendJson(res, 200, { sessions: [] });
      }
      if (req.method === "POST" && p === "/devin/v3/sessions") {
        return sendJson(res, 200, { session_id: "devin-sess-1", url: "https://app.devin.ai/sessions/devin-sess-1", status_enum: "working" });
      }
      if (req.method === "POST" && p === "/devin/v3/sessions/devin-sess-1/message") {
        devinSentMsg = true;
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET" && p === "/devin/v3/sessions/devin-sess-1") {
        return sendJson(res, 200, {
          session_id: "devin-sess-1",
          status_enum: devinSentMsg ? "finished" : "working",
          structured_output: { summary: "Devin migrated tests cleanly." },
        });
      }
      sendJson(res, 404, { error: `Unhandled: ${req.method} ${p}` });
    });

    // Spin up a real standalone @kulo/bridge-relay Node 22 server
    const { server: relayServer, tunnelBroker, store } = await createConfiguredNodeBridgeRelayServer({
      host: "127.0.0.1",
      port: 0,
      databasePath: ":memory:",
      trustProxy: false,
      bridgeEnv: { BRIDGE_SEAL_KEYS: SEAL_SETTING },
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    onTestFinished(async () => {
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      tunnelBroker.stop();
      store.close();
    });
    const relayPort = (relayServer.address() as AddressInfo).port;
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;

    const fixture = await createHubFixture({
      enableLocalEnv: false,
      hubInit: { remoteAgentAllowPrivateNetwork: true },
      orchestrator: "Cloud engineering & relay tasks completed.",
    });
    const { hub } = fixture;

    // 1. Test Phase 3 Cloud Engineering drivers (Claude Managed, Cursor Cloud, Devin)
    await hub.remoteAgents.saveVaultCredential("remote-agent:claude-m", { apiKey: "ant-test-key", origin: mockApi.baseUrl });
    await hub.remoteAgents.saveVaultCredential("remote-agent:cursor-c", { apiKey: "cur-test-key", origin: mockApi.baseUrl });
    await hub.remoteAgents.saveVaultCredential("remote-agent:devin", { apiKey: "devin-test-key", origin: mockApi.baseUrl });

    const claudeBinding: P.ExternalAgentBinding = {
      kind: "claude-managed", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/anthropic`, credentialRef: "remote-agent:claude-m", agentRef: "agent_01",
    };
    const cursorBinding: P.ExternalAgentBinding = {
      kind: "cursor-cloud", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/cursor`, credentialRef: "remote-agent:cursor-c", agentRef: "https://github.com/org/app",
    };
    const devinBinding: P.ExternalAgentBinding = {
      kind: "devin", envId: P.HUB_REMOTE_ENV_ID, executionPlane: "hub",
      endpointUrl: `${mockApi.baseUrl}/devin`, credentialRef: "remote-agent:devin",
    };

    expect((await hub.remoteAgents.probeBinding(claudeBinding)).ok).toBe(true);
    expect((await hub.remoteAgents.probeBinding(cursorBinding)).ok).toBe(true);
    expect((await hub.remoteAgents.probeBinding(devinBinding)).ok).toBe(true);

    const clRun = await hub.remoteAgents.request({
      operation: "run", binding: claudeBinding, taskId: "t-cl", runEpoch: 1, requestId: "req-cl", prompt: "Refactor auth", cwd: "/remote",
    });
    expect(clRun.type === "run" && clRun.run.state).toBe("running");
    await hub.remoteAgents.request({ operation: "steer", runId: "req-cl", prompt: "Add unit tests" });
    expect(claudeSentMsg).toBe(true);

    const cuRun = await hub.remoteAgents.request({
      operation: "run", binding: cursorBinding, taskId: "t-cu", runEpoch: 1, requestId: "req-cu", prompt: "Fix CSS", cwd: "/remote",
    });
    expect(cuRun.type === "run" && cuRun.run.state).toBe("running");
    await hub.remoteAgents.request({ operation: "steer", runId: "req-cu", prompt: "Check dark mode" });
    expect(cursorFollowUp).toBe(true);

    const dvRun = await hub.remoteAgents.request({
      operation: "run", binding: devinBinding, taskId: "t-dv", runEpoch: 1, requestId: "req-dv", prompt: "Migrate tests", cwd: "/remote",
    });
    expect(dvRun.type === "run" && dvRun.run.state).toBe("running");
    await hub.remoteAgents.request({ operation: "steer", runId: "req-dv", prompt: "Run vitest" });
    expect(devinSentMsg).toBe(true);

    // 2. Official relay opt-in guard check
    await expect(
      hub.remoteAgents.configureIngress({
        mode: "official_relay",
        relayUrl: P.DEFAULT_OFFICIAL_BRIDGE_RELAY_URL,
      }),
    ).rejects.toThrow(/officialRelayOptIn/);

    // 3. Connect Hub outbound WSS to live @kulo/bridge-relay (NO local HTTP server exposed!)
    const ingressStatus = await hub.remoteAgents.configureIngress({
      mode: "official_relay",
      relayUrl: relayBaseUrl,
      officialRelayOptIn: true,
    });
    expect(ingressStatus.connected).toBe(true);
    expect(ingressStatus.routeId).toMatch(/^r_/);
    expect(ingressStatus.enforcedPrivacyTier).toBe("public_safe");
    expect(ingressStatus.publicMcpUrl).toBe(`${relayBaseUrl}/b/${ingressStatus.routeId}/mcp`);

    // 4. Verify Relay blocks Hub /api/* paths at edge
    const blockedApi = await fetch(`${relayBaseUrl}/b/${ingressStatus.routeId}/api/settings`);
    expect(blockedApi.status).toBe(403);

    // 5. End-to-end zero-public-IP task flow: Hub -> Ticket -> External Bot calls Relay -> WSS -> Hub Personal Bridge -> Ticket ready!
    const museAcc = await hub.remoteAgents.upsertBridgeAccount({
      accountId: "muse:relay",
      agentKind: "muse",
      label: "Muse via Relay",
      rotateToken: true,
    });
    const museRelayBinding: P.ExternalAgentBinding = {
      kind: "muse",
      envId: P.HUB_REMOTE_ENV_ID,
      executionPlane: "hub",
      bridgeTransport: "remote_bridge",
      bridgeAccountId: "muse:relay",
      privacyTier: "public_safe",
    };
    await addRemoteRole(hub, "muse-relay", "Meta Muse Relay", museRelayBinding);

    const relayTicket = await resumePrecutoverRemote(hub, {
      commandId: "cmd-relay-1",
      title: "Relay E2E Check",
      goal: "Summarize news via zero-public-IP relay",
      scope: "Public safe",
      role: "muse-relay",
    });

    const callRelayMcp = async (method: string, params?: Record<string, unknown>) => {
      const res = await fetch(ingressStatus.publicMcpUrl!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${museAcc.bearerToken!}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result?: Record<string, unknown> };
    };

    let polledTaskId: string | undefined;
    await waitFor(async () => {
      const poll = await callRelayMcp("tools/call", { name: "poll_my_tasks", arguments: {} });
      const data = JSON.parse(((poll.result?.content as Array<{ text: string }>)[0]!).text) as { tasks: Array<{ task_id: string }> };
      polledTaskId = data.tasks.find((t) => t.task_id === relayTicket.id)?.task_id;
      return Boolean(polledTaskId);
    }, 5_000);

    await callRelayMcp("tools/call", { name: "claim_task", arguments: { task_id: polledTaskId! } });
    await callRelayMcp("tools/call", {
      name: "submit_result",
      arguments: {
        task_id: polledTaskId!,
        state: "ready",
        summary: "Completed over bridge-relay tunnel",
        deliverable: "Zero-public-IP relay E2E deliverable OK!",
      },
    });

    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[relayTicket.id]?.status === "ready", 6_000);
    const done = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[relayTicket.id];
    expect(done?.latestReport?.deliverable).toContain("Zero-public-IP relay E2E deliverable OK!");
  });

  it("keeps NodeBridgeTunnelBroker routes live across Hub reconnects and rejects malformed/closed initialHead sockets & Object.prototype bridge account IDs", async () => {
    const mkDuplex = () => new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    const broker = new NodeBridgeTunnelBroker();
    const ws1 = new NodeBridgeWebSocket(mkDuplex());
    broker.attachNodeWebSocket(ws1, { routeId: "r1", hubId: "h1" });
    expect(broker.hasActiveRoute("r1")).toBe(true);

    // Valid Hub reconnect must keep route active on ws2 and close ws1
    const ws2 = new NodeBridgeWebSocket(mkDuplex());
    broker.attachNodeWebSocket(ws2, { routeId: "r1", hubId: "h1" });
    expect([ws1.isClosed, ws2.isClosed, broker.hasActiveRoute("r1")]).toEqual([true, false, true]);

    // Subsequent reconnect must close ws2 cleanly (no orphaned socket)
    const ws3 = new NodeBridgeWebSocket(mkDuplex());
    broker.attachNodeWebSocket(ws3, { routeId: "r1", hubId: "h1" });
    expect([ws2.isClosed, ws3.isClosed, broker.hasActiveRoute("r1")]).toEqual([true, false, true]);

    // Malformed unmasked frame or close frame in initialHead must never evict healthy ws3
    const badUnmasked = new NodeBridgeWebSocket(mkDuplex(), Buffer.from([0x81, 0x00]));
    broker.attachNodeWebSocket(badUnmasked, { routeId: "r1", hubId: "h1" });
    const badClose = new NodeBridgeWebSocket(mkDuplex(), Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
    broker.attachNodeWebSocket(badClose, { routeId: "r1", hubId: "h1" });
    expect([badUnmasked.isClosed, badClose.isClosed, ws3.isClosed, broker.hasActiveRoute("r1")]).toEqual([true, true, false, true]);
    broker.stop();

    // PersonalBridgeManager rejects Object.prototype accountIds on upsertAccount & returns 404 on deleteAccount
    const fx = await createHubFixture();
    const bridge = fx.hub.remoteAgents.bridge;
    for (const protoKey of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__", "prototype"]) {
      await expect(bridge.upsertAccount({ accountId: protoKey, agentKind: "dots" })).rejects.toMatchObject({
        status: 400, code: "invalid_bridge_account_id",
      });
      await expect(bridge.deleteAccount(protoKey)).rejects.toMatchObject({
        status: 404, code: "bridge_account_not_found",
      });
      expect(await bridge.getStoredAccount(protoKey)).toBeUndefined();
    }
  });
});
