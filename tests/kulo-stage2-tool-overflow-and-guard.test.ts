import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as kernel from "acp-kernel";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  CompactionEntry, Harness, LiveDoc, MemoryStorage, ToolResultEntry, UserEntry, createRegistry, type ConversationId,
  type ConversationView, type EntryId, type ToolExecutionResult, type ToolHookCall,
} from "@earendil-works/pi-durable";
import {
  CANDIDATE_CHAT_KEEP_RECENT_TOKENS as CAND_KEEP, CANDIDATE_CHAT_SOFT_BACKGROUND_TRIGGER_TOKENS as CAND_SOFT,
  DEFAULT_COMPACTION_CONFIG as DEF, EARLY_COMPACT_CIRCUIT_MAX_FAILURES, HARD_CONTEXT_GUARD_CEILING_TOKENS as HARD_CEIL, HubContextGuard,
  KuloStateDoc, KuloUploadStore, TOOL_OVERFLOW_MARKER_RE, buildAdaptiveCompactionPolicy, buildChatCompactionPolicy,
  clampCompactionConfigForWindow, computeContextThresholds, containsToolOverflowMarker, createOrchestratorToolOverflowExtension,
  estimateActiveContextFromContextView, estimateContextFromWatchView, resolveHubConfig, type OrchestratorToolOverflowEvent,
} from "@kulo/hub";
import { createContextCompactionController, validateBillionKernel } from "../packages/hub/src/context-compaction.js";
import { LiveSettingsStore } from "../packages/hub/src/hub-kernel-ports.js";
import { ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES as OVERFLOW_MAX } from "../packages/hub/src/orchestrator-tool-overflow.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { contentText, createHubFixture, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const clamp = (win: number, cfg = DEF) => clampCompactionConfigForWindow(cfg, win);
const thresh = (win: number, cfg = DEF, soft?: number) => computeContextThresholds(cfg, win, soft);

afterEach(() => {
  vi.restoreAllMocks();
});

function getAfterTool(ext: ReturnType<typeof createOrchestratorToolOverflowExtension>) {
  const fn = (ext.hooks?.find((h) => h.task === "pi.tool")?.handlers as { afterTool?: Function } | undefined)?.afterTool;
  if (!fn) throw new Error("afterTool hook missing");
  return fn as (
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: Record<string, unknown>,
    c: typeof ctx,
  ) => Promise<ToolExecutionResult | undefined>;
}

const addUsers = async (
  conv: { id: ConversationId; commit: any },
  count: number,
  textAt: (i: number) => string,
  baseTs = 1,
) => {
  await conv.commit(async (tx: any) => {
    for (let i = 0; i < count; i++) {
      await tx.appendEntry(UserEntry, conv.id, {
        model: [{ role: "user", content: textAt(i), timestamp: baseTs + i }],
      });
    }
  }, ctx);
};

describe("Stage 1 & Varin #6: Adaptive Compaction, Estimation, Manual Compact & Pruning", () => {
  it("clamps 32K–1M compaction policies, keeps warnLimit < blocking, caps chat 72k/16k", () => {
    const c32 = clamp(32_768);
    expect(c32.reserveTokens).toBe(8_192);
    expect(c32.keepRecentTokens).toBeLessThan(32_768 - c32.reserveTokens);
    expect(32_768 - c32.reserveTokens - c32.backgroundTokens).toBeGreaterThan(c32.keepRecentTokens);
    const c64 = clamp(65_536);
    const trig64 = 65_536 - c64.reserveTokens - c64.backgroundTokens;
    expect(trig64).toBeGreaterThan(30_000);
    expect(trig64 - c64.keepRecentTokens).toBeGreaterThan(10_000);
    expect(clamp(128_000)).toEqual(DEF);

    const c200 = clamp(200_000);
    expect(200_000 - c200.reserveTokens - c200.backgroundTokens).toBe(128_000);
    const c1m = clamp(1_048_576);
    expect(c1m.keepRecentTokens).toBe(32_000);
    expect(1_048_576 - c1m.reserveTokens - c1m.backgroundTokens).toBe(160_000);
    expect(clamp(1_048_576, { ...DEF, backgroundTokens: 0 }).backgroundTokens).toBe(0);
    expect(clamp(200_000, { ...DEF, backgroundTokens: 70_000 }).backgroundTokens).toBe(70_000);
    expect(1_048_576 - clamp(1_048_576, { ...DEF, backgroundTokens: 400_000 }).reserveTokens - 400_000).toBeGreaterThan(200_000);

    const adapt = buildAdaptiveCompactionPolicy(DEF, [
      { provider: "local", id: "qwen-32k", contextWindow: 32_768 }, { provider: "local", id: "qwen-128k", contextWindow: 128_000 },
      { provider: "anthropic", id: "claude-200k", contextWindow: 200_000 },
      { provider: "google-vertex", id: "gemini-1m", contextWindow: 1_048_576 },
    ]);
    expect(adapt.modelOverrides).toMatchObject({
      "local/qwen-32k": c32, "anthropic/claude-200k": c200, "google-vertex/gemini-1m": c1m,
    });
    expect(adapt.modelOverrides?.["local/qwen-128k"]).toBeUndefined();

    const candCfg = { ...DEF, keepRecentTokens: CAND_KEEP };
    for (const win of [32_768, 65_536, 128_000, 200_000, 1_000_000]) {
      const leg = thresh(win);
      const cand = thresh(win, candCfg, CAND_SOFT);
      expect(leg.warnLimit).toBeLessThan(leg.blocking);
      expect(leg.warnLimit).toBeGreaterThanOrEqual(leg.softLimit);
      expect(cand.warnLimit).toBeLessThan(cand.blocking);
      expect(cand.warnLimit).toBeGreaterThanOrEqual(cand.softLimit);
      if (win >= 128_000) {
        expect(cand.softLimit).toBe(72_000);
        expect(cand.keepRecentTokens).toBe(16_000);
      }
    }
    const t32 = thresh(32_768);
    expect(t32.softLimit).toBe(17_818);
    expect(t32.blocking).toBe(24_576);
    expect(t32.warnLimit).toBeGreaterThan(17_818);
    expect(t32.warnLimit).toBeLessThan(24_576);
    expect(thresh(500_000)).toMatchObject({ softLimit: 150_000, keepRecentTokens: 32_000, warnLimit: HARD_CEIL });
    expect(thresh(1_048_576)).toMatchObject({ softLimit: 160_000, keepRecentTokens: 32_000, warnLimit: HARD_CEIL });

    const chatPol = buildChatCompactionPolicy(
      DEF,
      [
        { provider: "p", id: "m-32k", contextWindow: 32_768 }, { provider: "p", id: "m-200k", contextWindow: 200_000 },
        { provider: "p", id: "m-1m", contextWindow: 1_000_000 },
      ],
      { keepRecentTokens: CAND_KEEP },
    );
    expect(DEF.keepRecentTokens).toBe(24_000);
    expect(chatPol.keepRecentTokens).toBe(16_000);
    const m200 = chatPol.modelOverrides!["p/m-200k"]!;
    const m1m = chatPol.modelOverrides!["p/m-1m"]!;
    expect(200_000 - m200.reserveTokens - m200.backgroundTokens).toBe(72_000);
    expect(1_000_000 - m1m.reserveTokens - m1m.backgroundTokens).toBe(72_000);

    const sim = (soft: number, keep: number) => {
      let active = 4_000;
      let peak = 4_000;
      let sum = 0;
      for (let i = 0; i < 40; i++) {
        active += 5_500;
        peak = Math.max(peak, active);
        sum += active;
        if (active > soft) active = 4_000 + keep + 1_500;
      }
      return { peak, avg: Math.round(sum / 40) };
    };
    const l2 = thresh(200_000);
    const c2 = thresh(200_000, candCfg, CAND_SOFT);
    const ls = sim(l2.softLimit, l2.keepRecentTokens);
    const cs = sim(c2.softLimit, c2.keepRecentTokens);
    expect(cs.peak).toBeLessThan(ls.peak);
    expect(cs.avg).toBeLessThan(ls.avg);
    expect(cs.peak).toBeLessThanOrEqual(80_000);
  });

  it("avoids watch underestimation, keeps history search resident, handles manual compact API", async () => {
    const seen: TranscriptContext[] = [];
    const rec = <T>(reply: T) => (req: TranscriptContext) => {
      seen.push(structuredClone(req));
      return reply;
    };
    const fx1 = await createHubFixture({
      enableLocalEnv: false,
      scripted: {
        provider: "s1-est", models: [{ id: "m1", contextWindow: 128_000, maxTokens: 4_096 }],
        orchestrator: [rec("ALPHA-9941"), rec(toolTurn("kulo_history_search", { query: "ALPHA-9941" })), rec("found ALPHA-9941")],
      },
      config: {
        model: {
          defaultProvider: "s1-est", defaultModel: "m1", contextWindow: 128_000,
          compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768 },
        },
      },
    });
    const rTools = (await fx1.hub.rootConversation.agent(ctx)).tools.map((t) => t.name);
    expect(rTools).toEqual(expect.arrayContaining(["kulo_history_search", "kulo_history_read"]));
    await (await fx1.hub.rootConversation.submit({ type: "input", content: "save ALPHA-9941" }, ctx)).wait(ctx);
    await (await fx1.hub.rootConversation.submit({ type: "input", content: "recall ALPHA-9941" }, ctx)).wait(ctx);
    expect(seen).toHaveLength(3);

    await addUsers(fx1.hub.rootConversation, 120, (i) => `long ${i} ${"content ".repeat(160)}`);
    await addUsers(fx1.hub.rootConversation, 80, (i) => `short ${i}`, 1000);
    const exact = estimateActiveContextFromContextView(await fx1.hub.rootConversation.context(ctx));
    expect(exact.tokens).toBeGreaterThan(10_000);
    const watch = await fx1.hub.rootConversation.watch(ctx, { min: 80, max: 160 });
    registerCleanup(() => watch.stop());
    expect(Boolean(watch.value.before)).toBe(true);
    expect(estimateContextFromWatchView(watch.value)).toBeUndefined();
    const conv = await waitFor(async () => {
      const l = (await fx1.hub.getTopicView("root", ctx)).live;
      return l.context?.tokens !== undefined ? l : undefined;
    }, 3_000);
    expect(conv.context).toMatchObject({ tokens: exact.tokens, window: 128_000 });
    expect(conv.context?.warnLimit).toBeLessThan(128_000 - 16_384);
    await fx1.close();

    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    const rawSec = "kulo_decline_probe_secret_9876543210";
    const argSec = "kulo_opaque_tool_arg_token_987654";
    const sigSec = "kulo_presigned_url_sig_abcdef123456";
    const prompts: string[] = [];
    let call = 0;
    const fx2 = await createHubFixture({
      http: true,
      enableLocalEnv: false,
      scripted: {
        provider: "s1-cmp",
        models: [{ id: "m1", contextWindow: 16_384, maxTokens: 2_048 }],
        respond: async (input) => {
          call += 1;
          prompts.push(JSON.stringify(input.messages));
          if (call === 1) {
            await gate.promise;
            return `## Goal\nSummary (${rawSec})`;
          }
          return "## Goal\nSecond";
        },
      },
      config: {
        model: {
          defaultProvider: "s1-cmp", defaultModel: "m1", contextWindow: 16_384,
          compaction: { enabled: true, reserveTokens: 2_048, keepRecentTokens: 2_048, backgroundTokens: 4_096 },
        },
      },
    });

    expect((await fx2.api!.post("/api/topics/local-draft-1/compact")).status).toBe(404);
    const emptyR = await fx2.api!.post("/api/topics/root/compact");
    expect(emptyR.status).toBe(200);
    expect(emptyR.data).toEqual({ compacted: false, reason: "nothing_to_compact" });

    await addUsers(fx2.hub.rootConversation, 18, (i) => {
      if (i === 3) return `https://cdn.example.test/doc?sig=${sigSec} ${"filler text ".repeat(200)}`;
      if (i === 2) return `with ${rawSec} token=${argSec} ${"filler text ".repeat(200)}`;
      return `seg ${i} ${"filler text ".repeat(200)}`;
    });
    fx2.hub.connectionManager.rememberSecrets([rawSec]);

    const [d1, d2] = await Promise.all([fx2.hub.compactTopic("root", ctx), fx2.hub.compactTopic("root", ctx)]);
    expect(d1.compacted).toBe(true);
    expect(d2).toEqual(d1);
    const tid = d1.compacted ? d1.taskId : 0;
    expect((await fx2.api!.post("/api/topics/root/compact")).status).toBe(409);

    gate.resolve();
    await fx2.hub.harness.waitForTask(tid as never, ctx);

    const out = prompts.join("\n");
    expect(out).toContain("[已隐藏]");
    expect(out).not.toMatch(new RegExp(`${rawSec}|${sigSec}`));
    const after = await fx2.hub.rootConversation.context(ctx);
    expect(after.head?.kind).toBe("pi.compaction");
    expect(JSON.stringify(after.head?.model ?? [])).not.toContain(rawSec);
    expect((await fx2.hub.getTopicView("root", ctx)).live.context?.compactionError).toBeUndefined();

    await addUsers(fx2.hub.rootConversation, 16, (i) => `batch2 ${i} ${"more content ".repeat(220)}`, 500);
    const acc = await fx2.api!.post<{ compacted: true; taskId: number }>("/api/topics/root/compact");
    expect(acc.status).toBe(202);
    expect(acc.data.taskId).toBeGreaterThan(tid);
    await fx2.hub.harness.waitForTask(acc.data.taskId as never, ctx);
  });

  it("prunes deferred tools only once after compaction commits when idle (Varin #6)", async () => {
    let harness!: Harness;
    const pruned: Array<{ cid: number; eid: number }> = [];
    const prov = fauxProvider({ provider: "cmp-r", models: [{ id: "m1", contextWindow: 2048, maxTokens: 512 }] });
    prov.setResponses(Array.from({ length: 40 }, () => () => fauxAssistantMessage([fauxText("keep packages/hub/src/hub.ts.")])));
    const models = createModels();
    models.setProvider(prov.provider);

    const ctrl = createContextCompactionController({
      getHarness: () => harness,
      getKernel: async () => ({ version: "0.0.101", kernel: validateBillionKernel(kernel) }),
      getReserveTokens: () => 512,
      maxSourceChars: 512,
      onCompactionBaseline: async (cid, eid) => {
        pruned.push({ cid: Number(cid), eid });
      },
    });
    const reg = createRegistry();
    reg.install(ctrl.extension);
    harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry: reg,
        settings: {
          retry: { enabled: false, maxRetries: 1, baseDelayMs: 1 },
          compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 512, backgroundTokens: 0 },
        },
      },
      ctx,
    );
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, {
      agent: { model: { provider: "cmp-r", modelId: "m1" }, thinkingLevel: "off", extensions: [ctrl.extension] },
    });
    await addUsers(conv, 8, (i) => `hist ${i} ${"record ".repeat(120)}`);

    const done = await harness.waitForTask(await conv.compact(undefined, ctx), ctx);
    expect(done.state.outcome.status).toBe("completed");
    if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId !== undefined) {
      await (await harness.submission(done.state.outcome.result.submissionId, ctx))?.wait(ctx);
    }
    expect(pruned).toHaveLength(0);

    await harness.commit(async (tx) => {
      (await tx.doc(LiveDoc, conv.id)).run = { id: "run-1" } as never;
    }, ctx);
    expect(await ctrl.pruneCommittedBaseline(conv.id, ctx, false)).toBe(false);
    expect(pruned).toHaveLength(0);
    await harness.commit(async (tx) => {
      (await tx.doc(LiveDoc, conv.id)).run = undefined;
    }, ctx);
    expect(await ctrl.pruneCommittedBaseline(conv.id, ctx, false)).toBe(true);
    expect(pruned).toHaveLength(1);
    expect(await ctrl.pruneCommittedBaseline(conv.id, ctx, false)).toBe(false);
    expect(pruned).toHaveLength(1);
  });
});

describe("Stage 2: Top-Level Chat Tool Overflow, internalOnly Isolation & 200k Early Guard", () => {
  it("spills allowlisted chat tools, redacts before write, replays idempotently, degrades safely", async () => {
    const uploads = new KuloUploadStore(path.join(useTempDir("kulo-s2-"), "uploads"));
    const events: OrchestratorToolOverflowEvent[] = [];
    const secret = "kulo_raw_stage2_secret_99887766";
    let failKnown = false;

    const afterTool = getAfterTool(
      createOrchestratorToolOverflowExtension({
        uploads, redact: (t) => t.replaceAll(secret, "[已隐藏]"), isKnownSecret: (t) => failKnown || t.includes(secret),
        thresholdChars: 200, headChars: 60, tailChars: 40, onEvent: (e) => events.push(e),
      }),
    );
    const mockApi = (convId: number, isSet = false, isW = false) => ({
      conversationId: convId as ConversationId,
      snapshot: async (doc: unknown) => {
        if (doc === KuloStateDoc) {
          return isW
            ? { conversationToTopic: {}, conversationToTicket: { [String(convId)]: "T-1" }, topics: {} }
            : { conversationToTopic: { [String(convId)]: convId === 1 ? "root" : `t_${convId}` }, conversationToTicket: {}, topics: {} };
        }
        return doc === SettingsAssistantDoc ? (isSet ? { conversationId: convId, conversations: {} } : { conversations: {} }) : undefined;
      },
      agent: async () => ({ deferred: [{ name: "kulo_inspect_asset" }] }),
    });
    const run = (call: Partial<ToolHookCall> & { id: string; name: string }, res: ToolExecutionResult, api = mockApi(1)) =>
      afterTool({ arguments: {}, ...call } as ToolHookCall, res, api, ctx);
    const outOf = (r?: ToolExecutionResult) => (r?.output?.[0]?.type === "text" ? r.output[0].text : "");

    const body = `HEAD_LINE_001\n${"MIDDLE_CHUNK_DATA_".repeat(30)}\ncontains ${secret} here\n${"TRAILING_LINES_".repeat(15)}\nTAIL_END_999`;
    const bodyRes: ToolExecutionResult = { output: [{ type: "text", text: body }] };

    expect(await run({ id: "c0", name: "kulo_status" }, bodyRes)).toBeUndefined();
    expect(await run({ id: "c1", name: "read", parent: { taskId: 9 as never, callId: "p1" } }, bodyRes)).toBeUndefined();
    const blkDiag = { ...bodyRes, diagnostics: [{ level: "error" as const, code: "blocked", message: "blocked" }] };
    expect(await run({ id: "c2", name: "bash" }, blkDiag)).toBeUndefined();
    expect(await run({ id: "c3", name: "read" }, bodyRes, mockApi(99, false, true))).toBeUndefined();
    expect(await run({ id: "c4", name: "web_fetch" }, bodyRes, mockApi(1, true, false))).toBeUndefined();

    const orig: ToolExecutionResult = {
      output: [{ type: "text", text: body }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
      isError: true,
      details: { sources: [{ url: "https://example.test" }] },
      structuredOutput: { ok: false, lines: 500 },
      control: { addTools: ["kulo_history_read"] },
    };
    const spilled = await run({ id: "spill_1", name: "web_fetch", arguments: { url: "https://example.test" } }, orig);
    expect(spilled).toMatchObject({
      isError: true, details: orig.details, structuredOutput: orig.structuredOutput, control: { addTools: ["kulo_history_read"] },
    });
    expect(spilled!.output).toHaveLength(2);
    const outTxt = outOf(spilled);
    expect(containsToolOverflowMarker(outTxt)).toBe(true);
    expect(outTxt).not.toContain(secret);
    const aid = TOOL_OVERFLOW_MARKER_RE.exec(outTxt)?.[1]!;

    const loaded = uploads.getUpload(aid);
    expect(loaded?.record).toMatchObject({ internalOnly: true, internalKind: "tool-overflow", ownerId: "agent:1" });
    expect(loaded?.record.referenceScopes).toContain("conversation:1");
    const disk = uploads.readUploadBytes(loaded!).toString("utf8");
    expect(disk).not.toContain(secret);
    expect(disk).toContain("[已隐藏]");
    expect(disk).toContain("MIDDLE_CHUNK_DATA_");

    const repTxt = outOf(await run({ id: "spill_1", name: "web_fetch" }, { output: [{ type: "text", text: "RETRY_DIFF_".repeat(30) }] }));
    expect(TOOL_OVERFLOW_MARKER_RE.exec(repTxt)?.[1]).toBe(aid);
    expect(repTxt).toContain("HEAD_LINE_001");
    expect(repTxt).not.toContain("RETRY_DIFF_");

    failKnown = true;
    const rfTxt = outOf(await run({ id: "c_rf", name: "bash" }, bodyRes));
    failKnown = false;
    expect(rfTxt).toContain("redaction_verification_failed");
    expect(rfTxt).not.toContain("asset_id=");
    expect(events.some((e) => e.kind === "degraded_redaction" && e.callId === "c_rf")).toBe(true);

    vi.spyOn(uploads, "saveUpload").mockImplementationOnce(() => {
      throw new Error("ENOSPC");
    });
    const ioTxt = outOf(await run({ id: "c_io", name: "read" }, bodyRes));
    expect(ioTxt).toContain("KULO_TOOL_OVERFLOW_DEGRADED");
    expect(ioTxt).not.toContain("asset_id=");
    expect(ioTxt).not.toContain(secret);
    expect(events.some((e) => e.kind === "degraded_io" && e.callId === "c_io")).toBe(true);

    const defAfter = getAfterTool(createOrchestratorToolOverflowExtension({ uploads, redact: (t) => t }));
    const runDef = (id: string, name: string, res: ToolExecutionResult) =>
      defAfter({ id, name, arguments: {} } as ToolHookCall, res, mockApi(1), ctx);
    const cjkOut = outOf(await runDef("c-cjk", "read", { output: [{ type: "text", text: "中文测试内容段落".repeat(2_250) }] }));
    expect(TOOL_OVERFLOW_MARKER_RE.test(cjkOut)).toBe(true);
    expect(Buffer.byteLength(cjkOut, "utf8")).toBeLessThan(OVERFLOW_MAX + 2_048);
    const lineOut = outOf(await runDef("c-l", "read", { output: [{ type: "text", text: "x\n".repeat(2_100) }] }));
    expect(TOOL_OVERFLOW_MARKER_RE.test(lineOut)).toBe(true);
    const bashSpill = await runDef("c-b", "bash", {
      output: [{ type: "text", text: "log\n".repeat(2_500) }],
      diagnostics: [
        { level: "info", code: "full_output", message: "/tmp/raw.log" }, { level: "error", code: "exit_code", message: "1" },
      ],
    });
    expect(bashSpill?.diagnostics?.some((d) => d.code === "full_output")).toBe(false);
    expect(bashSpill?.diagnostics?.some((d) => d.code === "exit_code")).toBe(true);

    expect(uploads.cleanupToolOverflows({ maxAgeMs: 60_000, now: Date.now() })).toBe(0);
    expect(uploads.cleanupToolOverflows({ maxAgeMs: 14 * 86_400_000, expiredConversationIds: new Set([1]) })).toBeGreaterThanOrEqual(1);
    expect(uploads.getUpload(aid)).toBeNull();
  });

  it("blocks internalOnly overflow assets from dispatch, HTTP, and other topics", async () => {
    const needle = "MIDDLE_NEEDLE_STAGE2_7741";
    let aid = "";
    const lastRes = (req: TranscriptContext) => {
      const m = [...req.messages].reverse().find((x) => x.role === "toolResult");
      return m && m.role === "toolResult" ? contentText(m.content) : "";
    };
    const fx = await createHubFixture({
      http: true,
      enableLocalEnv: true,
      authToken: "s2-tok",
      scripted: {
        provider: "s2-iso",
        models: [{ id: "m1", contextWindow: 128_000, maxTokens: 4_096 }],
        orchestrator: [
          () => toolTurn("read", { path: "large.txt" }),
          (req) => {
            const txt = lastRes(req);
            aid = TOOL_OVERFLOW_MARKER_RE.exec(txt)?.[1] ?? "";
            const offset = Number(/preview_head=(\d+)/.exec(txt)?.[1] ?? 2400);
            return toolTurn("kulo_inspect_asset", { asset_id: aid, offset, limit: 8000 });
          },
          (req) => (lastRes(req).includes(needle) ? `FOUND:${needle}` : "MISSING"),
          () => toolTurn("tool_search", { query: "kulo_inspect_asset", limit: 3 }),
          () => toolTurn("kulo_inspect_asset", { asset_id: aid, offset: 0, limit: 1000 }),
          () => "done",
        ],
      },
      config: {
        model: {
          defaultProvider: "s2-iso", defaultModel: "m1", contextWindow: 128_000,
          compaction: { enabled: true, reserveTokens: 2_048, keepRecentTokens: 1_024, backgroundTokens: 64_000 },
        },
      },
    });

    const large = `${"HEADER_ROW_LONG_LINE_PAD\n".repeat(420)}${needle}\n${"FOOTER_ROW_LONG_LINE_PAD\n".repeat(700)}`;
    fs.writeFileSync(path.join(fx.localEnvRoot, "large.txt"), large);
    expect((await (await fx.hub.rootConversation.submit({ type: "input", content: "read large.txt" }, ctx)).wait(ctx)).status).toBe("done");
    expect(aid).toMatch(/^att_pub_/);
    const rootMsgs = (await fx.hub.getTopicView("root", ctx)).messages;
    expect(rootMsgs.some((m) => m.role === "assistant" && m.text.includes(`FOUND:${needle}`))).toBe(true);

    expect((await fx.api!.get(`/api/uploads/${encodeURIComponent(aid)}`)).status).toBe(403);
    expect((await fx.api!.get(`/api/uploads/${encodeURIComponent(aid)}/meta`)).status).toBe(403);
    await expect(
      fx.hub.dispatchTicket({ commandId: "s2-d", title: "t", goal: "g", scope: "s", role: "coder", attachmentIds: [aid] }, ctx),
    ).rejects.toMatchObject({ status: 403, code: "internal_overflow_asset_not_dispatchable" });

    const t2 = await fx.hub.createTopic("Iso", ctx);
    const c2 = (await fx.hub.harness.conversation(t2.conversationId as ConversationId, ctx))!;
    await (await c2.submit({ type: "input", content: "cross-read" }, ctx)).wait(ctx);
    const res2 = (await c2.entries({}, 20, undefined, ctx)).items
      .filter(ToolResultEntry.is)
      .map((e) => e.model?.[0])
      .find((m) => m?.role === "toolResult" && m.toolName === "kulo_inspect_asset");
    expect(res2?.role === "toolResult" && res2.isError).toBe(true);
    expect(res2 && res2.role === "toolResult" ? contentText(res2.content) : "").toMatch(/asset_reference_denied|无权|尚未收到/);
    expect((await fx.hub.rootConversation.agent(ctx)).tools.map((t) => t.name)).toContain("kulo_inspect_asset");
  });

  it("triggers 200k early compaction when idle, projects 1M thresholds, opens circuit-breaker", async () => {
    const dir = useTempDir("kulo-s2-g-");
    const prov = fauxProvider({
      provider: "s2-g",
      models: [
        { id: "m1", contextWindow: 256_000, maxTokens: 4_096 }, { id: "gemini-1m", contextWindow: 1_048_576, maxTokens: 64_000 },
      ],
    });
    const models = createModels();
    models.setProvider(prov.provider);

    const nowMs = 1_700_000_000_000;
    const calls: number[] = [];
    const fakeH = {
      snapshot: async (doc: { kind: string }) =>
        doc.kind === KuloStateDoc.kind
          ? { topics: { root: { id: "root", conversationId: 1, title: "Kulo", createdAt: 1, updatedAt: 1, master: true } } }
          : { run: undefined, compactions: [] },
      conversation: async () => ({
        id: 1 as ConversationId,
        agent: async () => ({
          model: { provider: "s2-g", modelId: "m1" },
          compaction: { enabled: true, reserveTokens: 2_048, keepRecentTokens: 1_024, backgroundTokens: 64_000 },
        }),
        context: async () => ({
          entries: Array.from({ length: 12 }, (_, i) => ({ id: (i + 1) as EntryId, kind: UserEntry.kind })),
          contributions: Array.from({ length: 12 }, (_, i) => [{ role: "user", content: `item ${i} ${"x".repeat(800)}`, timestamp: i + 1 }]),
        }),
        compact: async () => {
          calls.push(nowMs);
          return (100 + calls.length) as never;
        },
      }),
    };
    const mkG = (
      defaultModel: string,
      contextWindow: number,
      compaction?: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => {
      const cfg = resolveHubConfig({
        stateDir: dir,
        model: { defaultProvider: "s2-g", defaultModel, contextWindow, ...(compaction ? { compaction: compaction as never } : {}) },
      });
      return new HubContextGuard({
        harness: fakeH as never, models, settingsStore: new LiveSettingsStore(cfg, path.join(dir, "identity")),
        runtimeGates: { isClosed: () => false, isHandoverBarrierActive: () => false, isRecovering: () => false }, ...extra,
      });
    };

    const idleV = {
      entries: [{ id: 50 as EntryId, kind: UserEntry.kind, model: [{ role: "user", content: "hi", timestamp: 1 }] }],
      docs: { "pi.live": { run: undefined, compactions: [] } },
    } as unknown as ConversationView;
    expect(mkG("gemini-1m", 1_048_576).projectLiveContext(idleV, 1)).toMatchObject({ softLimit: 160_000, warnLimit: 200_000 });

    const guard = mkG(
      "m1",
      256_000,
      { enabled: true, reserveTokens: 2_048, keepRecentTokens: 1_024, backgroundTokens: 64_000 },
      { hardCeilingTokens: () => 200_000, now: () => nowMs },
    );
    const tryEarly = (tokens: number) =>
      guard.maybeTriggerEarlyCompaction("root", 1, { tokens, window: 256_000, softLimit: 72_000, warnLimit: 108_000 }, idleV, ctx);
    expect(await tryEarly(150_000)).toBeUndefined();
    expect((await tryEarly(205_000))?.compacted).toBe(true);
    expect(calls).toHaveLength(1);

    guard.projectLiveContext(idleV, 1);
    for (let i = 0; i < EARLY_COMPACT_CIRCUIT_MAX_FAILURES; i++) {
      guard.recordCompactionDeclined(1, "unredacted_in_memory_secret");
    }
    expect(guard.isEarlyCompactionCircuitOpen(1, 50, nowMs)).toBe(true);
    expect(guard.projectLiveContext(idleV, 1).compactionError).toBeUndefined();
    expect(await tryEarly(210_000)).toBeUndefined();
    expect(calls).toHaveLength(1);

    const cmpV = {
      entries: [
        { id: 50 as EntryId, kind: UserEntry.kind, model: [{ role: "user", content: "hi", timestamp: 1 }] },
        { id: 51 as EntryId, kind: CompactionEntry.kind, head: 50 as EntryId, model: [] },
      ],
      docs: { "pi.live": { run: undefined, compactions: [] } },
    } as unknown as ConversationView;
    expect(guard.projectLiveContext(cmpV, 1).compactionError).toBeUndefined();
    expect(guard.isEarlyCompactionCircuitOpen(1, 51, nowMs)).toBe(false);
  });
});
