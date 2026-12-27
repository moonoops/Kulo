import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
  CompactionEntry, Harness, LiveDoc, MemoryStorage, ToolResultEntry, UserEntry, createRegistry,
  type ConversationId, type ConversationView, type EntryId, type HookApi, type ToolExecutionResult, type ToolHookCall, type ToolHooks,
} from "@earendil-works/pi-durable";
import { CANDIDATE_CHAT_KEEP_RECENT_TOKENS as CAND_KEEP, CANDIDATE_CHAT_SOFT_BACKGROUND_TRIGGER_TOKENS as CAND_SOFT, DEFAULT_COMPACTION_CONFIG as DEF, buildAdaptiveCompactionPolicy, buildChatCompactionPolicy, clampCompactionConfigForWindow, computeContextThresholds, resolveHubConfig } from "../packages/hub/src/config.js";
import {
  EARLY_COMPACT_CIRCUIT_MAX_FAILURES, HubContextGuard, createContextCompactionController,
  estimateActiveContextFromContextView, estimateContextFromWatchView,
} from "../packages/hub/src/context-compaction.js";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { LiveSettingsStore } from "../packages/hub/src/hub-kernel-ports.js";
import {
  ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES as OVERFLOW_MAX, TOOL_OVERFLOW_MARKER_RE,
  activeArchiveTurn, containsToolOverflowMarker, createOrchestratorToolOverflowExtension, type OrchestratorToolOverflowEvent,
} from "../packages/hub/src/orchestrator-tool-overflow.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { toolOutputArchive } from "../packages/hub/src/tool-output-archive.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import {
  allToolResults, contentText, createHubFixture, createScriptedModels, textTurn, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { createGate, registerCleanup, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const clamp = (win: number, cfg = DEF) => clampCompactionConfigForWindow(cfg, win);
const trig = (win: number, c = clamp(win)) => win - c.reserveTokens - c.backgroundTokens;
const thresh = (win: number, cfg = DEF, soft?: number) => computeContextThresholds(cfg, win, soft);
const toolHooks = (ext: ReturnType<typeof createOrchestratorToolOverflowExtension>) =>
  ext.hooks!.find(h => h.task === "pi.tool")!.handlers as ToolHooks;
const sub = async (conv: { submit: any }, content: string) =>
  (await conv.submit({ type: "input", content }, ctx)).wait(ctx);
const addUsers = (conv: { id: ConversationId; commit: any }, n: number, textAt: (i: number) => string, baseTs = 1) =>
  conv.commit(async (tx: any) => {
    for (let i = 0; i < n; i++) {
      await tx.appendEntry(UserEntry, conv.id, { model: [{ role: "user", content: textAt(i), timestamp: baseTs + i }] });
    }
  }, ctx);

afterEach(() => vi.restoreAllMocks());

describe("Stage 1 & Varin #6: Adaptive Compaction, Estimation, Manual Compact & Pruning", () => {
  it("clamps 32K–1M compaction policies, keeps warnLimit < blocking, caps chat 72k/16k", () => {
    const c32 = clamp(32_768);
    is(c32.reserveTokens, 8_192);
    expect(c32.keepRecentTokens).toBeLessThan(32_768 - c32.reserveTokens);
    expect(trig(32_768, c32)).toBeGreaterThan(c32.keepRecentTokens);
    const c64 = clamp(65_536);
    expect(trig(65_536, c64)).toBeGreaterThan(30_000);
    expect(trig(65_536, c64) - c64.keepRecentTokens).toBe(8_192);
    eq(clamp(128_000), { ...DEF, backgroundTokens: 44_647 });

    const [c200, c1m] = [clamp(200_000), clamp(1_048_576)];
    eq([
      trig(200_000, c200), c1m.keepRecentTokens, trig(1_048_576, c1m),
      clamp(1_048_576, { ...DEF, backgroundTokens: 0 }).backgroundTokens,
      clamp(200_000, { ...DEF, backgroundTokens: 70_000 }).backgroundTokens,
    ], [110_169, 192_000, 734_003, 0, 70_000]);
    expect(trig(1_048_576, clamp(1_048_576, { ...DEF, backgroundTokens: 400_000 }))).toBeGreaterThan(200_000);

    const mkM = (id: string, contextWindow: number, provider = "p") => ({ provider, id, contextWindow });
    const adapt = buildAdaptiveCompactionPolicy(DEF, [
      mkM("qwen-32k", 32_768, "local"), mkM("qwen-128k", 128_000, "local"),
      mkM("claude-200k", 200_000, "anthropic"), mkM("gemini-1m", 1_048_576, "google-vertex"),
    ]);
    mo(adapt.modelOverrides, { "local/qwen-32k": c32, "anthropic/claude-200k": c200, "google-vertex/gemini-1m": c1m });
    eq(adapt.modelOverrides?.["local/qwen-128k"], clamp(128_000));

    const candCfg = { ...DEF, keepRecentTokens: CAND_KEEP };
    [32_768, 65_536, 128_000, 200_000, 1_000_000].forEach((win) => {
      [thresh(win), thresh(win, candCfg, CAND_SOFT)].forEach((r) => {
        expect(r.warnLimit).toBeLessThan(r.blocking);
        expect(r.warnLimit).toBeGreaterThanOrEqual(r.softLimit);
      });
      win >= 128_000 && mo(thresh(win, candCfg, CAND_SOFT), { softLimit: 72_000, keepRecentTokens: 16_000 });
    });
    const t32 = thresh(32_768);
    eq([t32.softLimit, t32.blocking], [17_818, 24_576]);
    expect(t32.warnLimit).toBeGreaterThan(17_818);
    expect(t32.warnLimit).toBeLessThan(24_576);
    mo(thresh(500_000), { softLimit: 350_000, keepRecentTokens: 100_000, warnLimit: 400_000 });
    mo(thresh(1_048_576), { softLimit: 734_003, keepRecentTokens: 192_000, warnLimit: 838_861 });

    const chatPol = buildChatCompactionPolicy(
      DEF, [mkM("m-32k", 32_768), mkM("m-200k", 200_000), mkM("m-1m", 1_000_000)], { keepRecentTokens: CAND_KEEP },
    );
    eq([
      DEF.keepRecentTokens, chatPol.keepRecentTokens,
      trig(200_000, chatPol.modelOverrides!["p/m-200k"]!),
      trig(1_000_000, chatPol.modelOverrides!["p/m-1m"]!),
    ], [24_000, 16_000, 72_000, 72_000]);

    const sim = (soft: number, keep: number) => {
      let [active, peak, sum] = [4_000, 4_000, 0];
      Array.from({ length: 40 }, () => {
        active += 5_500;
        peak = Math.max(peak, active);
        sum += active;
        active > soft && (active = 4_000 + keep + 1_500);
      });
      return { peak, avg: Math.round(sum / 40) };
    };
    const [l2, c2] = [thresh(200_000), thresh(200_000, candCfg, CAND_SOFT)];
    const [ls, cs] = [sim(l2.softLimit, l2.keepRecentTokens), sim(c2.softLimit, c2.keepRecentTokens)];
    expect(cs.peak).toBeLessThan(ls.peak);
    expect(cs.avg).toBeLessThan(ls.avg);
    expect(cs.peak).toBeLessThanOrEqual(80_000);
  });

  it("avoids watch underestimation, keeps history search resident, handles manual compact API", async () => {
    const seen: TranscriptContext[] = [];
    const rec = <T>(reply: T) => (req: TranscriptContext) => (seen.push(structuredClone(req)), reply);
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
    const root1 = fx1.hub.rootConversation;
    expect((await root1.agent(ctx)).tools.map((t) => t.name))
      .toEqual(expect.arrayContaining(["kulo_history_search", "kulo_history_read"]));
    await sub(root1, "save ALPHA-9941");
    await sub(root1, "recall ALPHA-9941");
    is(seen.length, 3);

    await addUsers(root1, 120, (i) => `long ${i} ${"content ".repeat(160)}`);
    await addUsers(root1, 80, (i) => `short ${i}`, 1000);
    const exact = estimateActiveContextFromContextView(await root1.context(ctx));
    expect(exact.tokens).toBeGreaterThan(10_000);
    const watch = await root1.watch(ctx, { min: 80, max: 160 });
    registerCleanup(() => watch.stop());
    eq([Boolean(watch.value.before), estimateContextFromWatchView(watch.value)], [true, undefined]);
    const conv = await waitFor(async () => {
      const l = (await fx1.hub.getTopicView("root", ctx)).live;
      return l.context?.tokens !== undefined ? l : undefined;
    }, 3_000);
    mo(conv.context, { tokens: exact.tokens, window: 128_000 });
    expect(conv.context?.warnLimit).toBeLessThan(128_000 - 16_384);
    await fx1.close();

    const gate = createGate();
    const [rawSec, argSec, sigSec] = [
      "kulo_decline_probe_secret_9876543210", "kulo_opaque_tool_arg_token_987654", "kulo_presigned_url_sig_abcdef123456",
    ];
    const prompts: string[] = [];
    let call = 0;
    const fx2 = await createHubFixture({
      http: true, enableLocalEnv: false,
      scripted: {
        provider: "s1-cmp", models: [{ id: "m1", contextWindow: 16_384, maxTokens: 2_048 }],
        respond: async (input) => {
          prompts.push(JSON.stringify(input.messages));
          if (++call === 1) {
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
    const postC = (t = "root") => fx2.api!.post<any>(`/api/topics/${t}/compact`);
    is((await postC("local-draft-1")).status, 404);
    const emptyR = await postC();
    eq([emptyR.status, emptyR.data], [200, { compacted: false, reason: "nothing_to_compact" }]);

    await addUsers(fx2.hub.rootConversation, 18, (i) => {
      const pad = "filler text ".repeat(200);
      return i === 3 ? `https://cdn.example.test/doc?sig=${sigSec} ${pad}`
        : i === 2 ? `with ${rawSec} token=${argSec} ${pad}` : `seg ${i} ${pad}`;
    });
    fx2.hub.connectionManager.rememberSecrets([rawSec]);
    const [d1, d2] = await Promise.all([fx2.hub.compactTopic("root", ctx), fx2.hub.compactTopic("root", ctx)]);
    eq([d1.compacted, d2], [true, d1]);
    const tid = d1.compacted ? d1.taskId : 0;
    is((await postC()).status, 409);

    gate.resolve();
    await fx2.hub.harness.waitForTask(tid as never, ctx);
    const out = prompts.join("\n");
    expect(out).toContain("[已隐藏]");
    expect(out).not.toMatch(new RegExp(`${rawSec}|${sigSec}`));
    const after = await fx2.hub.rootConversation.context(ctx);
    is(after.head?.kind, "pi.compaction");
    expect(JSON.stringify(after.head?.model ?? [])).not.toContain(rawSec);
    is((await fx2.hub.getTopicView("root", ctx)).live.context?.compactionError, undefined);

    await addUsers(fx2.hub.rootConversation, 16, (i) => `batch2 ${i} ${"more content ".repeat(220)}`, 500);
    const acc = await postC();
    is(acc.status, 202);
    expect(acc.data.taskId).toBeGreaterThan(tid);
    await fx2.hub.harness.waitForTask(acc.data.taskId as never, ctx);
  });

  it("prunes deferred tools only once after compaction commits when idle (Varin #6)", async () => {
    let harness!: Harness;
    let authorized = false;
    const pruned: Array<{ cid: number; eid: number }> = [];
    const sc = createScriptedModels({
      provider: "cmp-r", models: [{ id: "m1", contextWindow: 2048, maxTokens: 512 }],
      fallback: () => textTurn("keep packages/hub/src/hub.ts."),
    });
    const ctrl = createContextCompactionController({
      getHarness: () => harness,
      authorizeBaseline: async (_cid, head) => authorized && head.kind === "pi.compaction",
      onCompactionBaseline: async (cid, eid) => void pruned.push({ cid: Number(cid), eid }),
    });
    const reg = createRegistry();
    reg.install(ctrl.extension);
    harness = await Harness.open(new MemoryStorage(), {
      models: sc.models, registry: reg,
      settings: {
        retry: { enabled: false, maxRetries: 1, baseDelayMs: 1 },
        compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 512, backgroundTokens: 0 },
      },
    }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, {
      agent: { model: { provider: "cmp-r", modelId: "m1" }, thinkingLevel: "off", extensions: [ctrl.extension] },
    });
    await addUsers(conv, 8, (i) => `hist ${i} ${"record ".repeat(120)}`);

    const done = await harness.waitForTask(await conv.compact(undefined, ctx), ctx);
    is(done.state.outcome.status, "completed");
    if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId !== undefined) {
      await (await harness.submission(done.state.outcome.result.submissionId, ctx))?.wait(ctx);
    }
    is(pruned.length, 0);

    const setRun = (run: unknown) => harness.commit(async (tx) => {
      (await tx.doc(LiveDoc, conv.id)).run = run as never;
    }, ctx);
    const prune = () => ctrl.pruneCommittedBaseline(conv.id, ctx, false);
    await setRun({ id: "run-1" });
    eq([await prune(), pruned.length], [false, 0]);
    await setRun(undefined);
    eq([await prune(), pruned.length], [false, 0]);
    authorized = true;
    eq([await prune(), pruned.length], [true, 1]);
    eq([await prune(), pruned.length], [false, 1]);
  });
});

describe("Stage 2: Top-Level Chat Tool Overflow, internalOnly Isolation & 200k Early Guard", () => {
  const mockApi = (convId: number, isSet = false, isW = false, first = 1) => ({
    conversationId: convId as ConversationId, taskId: 11,
    entry: async () => ({ id: first, conversationId: convId, kind: UserEntry.kind }),
    entries: async () => ({ items: [{ id: first, conversationId: convId, kind: UserEntry.kind }] }),
    snapshot: async (doc: unknown) => {
      if (doc === LiveDoc) return { run: { first, inputs: [first] } };
      if (doc === KuloStateDoc) {
        return isW
          ? { conversationToTopic: {}, conversationToTicket: { [String(convId)]: "T-1" }, tickets: {}, topics: {} }
          : { conversationToTopic: { [String(convId)]: convId === 1 ? "root" : `t_${convId}` }, conversationToTicket: {}, topics: { root: { id: "root", conversationId: 1 } } };
      }
      return doc === SettingsAssistantDoc ? (isSet ? { conversationId: convId, conversations: {} } : { conversations: {} }) : undefined;
    },
  }) as unknown as HookApi;
  const outOf = (r?: ToolExecutionResult) => (r?.output?.[0]?.type === "text" ? r.output[0].text : "");

  it("retires legacy plaintext spills during restart and periodic cleanup, preserving bound reports", async () => {
    const dir = path.join(useTempDir("kulo-overflow-retention-"), "uploads");
    const uploads = new KuloUploadStore(dir);
    const save = (toolOutput: boolean) => {
      const attachment = uploads.saveUpload({
        name: "results.txt", mimeType: "text/plain", bytes: Buffer.from("full evidence"), ownerId: "agent:1",
        internalOnly: true, internalKind: toolOutput ? "tool-overflow" : undefined,
      });
      uploads.bindAttachments([attachment.id], "conversation:1", "agent:1");
      return attachment.id;
    };
    const old = save(true), report = save(false), next = new KuloUploadStore(dir);
    expect(next.cleanupAll()).toBe(1);
    expect(next.getUpload(old)).toBeNull();
    const another = save(true);
    expect(await next.cleanupAllAsync({ now: Date.now() + 91 * 86_400_000 })).toBe(1);
    expect(next.getUpload(another)).toBeNull();
    expect(fs.readdirSync(dir).every(name => name.startsWith(report))).toBe(true);
    expect(next.readUploadBytes(next.getUpload(report)!).toString()).toBe("full evidence");
    expect(next.cleanupAll()).toBe(0);
  });

  it("stages allowlisted chat tools, redacts before publication, replays idempotently, degrades safely", async () => {
    const runtime = { stateDir: useTempDir("kulo-s2-"), mcpAuthority: () => "test" };
    registerCleanup(registerDataKey(runtime.stateDir, randomBytes(32)));
    const archive = toolOutputArchive(runtime.stateDir);
    const events: OrchestratorToolOverflowEvent[] = [];
    const secret = "kulo_raw_stage2_secret_99887766";
    let failKnown = false;
    const { afterTool } = toolHooks(createOrchestratorToolOverflowExtension({
      ...runtime, redact: (t) => t.replaceAll(secret, "[已隐藏]"), isKnownSecret: (t) => failKnown || t.includes(secret),
      thresholdChars: 200, headChars: 60, tailChars: 40, onEvent: (e) => events.push(e),
    }));
    const run = (call: Partial<ToolHookCall> & { id: string; name: string }, res: ToolExecutionResult, api = mockApi(1)) =>
      afterTool({ type: "toolCall", arguments: {}, ...call }, res, api, ctx);
    const body = `HEAD_LINE_001\n${"MIDDLE_CHUNK_DATA_".repeat(30)}\ncontains ${secret} here\n${"TRAILING_LINES_".repeat(15)}\nTAIL_END_999`;
    const bodyRes: ToolExecutionResult = { output: [{ type: "text", text: body }] };

    await Promise.all([
      { id: "c0", name: "kulo_status" },
      { id: "c1", name: "read", parent: { taskId: 9 as never, callId: "p1" } },
      { id: "c2", name: "bash" }, { id: "c3", name: "read" }, { id: "c4", name: "web_fetch" },
    ].map(async (call, i) => is(await run(
      call,
      i === 2 ? { ...bodyRes, diagnostics: [{ severity: "error" as const, code: "blocked", message: "blocked" }] } : bodyRes,
      mockApi(i === 3 ? 99 : 1, i === 4, i === 3, i + 2),
    ), undefined)));

    const orig: ToolExecutionResult = {
      output: [{ type: "text", text: body }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
      isError: true, details: { sources: [{ url: "https://example.test" }] },
      structuredOutput: { ok: false, lines: 500 }, control: { addTools: ["kulo_history_read"] },
    };
    const spilled = await run({ id: "spill_1", name: "web_fetch", arguments: { url: "https://example.test" } }, orig);
    mo(spilled, {
      isError: true, details: orig.details, structuredOutput: orig.structuredOutput, control: { addTools: ["kulo_history_read"] },
    });
    const outTxt = outOf(spilled);
    eq([spilled!.output!.length, containsToolOverflowMarker(outTxt), outTxt.includes(secret)], [2, true, false]);
    const aid = TOOL_OVERFLOW_MARKER_RE.exec(outTxt)?.[1]!;

    const turn = await activeArchiveTurn(runtime, mockApi(1), ctx);
    const staged = archive.read(turn!.scope, { archive_id: aid }, turn!.turnKey);
    expect(staged.status).toBe("ok");
    expect(staged.text).not.toContain(secret);
    expect(staged.text).toContain("[已隐藏]");
    expect(staged.text).toContain("MIDDLE_CHUNK_DATA_");
    const repTxt = outOf(await run({ id: "spill_1", name: "web_fetch", arguments: { url: "https://example.test" } }, orig));
    eq(repTxt, outTxt);

    failKnown = true;
    const rfTxt = outOf(await run({ id: "c_rf", name: "bash" }, bodyRes));
    failKnown = false;
    eq([rfTxt.includes("redaction_verification_failed"), rfTxt.includes("archive_id="),
      events.some((e) => e.kind === "degraded_redaction" && e.callId === "c_rf")], [true, false, true]);

    vi.spyOn(archive, "stage").mockImplementationOnce(() => {
      throw new Error("ENOSPC");
    });
    const ioTxt = outOf(await run({ id: "c_io", name: "read" }, bodyRes));
    eq([ioTxt.includes("KULO_TOOL_OVERFLOW_DEGRADED"), new RegExp(`archive_id=|${secret}`).test(ioTxt),
      events.some((e) => e.kind === "degraded_io" && e.callId === "c_io")], [true, false, true]);

    const { afterTool: defAfter } = toolHooks(createOrchestratorToolOverflowExtension({ ...runtime, redact: (t) => t }));
    const runDef = (id: string, name: string, res: ToolExecutionResult) => defAfter({ type: "toolCall", id, name, arguments: {} }, res, mockApi(1), ctx);
    const cjkOut = outOf(await runDef("c-cjk", "read", { output: [{ type: "text", text: "中文测试内容段落".repeat(2_250) }] }));
    is(TOOL_OVERFLOW_MARKER_RE.test(cjkOut), true);
    expect(Buffer.byteLength(cjkOut, "utf8")).toBeLessThan(OVERFLOW_MAX + 2_048);
    is(TOOL_OVERFLOW_MARKER_RE.test(outOf(await runDef("c-l", "read", { output: [{ type: "text", text: "x\n".repeat(2_100) }] }))), true);
    const bashSpill = await runDef("c-b", "bash", {
      output: [{ type: "text", text: "log\n".repeat(2_500) }],
      diagnostics: [
        { severity: "info", code: "full_output", message: "/tmp/raw.log" },
        { severity: "error", code: "exit_code", message: "1" },
      ],
    });
    eq(bashSpill?.diagnostics?.map(d => d.code), ["exit_code"]);

    expect(fs.existsSync(path.join(runtime.stateDir, "uploads"))).toBe(false);
    archive.discard(turn!.turnKey);
  });

  it("applies the 32 KiB MCP and structured limit by UTF-8 bytes; a missing key returns a preview only", async () => {
    const runtime = { stateDir: useTempDir("kulo-s2-mcp-"), mcpAuthority: () => "test", redact: (s: string) => s };
    const invoke = (api: HookApi, id: string, text: string, structured = false) => {
      const { afterTool } = toolHooks(createOrchestratorToolOverflowExtension(runtime));
      return afterTool({ type: "toolCall", id, name: structured ? "query" : "kulo_connection_use", arguments: structured
        ? {} : { operation: "mcp", params_json: JSON.stringify({ tool: "list_files" }) } }, {
        output: [{ type: "text", text: structured ? "compact" : text }],
        ...(structured ? { structuredOutput: { body: text } } : {}),
      }, api, ctx);
    };
    const exactly32K = "文件 ".repeat(4_680) + "12345678", extra = exactly32K + "x";
    expect(Buffer.byteLength(exactly32K)).toBe(32 * 1_024);
    const api = mockApi(1);
    const preview = outOf(await invoke(api, "no-key", extra));
    expect(preview).toContain("KULO_TOOL_OVERFLOW_DEGRADED");
    expect(preview).not.toMatch(/archive_id=|asset_id=/);
    expect(fs.readdirSync(runtime.stateDir)).toEqual([]);
    registerCleanup(registerDataKey(runtime.stateDir, randomBytes(32)));
    expect(await invoke(api, "exact", exactly32K)).toBeUndefined();
    const turn = await activeArchiveTurn(runtime, api, ctx);
    const archive = toolOutputArchive(runtime.stateDir);
    for (const structured of [false, true]) {
      const text = outOf(await invoke(api, structured ? "json" : "mcp", extra, structured));
      const archive_id = TOOL_OVERFLOW_MARKER_RE.exec(text)?.[1];
      expect(archive_id).toBeTruthy();
      const result = archive.read(turn!.scope, { archive_id, start_line: 1, end_line: 1 }, turn!.turnKey);
      expect(result.status).toBe("ok");
      expect(result.text).toContain("文件");
    }
    archive.discard(turn!.turnKey);
  });

  it("erases staged output on private calls and metadata, even before a health tool finishes", async () => {
    const runtime = { stateDir: useTempDir("kulo-s2-private-"), mcpAuthority: () => "test", redact: (s: string) => s };
    registerCleanup(registerDataKey(runtime.stateDir, randomBytes(32)));
    const archive = toolOutputArchive(runtime.stateDir);
    const ext = createOrchestratorToolOverflowExtension(runtime);
    const { afterTool: after, beforeTool: before } = toolHooks(ext);
    const raw: ToolExecutionResult = { output: [{ type: "text", text: "example\n".repeat(3_001) }] };
    for (const [idx, name] of ["kulo_apple_health", "kulo_history_read", "kulo_memory_recall", "auth_login", "privateIds", "privateContext"].entries()) {
      const api = mockApi(1, false, false, idx + 1);
      const turn = await activeArchiveTurn(runtime, api, ctx);
      const first: ToolHookCall = { type: "toolCall", id: "public", name: "read", arguments: {} };
      const archive_id = TOOL_OVERFLOW_MARKER_RE.exec(outOf(await after(first, raw, api, ctx)))?.[1];
      const read = () => archive.read(turn!.scope, { archive_id }, turn!.turnKey);
      expect(read().status).toBe("ok");
      if (name === "privateIds" || name === "privateContext") {
        await after({ ...first, id: "private" }, { ...raw, details: { [name]: name === "privateIds" ? [1] : true } }, api, ctx);
      } else {
        await before({ type: "toolCall", id: "private", name, arguments: {} }, api, ctx);
      }
      expect(read().status).not.toBe("ok");
      expect(outOf(await after({ ...first, id: "later" }, raw, api, ctx))).not.toContain("archive_id=");
      expect(archive.finish(turn!.scope, turn!.turnKey)).toBe(0);
    }
  });

  it("discards an unsealed buffer on cancellation or a changed grant without waiting for afterRun", async () => {
    let grant = "initial";
    const runtime = { stateDir: useTempDir("kulo-s2-cancel-"), mcpAuthority: () => grant, redact: (s: string) => s };
    registerCleanup(registerDataKey(runtime.stateDir, randomBytes(32)));
    const archive = toolOutputArchive(runtime.stateDir);
    const ext = createOrchestratorToolOverflowExtension(runtime);
    const { afterTool } = toolHooks(ext);
    for (const first of [1, 2]) {
      const api = mockApi(1, false, false, first);
      const turn = await activeArchiveTurn(runtime, api, ctx);
      const result = await afterTool({ type: "toolCall", id: "read-1", name: "read", arguments: {} }, {
        output: [{ type: "text", text: "row\n".repeat(2_000) }],
      }, api, ctx);
      const archive_id = TOOL_OVERFLOW_MARKER_RE.exec(outOf(result))?.[1];
      // Read with the original grant to distinguish an erased buffer from a denied lookup.
      const read = () => archive.read(turn!.scope, { archive_id }, turn!.turnKey);
      expect(read().status).toBe("ok");
      if (first === 2) grant = "changed";
      const snapshot = first === 1 ? mockApi(1, false, false, 0).snapshot : api.snapshot;
      ext.revalidate({ snapshot } as Harness);
      await waitFor(() => read().status !== "ok");
      expect(archive.finish(turn!.scope, turn!.turnKey)).toBe(0);
    }
  });

  it("allows same-turn reads, isolates archive and legacy internal assets from dispatch, HTTP, and other topics", async () => {
    const needle = "MIDDLE_NEEDLE_STAGE2_7741";
    let aid = "", legacyId = "";
    const lastRes = (req: TranscriptContext) => toolResultText(allToolResults(req).at(-1));
    const fx = await createHubFixture({
      http: true, enableLocalEnv: true, authToken: "s2-tok", hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } },
      scripted: {
        provider: "s2-iso", models: [{ id: "m1", contextWindow: 128_000, maxTokens: 4_096 }],
        orchestrator: [
          () => toolTurn("read", { path: "large.txt" }),
          (req) => {
            const txt = lastRes(req);
            aid = TOOL_OVERFLOW_MARKER_RE.exec(txt)?.[1] ?? "";
            return toolTurn("kulo_tool_output_read", { archive_id: aid, start_line: 421, end_line: 421 });
          },
          (req) => (lastRes(req).includes(needle) ? `FOUND:${needle}` : "MISSING"),
          () => toolTurn("kulo_tool_output_read", { archive_id: aid, start_line: 421, end_line: 421 }),
          () => toolTurn("tool_search", { query: "kulo_inspect_asset", limit: 3 }),
          () => toolTurn("kulo_inspect_asset", { asset_id: legacyId, offset: 0, limit: 1000 }),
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
    writeFile(
      path.join(fx.localEnvRoot, "large.txt"),
      `${"HEADER_ROW_LONG_LINE_PAD\n".repeat(420)}${needle}\n${"FOOTER_ROW_LONG_LINE_PAD\n".repeat(700)}`,
    );
    is((await sub(fx.hub.rootConversation, "read large.txt")).status, "done");
    expect(aid).toBeTruthy();
    expect(fx.hub.uploads.getUpload(aid)).toBeNull();
    const rootMsgs = (await fx.hub.getTopicView("root", ctx)).messages;
    is(rootMsgs.some((m) => m.role === "assistant" && m.text.includes(`FOUND:${needle}`)), true);

    const archivePath = `/api/uploads/${encodeURIComponent(aid)}`;
    eq([(await fx.api!.get(archivePath)).status, (await fx.api!.get(archivePath + "/meta")).status], [404, 404]);
    await expect(
      fx.hub.dispatchTicket({ commandId: "s2-a", title: "t", goal: "g", scope: "s", memberId: "kulo", attachmentIds: [aid] }, ctx),
    ).rejects.toMatchObject({ status: 400, code: "attachment_not_found" });

    legacyId = fx.hub.uploads.saveUpload({ name: "old.txt", mimeType: "text/plain", ownerId: "agent:1",
      internalOnly: true, internalKind: "tool-overflow", bytes: Buffer.from(needle) }).id;
    fx.hub.uploads.bindAttachments([legacyId], "conversation:1", "agent:1");
    const enc = encodeURIComponent(legacyId);
    eq([(await fx.api!.get(`/api/uploads/${enc}`)).status, (await fx.api!.get(`/api/uploads/${enc}/meta`)).status], [403, 403]);
    await expect(
      fx.hub.dispatchTicket({ commandId: "s2-d", title: "t", goal: "g", scope: "s", memberId: "kulo", attachmentIds: [legacyId] }, ctx),
    ).rejects.toMatchObject({ status: 403, code: "internal_overflow_asset_not_dispatchable" });

    const t2 = await fx.hub.createTopic("Iso", ctx);
    const c2 = (await fx.hub.harness.conversation(t2.conversationId as ConversationId, ctx))!;
    await sub(c2, "cross-read");
    const results = (await c2.entries({}, 20, undefined, ctx)).items.filter(ToolResultEntry.is).map((e) => e.model?.[0]);
    const denied = results.find((m) => m?.role === "toolResult" && m.toolName === "kulo_tool_output_read");
    expect(denied && contentText(denied.content)).toContain("revoked");
    expect(JSON.stringify(results)).not.toContain(needle);
    const res2 = results.find((m) => m?.role === "toolResult" && m.toolName === "kulo_inspect_asset");
    is(res2?.role === "toolResult" && res2.isError, true);
    expect(res2 && res2.role === "toolResult" ? contentText(res2.content) : "").toMatch(/asset_reference_denied|无权|尚未收到/);
    expect((await fx.hub.rootConversation.agent(ctx)).tools.map((t) => t.name)).toContain("kulo_inspect_asset");
  });

  it("triggers 200k early compaction when idle, projects 1M thresholds, opens circuit-breaker", async () => {
    const dir = useTempDir("kulo-s2-g-");
    const { models } = createScriptedModels({
      provider: "s2-g",
      models: [
        { id: "m1", contextWindow: 256_000, maxTokens: 4_096 },
        { id: "gemini-1m", contextWindow: 1_048_576, maxTokens: 64_000 },
      ],
    });
    const nowMs = 1_700_000_000_000;
    const comp = { enabled: true, reserveTokens: 2_048, keepRecentTokens: 1_024, backgroundTokens: 64_000 };
    const calls: number[] = [];
    const fakeH = {
      snapshot: async (doc: { kind: string }) =>
        doc.kind === KuloStateDoc.kind
          ? { topics: { root: { id: "root", conversationId: 1, title: "Kulo", createdAt: 1, updatedAt: 1, master: true } } }
          : { run: undefined, compactions: [] },
      conversation: async () => ({
        id: 1 as ConversationId,
        agent: async () => ({ model: { provider: "s2-g", modelId: "m1" }, compaction: comp }),
        context: async () => ({
          entries: Array.from({ length: 12 }, (_, i) => ({ id: (i + 1) as EntryId, kind: UserEntry.kind })),
          contributions: Array.from({ length: 12 }, (_, i) => [{ role: "user", content: `item ${i} ${"x".repeat(800)}`, timestamp: i + 1 }]),
        }),
        compact: async () => (calls.push(nowMs), (100 + calls.length) as never),
      }),
    };
    const mkG = (defaultModel: string, contextWindow: number, compaction?: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const cfg = resolveHubConfig({
        stateDir: dir,
        model: { defaultProvider: "s2-g", defaultModel, contextWindow, ...(compaction ? { compaction: compaction as never } : {}) },
      });
      return new HubContextGuard({
        harness: fakeH as never, models, settingsStore: new LiveSettingsStore(cfg, path.join(dir, "identity")),
        runtimeGates: { isClosed: () => false, isHandoverBarrierActive: () => false, isRecovering: () => false }, ...extra,
      });
    };
    const mkView = (entries: unknown[]) => ({ entries, docs: { "pi.live": { run: undefined, compactions: [] } } }) as unknown as ConversationView;
    const u50 = { id: 50 as EntryId, kind: UserEntry.kind, model: [{ role: "user", content: "hi", timestamp: 1 }] };
    const idleV = mkView([u50]);
    const large = mkG("gemini-1m", 1_048_576), limit = large.projectLiveContext(idleV, 1);
    mo(limit, { softLimit: 734_003, warnLimit: 838_861 });
    await large.maybeTriggerEarlyCompaction("root", 1, { ...limit, tokens: 225_000 }, idleV, ctx);
    const noBackground = mkG("gemini-1m", 1_048_576, { ...DEF, backgroundTokens: 0 });
    await noBackground.maybeTriggerEarlyCompaction("root", 1, { ...limit, tokens: 930_000 }, idleV, ctx);
    expect(calls).toHaveLength(0);

    const guard = mkG("m1", 256_000, comp, { hardCeilingTokens: () => 200_000, now: () => nowMs });
    const tryEarly = (tokens: number) =>
      guard.maybeTriggerEarlyCompaction("root", 1, { tokens, window: 256_000, softLimit: 72_000, warnLimit: 108_000 }, idleV, ctx);
    eq([await tryEarly(150_000), (await tryEarly(205_000))?.compacted, calls.length], [undefined, true, 1]);

    guard.projectLiveContext(idleV, 1);
    Array.from({ length: EARLY_COMPACT_CIRCUIT_MAX_FAILURES }, () =>
      guard.recordCompactionDeclined(1, "unredacted_in_memory_secret"));
    eq([
      guard.isEarlyCompactionCircuitOpen(1, 50, nowMs),
      guard.projectLiveContext(idleV, 1).compactionError,
      await tryEarly(210_000), calls.length,
    ], [true, undefined, undefined, 1]);

    const cmpV = mkView([u50, { id: 51 as EntryId, kind: CompactionEntry.kind, head: 50 as EntryId, model: [] }]);
    eq([guard.projectLiveContext(cmpV, 1).compactionError, guard.isEarlyCompactionCircuitOpen(1, 51, nowMs)], [undefined, false]);
  });

  it("does not summarize on byte pressure alone, charges only the unmeasured suffix and suspends after ineffective installed heads", async () => {
    const dir = useTempDir("kulo-guard-");
    const cfg = resolveHubConfig({ stateDir: dir, model: { defaultProvider: "p", defaultModel: "m" } });
    const user = (n: number) => ({ role: "user", content: "x".repeat(n), timestamp: 1 });
    const tool = (n: number) => ({ role: "toolResult", content: [{ type: "text", text: "甲".repeat(n) }], timestamp: 2 });
    const usage = { role: "assistant", provider: "p", model: "m", content: [], stopReason: "stop", timestamp: 3,
      usage: { input: 10_000, cacheRead: 6_000, cacheWrite: 0, output: 100, totalTokens: 16_100 } };
    const view = (entries: unknown[]) => ({ entries, docs: { "pi.live": {} } }) as unknown as ConversationView;
    const tail = { id: 3, kind: UserEntry.kind, model: [user(100_000)] };
    const watch = { ...view([tail]), before: 1 } as unknown as ConversationView;
    const compact = vi.fn(async () => 10);
    const active = [user(10), tool(87_381), tail.model[0]!];
    const conversation = {
      compact, agent: async () => ({}),
      context: async () => ({ messages: active, entries: active.map((_, i) => ({ id: i + 1 })), contributions: active.map(m => [m]) }),
    };
    const guard = new HubContextGuard({
      settingsStore: new LiveSettingsStore(cfg, path.join(dir, "identity")), runtimeGates: { isClosed: () => false, isHandoverBarrierActive: () => false },
      models: { getModel: () => ({ contextWindow: 256_000 }) } as never,
      harness: { conversation: async () => conversation, snapshot: async () => ({ topics: { root: { conversationId: 1 } } }) } as never,
    });
    const idle = () => guard.maybeTriggerEarlyCompaction("root", 1, undefined, watch, ctx);
    await idle();
    expect(compact).not.toHaveBeenCalled();
    active[1] = tool(87_382);
    await idle();
    expect(compact).not.toHaveBeenCalled();
    active[2] = user(500_000);
    const underPressure = () => guard.maybeTriggerEarlyCompaction("root", 1,
      { tokens: 170_000, window: 256_000, softLimit: 128_000, warnLimit: 192_000 }, watch, ctx);
    expect((await underPressure())?.compacted).toBe(true);
    const select = (taskId: number, firstKept: number, blocking = false) => guard.admitCompaction(
      { reason: "threshold", entries: [{ id: 1 }], messages: [user(1000)], firstKept } as never,
      { taskId, conversationId: 1, snapshot: async () => ({ compactions: [{ taskId, blocking }] }) } as never, ctx);
    expect(await select(10, 3)).toBe(true);
    await underPressure();
    expect(compact).toHaveBeenCalledTimes(1);
    expect(await select(11, 3)).toBe(false);
    // Selecting a different prefix and receiving a summary do not mark it installed.
    expect(await select(12, 4)).toBe(true);
    const install = (id: number, head: number) => guard.projectLiveContext(view([{ id, kind: CompactionEntry.kind, head, model: [user(1200)] }]), 1);
    install(5, 4);
    install(5, 4);
    expect(await select(13, 6)).toBe(true);
    install(7, 6);
    expect(await select(14, 8)).toBe(false);
    expect(await select(15, 8, true)).toBe(true);

    guard.recordUsage(1, 8_000, usage as never);
    const aggregate = { ...usage, kuloAggregatedUsage: true, usage: { ...usage.usage, input: 80_000, totalTokens: 86_100 } };
    guard.recordUsage(1, 8_000, aggregate as never);
    eq([guard.wireRatio(1, { provider: "p", id: "m" }), guard.wireRatio(1, { provider: "p", id: "other" })], [2, 1]);
    const measured = view([{ id: 8, kind: "pi.assistant", model: [usage] }, { id: 9, kind: "pi.assistant", model: [aggregate] },
      { id: 10, kind: UserEntry.kind, model: [user(350)] }]);
    mo(guard.projectLiveContext(measured, 1), { tokens: 16_300, source: "usage" });

    // External ACP Main Brain replies never fall back to summing uncompacted durable transcript against the API fallback window.
    const acpNoUsage = view([
      { id: 11, kind: UserEntry.kind, model: [user(50_000)] },
      { id: 12, kind: "pi.assistant", data: {}, model: [{ ...usage, provider: "acp:codex", model: "gpt-5.4" }] },
    ]);
    eq(guard.projectLiveContext(acpNoUsage, 1), { window: 0, softLimit: 0, warnLimit: 0 });
    const acpWithUsage = view([
      { id: 11, kind: UserEntry.kind, model: [user(50_000)] },
      { id: 12, kind: "pi.assistant", data: { contextUsage: { usedTokens: 48_200, contextWindow: 272_000, updatedAt: 9 } },
        model: [{ ...usage, provider: "acp:codex", model: "gpt-5.4" }] },
    ]);
    eq(guard.projectLiveContext(acpWithUsage, 1), { tokens: 48_200, source: "usage", window: 272_000, softLimit: 0, warnLimit: 0 });

    // Per-topic ACP Main Brain override suppresses stale Built-in thresholds even when global settings uses Built-in.
    const perTopicGuard = new HubContextGuard({
      settingsStore: new LiveSettingsStore(cfg, path.join(dir, "identity-per-topic")),
      runtimeGates: { isClosed: () => false, isHandoverBarrierActive: () => false },
      models: { getModel: () => ({ contextWindow: 256_000 }) } as never,
      harness: {
        conversation: async () => conversation,
        snapshot: async () => ({
          conversationToTopic: { "2": "topic-acp" },
          topics: { "topic-acp": { id: "topic-acp", conversationId: 2, assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: { provider: "acp:antigravity", modelId: "gemini-3.1-pro" } } } },
        }),
      } as never,
    });
    perTopicGuard.projectLiveContext(measured, 2);
    await new Promise(r => setTimeout(r, 10));
    eq(perTopicGuard.projectLiveContext(measured, 2), { window: 0, softLimit: 0, warnLimit: 0 });
  });
});
