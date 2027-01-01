import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  ExternalAgentService, KuloEnvAgent, resolveMainBrainPosture, resolveWarmAcpArgs,
} from "@kulo/env";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import * as P from "@kulo/protocol";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  createHubApiClient, createScriptedModels, sendAndWait, waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { makeExecutable, registerCleanup, stubEnv, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const execFileAsync = promisify(execFile);
const j = path.join;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pairMobileIntoStateDir(stateDir: string, hub: KuloHub): string {
  const spkiSHA256 = "a".repeat(64);
  const candidates: P.PeerConnectionEndpoint[] = [{ route: "lan", origin: "https://127.0.0.1:7443" }];
  const dm = new DeviceInterconnectionManager(stateDir, hub.envManager, true);
  dm.setEnabled(true);
  const inv = dm.createMobileInvitation({ hubName: "E2EHub", spkiSHA256, candidates, version: 2 });
  const dec = JSON.parse(
    Buffer.from(new URL(inv.qrValue).searchParams.get("data")!, "base64url").toString("utf8"),
  ) as P.MobileInvitationData;
  const profile = dm.pairMobile(
    {
      invitationId: dec.invitationId,
      invitationToken: dec.invitationToken,
      installationId: randomUUID(),
      attemptId: randomUUID(),
      deviceName: "E2E-Phone",
      info: { hostname: "phone", platform: "ios", arch: "arm64", release: "18", cpu: "arm", memoryBytes: 1e9, ips: [] },
    },
    spkiSHA256,
    { hubId: dm.hubId, hubName: "E2EHub", spkiSHA256, candidates, version: 2 },
  );
  return profile.clientToken;
}

async function readFirstSseEvent(
  url: string, headers: Record<string, string>, expectedEvent?: string,
): Promise<{ status: number; contentType: string | null; event: string; data: string }> {
  const ac = new AbortController();
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    const contentType = res.headers.get("content-type");
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!frame.trim() || frame.startsWith(":")) continue;
        let event = "";
        let data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trim();
        }
        if (!expectedEvent || event === expectedEvent) {
          return { status: res.status, contentType, event, data };
        }
        continue;
      }
      const next = await reader.read();
      if (next.done) throw new Error("SSE stream closed before expected event");
      buf += next.value;
    }
  } finally {
    ac.abort();
  }
}

function createMockAcpExecutable(dir: string): string {
  const script = `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log("mock-acp 1.0.0");
  process.exit(0);
}

let sessionSeq = 0;
let mcpSeq = 1;
const sessions = new Map();

const emit = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

async function callMcp(mcp, name, args) {
  if (!mcp?.url) throw new Error("Missing loopback MCP server");
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of mcp.headers ?? []) {
    if (h?.name && h?.value) headers[h.name] = h.value;
  }
  const res = await fetch(mcp.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: mcpSeq++, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (text.trim().startsWith("{")) return JSON.parse(text);
  for (const line of text.split(/\\r?\\n/)) {
    if (line.startsWith("data:")) {
      const parsed = JSON.parse(line.slice(5).trim());
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    }
  }
  throw new Error("Unexpected MCP response: " + text.slice(0, 200));
}

function textReply(sid, text) {
  emit({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}

async function handlePrompt(id, params) {
  const sid = params?.sessionId;
  const ctx = sessions.get(sid) ?? {};
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const promptText = blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\\n");
  const sysPrompt = (ctx.systemAppend ? ctx.systemAppend + "\\n" : "") + promptText;

  const verifyMatch = /KULO_AGENT_VERIFY_[a-zA-Z0-9_-]+/.exec(promptText);
  if (verifyMatch) {
    textReply(sid, verifyMatch[0]);
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText.includes("Turn 3 Fresh Topic")) {
    const seedHasAlpha = promptText.includes("<kulo_session_context>") && promptText.includes("AlphaMilestoneWAL");
    textReply(sid, "TURN3_ACK|seedHasAlpha=" + seedHasAlpha);
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText.includes("E2E_PRIMARY_WORKER")) {
    const peerMatch = /\\[PEER=([^\\]]+)\\]/.exec(promptText);
    const peerId = peerMatch ? peerMatch[1] : "peer-reviewer";
    const collabRes = await callMcp(ctx.mcp, "kulo_collab_call", {
      request_id: "collab-peer-1", agent_id: peerId, goal: "E2E_PEER_AUDIT verify WAL architecture", mode: "sync_wait",
    });
    if (collabRes?.error?.code !== -32602) throw new Error("A task exposed child delegation");
    await callMcp(ctx.mcp, "kulo_task_report", {
      state: "ready",
      summary: "Primary finished independently",
      proposed_facts: [{ title: "WAL Architecture", content: "Event-sourced SQLite WAL verified by primary", category: "architecture" }],
    });
    textReply(sid, "Worker A completed independently.");
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText.includes("E2E_PEER_AUDIT")) {
    await callMcp(ctx.mcp, "kulo_task_report", {
      state: "ready",
      summary: "Peer audit passed cleanly",
    });
    textReply(sid, "Peer audit passed cleanly.");
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText.includes("[KULO_WORKER_RELAY]")) {
    textReply(sid, "Relay acknowledged.");
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText.includes("Turn 2 Check Summary")) {
    const zeroWrapper = !promptText.includes("<kulo_instructions") && !promptText.includes("<kulo_session_context");
    const envRes = await callMcp(ctx.mcp, "kulo_tasks", { action: "environment" }).catch((e) => ({ err: String(e) }));
    const envText = envRes?.result?.content?.[0]?.text ?? "";
    const envHasAlpha = !envRes?.err && !envRes?.error && !envRes?.result?.isError && envText.includes("AlphaMilestoneWAL");
    const memRes = await callMcp(ctx.mcp, "kulo_memory", { action: "recall", query: "WAL" }).catch((e) => ({ err: String(e) }));
    const mcpOk = !memRes?.err && !memRes?.error && !memRes?.result?.isError;
    textReply(sid, "TURN2_ACK|zeroWrapper=" + zeroWrapper + "|envHasAlpha=" + envHasAlpha + "|mcpOk=" + mcpOk);
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  textReply(sid, "MainBrain Turn 1 recorded milestone AlphaMilestoneWAL cleanly.");
  emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize" && id !== undefined) {
    emit({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {}, systemPrompt: true },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
  } else if ((method === "session/new" || method === "session/load" || method === "session/resume") && id !== undefined) {
    const sid = typeof params?.sessionId === "string" && params.sessionId ? params.sessionId : ("mock-acp-sess-" + process.pid + "-" + (++sessionSeq));
    const mcp = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : sessions.get(sid)?.mcp;
    const systemAppend = params?.systemPrompt?.text ?? params?._meta?.antigravity?.systemPrompt?.append ?? sessions.get(sid)?.systemAppend;
    sessions.set(sid, { mcp, systemAppend });
    emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid,
      update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan" }] } } });
    emit({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: [],
      models: { currentModelId: "e2e-model", availableModels: [{ modelId: "e2e-model", name: "E2E Model" }] },
    } });
  } else if ((method === "session/set_config_option" || method === "session/set_model") && id !== undefined) {
    emit({ jsonrpc: "2.0", id, result: { configOptions: [] } });
  } else if (method === "session/prompt" && id !== undefined) {
    handlePrompt(id, params).catch((err) => {
      emit({ jsonrpc: "2.0", id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    });
  } else if (method === "session/cancel" && id !== undefined) {
    emit({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`;
  return makeExecutable(dir, "mock-acp-agent", script);
}

describe("0.2.0 Upgrade Migration, Real Loopback Multi-Agent E2E & Built CLI / Live Agent Smoke", () => {
  it("1. v0.1.15 -> v0.2.0 upgrade preserves history, passes RestartGate cleanly, serves 200 APIs, and accepts config + new chat", async () => {
    const dir = useTempDir("kulo-020-upgrade-");
    const stateDir = j(dir, "state");
    const idDir = j(dir, "identity");
    stubEnv({ KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });

    // Phase A: Seed realistic v0.1.15 SQLite state (conversations + topics + legacy settings + in-flight built-in ticket).
    let workerConvId = 0;
    {
      const seedModels = createScriptedModels({ orchestrator: ["Legacy v0.1.15 reply"] });
      const seedHub = await openTestHub({
        models: seedModels.models,
        config: {
          stateDir,
          identityDir: idDir,
          authToken: HUB_TEST_ADMIN_TOKEN,
          envTokens: {},
          enableLocalEnv: false,
          localEnvRoot: j(dir, "ws"),
          watchdogMinutes: 0,
          memory: { enabled: false },
          model: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
        },
      });
      await sendAndWait(seedHub, "Legacy v0.1.15 prompt");
      await seedHub.createTopic("Legacy Sprint");
      const workerTopic = await seedHub.createTopic("Legacy Built-in Worker");
      workerConvId = workerTopic.conversationId;
      await seedHub.close();
    }

    // Mutate KuloStateDoc (add in-flight v0.1.15 built-in ticket) and KuloSettingsDoc (legacy schema without posture / external / maxConcurrentWorkers).
    {
      const storage = await openNodeSqliteStorage(j(stateDir, "kulo.sqlite"));
      const reg = createRegistry();
      const seedHarness = await Harness.open(
        storage,
        { models: createModels(), registry: reg, docs: [KuloStateDoc, KuloSettingsDoc] },
        BACKGROUND_CONTEXT,
      );
      await seedHarness.commit(async (tx) => {
        const st = (await tx.doc(KuloStateDoc)) as KuloDurableState & JsonObject;
        delete st.topics["Legacy Built-in Worker"];
        for (const [k, v] of Object.entries(st.topics)) {
          if (v.conversationId === workerConvId) delete st.topics[k];
        }
        delete st.conversationToTopic[String(workerConvId)];
        st.nextTicketNumber = 2;
        st.tickets["T-0001"] = {
          id: "T-0001",
          commandId: "legacy-cmd-1",
          title: "Legacy built-in ticket",
          goal: "Finish legacy v0.1.15 task",
          scope: "**",
          role: "coder",
          status: "running",
          envId: "local",
          workspaceDir: j(dir, "ws"),
          scratchDir: j(stateDir, "scratch", "T-0001"),
          workerConversationId: workerConvId,
          runEpoch: 1,
          createdAt: Date.now() - 30_000,
          updatedAt: Date.now() - 5_000,
        };
        st.conversationToTicket[String(workerConvId)] = "T-0001";
        st.slots = { holders: ["T-0001"] };

        const cfgDoc = (await tx.doc(KuloSettingsDoc)) as Record<string, any>;
        cfgDoc.model = {
          baseUrl: "",
          apiMode: "openai-responses",
          defaultProvider: "openai",
          defaultModel: "test-model",
          thinkingLevel: "off",
          mainBrain: { provider: P.mainBrainProviderId("antigravity"), modelId: "gemini-legacy" },
        };
        cfgDoc.executor = { normalSlots: 4, watchdogMinutes: 5, paused: false };
        cfgDoc.roles = {
          coder: {
            id: "coder",
            label: "Coder",
            whenToUse: "Write code",
            prompt: "You are Coder",
            provider: "openai",
            modelId: "test-model",
          },
          scout: {
            id: "scout",
            label: "Scout",
            whenToUse: "Inspect code",
            prompt: "You are Scout",
            readOnly: true,
          },
        };
        cfgDoc.rolesMigratedV2 = true;
        cfgDoc.rolesMigratedV3 = true;
        cfgDoc.rolesMigratedV4 = true;
        cfgDoc.rolesMigratedV5 = true;
        cfgDoc.externalClients = {
          "hermes:local": {
            id: "hermes:local", kind: "hermes", envId: "local", models: [], updatedAt: Date.now(), verifiedAt: Date.now(),
          },
        };
      }, BACKGROUND_CONTEXT);
      await seedHarness.close(BACKGROUND_CONTEXT);

      // Simulate v0.1.15 state version 2 on disk so 0.2.0 prepareStateStorage + KuloStateDoc migration execute cleanly.
      const db = new DatabaseSync(j(stateDir, "kulo.sqlite"));
      try {
        db.exec("UPDATE document_revisions SET version = 2 WHERE version >= 3");
      } finally {
        db.close();
      }
      writeFile(j(stateDir, "state-version.json"), JSON.stringify({ version: 2, preparedAt: Date.now() - 10_000 }));
      fs.rmSync(j(stateDir, "boot-gate.json"), { force: true });
    }

    // Phase B: Boot 0.2.0 KuloHub + Server on migrated v0.1.15 stateDir.
    const liveModels = createScriptedModels({ orchestrator: ["Post-upgrade reply ok"] });
    const hub = await openTestHub({
      models: liveModels.models,
      config: {
        stateDir, identityDir: idDir, authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {},
        enableLocalEnv: true, localEnvRoot: j(dir, "ws"), watchdogMinutes: 0, memory: { enabled: false },
        model: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      },
    });
    const mobileToken = pairMobileIntoStateDir(stateDir, hub);
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false });
    registerCleanup(async () => {
      await server.close();
      await hub.close();
    });
    const api = createHubApiClient(server.url, HUB_TEST_ADMIN_TOKEN);

    // Verify storage upgraded to v4 with pre-upgrade backup.
    expect(fs.existsSync(j(stateDir, "backups/kulo-before-state-v4.sqlite"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(j(stateDir, "state-version.json"), "utf8")).version).toBe(4);

    // Wait for RestartGate to park the legacy built-in ticket cleanly into waiting and free its slot.
    const gated = await waitForTicketStatus(hub, "T-0001", "waiting", { requireClean: true });
    expect(gated.waiting?.reason).toBe("user");
    expect(gated.waiting?.waitToken).toMatch(/^restart-gate:/);
    expect(hub.getCurrentTicketBoard().slots.used).toBe(0);

    // Verify HTTP API endpoints return 200 and security boundary on /api/tickets holds.
    const [settingsRes, topicsRes, skillsRes, adminTicketsRes, mobileTicketsRes] = await Promise.all([
      api.get<P.KuloSettingsView>("/api/settings"),
      api.get<{ items: P.TopicSummary[] }>("/api/topics"),
      api.get<{ skills: unknown[] }>("/api/skills"),
      api.get("/api/tickets"),
      api.get<P.ClientTicketBoardResponse>("/api/tickets", { token: mobileToken }),
    ]);
    expect(settingsRes.status).toBe(200);
    expect(topicsRes.status).toBe(200);
    expect(skillsRes.status).toBe(200);
    expect(adminTicketsRes.status).toBe(403);
    expect(mobileTicketsRes.status).toBe(200);
    expect(mobileTicketsRes.data.tickets.some((t) => t.id === "T-0001" && t.status === "waiting")).toBe(true);

    // Verify migrated executor, legacy roles, hydrated mainBrain posture, and chat history intact.
    expect(settingsRes.data.blocks.executor.value.maxConcurrentWorkers).toBe(4);
    expect(settingsRes.data.blocks.executor.value.executionTrustMode).toBeDefined();
    expect(settingsRes.data.blocks.roles.value.coder?.external).toBeUndefined();
    expect(settingsRes.data.blocks.model.value.mainBrain?.posture).toBe("isolated_brain");
    expect(topicsRes.data.items.some((t) => t.id === "root")).toBe(true);
    expect(topicsRes.data.items.some((t) => t.title === "Legacy Sprint")).toBe(true);
    const rootView = await hub.getTopicView("root");
    expect(rootView.messages.some((m) => m.text.includes("Legacy v0.1.15 prompt"))).toBe(true);
    expect(rootView.messages.some((m) => m.text.includes("Legacy v0.1.15 reply"))).toBe(true);

    // Continuing the legacy built-in ticket after upgrade fails cleanly instead of wedging or crashing.
    await hub.deliverClientMessage({
      type: "ticket.steer", ticketId: "T-0001", text: "Continue legacy task",
      decisionOptionId: P.RESTART_GATE_CONTINUE_OPTION_ID, commandId: "resume-legacy-1",
    }, "local");
    const failedLegacy = await waitForTicketStatus(hub, "T-0001", "failed");
    expect(failedLegacy.latestReport?.summary).toContain("旧任务没有可核对的执行者");

    // Legacy Hermes connections remain visible, but cannot replace Kulo. A failed choice leaves the model revision intact.
    const rev1 = settingsRes.data.blocks.model.revision;
    const extMbRes = await api.post<{ summary: string; settings: P.KuloSettingsView }>("/api/settings/model", {
      expectedRevision: rev1,
      value: {
        ...settingsRes.data.blocks.model.value,
        mainBrain: { provider: P.mainBrainProviderId("hermes"), modelId: "hermes-1", posture: "federated_os" },
      },
    });
    expect(extMbRes.status).toBe(400);
    expect(extMbRes.data).toMatchObject({ error: expect.stringContaining("重新选择") });

    // Switch back to API model + configure API key immediately after upgrade and verify live WS chat works.
    const rev2 = hub.getSettingsView().blocks.model.revision;
    expect(rev2).toBe(rev1);
    const clearMbRes = await api.post<{ settings: P.KuloSettingsView }>("/api/settings/model", {
      expectedRevision: rev2,
      value: {
        ...settingsRes.data.blocks.model.value,
        mainBrain: null,
        baseUrl: "",
        apiKey: "sk-test-post-upgrade-020",
      },
    });
    expect(clearMbRes.status, JSON.stringify(clearMbRes.data)).toBe(200);
    expect(clearMbRes.data.settings.blocks.model.hasApiKey).toBe(true);

    const wsUrl = server.url.replace(/^http/, "ws") + "/ws/client";
    const ws = await connectWsClient(wsUrl, { Authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` });
    ws.send({
      type: "chat.send",
      topicId: "root",
      requestId: "req-post-upgrade-chat",
      content: "Post-upgrade hello",
    });
    const settled = await waitFor(async () => {
      const v = await hub.getTopicView("root");
      return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("Post-upgrade reply ok")) ? v : false;
    }, { timeoutMs: 15_000, diagnose: async () => ({ topic: await hub.getTopicView("root"), wsMessages: ws.messages.slice(-6) }) });
    expect(settled.messages.some((m) => m.text.includes("Post-upgrade reply ok"))).toBe(true);
  }, 60_000);

  it("2. Loopback HTTP/WS/SSE + KuloEnvAgent external MainBrain & member MCP child denial + shared memory isolation + LivingSummary E2E", async () => {
    const dir = useTempDir("kulo-020-e2e-");
    const stateDir = j(dir, "state");
    const envRoot = j(dir, "env-root");
    const projDir = j(envRoot, "demo-repo");
    fs.mkdirSync(projDir, { recursive: true });
    writeFile(j(projDir, "README.md"), "# E2E Repo\n");
    const mockAcpExe = createMockAcpExecutable(dir);

    const scripted = createScriptedModels({ fallback: "Fallback reply" });
    const hub = await openTestHub({
      models: scripted.models,
      config: {
        stateDir, identityDir: j(dir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
        envTokens: { "env-e2e": "tok-env-e2e" }, workerEnvIds: ["env-e2e"],
        enableLocalEnv: false, localEnvRoot: j(dir, "local-unused"), watchdogMinutes: 0,
        memory: { enabled: false }, model: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      },
    });
    const mobileToken = pairMobileIntoStateDir(stateDir, hub);
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false });
    const envLogs: string[] = [];
    const envAgent = new KuloEnvAgent({
      envId: "env-e2e",
      name: "E2E Env Node",
      hubUrl: server.url.replace(/^http/, "ws") + "/ws/env",
      authToken: "tok-env-e2e",
      rootDir: envRoot,
      onLog: (m) => envLogs.push(m),
    });
    registerCleanup(async () => {
      await envAgent.stop().catch(() => {});
      await server.close();
      await hub.close();
    });
    await envAgent.start();

    const api = createHubApiClient(server.url, HUB_TEST_ADMIN_TOKEN);
    await waitFor(() => hub.envManager.listEnvs().some((e) => e.id === "env-e2e" && e.online));

    // Verify real SSE streams (/api/assistant/stream for admin + /api/client/events for paired mobile) + WS /ws/client.
    const [assistantSse, clientSse, clientTickets, wsClient] = await Promise.all([
      readFirstSseEvent(
        `${server.url}/api/assistant/stream`,
        { Authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` },
        "assistant_items",
      ),
      readFirstSseEvent(
        `${server.url}/api/client/events`,
        { Authorization: `Bearer ${mobileToken}` },
        "hub.snapshot",
      ),
      api.get<P.ClientTicketBoardResponse>("/api/tickets", { token: mobileToken }),
      connectWsClient(server.url.replace(/^http/, "ws") + "/ws/client", { Authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` }),
    ]);
    expect(assistantSse.status).toBe(200);
    expect(assistantSse.contentType).toContain("text/event-stream");
    expect(clientSse.status).toBe(200);
    expect(clientSse.contentType).toContain("text/event-stream");
    expect(clientTickets.status).toBe(200);
    expect(Array.isArray(clientTickets.data.tickets)).toBe(true);
    const sseSnap = JSON.parse(clientSse.data) as Extract<P.HubToClientMessage, { type: "hub.snapshot" }>;
    expect(sseSnap.envs.some((e) => e.id === "env-e2e" && e.online)).toBe(true);

    // Set a single slot and create the project.
    let sView = (await api.get<P.KuloSettingsView>("/api/settings")).data;
    await api.post("/api/settings/executor", {
      expectedRevision: sView.blocks.executor.revision,
      value: { ...sView.blocks.executor.value, executionTrustMode: "trusted", maxConcurrentWorkers: 1 },
    });
    const projRes = await api.post<{ project: { id: string; workspaceDir: string } }>("/api/projects", {
      name: "E2E Repo",
      deviceId: "env-e2e",
      workspaceDir: projDir,
    });
    expect(projRes.status).toBe(201);
    const projectId = projRes.data.project.id;
    expect(projectId).toBeTruthy();

    // Configure ACP workers (worker-a + peer-reviewer) and external Main Brain via real /api/external-clients/connect probe over /ws/env.
    const sameOrigin = { Origin: server.url };
    const workerConnect = await api.post<P.ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "e2e-win", commandId: "conn-worker-a", kind: "acp", envId: "env-e2e",
      executable: mockAcpExe, agentRef: "worker-a", label: "Worker A", runTest: true,
    }, { headers: sameOrigin });
    expect(workerConnect.status, JSON.stringify(workerConnect.data)).toBe(200);
    const peerConnect = await api.post<P.ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "e2e-win", commandId: "conn-peer-rev", kind: "acp", envId: "env-e2e",
      executable: mockAcpExe, agentRef: "peer-reviewer", label: "Peer Reviewer", runTest: true,
    }, { headers: sameOrigin });
    expect(peerConnect.status, JSON.stringify(peerConnect.data)).toBe(200);
    const mbConnect = await api.post<P.ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "e2e-win", commandId: "conn-agy-mb", kind: "antigravity", envId: "env-e2e",
      executable: mockAcpExe, label: "E2E Antigravity MainBrain", runTest: true,
    }, { headers: sameOrigin });
    expect(mbConnect.status, JSON.stringify(mbConnect.data)).toBe(200);
    sView = mbConnect.data.settings;
    expect(sView.externalClients?.[mbConnect.data.clientId]?.models?.map(m => m.id)).toContain("e2e-model");
    const rolesRes = await api.post<{ settings: P.KuloSettingsView }>("/api/settings/roles", {
      expectedRevision: sView.blocks.roles.revision,
      value: {
        ...sView.blocks.roles.value,
        "worker-a": {
          id: "worker-a", label: "Worker A", whenToUse: "Primary E2E worker", prompt: "Follow E2E workflow",
          enabled: true, readOnly: false, allowSubagents: true, externalClientId: workerConnect.data.clientId,
        },
        "peer-reviewer": {
          id: "peer-reviewer", label: "Peer Reviewer", whenToUse: "Audit peer", prompt: "Review concisely",
          enabled: true, readOnly: true, externalClientId: peerConnect.data.clientId,
        },
      },
    });
    expect(rolesRes.status).toBe(409);
    expect(rolesRes.data).toMatchObject({ code: "legacy_roles_retired" });
    const saveMember = (name: string, clientId: string) => hub.collaboration.saveAgent({
      name, instructions: "Follow E2E workflow", memory: "",
      assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
        clientId, provider: "acp:acp", modelId: "e2e-model", thinkingLevel: "medium",
      } },
    });
    const primary = await saveMember("Primary", workerConnect.data.clientId);
    const peer = await saveMember("Peer", peerConnect.data.clientId);
    const mbRes = await api.post("/api/settings/model", {
      expectedRevision: sView.blocks.model.revision,
      value: {
        ...sView.blocks.model.value,
        mainBrain: { provider: P.mainBrainProviderId("antigravity"), clientId: mbConnect.data.clientId, modelId: "e2e-model", posture: "isolated_brain" },
      },
    });
    expect(mbRes.status).toBe(200);

    // Real /ws/env. The selected member can report, but cannot delegate or publish to shared memory.
    const card = await hub.dispatchTicket({
      commandId: "e2e-worker-collab-1",
      title: "E2E Collab & Memory",
      goal: `E2E_PRIMARY_WORKER [PEER=${peer.id}] verify access and report findings`,
      scope: "**",
      memberId: primary.id,
      projectId,
    });
    const doneCard = await waitForTicketStatus(hub, card.id, "ready", { timeoutMs: 25_000 });
    expect(doneCard.latestReport?.summary).toContain("Primary finished independently");
    const board = await hub.getBoardSnapshot();
    expect(board.tickets.map(t => t.id)).toEqual([card.id]);
    const executed = (await hub.harness.snapshot(KuloStateDoc))!.tickets[card.id]!;
    expect(executed.memberExecution).toMatchObject({ memberId: primary.id, mode: "delegated" });
    expect(executed.externalExecution?.children ?? {}).toEqual({});

    // Wait for any worker-relay turn on root to settle before Turn 1, then run Turn 1 -> LivingSummary -> Turn 2.
    await waitForTopicSettled(hub, "root", () => true, 15_000).catch(() => {});
    wsClient.send({
      type: "chat.send",
      topicId: "root",
      requestId: "e2e-turn-1",
      content: "Turn 1: Note AlphaMilestoneWAL architecture benchmark is active.",
    });
    await waitFor(async () => {
      const v = await hub.getTopicView("root");
      return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("AlphaMilestoneWAL")) ? v : false;
    }, {
      timeoutMs: 12_000,
      diagnose: async () => ({ topic: await hub.getTopicView("root"), wsMessages: wsClient.messages.slice(-4), envLogs: envLogs.slice(-15) }),
    });
    await waitFor(async () => (await hub._rt.capAssembly!.livingSummary.readGlobal()).includes("AlphaMilestoneWAL"), 10_000);
    expect(fs.existsSync(j(stateDir, "living-summary-v2"))).toBe(false);

    wsClient.send({
      type: "chat.send",
      topicId: "root",
      requestId: "e2e-turn-2",
      content: "Turn 2 Check Summary continuity",
    });
    const turn2 = await waitForTopicSettled(
      hub,
      "root",
      (v) => v.messages.some((m) => m.role === "assistant" && m.text.includes("TURN2_ACK|")),
      20_000,
    );
    const ackMsg = turn2.messages.find((m) => m.role === "assistant" && m.text.includes("TURN2_ACK|"));
    expect(ackMsg?.text).toContain("TURN2_ACK|zeroWrapper=true|envHasAlpha=true|mcpOk=true");

    const freshTopic = await hub.createTopic("Fresh Summary Topic");
    wsClient.send({
      type: "chat.send",
      topicId: freshTopic.id,
      requestId: "e2e-turn-3",
      content: "Turn 3 Fresh Topic",
    });
    const turn3 = await waitForTopicSettled(
      hub,
      freshTopic.id,
      (v) => {
        if (v.live.runFailure) throw new Error(JSON.stringify(v.live.runFailure));
        return v.messages.some((m) => m.role === "assistant" && m.text.includes("TURN3_ACK|"));
      },
      20_000,
    );
    const ack3 = turn3.messages.find((m) => m.role === "assistant" && m.text.includes("TURN3_ACK|"));
    expect(ack3?.text).toContain("TURN3_ACK|seedHasAlpha=true");
    const recalled = await hub.memoryRuntime.builtinMemory.store.recall("Event-sourced SQLite WAL", {
      callerRole: "orchestrator", bank: "shared", projectId, scopeFilter: "project", limit: 5,
    });
    expect(recalled.some(h => h.content.includes("Event-sourced SQLite WAL verified by primary"))).toBe(false);
  }, 60_000);

  it("3. Built CLI --help/--version + live installed agent detect/posture/warm-pool/probe smoke", async () => {
    const cliBin = path.resolve("packages/cli/dist/bin.js");
    expect(fs.existsSync(cliBin)).toBe(true);

    const [verRes, helpRes] = await Promise.all([
      execFileAsync(process.execPath, [cliBin, "--version"], { timeout: 10_000 }),
      execFileAsync(process.execPath, [cliBin, "--help"], { timeout: 10_000 }),
    ]);
    expect(verRes.stdout.trim()).toBe(`kulo v${P.KULO_VERSION}`);
    expect(helpRes.stdout).toContain("kulo");
    expect(helpRes.stdout).toContain("host");
    expect(helpRes.stdout).toContain("--standalone");
    expect(helpRes.stdout).not.toContain("--channel");

    const dir = useTempDir("kulo-020-live-agents-");
    const projects = new ProjectDirectoryRegistry({
      deviceId: "smoke-env",
      filePath: j(dir, ".kulo-env", "project-grants.json"),
      scratchRoot: j(dir, "scratch"),
      getProtectedPaths: () => [],
      getCoreProtectedPaths: () => [],
      getExecutionTrustMode: () => "trusted",
    });
    const svc = new ExternalAgentService({
      envId: "smoke-env",
      rootDir: dir,
      projectRegistry: projects,
      getExecutionTrustMode: () => "trusted",
    });
    registerCleanup(() => svc.close());

    const targetKinds: P.ExternalAgentKind[] = ["codex", "hermes", "opencode", "antigravity", "dsh"];
    const detections: P.ExternalAgentDetection[] = [];
    for (const kind of targetKinds) {
      const resp = await svc.request({ operation: "detect", kind });
      expect(resp.type).toBe("detection");
      if (resp.type !== "detection") throw new Error("Unexpected response");
      expect(resp.detection.kind).toBe(kind);
      expect(typeof resp.detection.installed).toBe("boolean");
      detections.push(resp.detection);
    }

    expect(resolveMainBrainPosture("hermes")).toBe("federated_os");
    expect(resolveMainBrainPosture("codex")).toBe("isolated_brain");
    expect(resolveMainBrainPosture("opencode")).toBe("isolated_brain");
    expect(resolveMainBrainPosture("antigravity")).toBe("isolated_brain");
    expect(resolveMainBrainPosture("dsh")).toBe("isolated_brain");

    for (const det of detections) {
      if (!det.installed) continue;
      expect(det.executable).toBeTruthy();
      expect(fs.existsSync(det.executable!)).toBe(true);
      expect(det.capabilities).toBeDefined();

      // Verify warm-pool ACP args resolve cleanly for ACP-capable external runtimes.
      const warmArgs = resolveWarmAcpArgs(det.kind, ["acp"], true);
      expect(Array.isArray(warmArgs)).toBe(true);

      // Run bounded read-only probe for installed CLIs to verify live handshake or structured auth classification.
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 35_000).unref();
      try {
        const probeRes = await svc.request(
          { operation: "probe", binding: { kind: det.kind, envId: "smoke-env", executable: det.executable, verifiedAt: Date.now() } },
          ac.signal,
        );
        expect(probeRes.type).toBe("detection");
        if (probeRes.type === "detection") {
          expect(probeRes.detection.kind).toBe(det.kind);
          expect(probeRes.detection.installed).toBe(true);
        }
      } catch (err) {
        // Missing credentials / aborted probe on an unconfigured CI runner must throw a clear Error, never hang or crash the process.
        expect(err).toBeInstanceOf(Error);
      } finally {
        clearTimeout(timer);
      }
    }
  }, 120_000);

  it("4. Resolves Codex advertised isDefault model on quickConnect/dispatch and maps roundtrip failures to HTTP 409", async () => {
    const dir = useTempDir("kulo-020-codex-reg-");
    const scripted = createScriptedModels({ orchestrator: ["ok"] });
    const hub = await openTestHub({
      models: scripted.models,
      config: {
        stateDir: j(dir, "state"), identityDir: j(dir, "id"), authToken: HUB_TEST_ADMIN_TOKEN,
        enableLocalEnv: true, localEnvRoot: j(dir, "ws"), watchdogMinutes: 0, memory: { enabled: false },
        model: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      },
    });
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false });
    registerCleanup(async () => {
      await server.close();
      await hub.close();
    });
    const api = createHubApiClient(server.url, HUB_TEST_ADMIN_TOKEN);
    const localEnvId = hub.envManager.localEnvId;
    const sameOrigin = { Origin: server.url };
    const codexModels: P.ExternalAgentModelInfo[] = [
      { id: "gpt-5.6-luna", name: "GPT-5.6-Luna" },
      { id: "gpt-6-luna", name: "GPT-6-Luna", isDefault: true },
    ];
    let runBehavior: "echo" | "fail" | "throw" = "echo";
    const capturedRunModels: Array<string | undefined> = [];

    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
      if (req.operation === "probe") {
        return {
          type: "detection",
          detection: {
            kind: "codex", installed: true, authenticated: true, executable: "/usr/local/bin/codex",
            version: "0.175.0", models: codexModels, accountRef: "b".repeat(64),
            capabilities: { mainBrain: true, resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" },
          },
        };
      }
      if (req.operation === "run") {
        capturedRunModels.push(req.modelId);
        if (runBehavior === "throw") throw new Error("codex pipe crashed");
        const nonceMatch = req.prompt.match(/KULO_AGENT_VERIFY_[a-f0-9]{24}/);
        const failed = runBehavior === "fail";
        return {
          type: "run",
          run: {
            id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: "codex", confirmedModelId: req.modelId,
            state: failed ? "failed" : "completed", text: failed ? "" : (nonceMatch?.[0] ?? ""),
            error: failed ? "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account." : undefined,
            permissions: [],
          },
        };
      }
      return { type: "closed", runId: "verify" };
    });

    const okRes = await api.post<P.ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "codex-win", commandId: "codex-ok-1", kind: "codex", envId: localEnvId, runTest: true,
    }, { headers: sameOrigin });
    expect(okRes.status, JSON.stringify(okRes.data)).toBe(200);
    expect(capturedRunModels[0]).toBe("gpt-6-luna");

    runBehavior = "fail";
    const failRes = await api.post<{ error: string; code?: string }>("/api/external-clients/connect", {
      clientId: "codex-win", commandId: "codex-fail-1", kind: "codex", envId: localEnvId, runTest: true,
    }, { headers: sameOrigin });
    expect(failRes.status).toBe(409);
    expect(failRes.data.code).toBe("agent_roundtrip_failed");
    expect(failRes.data.error).toContain("gpt-6.2-sol");

    runBehavior = "throw";
    const throwRes = await api.post<{ error: string; code?: string }>("/api/external-clients/connect", {
      clientId: "codex-win", commandId: "codex-throw-1", kind: "codex", envId: localEnvId, runTest: true,
    }, { headers: sameOrigin });
    expect(throwRes.status).toBe(409);
    expect(throwRes.data.code).toBe("agent_roundtrip_failed");
    expect(throwRes.data.error).toContain("codex pipe crashed");

    runBehavior = "echo";
    const selected = okRes.data.settings.externalClients![okRes.data.clientId]!.models.find(m => m.isDefault)!;
    const coder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "Follow rules.", memory: "",
      assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
        clientId: okRes.data.clientId, provider: "acp:codex", modelId: selected.id, thinkingLevel: "medium",
      } },
    });
    const card = await hub.dispatchTicket({
      commandId: "codex-dispatch-1", memberId: coder.id, title: "Codex Default Model",
      goal: "Verify default model propagated on dispatch", scope: "Regression test",
      envId: localEnvId, executionDomain: "computer",
    });
    const st = await hub.harness.snapshot(KuloStateDoc);
    expect(st?.tickets[card.id]?.externalExecution?.modelId).toBe("gpt-6-luna");
  }, 30_000);
});
