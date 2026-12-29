import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ContextView, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { EnvNodeDescriptor, ExternalClientConnection, RolePreset } from "@kulo/protocol";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { KuloCapabilitiesDoc } from "../packages/hub/src/capabilities.js";
import { capturePreferences } from "../packages/hub/src/memory-preferences.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { formatMainBrainLocalTimestamp } from "../packages/hub/src/prompts/main-brain-acp.js";
import { VOICE_FALLBACK_INSTRUCTIONS, buildVoiceCallInstructions } from "../packages/hub/src/prompts/surfaces.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import {
  persistVoiceCallSummary, persistVoiceFact, persistVoiceTranscript, resolveBoundVoiceConversation,
} from "../packages/hub/src/voice-call-summary.js";
import { createVoiceContext, estimateVoiceInstructionTokens } from "../packages/hub/src/voice-context.js";
import { KuloWorkingMemoryDoc, upsertWorkingMemoryRecord, computeMemoryFingerprint } from "../packages/hub/src/working-memory.js";
import { createHubFixture, seedKuloTicket, sendAndWait, type HubFixture } from "./helpers/hub-harness.js";

const redact = (t: string) => t.replaceAll("vault-secret-val", "[redacted]");
const cid = (hex: string) => `call_${hex.repeat(32).slice(0, 32)}`;

function makeEnv(patch: Partial<EnvNodeDescriptor> & Pick<EnvNodeDescriptor, "id" | "name">): EnvNodeDescriptor {
  return {
    kind: "local",
    platform: "darwin",
    arch: "arm64",
    online: true,
    rootDir: "/Users/private/secret-workspace",
    capabilities: ["worker", "agent-browser", "agent-desktop"],
    ...patch,
  };
}

async function seedProject(f: HubFixture, id: string, name: string, deviceId = "local") {
  await f.hub.harness.commit(async (tx) => {
    const p = await tx.doc(KuloProjectsDoc);
    p.projects[id] = {
      id, name, deviceId, workspaceDir: f.localEnvRoot, directoryId: `dir-${id}`,
      revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1, notes: "",
    };
  }, BG);
}

describe("Voice startup context injection", () => {
  it("injects formatted local date/time/weekday/timezone using opts.now and mode-neutral instructions", async () => {
    const fixedMs = Date.UTC(2026, 11, 21, 8, 30, 0);
    const expectedTs = formatMainBrainLocalTimestamp(fixedMs);

    const neutral = buildVoiceCallInstructions({ agentName: "Kulo", personaSections: [], recalledMemory: "none", currentTime: expectedTs });
    expect(neutral).toContain("in a live call");
    expect(neutral).not.toContain("in a live voice call");
    expect(neutral).toContain(`Current local time: ${expectedTs}`);
    expect(VOICE_FALLBACK_INSTRUCTIONS).toContain("in a live call");
    expect(VOICE_FALLBACK_INSTRUCTIONS).not.toContain("You are Kulo");
    expect(VOICE_FALLBACK_INSTRUCTIONS).not.toContain("in a live voice call");

    const video = buildVoiceCallInstructions({ agentName: "Kulo", liveMode: "video", personaSections: [], recalledMemory: "none" });
    expect(video).toContain("in a live video call");
    const voice = buildVoiceCallInstructions({ agentName: "Kulo", liveMode: "voice", personaSections: [], recalledMemory: "none" });
    expect(voice).toContain("in a live voice call");

    const f = await createHubFixture({ enableLocalEnv: false });
    const target = (await resolveBoundVoiceConversation(f.hub.harness, Number(f.hub.rootConversation.id), false, BG))!;
    const vc = await createVoiceContext({
      conversation: target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, now: () => fixedMs,
    }, BG);
    expect(vc.instructions).toContain(`Current local time: ${expectedTs}`);
  });

  it("injects real working memory snapshot and redacted operational awareness while respecting mask.paused", async () => {
    const f = await createHubFixture({ enableLocalEnv: false });
    const rootCid = Number(f.hub.rootConversation.id);
    const topic = await f.hub.createTopic("project-call");
    await seedProject(f, "proj-alpha", "Alpha vault-secret-val");
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![topic.id]!.projectId = "proj-alpha";
      const wm = await tx.doc(KuloWorkingMemoryDoc);
      upsertWorkingMemoryRecord(wm, {
        id: "wm-1", bucketId: "project:proj-alpha", category: "commitment", evidenceLevel: "user_decision",
        status: "active", date: "2026-12-20", summary: "本周五前完成语音续接验证并通知测试组",
        fingerprint: computeMemoryFingerprint("commitment", "本周五前完成语音续接验证并通知测试组"),
        provenance: { conversationId: topic.conversationId, topicId: topic.id, projectId: "proj-alpha" },
        createdAt: 1000, updatedAt: 2000,
      });
      upsertWorkingMemoryRecord(wm, {
        id: "wm-forgotten", bucketId: "project:proj-alpha", category: "fact", evidenceLevel: "user_decision",
        status: "active", date: "2026-12-20", summary: "已遗忘的机密代号蓝鲸计划",
        fingerprint: computeMemoryFingerprint("fact", "已遗忘的机密代号蓝鲸计划"),
        provenance: { conversationId: topic.conversationId, topicId: topic.id, projectId: "proj-alpha" },
        createdAt: 1000, updatedAt: 2001,
      });
      const pers = await tx.doc(PersonalityDoc);
      pers.forgottenTerms = [{ term: "蓝鲸计划", normalized: "蓝鲸计划", addedAt: 1 }];
      const caps = await tx.doc(KuloCapabilitiesDoc);
      caps.capabilities["img-1"] = {
        id: "img-1", name: "Image", kind: "image", adapter: "openai-image", modelId: "gpt-image-1",
        connectionId: "conn-1", enabled: true, isDefault: true, allowTaskGeneration: true, maxOutputs: 1,
        revision: 1, createdAt: 1, updatedAt: 1,
      };
      const asst = await tx.doc(AssistantDoc);
      asst.enabled = true;
      asst.spark = { enabled: true };
      asst.lark = { enabled: true, selectedProfiles: ["work"] };
      asst.homeAssistant = { enabled: true };
      asst.appleHealth = { enabled: true, aiAccessEnabled: false, retentionDays: 90, allowedCategories: [] };
    }, BG);

    const target = (await resolveBoundVoiceConversation(f.hub.harness, topic.conversationId, false, BG))!;
    const envs: EnvNodeDescriptor[] = [
      makeEnv({ id: "local", name: "Mac Studio", kind: "local", platform: "darwin", online: true }),
      makeEnv({ id: "remote-1", name: "Linux Box", kind: "remote", platform: "linux", online: true, capabilities: ["worker-isolation"] }),
      makeEnv({ id: "phone-1", name: "REDMI K90", kind: "remote", executionKind: "native-device", platform: "android", online: true, capabilities: ["android-device"], android: { enabled: true } }),
      makeEnv({ id: "offline-1", name: "Offline Server", kind: "remote", platform: "linux", online: false }),
    ];
    const roles: Record<string, RolePreset> = {
      coder: { id: "coder", label: "Coder", prompt: "", whenToUse: "", readOnly: false, enabled: true },
    };
    const externalClients: Record<string, ExternalClientConnection> = {
      "ext-1": { id: "ext-1", kind: "codex", envId: "local", verifiedAt: 1000 } as ExternalClientConnection,
      "ext-unverified": { id: "ext-unverified", kind: "claude-code", envId: "local" } as ExternalClientConnection,
    };

    const vc = await createVoiceContext({
      conversation: target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, projectScope: "proj:proj-alpha:1",
      envs, localEnvId: "local", roles, externalClients,
      webSearchAvailable: true,
      connectedApps: ["Linear", "GitHub sk-live-secret-token-1234567890abcdef"],
    }, BG);

    // Working memory snapshot injected, forgotten term excluded
    expect(vc.instructions).toContain("Working Memory Ledger");
    expect(vc.instructions).toContain("本周五前完成语音续接验证并通知测试组");
    expect(vc.instructions).not.toContain("蓝鲸计划");

    // Operational awareness: bound project, online devices only, capabilities, redacted secrets, no rootDir
    expect(vc.instructions).toContain("## Active Scope & Backend Capabilities");
    expect(vc.instructions).toContain('bound to "Alpha [redacted]"');
    expect(vc.instructions).toContain("Mac Studio (macOS, local)");
    expect(vc.instructions).toContain("Linux Box (linux)");
    expect(vc.instructions).toContain("REDMI K90 (Android)");
    expect(vc.instructions).not.toContain("Offline Server");
    expect(vc.instructions).not.toContain("/Users/private/secret-workspace");
    expect(vc.instructions).toContain("web search");
    expect(vc.instructions).toContain("local & remote execution");
    expect(vc.instructions).not.toMatch(/external agents|Codex|workers/i);
    expect(vc.instructions).not.toContain("Claude Code");
    expect(vc.instructions).toContain("browser automation");
    expect(vc.instructions).toContain("desktop automation");
    expect(vc.instructions).toContain("Android device control");
    expect(vc.instructions).toContain("media generation (image)");
    expect(vc.instructions).toContain("Spark Mail");
    expect(vc.instructions).toContain("Lark/Feishu");
    expect(vc.instructions).toContain("Home Assistant / Mi Home");
    expect(vc.instructions).not.toContain("Apple Health");
    expect(vc.instructions).toContain("Linear");
    expect(vc.instructions).not.toContain("vault-secret-val");
    expect(vc.instructions).not.toContain("sk-live-secret-token");

    // Ungrouped root topic reports ungrouped scope
    const rootTarget = (await resolveBoundVoiceConversation(f.hub.harness, rootCid, false, BG))!;
    const rootVc = await createVoiceContext({
      conversation: rootTarget.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, envs, localEnvId: "local",
    }, BG);
    expect(rootVc.instructions).toContain("No fixed working directory");

    // Failover pause suppresses working memory and operational context
    await f.hub.harness.commit(async (tx) => {
      (await tx.doc(BuiltinMemoryDoc)).unverifiedReplica = "pending";
    }, BG);
    const pausedVc = await createVoiceContext({
      conversation: target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, projectScope: "proj:proj-alpha:1",
      envs, localEnvId: "local", webSearchAvailable: true, connectedApps: ["Linear"],
    }, BG);
    expect(pausedVc.instructions).not.toContain("本周五前完成语音续接验证");
    expect(pausedVc.instructions).not.toContain("## Active Scope & Backend Capabilities");
    expect(pausedVc.instructions).toContain("Personal history is paused after failover");
    expect(pausedVc.instructions).toContain("Current local time:");
  });

  it("reports memory and history settings independently without probing the archive in a call", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const memory = hub.memoryRuntime.builtinMemory;
    const { history } = memory;
    const search = vi.spyOn(history, "search");
    const recall = vi.fn(async () => ({ privateText: "", sharedText: "" }));
    const target = (await resolveBoundVoiceConversation(hub.harness, Number(hub.rootConversation.id), false, BG))!;
    const context = async () => (await createVoiceContext({
      conversation: target.conversation, harness: hub.harness, state: await hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", liveMode: "video", redact, builtinMemoryRecall: recall,
    }, BG)).instructions;
    const on = await context();
    expect(on).toContain("History search is enabled for authorized messages");
    expect(on).toContain("No notes loaded at call startup");
    expect(on).toContain("Never delegate just to check access");

    await history.setEnabled(false, (await history.options()).revision);
    const noHistory = await context();
    expect(noHistory).toContain("Built-in long-term memory is active");
    expect(noHistory).toContain("History search is unavailable");
    expect(noHistory).not.toContain("History search is enabled");

    await memory.setEnabled(false, (await memory.getStateView()).revision);
    recall.mockClear();
    const off = await context();
    expect(off).toContain("Long-term memory is currently disabled");
    expect(off).not.toContain("History search is enabled");
    expect(recall).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("supports cold-start and Chinese memory recall in recallForVoice with strict scope, clearEpoch, and forgotten-term guards", async () => {
    const f = await createHubFixture({ enableLocalEnv: false, fallback: "收到偏好" });
    const bm = f.hub.memoryRuntime.builtinMemory;
    const rootCid = Number(f.hub.rootConversation.id);
    const topicA = await f.hub.createTopic("topic-a");
    const topicB = await f.hub.createTopic("topic-b");
    await seedProject(f, "proj-a", "项目A");
    await seedProject(f, "proj-b", "项目B");
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![topicA.id]!.projectId = "proj-a";
      st.topics![topicB.id]!.projectId = "proj-b";
    }, BG);

    // Capture a confirmed preference on root conversation
    await sendAndWait(f.hub, "以后回答都尽量简洁，不要用复杂术语");
    await capturePreferences({ harness: f.hub.harness, memory: bm, redact }, rootCid);

    // Retain Chinese memories across global, proj-a (private & shared), and proj-b (private & shared)
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(rootCid) },
      bank: "private", scope: "global", category: "fact", callId: "c-global-1",
      content: "用户叫林深，平时习惯直接用中文沟通",
    }, BG);
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(rootCid) },
      bank: "private", scope: "global", category: "fact", callId: "c-global-secret",
      content: "用户常去的咖啡馆叫山丘咖啡",
    }, BG);
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(topicA.conversationId), projectId: "proj-a" },
      bank: "private", scope: "project", category: "decision", callId: "c-proja-priv",
      content: "项目A决定采用 WebRTC 低延迟通道",
    }, BG);
    await bm.retainFromTool({
      caller: { role: "worker", conversationId: String(topicA.conversationId), projectId: "proj-a", ticketId: "T-A1" },
      bank: "shared", scope: "project", category: "fact", callId: "c-proja-shared",
      content: "项目A共享笔记：构建入口是 pnpm build",
    }, BG);
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(topicB.conversationId), projectId: "proj-b" },
      bank: "private", scope: "project", category: "decision", callId: "c-projb-priv",
      content: "项目B机密架构：只允许项目B看到",
    }, BG);
    await bm.retainFromTool({
      caller: { role: "worker", conversationId: String(topicB.conversationId), projectId: "proj-b", ticketId: "T-B1" },
      bank: "shared", scope: "project", category: "fact", callId: "c-projb-shared",
      content: "项目B共享笔记：内部端口 9999",
    }, BG);

    // 1. Cold-start blank query & chitchat & old generic English query all recall Chinese memories + preferences
    for (const q of ["", "你好", "喂，能听到我说话吗？", "User preferred name, background, durable preferences, and working context"]) {
      const rRoot = await bm.recallForVoice({ conversationId: rootCid, query: q }, BG);
      expect(rRoot.privateText, `query=${q}`).toContain("林深");
      expect(rRoot.privateText, `query=${q}`).toContain("简洁");
      expect(rRoot.privateText, `query=${q}`).not.toContain("项目A决定");
      expect(rRoot.privateText, `query=${q}`).not.toContain("项目B机密");
      expect(rRoot.sharedText, `query=${q}`).toBe("");
    }

    // 2. Unmatched substantive Chinese query also falls back instead of returning empty
    const rMiss = await bm.recallForVoice({ conversationId: rootCid, query: "今天外面是不是下大雨了" }, BG);
    expect(rMiss.privateText).toContain("林深");

    // 3. Project A cold-start sees global + Project A private & shared, NEVER Project B
    const rProjA = await bm.recallForVoice({ conversationId: topicA.conversationId, projectId: "proj-a", query: "" }, BG);
    expect(rProjA.privateText).toContain("林深");
    expect(rProjA.privateText).toContain("项目A决定采用 WebRTC 低延迟通道");
    expect(rProjA.privateText).not.toContain("项目B机密");
    expect(rProjA.sharedText).toContain("项目A共享笔记");
    expect(rProjA.sharedText).not.toContain("项目B共享笔记");

    // 4. createVoiceContext on new topic / pure chitchat passes empty query (not English fallback) and injects Chinese memories
    const recallSpy = vi.fn((inp: { conversationId: number; projectId?: string; query: string }, ctx: typeof BG) => bm.recallForVoice(inp, ctx));
    const targetA = (await resolveBoundVoiceConversation(f.hub.harness, topicA.conversationId, false, BG))!;
    const vcA = await createVoiceContext({
      conversation: targetA.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, projectScope: "proj:proj-a:1",
      builtinMemoryRecall: recallSpy,
    }, BG);
    expect(recallSpy).toHaveBeenCalledWith(expect.objectContaining({ conversationId: topicA.conversationId, projectId: "proj-a", query: "" }), BG);
    expect(vcA.instructions).toContain("林深");
    expect(vcA.instructions).toContain("项目A决定采用 WebRTC 低延迟通道");
    expect(vcA.instructions).toContain("项目A共享笔记");

    // 5. Forgotten terms are strictly excluded even on cold-start fallback
    await f.hub.harness.commit(async (tx) => {
      const pers = await tx.doc(PersonalityDoc);
      pers.forgottenTerms = [{ term: "山丘咖啡", normalized: "山丘咖啡", addedAt: Date.now() }];
    }, BG);
    const rAfterForget = await bm.recallForVoice({ conversationId: rootCid, query: "" }, BG);
    expect(rAfterForget.privateText).toContain("林深");
    expect(rAfterForget.privateText).not.toContain("山丘咖啡");

    // 6. clearAll invalidates all recalled memories
    const stView = await bm.getStateView(BG);
    await bm.clearAll({ confirm: true, expectedEpoch: stView.clearTargetEpoch, operationId: "voice-clear-1" }, BG);
    const rCleared = await bm.recallForVoice({ conversationId: topicA.conversationId, projectId: "proj-a", query: "" }, BG);
    expect(rCleared).toEqual({ privateText: "", sharedText: "" });

    // 7. Disabled memory returns empty
    const st2 = await bm.getStateView(BG);
    await bm.setEnabled(false, st2.revision, BG);
    expect(await bm.recallForVoice({ conversationId: rootCid, query: "" }, BG)).toEqual({ privateText: "", sharedText: "" });
  });

  it("budgets oversized persona docs dynamically so time, facts, resume states, memory, and rules stay under 9500 est tokens / 36KB", async () => {
    const f = await createHubFixture({ enableLocalEnv: false });
    const rootCid = Number(f.hub.rootConversation.id);
    const target = (await resolveBoundVoiceConversation(f.hub.harness, rootCid, false, BG))!;
    const callA = cid("ab");
    await persistVoiceFact({
      harness: f.hub.harness, target, callId: callA, projectScope: null,
      text: "桌面路由器电源口旁边的橙色网线对应客厅 AP", redact, refreshConversation: vi.fn(),
    }, BG);
    await persistVoiceTranscript({
      target, callId: callA, callGroupId: callA, projectScope: null,
      event: { type: "transcript", role: "user", text: "帮我看一下路由器", final: true, id: "u1" },
      processUserText: async (s) => s, redact, refreshConversation: vi.fn(), recordTopicActivity: vi.fn(),
    }, BG);
    await seedKuloTicket(f.hub, "local", "T-LIVE-9", { originTopicId: "root", originConversationId: rootCid });

    const hugeIdentity = `身份约定头部\n${"身份规则😀".repeat(8000)}`;
    const hugePreferences = `偏好头部\n${"协作细节😀".repeat(8000)}\n不要抢答，等我说完再回答`;
    const fakeConv = {
      id: target.conversation.id,
      context: (ctx: typeof BG) => target.conversation.context(ctx),
      agent: async () => ({
        sections: [
          { key: "kulo_soul", render: async () => hugeIdentity },
          { key: "kulo_preferences", render: async () => hugePreferences },
        ],
      }),
    } as unknown as Conversation;

    const fixedMs = Date.UTC(2026, 11, 21, 9, 15, 0);
    const vc = await createVoiceContext({
      conversation: fakeConv, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", userName: "阿卡", liveMode: "video",
      redact, projectScope: null, resumeCallId: callA, now: () => fixedMs,
      envs: [makeEnv({ id: "local", name: "Mac Studio" })], localEnvId: "local", webSearchAvailable: true,
      builtinMemoryRecall: async () => ({
        privateText: "- [2026-12-20] 用户习惯先看结论再看细节",
        sharedText: "- [2026-12-19] 线上监控地址在运维看板",
      }),
    }, BG);

    expect(Buffer.byteLength(vc.instructions)).toBeLessThanOrEqual(36 * 1024);
    expect(estimateVoiceInstructionTokens(vc.instructions)).toBeLessThanOrEqual(9_500);
    // High-value startup blocks are 100% preserved
    expect(vc.instructions).toContain("in a live video call");
    expect(vc.instructions).toContain(`Current local time: ${formatMainBrainLocalTimestamp(fixedMs)}`);
    expect(vc.instructions).toContain("身份约定头部");
    expect(vc.instructions).toContain("偏好头部");
    expect(vc.instructions).toContain("## Active Scope & Backend Capabilities");
    expect(vc.instructions).toContain("桌面路由器电源口旁边的橙色网线对应客厅 AP");
    expect(vc.instructions).toContain("Continuing an interrupted call");
    expect(vc.instructions).toContain("T-LIVE-9");
    expect(vc.instructions).toContain("## Long-Term Memory");
    expect(vc.instructions).toContain("用户习惯先看结论再看细节");
    expect(vc.instructions).toContain("线上监控地址在运维看板");
    expect(vc.instructions).toContain("## Live Call & Backend Delegation");
    expect(vc.instructions).toContain("Keep private SOUL.md and personal memory out of delegated tasks");
    expect(vc.instructions).toContain("Never delegate just to check access");
    // Turn-taking preference near the end of the preferences was detected before truncation.
    expect(vc.speechEagerness).toBe("low");
    // No broken UTF-16 surrogates
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(vc.instructions)).toBe(false);
  });

  it("preserves surrounding text chat and backend deliverables chronologically on resume while excluding unrelated voice calls", async () => {
    const f = await createHubFixture({ enableLocalEnv: false, fallback: "后端已确认：服务端口 8080 出现超时。" });
    const rootCid = Number(f.hub.rootConversation.id);
    const target = (await resolveBoundVoiceConversation(f.hub.harness, rootCid, false, BG))!;
    const callA = cid("11");
    const otherCall = cid("99");
    const addTurn = (callId: string, role: "user" | "assistant", text: string, opts: { callGroupId?: string; incomplete?: boolean } = {}) =>
      persistVoiceTranscript({
        target, callId, callGroupId: opts.callGroupId, projectScope: null,
        event: { type: "transcript", role, text, final: true, incomplete: opts.incomplete },
        processUserText: async (s) => s, redact, refreshConversation: vi.fn(), recordTopicActivity: vi.fn(),
      }, BG);

    // 1. Pre-call text chat
    await sendAndWait(f.hub, "先查一下今天的发布版本");
    // 2. Unrelated earlier voice call (should be excluded when explicitly resuming callA)
    await addTurn(otherCall, "user", "无关旧通话里的内容", { callGroupId: otherCall });
    // 3. Interrupted call A turns + interleaved backend deliverable text turn
    await addTurn(callA, "user", "帮我把线上超时日志拉出来", { callGroupId: callA });
    await sendAndWait(f.hub, "后台排查端口超时原因");
    await addTurn(callA, "assistant", "我已经让后台去查日志了", { callGroupId: callA });
    await addTurn(callA, "assistant", "半截未说完的片段", { callGroupId: callA, incomplete: true });
    await persistVoiceCallSummary({
      harness: f.hub.harness, target, redact, refreshConversation: vi.fn(),
      input: {
        topicId: "root", conversationId: rootCid, callId: callA, callGroupId: callA,
        startedAt: Date.now() - 30_000, endedAt: Date.now() - 5_000, durationMs: 25_000, turnCount: 2,
        delegatedTicketIds: [], hadDelegations: false, projectScope: null,
      },
    }, BG);

    const vc = await createVoiceContext({
      conversation: target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG),
      agentName: "Kulo", redact, projectScope: null, resumeCallId: callA,
    }, BG);

    expect(vc.resumed).toBe(true);
    expect(vc.callGroupId).toBe(callA);
    const texts = vc.history.map((m) => m.text);
    // Preserves pre-call text chat, resumed call turns, and interleaved backend reply in exact chronological order
    expect(texts).toEqual([
      "先查一下今天的发布版本",
      "后端已确认：服务端口 8080 出现超时。",
      "帮我把线上超时日志拉出来",
      "后台排查端口超时原因",
      "后端已确认：服务端口 8080 出现超时。",
      "我已经让后台去查日志了",
    ]);
    // Still excludes unrelated voice call and incomplete transcript
    expect(texts.join("\n")).not.toContain("无关旧通话");
    expect(texts.join("\n")).not.toContain("半截未说完");
  });

  it("retains resumed call turns alongside newest surrounding chat when >24 turns elapsed after the resumed call", async () => {
    const callA = cid("cc");
    const entries: Array<Record<string, unknown>> = [];
    const contributions: Array<Array<{ role: "user" | "assistant"; content: string; timestamp: number }>> = [];
    const pushVoice = (callId: string, role: "user" | "assistant", text: string) => {
      const id = entries.length + 1;
      entries.push({ id, kind: "kulo.voice.transcript", conversationId: ROOT_CONVERSATION_ID, data: { callId, callGroupId: callId, role, text, createdAt: id, projectScope: null } });
      contributions.push([{ role: "user", content: `[KULO_VOICE_CONTEXT: 用户在通话中说]\n${text}`, timestamp: id }]);
    };
    const pushText = (role: "user" | "assistant", text: string) => {
      const id = entries.length + 1;
      entries.push({ id, kind: role === "user" ? "pi.user" : "pi.assistant", conversationId: ROOT_CONVERSATION_ID, data: {} });
      contributions.push([{ role, content: text, timestamp: id }]);
    };

    pushVoice(callA, "user", "被中断通话的第一句");
    pushVoice(callA, "assistant", "被中断通话的回复");
    for (let i = 1; i <= 26; i++) pushText(i % 2 === 1 ? "user" : "assistant", `后续文字消息-${i}`);
    pushText("user", '@Coder 检查构建\n\n[KULO_MESSAGE_SOURCE]\n{"sentAt":1}\n\n[KULO_AGENT_ASSIGNMENT]\n{"version":1,"targets":[]}\nUse each verified agentId as member_id for the assigned part.\n[KULO_MEMBER_ASSIGNMENT]\n{"required":["do-not-speak"]}');
    pushText("assistant", "后续文字消息-28");

    const view = { entries, contributions, messages: [] } as unknown as ContextView;
    const conv = {
      id: ROOT_CONVERSATION_ID,
      agent: async () => ({ sections: [] }),
      context: async () => view,
    } as unknown as Conversation;
    const state = {
      conversationToTopic: { [ROOT_CONVERSATION_ID]: "root" },
      topics: { root: { id: "root", conversationId: Number(ROOT_CONVERSATION_ID) } },
      tickets: {},
    } as unknown as KuloDurableState;
    const harness = {
      snapshot: async () => undefined,
      commit: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
        doc: async (def: unknown) => def === KuloSettingsDoc ? KuloSettingsDoc.definition.initial() : { tickets: {} },
      }),
    } as unknown as Harness;

    const vc = await createVoiceContext({
      conversation: conv, harness, state, agentName: "Kulo", redact,
      projectScope: null, resumeCallId: callA,
    }, BG);
    expect(vc.resumed).toBe(true);
    expect(vc.history.length).toBeLessThanOrEqual(24);
    expect(vc.history[0]!.text).toBe("被中断通话的第一句");
    expect(vc.history[1]!.text).toBe("被中断通话的回复");
    expect(vc.history.at(-2)!.text).toBe("@Coder 检查构建");
    expect(vc.history.at(-1)!.text).toBe("后续文字消息-28");
  });

  it("wires operational context, current local time, and cold-start Chinese memory end-to-end through hub-wiring voiceCalls", async () => {
    const captured: Array<{ instructions?: string; history?: Array<{ role: string; text: string }> }> = [];
    const f = await createHubFixture({
      enableLocalEnv: true,
      hubInit: {
        voiceOpenLive: async (input) => {
          captured.push({ instructions: input.instructions, history: input.history });
          input.onEvent({ type: "state", state: "listening" });
          let resolveClosed!: () => void;
          const closed = new Promise<void>((r) => { resolveClosed = r; });
          return {
            inputSampleRate: 24000,
            outputSampleRate: 24000,
            closed,
            sendAudio: () => undefined,
            setMuted: () => undefined,
            sendTaskResult: () => undefined,
            sendContext: () => undefined,
            sendNotification: () => undefined,
            close: () => resolveClosed(),
          };
        },
      },
    });
    const bm = f.hub.memoryRuntime.builtinMemory;
    await bm.retainFromTool({
      caller: { role: "router", conversationId: String(f.hub.rootConversation.id) },
      bank: "private", scope: "global", category: "fact", callId: "hub-wire-mem-1",
      content: "用户偏好早上九点接收简报",
    }, BG);
    await f.hub.voice.configure({
      expectedRevision: (await f.hub.voice.snapshot()).revision,
      call: { enabled: true, provider: "openai", modelId: "gpt-live-1.1", voice: "marin", apiKey: "syn-live-key" },
    });

    const sess = await f.hub.voiceCalls.create({
      topicId: "root", clientId: "web", principalId: "owner", commandId: "wire-ctx-1",
    });
    const fakeSock = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send: vi.fn(), ping: vi.fn(), close() { this.readyState = 3; this.emit("close"); },
    });
    await f.hub.voiceCalls.attach(sess.id, "owner", fakeSock as unknown as WebSocket);
    await f.hub.voiceCalls.end(sess.id, "owner");

    expect(captured).toHaveLength(1);
    const instr = captured[0]!.instructions ?? "";
    expect(instr).toContain("in a live call");
    expect(instr).toContain("Current local time:");
    expect(instr).toContain("## Active Scope & Backend Capabilities");
    expect(instr).toContain("Online devices:");
    expect(instr).toContain("local execution");
    expect(instr).toContain("用户偏好早上九点接收简报");
    expect(estimateVoiceInstructionTokens(instr)).toBeLessThanOrEqual(9_500);
  });
});
