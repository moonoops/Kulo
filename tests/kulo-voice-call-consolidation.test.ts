import http from "node:http";
import { EventEmitter } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ChatDisplayItem, VoiceCallEvent, VoiceCallSession } from "@kulo/protocol";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildVoiceBrief, buildVoiceCallBrief } from "../packages/hub/src/voice-brief.js";
import { parseLiveOffer } from "../packages/hub/src/voice-call-tools.js";
import {
  VOICE_CALL_MERGE_GAP_MS, VoiceCallSummaryEntry, consolidateVoiceCallSummaries,
  isEmptyVoiceCallSummary, resolveVoiceCallClusterIds,
} from "../packages/hub/src/voice-call-projection.js";
import {
  persistVoiceCallSummary, persistVoiceTranscript, resolveBoundVoiceConversation,
} from "../packages/hub/src/voice-call-summary.js";
import { KuloVoiceCalls, type VoiceCallConfiguration } from "../packages/hub/src/voice-calls.js";
import { createVoiceContext } from "../packages/hub/src/voice-context.js";
import { createHubFixture, sendAndWait, type HubFixture } from "./helpers/hub-harness.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const OFFER = [
  "v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "m=video 9 UDP/TLS/RTP/SAVPF 97",
  "a=sendonly", "a=rtpmap:97 H264/90000", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "",
].join("\r\n");
const ANSWER = OFFER.replace("sendonly", "recvonly");
const LIVE_CFG: VoiceCallConfiguration = {
  provider: "openai", modelId: "gpt-live-1.2", apiKey: "synthetic-rtc-key", voice: "bailin",
};
const cid = (hex: string) => `call_${hex.repeat(32).slice(0, 32)}`;

class FakeClientSock extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  events: VoiceCallEvent[] = [];
  send(json: string) { this.events.push(JSON.parse(json)); }
  ping() { this.emit("pong"); }
  close() { this.readyState = 3; this.emit("close"); }
  input(msg: unknown) { this.emit("message", Buffer.from(JSON.stringify(msg)), false); }
}

beforeEach(() => stubEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }));
afterEach(() => vi.restoreAllMocks());

async function seedVoiceHelpers(f: HubFixture, convId = Number(f.hub.rootConversation.id)) {
  const target = (await resolveBoundVoiceConversation(f.hub.harness, convId, false, BG))!;
  const redact = (t: string) => f.hub.connectionManager.redact(t);
  const refresh = (id: number) => f.hub._rt.topics.refreshByConversation(id);
  const addTurn = (callId: string, role: "user" | "assistant", text: string, opts: { callGroupId?: string; projectScope?: string | null; itemId?: string } = {}) =>
    persistVoiceTranscript({
      target, callId, callGroupId: opts.callGroupId, projectScope: opts.projectScope ?? null,
      event: { type: "transcript", role, text, final: true, id: opts.itemId },
      processUserText: async (s) => s, redact, refreshConversation: refresh, recordTopicActivity: vi.fn(),
    }, BG);
  const addSummary = (input: Parameters<typeof persistVoiceCallSummary>[0]["input"]) =>
    persistVoiceCallSummary({
      harness: f.hub.harness, target, input, redact, refreshConversation: refresh,
    }, BG);
  return { target, convId, redact, addTurn, addSummary };
}

describe("Voice brief extraction hygiene", () => {
  it("splits ASCII ?/! before CJK, deduplicates repeated mic-checks, and deprioritizes mic-checks and goodbyes", () => {
    const repeated = buildVoiceCallBrief([
      { role: "user", text: "好,能听到我说话吗?你好,能听到我说话吗?你好,能听到我说话吗?" },
      { role: "assistant", text: "能听到，你说吧。" },
      { role: "user", text: "太好了!帮我检查一下为什么语音通话会分裂成多条记录?" },
      { role: "assistant", text: "原因是短通话也会因为预估费用落盘，建议只在有实质交流时保存并合并连续分段。" },
      { role: "user", text: "好的，没事了，掰掰。" },
      { role: "assistant", text: "拜拜，有事随时叫我！" },
    ]);
    expect(repeated).toContain("需求 帮我检查一下为什么语音通话会分裂成多条记录?");
    expect(repeated).toContain("Kulo 回复 原因是短通话也会因为预估费用落盘，建议只在有实质交流时保存并合并连续分段。");
    expect(repeated).not.toMatch(/能听到我说话吗|掰掰|拜拜|没事了/);

    // Pure mic-check call falls back to a single deduplicated non-"需求" line
    const micOnly = buildVoiceBrief({
      highlights: [
        { role: "user", text: "好,能听到我说话吗?你好,能听到我说话吗?能听到我说话吗?" },
        { role: "assistant", text: "能听到。" },
      ],
    }, (s) => s).brief;
    expect(micOnly).toBe("用户提到 好,能听到我说话吗?\nKulo 回复 能听到。");
    expect(micOnly).not.toContain("需求 ");
    expect(micOnly).not.toContain("你好,能听到我说话吗?");
  });
});

describe("Voice call record consolidation (10-card screenshot reproduction + invariants)", () => {
  it("consolidates 7 empty 2-4s legacy cards + 3 real voice/video segments into 1 record and returns full merged transcript at JSON root", async () => {
    const f = await createHubFixture({ http: true, enableLocalEnv: false });
    const h = await seedVoiceHelpers(f);
    const t0 = 1_797_780_000_000;

    // 2 initial 4s empty voice retries ($0.0125)
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: cid("01"), startedAt: t0, endedAt: t0 + 4_000,
      durationMs: 4_000, turnCount: 0, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
      usage: { seconds: 15, estimatedUsd: 0.0125 },
    });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: cid("02"), startedAt: t0 + 8_000, endedAt: t0 + 12_000,
      durationMs: 4_000, turnCount: 0, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
      usage: { seconds: 15, estimatedUsd: 0.0125 },
    });

    // Real segment 1: voice 10s, 2 turns (mic check)
    const real1 = cid("a1");
    await h.addTurn(real1, "user", "好,能听到我说话吗?你好,能听到我说话吗?", { itemId: "r1-u1" });
    await h.addTurn(real1, "assistant", "能听到，你说吧。", { itemId: "r1-a1" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: real1, startedAt: t0 + 20_000, endedAt: t0 + 30_000,
      durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
      usage: { seconds: 20, estimatedUsd: 0.016667 },
      highlights: [
        { role: "user", text: "好,能听到我说话吗?你好,能听到我说话吗?" },
        { role: "assistant", text: "能听到，你说吧。" },
      ],
    });
    const real1SummaryEntry = (await f.hub.rootConversation.context(BG)).entries
      .find((e) => VoiceCallSummaryEntry.is(e) && e.data.callId === real1)!;

    // 5 more empty retries (4s, 3s, 2s, 3s voice + 4s video $0.0128) bridging across >15min total span
    const emptySpans = [
      { id: cid("03"), start: t0 + 40_000, dur: 4_000, usd: 0.0125 },
      { id: cid("04"), start: t0 + 400_000, dur: 3_000, usd: 0.0125 },
      { id: cid("05"), start: t0 + 800_000, dur: 2_000, usd: 0.0125 },
      { id: cid("06"), start: t0 + 1_200_000, dur: 3_000, usd: 0.0125 },
      { id: cid("07"), start: t0 + 1_600_000, dur: 4_000, usd: 0.0128, video: true as const },
    ];
    for (const e of emptySpans) {
      await h.addSummary({
        topicId: "root", conversationId: h.convId, callId: e.id, startedAt: e.start, endedAt: e.start + e.dur,
        durationMs: e.dur, turnCount: 0, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
        video: e.video, usage: { seconds: 15, estimatedUsd: e.usd },
      });
    }

    // Real segment 2: video 14s, 1 turn
    const real2 = cid("b2");
    await h.addTurn(real2, "user", "帮我看一下桌面上的路由器红灯是怎么回事？", { itemId: "r2-u1" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: real2, startedAt: t0 + 1_610_000, endedAt: t0 + 1_624_000,
      durationMs: 14_000, turnCount: 1, delegatedTicketIds: ["T-1"], hadDelegations: true, projectScope: null,
      video: true, usage: { seconds: 19, estimatedUsd: 0.016 },
      highlights: [{ role: "user", text: "帮我看一下桌面上的路由器红灯是怎么回事？" }],
    });

    // Real segment 3: video 1m2s, 10 turns
    const real3 = cid("c3");
    const seg3Turns: Array<{ role: "user" | "assistant"; text: string }> = [
      { role: "assistant", text: "我看到光猫 LOS 指示灯在闪烁。" },
      { role: "user", text: "那应该怎么排查？" },
      { role: "assistant", text: "建议先拔插一下光纤接口并重启光猫。" },
      { role: "user", text: "我拔插了一下。" },
      { role: "assistant", text: "好的，等三十秒看看指示灯状态。" },
      { role: "user", text: "现在变绿灯了。" },
      { role: "assistant", text: "太好了，网络连接已经恢复正常。" },
      { role: "user", text: "确认网络通了。" },
      { role: "user", text: "好的，没事了，掰掰。" },
      { role: "assistant", text: "拜拜，有事随时叫我！" },
    ];
    for (const [idx, t] of seg3Turns.entries()) {
      await h.addTurn(real3, t.role, t.text, { itemId: `r3-${idx}` });
    }
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: real3, startedAt: t0 + 1_630_000, endedAt: t0 + 1_692_000,
      durationMs: 62_000, turnCount: 10, delegatedTicketIds: ["T-1", "T-2"], hadDelegations: true, projectScope: null,
      video: true, usage: { seconds: 62, estimatedUsd: 0.0642 },
      highlights: seg3Turns,
    });

    const view = await f.hub.getTopicView("root", BG);
    const summaries = view.messages.filter((m) => m.role === "system_note" && m.voiceSummary);
    expect(summaries).toHaveLength(1);

    const card = summaries[0]!;
    expect(card.id).toBe(Number(real1SummaryEntry.id));
    expect(card.voiceCallId).toBe(real1);
    expect(card.voiceSummary).toMatchObject({
      callId: real1,
      callGroupId: real1,
      callIds: [real1, real2, real3],
      segmentCount: 3,
      video: true,
      durationMs: 86_000,
      turnCount: 13,
      delegatedTicketIds: ["T-1", "T-2"],
      startedAt: t0 + 20_000,
      endedAt: t0 + 1_692_000,
      usage: { seconds: 101, estimatedUsd: 0.096867 },
    });
    expect(card.voiceSummary?.turns).toHaveLength(13);
    expect(card.voiceSummary?.brief).toContain("建议先拔插一下光纤接口并重启光猫");
    expect(card.voiceSummary?.brief).not.toMatch(/能听到我说话吗|掰掰|拜拜/);
    expect(card.text).toContain("视频通话 · 1分26秒 · 13 句交流 · 2 项任务");
    expect(JSON.stringify(card)).not.toContain("projectScope");

    // HTTP transcript endpoint returns all 13 turns at JSON root whether queried by anchor or member callId
    for (const qId of [real1, real2, real3]) {
      const res = await f.api!.get<{ callId: string; turns: Array<{ role: string; text: string }> }>(
        `/api/voice/calls/${encodeURIComponent(qId)}/transcript?topicId=root`,
      );
      expect(res.status).toBe(200);
      expect(res.data.callId).toBe(qId);
      expect(Array.isArray(res.data.turns)).toBe(true);
      expect(res.data.turns).toHaveLength(13);
      expect(res.data.turns[0]!.text).toContain("能听到我说话吗");
      expect(res.data.turns.at(-1)!.text).toContain("拜拜");
    }
  });

  it("suppresses 0-turn WebRTC summary even when usage arrives on session.usage.updated and session.closed, and sets video=true on mode=video", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(201).end(JSON.stringify({ session: { id: "live_empty_1" }, transport: { type: "webrtc", sdp: ANSWER } }));
    });
    const wss = new WebSocketServer({ noServer: true });
    let emitOnClose = false;
    let upstream!: WebSocket;
    server.on("upgrade", (req, sock, head) => {
      wss.handleUpgrade(req, sock, head, (ws) => {
        upstream = ws;
        ws.on("message", (raw) => {
          const cmd = JSON.parse(raw.toString());
          if (cmd.type === "session.close") {
            if (emitOnClose) ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "收到" }));
            ws.send(JSON.stringify({ type: "session.closed", usage: { seconds: 15, active_seconds: 15, paused_seconds: 0 } }));
          }
        });
      });
    });
    const port = await listenServer(server);
    const summary = vi.fn(async () => undefined);
    const transcript = vi.fn(async () => true);
    const calls = new KuloVoiceCalls({
      voice: { liveConfig: async () => ({ ...LIVE_CFG, baseUrl: `http://127.0.0.1:${port}/v1` }) },
      context: async () => ({ instructions: "Test", history: [] }),
      transcript, delegate: vi.fn(async () => undefined), summary,
    });
    registerCleanup(() => calls.close());

    // 1. 0-turn call receiving usage both mid-call and on session.closed -> NO summary!
    const s0 = await calls.create({ topicId: "root", clientId: "web", principalId: "owner", commandId: "empty-1", webrtc: true });
    expect(s0.callGroupId).toBe(s0.id);
    const c0 = new FakeClientSock();
    await calls.attach(s0.id, "owner", c0 as unknown as WebSocket);
    c0.input({ type: "webrtc.offer", sdp: OFFER, mode: "voice" });
    await vi.waitFor(() => expect(c0.events).toContainEqual({ type: "state", state: "listening" }));
    upstream.send(JSON.stringify({ type: "session.usage.updated", usage: { seconds: 15, active_seconds: 15, paused_seconds: 0 } }));
    await vi.waitFor(() => expect(c0.events).toContainEqual({ type: "usage", seconds: 15, estimatedUsd: 0.0125 }));
    await calls.end(s0.id, "owner");
    expect(summary).not.toHaveBeenCalled();

    // 2. Hub runtime _recordVoiceCallSummary also rejects usage-only 0-turn calls
    const f = await createHubFixture({ enableLocalEnv: false });
    await f.hub._recordVoiceCallSummary({
      topicId: "root", conversationId: Number(f.hub.rootConversation.id), callId: cid("99"),
      startedAt: 1000, endedAt: 5000, durationMs: 4000, turnCount: 0,
      delegatedTicketIds: [], hadDelegations: false, usage: { seconds: 15, estimatedUsd: 0.0125 },
    });
    expect((await f.hub.rootConversation.context(BG)).entries.filter(VoiceCallSummaryEntry.is)).toHaveLength(0);

    // 3. mode === "video" immediately sets video: true even without a separate { type: "video" } frame
    emitOnClose = true;
    const s1 = await calls.create({ topicId: "root", clientId: "web", principalId: "owner", commandId: "video-1", webrtc: true });
    const c1 = new FakeClientSock();
    await calls.attach(s1.id, "owner", c1 as unknown as WebSocket);
    c1.input({ type: "webrtc.offer", sdp: OFFER, mode: "video" });
    await vi.waitFor(() => expect(c1.events).toContainEqual({ type: "state", state: "listening" }));
    await calls.end(s1.id, "owner");
    expect(summary).toHaveBeenCalledTimes(1);
    expect(summary).toHaveBeenCalledWith(expect.objectContaining({
      callId: s1.id, callGroupId: s1.id, video: true, turnCount: 1, usage: { seconds: 15, estimatedUsd: 0.0125 },
    }));
  });

  it("supports video resumeCallId, POST /api/voice/calls continuity, multi-hop A->B->C resume, and 0-turn drop bridging", async () => {
    const resumeA = cid("aa");
    const groupA = cid("bb");
    expect(parseLiveOffer({ sdp: OFFER, mode: "video", resumeCallId: resumeA })).toEqual({
      mode: "video", resumeCallId: resumeA, callGroupId: undefined,
    });
    expect(parseLiveOffer({ sdp: OFFER, mode: "video", resumeCallId: resumeA, callGroupId: groupA })).toEqual({
      mode: "video", resumeCallId: resumeA, callGroupId: groupA,
    });
    expect(parseLiveOffer({ sdp: OFFER, mode: "video", resumeCallId: "bad-id" })).toBeUndefined();

    // End-to-end Hub multi-hop A -> B -> (0-turn drop) -> C
    const f = await createHubFixture({ http: true, enableLocalEnv: false });
    const h = await seedVoiceHelpers(f);
    const now = Date.now();
    const callA = cid("1a");
    const callB = cid("2b");
    const callC = cid("3c");

    // Segment A
    await h.addTurn(callA, "user", "第一段：帮我查一下部署状态。", { callGroupId: callA, itemId: "a1" });
    await h.addTurn(callA, "assistant", "第一段：正在检查节点。", { callGroupId: callA, itemId: "a2" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: callA, callGroupId: callA,
      startedAt: now - 120_000, endedAt: now - 100_000, durationMs: 20_000, turnCount: 2,
      delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });

    // Resume A -> B (inherits callGroupId = callA and replays A's turns)
    const ctxB = await createVoiceContext({
      conversation: h.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: h.redact,
      projectScope: null, resumeCallId: callA, now: () => now - 90_000,
    }, BG);
    expect(ctxB.resumed).toBe(true);
    expect(ctxB.callGroupId).toBe(callA);
    expect(ctxB.history.map((m) => m.text)).toEqual(["第一段：帮我查一下部署状态。", "第一段：正在检查节点。"]);

    await h.addTurn(callB, "user", "第二段：顺便看看视频画面里的终端。", { callGroupId: callA, itemId: "b1" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: callB, callGroupId: callA,
      startedAt: now - 90_000, endedAt: now - 70_000, durationMs: 20_000, turnCount: 1,
      delegatedTicketIds: [], hadDelegations: false, projectScope: null, video: true, resumed: true,
    });

    // Multi-hop resume B -> C: replays BOTH A AND B turns in chronological order!
    const ctxC = await createVoiceContext({
      conversation: h.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: h.redact,
      projectScope: null, resumeCallId: callB, now: () => now - 60_000,
    }, BG);
    expect(ctxC.resumed).toBe(true);
    expect(ctxC.callGroupId).toBe(callA);
    expect(ctxC.history.map((m) => m.text)).toEqual([
      "第一段：帮我查一下部署状态。",
      "第一段：正在检查节点。",
      "第二段：顺便看看视频画面里的终端。",
    ]);

    // Auto-inherit trailing callGroupId within 15 min without resumeCallId (does NOT set resumed: true)
    const ctxAuto = await createVoiceContext({
      conversation: h.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: h.redact,
      projectScope: null, now: () => now - 50_000,
    }, BG);
    expect(ctxAuto.resumed).toBeUndefined();
    expect(ctxAuto.callGroupId).toBe(callA);

    // Beyond 15 min gap -> does NOT inherit trailing callGroupId
    const ctxLate = await createVoiceContext({
      conversation: h.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: h.redact,
      projectScope: null, now: () => now + VOICE_CALL_MERGE_GAP_MS,
    }, BG);
    expect(ctxLate.callGroupId).toBeUndefined();

    // HTTP POST /api/voice/calls accepts resumeCallId + callGroupId and returns inherited callGroupId
    await f.hub.voice.configure({
      expectedRevision: (await f.hub.voice.snapshot()).revision,
      call: { enabled: true, provider: "openai", modelId: "gpt-live-1.2", voice: "bailin", apiKey: "syn-key" },
    });
    const created = await f.api!.post<VoiceCallSession>("/api/voice/calls", {
      topicId: "root", clientId: "web", commandId: "resume-http-1", webrtc: true, resumeCallId: callB,
    });
    expect(created.status).toBe(201);
    expect(created.data.callGroupId).toBe(callA);
    await f.api!.del(`/api/voice/calls/${created.data.id}`);

    // Final segment C persisted under callGroupId = callA -> consolidates A + B + C into 1 card
    await h.addTurn(callC, "assistant", "第三段：已看到终端报错并定位原因。", { callGroupId: callA, itemId: "c1" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: callC, callGroupId: callA,
      startedAt: now - 60_000, endedAt: now - 40_000, durationMs: 20_000, turnCount: 1,
      delegatedTicketIds: [], hadDelegations: false, projectScope: null, video: true, resumed: true,
    });

    // Intermediate 0-turn drop bridging in KuloVoiceCalls (#recentGroups):
    // B_drop resumes callB, ends with 0 turns (no summary persisted), then C_after resumes B_drop -> still inherits callGroupId = callA!
    const dropSession = await f.api!.post<VoiceCallSession>("/api/voice/calls", {
      topicId: "root", clientId: "web", commandId: "drop-bridge-1", webrtc: true, resumeCallId: callB,
    });
    expect(dropSession.status).toBe(201);
    expect(dropSession.data.callGroupId).toBe(callA);
    await f.api!.del(`/api/voice/calls/${dropSession.data.id}`);
    const afterDrop = await f.api!.post<VoiceCallSession>("/api/voice/calls", {
      topicId: "root", clientId: "web", commandId: "drop-bridge-2", webrtc: true, resumeCallId: dropSession.data.id,
    });
    expect(afterDrop.status).toBe(201);
    expect(afterDrop.data.callGroupId).toBe(callA);
    await f.api!.del(`/api/voice/calls/${afterDrop.data.id}`);

    const cards = (await f.hub.getTopicView("root", BG)).messages.filter((m) => m.voiceSummary);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.voiceSummary).toMatchObject({
      callId: callA, callGroupId: callA, callIds: [callA, callB, callC], segmentCount: 3,
      durationMs: 60_000, turnCount: 4, video: true, resumed: true,
    });
  });

  it("separates calls across intervening visible messages, >15min gaps, and projectScope boundaries, and never inlines partial >32 turns", async () => {
    const f = await createHubFixture({ http: true, enableLocalEnv: false, fallback: "收到文字消息" });
    const h = await seedVoiceHelpers(f);
    const t0 = 1_797_780_000_000;

    // 1. Intervening visible message separates adjacent calls even within 1 minute
    const c1 = cid("d1"), c2 = cid("d2");
    await h.addTurn(c1, "user", "第一通电话内容", { itemId: "s1" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: c1, startedAt: t0, endedAt: t0 + 10_000,
      durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });
    await sendAndWait(f.hub, "中间插入一条文字消息");
    await h.addTurn(c2, "user", "第二通电话内容", { itemId: "s2" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: c2, startedAt: t0 + 20_000, endedAt: t0 + 35_000,
      durationMs: 15_000, turnCount: 1, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });

    // 2. >15 min gap after c2 separates c3
    const c3 = cid("d3");
    await h.addTurn(c3, "user", "二十分钟后的电话", { itemId: "s3" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: c3,
      startedAt: t0 + 35_000 + VOICE_CALL_MERGE_GAP_MS + 60_000,
      endedAt: t0 + 55_000 + VOICE_CALL_MERGE_GAP_MS + 60_000,
      durationMs: 20_000, turnCount: 1, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });

    const cards = (await f.hub.getTopicView("root", BG)).messages.filter((m) => m.voiceSummary);
    expect(cards.map((m) => m.voiceSummary!.callId)).toEqual([c1, c2, c3]);

    // Each separated card fetches ONLY its own turns
    const t1 = await f.api!.get<{ callId: string; turns: Array<{ text: string }> }>(`/api/voice/calls/${c1}/transcript?topicId=root`);
    const t2 = await f.api!.get<{ callId: string; turns: Array<{ text: string }> }>(`/api/voice/calls/${c2}/transcript?topicId=root`);
    expect(t1.data.turns.map((t) => t.text)).toEqual(["第一通电话内容"]);
    expect(t2.data.turns.map((t) => t.text)).toEqual(["第二通电话内容"]);

    // 3. projectScope isolation: adjacent summaries with different scopes NEVER merge or leak projectScope
    const entries: EntryRecord[] = [
      {
        id: 10, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("e1"), durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000, projectScope: "proj:a:1" },
      } as unknown as EntryRecord,
      {
        id: 11, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("e2"), durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 12_000, endedAt: t0 + 22_000, projectScope: "proj:b:1" },
      } as unknown as EntryRecord,
    ];
    const scopedMsgs = extractDisplayMessages(entries);
    expect(scopedMsgs).toHaveLength(2);
    expect(JSON.stringify(scopedMsgs)).not.toContain("projectScope");
    expect([...resolveVoiceCallClusterIds(entries, cid("e1"))]).toEqual([cid("e1")]);

    // Project rebind in durable topic prevents inheriting old callGroupId
    const scopedTopic = await f.hub.createTopic("scoped-group");
    const sh = await seedVoiceHelpers(f, scopedTopic.conversationId);
    const bindRev = (rev: number) => f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![scopedTopic.id]!.projectId = "p1";
      const pr = await tx.doc(KuloProjectsDoc);
      pr.projects.p1 = {
        id: "p1", name: "P1", deviceId: "local", workspaceDir: f.localEnvRoot, directoryId: "d1",
        revision: rev, grantRevision: rev, createdAt: 1, updatedAt: 1, notes: "",
      };
      return projectScopeKey(pr.projects.p1!);
    }, BG);
    const s1Scope = await bindRev(1);
    const scopedCall = cid("f1");
    await sh.addTurn(scopedCall, "user", "旧项目授权通话", { callGroupId: scopedCall, projectScope: s1Scope });
    await sh.addSummary({
      topicId: scopedTopic.id, conversationId: scopedTopic.conversationId, callId: scopedCall, callGroupId: scopedCall,
      startedAt: Date.now() - 10_000, endedAt: Date.now() - 2_000, durationMs: 8_000, turnCount: 1,
      delegatedTicketIds: [], hadDelegations: false, projectScope: s1Scope,
    });
    const s2Scope = await bindRev(2);
    const rebindCtx = await createVoiceContext({
      conversation: sh.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: sh.redact,
      projectScope: s2Scope, resumeCallId: scopedCall,
    }, BG);
    expect(rebindCtx.callGroupId).toBeUndefined();
    expect(rebindCtx.resumed).toBeUndefined();

    // 4. Consolidated call with >32 turns omits inline turns (Android invariant) while /transcript returns all 35
    const bigTopic = await f.hub.createTopic("big-call");
    const bh = await seedVoiceHelpers(f, bigTopic.conversationId);
    const big1 = cid("71"), big2 = cid("72");
    for (let i = 0; i < 20; i++) await bh.addTurn(big1, i % 2 === 0 ? "user" : "assistant", `第一段第 ${i + 1} 句`, { callGroupId: big1, itemId: `b1-${i}` });
    await bh.addSummary({
      topicId: bigTopic.id, conversationId: bigTopic.conversationId, callId: big1, callGroupId: big1,
      startedAt: t0, endedAt: t0 + 30_000, durationMs: 30_000, turnCount: 20, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });
    for (let i = 0; i < 15; i++) await bh.addTurn(big2, i % 2 === 0 ? "user" : "assistant", `第二段第 ${i + 1} 句`, { callGroupId: big1, itemId: `b2-${i}` });
    await bh.addSummary({
      topicId: bigTopic.id, conversationId: bigTopic.conversationId, callId: big2, callGroupId: big1,
      startedAt: t0 + 35_000, endedAt: t0 + 65_000, durationMs: 30_000, turnCount: 15, delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });
    const bigCards = (await f.hub.getTopicView(bigTopic.id, BG)).messages.filter((m) => m.voiceSummary);
    expect(bigCards).toHaveLength(1);
    expect(bigCards[0]!.voiceSummary?.turnCount).toBe(35);
    expect(bigCards[0]!.voiceSummary?.turns).toBeUndefined();
    const bigTx = await f.api!.get<{ callId: string; turns: Array<{ text: string }> }>(
      `/api/voice/calls/${big1}/transcript?topicId=${encodeURIComponent(bigTopic.id)}`,
    );
    expect(bigTx.status).toBe(200);
    expect(bigTx.data.turns).toHaveLength(35);

    // 5. Pure helpers sanity: isEmptyVoiceCallSummary & standalone consolidateVoiceCallSummaries idempotence
    expect(isEmptyVoiceCallSummary({ turnCount: 0, delegatedTicketIds: [] })).toBe(true);
    expect(isEmptyVoiceCallSummary({ turnCount: 0, delegatedTicketIds: ["T-1"] })).toBe(false);
    const synthetic: ChatDisplayItem[] = [
      {
        id: 1, role: "system_note", text: "语音通话 · 4秒 · 0 句交流", voiceCallId: cid("81"),
        voiceSummary: { callId: cid("81"), durationMs: 4000, turnCount: 0, delegatedTicketIds: [], startedAt: 1000, endedAt: 5000, usage: { seconds: 15, estimatedUsd: 0.0125 } },
      },
      {
        id: 2, role: "system_note", text: "语音通话 · 10秒 · 1 句交流", voiceCallId: cid("82"),
        voiceSummary: { callId: cid("82"), durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: 6000, endedAt: 16_000, brief: "需求 好,能听到我说话吗?你好,能听到我说话吗?" },
      },
      {
        id: 3, role: "system_note", text: "视频通话 · 20秒 · 2 句交流", voiceCallId: cid("83"),
        voiceSummary: { callId: cid("83"), durationMs: 20_000, turnCount: 2, delegatedTicketIds: [], startedAt: 20_000, endedAt: 40_000, video: true, brief: "需求 请帮我看下日志报错\nKulo 回复 已定位是超时问题。\n已确认 端口为 8080" },
      },
    ];
    const once = consolidateVoiceCallSummaries(synthetic);
    const twice = consolidateVoiceCallSummaries(once);
    expect(once).toHaveLength(1);
    expect(twice).toEqual(once);
    expect(once[0]!.id).toBe(2);
    expect(once[0]!.voiceSummary).toMatchObject({
      callId: cid("82"), callIds: [cid("82"), cid("83")], segmentCount: 2,
      durationMs: 30_000, turnCount: 3, video: true,
    });
    expect(once[0]!.voiceSummary?.brief).toContain("需求 请帮我看下日志报错");
    expect(once[0]!.voiceSummary?.brief).toContain("已确认 端口为 8080");
    expect(once[0]!.voiceSummary?.brief).not.toContain("能听到我说话吗");
  });

  it("guards invalid/cross-topic resumeCallId, distinct callGroupIds, legacy callGroupId tokens, and inverted timestamps", async () => {
    // 1. Invalid/unknown/cross-topic resumeCallId must NOT falsely resume an unrelated recent trailing call
    const f = await createHubFixture({ enableLocalEnv: false });
    const h = await seedVoiceHelpers(f);
    const now = Date.now();
    const recentCall = cid("91");
    await h.addTurn(recentCall, "user", "最近一通无关通话", { callGroupId: recentCall, itemId: "u-recent" });
    await h.addSummary({
      topicId: "root", conversationId: h.convId, callId: recentCall, callGroupId: recentCall,
      startedAt: now - 30_000, endedAt: now - 10_000, durationMs: 20_000, turnCount: 1,
      delegatedTicketIds: [], hadDelegations: false, projectScope: null,
    });
    const badResumeCtx = await createVoiceContext({
      conversation: h.target.conversation, harness: f.hub.harness,
      state: await f.hub.harness.snapshot(KuloStateDoc, BG), agentName: "Kulo", redact: h.redact,
      projectScope: null, resumeCallId: cid("fe"), now: () => now,
    }, BG);
    expect(badResumeCtx.resumed).toBeUndefined();
    expect(badResumeCtx.instructions).not.toContain("Continuing an interrupted call");

    // 2. Explicitly conflicting non-empty callGroupIds must NOT merge (even if resumed=true or within 15m)
    //    and conflicting empty summaries must NOT bridge gaps across >15m
    const t0 = 1_797_780_000_000;
    const gA = cid("a0"), gB = cid("b0");
    const conflictEntries: EntryRecord[] = [
      {
        id: 100, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("a1"), callGroupId: gA, durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 },
      } as unknown as EntryRecord,
      {
        id: 101, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("b1"), callGroupId: gB, durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 15_000, endedAt: t0 + 25_000, resumed: true },
      } as unknown as EntryRecord,
    ];
    const conflictMsgs = extractDisplayMessages(conflictEntries);
    expect(conflictMsgs).toHaveLength(2);
    expect(conflictMsgs.map((m) => m.voiceSummary?.callGroupId)).toEqual([gA, gB]);
    expect([...resolveVoiceCallClusterIds(conflictEntries, cid("a1"))]).toEqual([cid("a1")]);
    expect([...resolveVoiceCallClusterIds(conflictEntries, cid("b1"))]).toEqual([cid("b1")]);

    const bridgeConflict: EntryRecord[] = [
      {
        id: 110, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("a2"), callGroupId: gA, durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 },
      } as unknown as EntryRecord,
      {
        id: 111, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("b2"), callGroupId: gB, durationMs: 4_000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 600_000, endedAt: t0 + 604_000 },
      } as unknown as EntryRecord,
      {
        id: 112, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("c2"), durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 1_100_000, endedAt: t0 + 1_110_000 },
      } as unknown as EntryRecord,
    ];
    expect(extractDisplayMessages(bridgeConflict)).toHaveLength(2);

    // 3. parseLiveOffer accepts legacy safe voice tokens for callGroupId while rejecting unsafe chars
    expect(parseLiveOffer({ sdp: OFFER, mode: "voice", callGroupId: "voice_call" })).toEqual({
      mode: "voice", resumeCallId: undefined, callGroupId: "voice_call",
    });
    expect(parseLiveOffer({ sdp: OFFER, mode: "video", callGroupId: "legacy-call:1.2" })).toEqual({
      mode: "video", resumeCallId: undefined, callGroupId: "legacy-call:1.2",
    });
    expect(parseLiveOffer({ sdp: OFFER, mode: "voice", callGroupId: "bad id" })).toBeUndefined();
    expect(parseLiveOffer({ sdp: OFFER, mode: "voice", callGroupId: "" })).toBeUndefined();
    expect(parseLiveOffer({ sdp: OFFER, mode: "voice", callGroupId: "a".repeat(241) })).toBeUndefined();

    // 4. Malformed legacy entries with endedAt < startedAt are clamped so ranges never invert
    const invertedEntries: EntryRecord[] = [
      {
        id: 200, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("d7"), durationMs: 5_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 50_000, endedAt: t0 + 10_000 },
      } as unknown as EntryRecord,
      {
        id: 201, kind: VoiceCallSummaryEntry.kind,
        data: { callId: cid("d8"), durationMs: 5_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 55_000, endedAt: t0 + 40_000 },
      } as unknown as EntryRecord,
    ];
    const clamped = extractDisplayMessages(invertedEntries);
    expect(clamped).toHaveLength(1);
    expect(clamped[0]!.voiceSummary?.startedAt).toBe(t0 + 50_000);
    expect(clamped[0]!.voiceSummary?.endedAt).toBe(t0 + 55_000);
    expect(clamped[0]!.voiceSummary!.endedAt!).toBeGreaterThanOrEqual(clamped[0]!.voiceSummary!.startedAt!);
  });
});
