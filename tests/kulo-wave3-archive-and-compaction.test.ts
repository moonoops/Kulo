import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { CompactionEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { createKuloShellTool, normalizeShellOutput, takeShellCapture } from "../packages/env/src/shell-output.js";
import { CLUSTER_SYNC_SQLITE_DBS, CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS } from "../packages/hub/src/cluster-sync-extras.js";
import { checkpointFacts, compactionCandidate, completeCheckpoint } from "../packages/hub/src/compaction-policy.js";
import { calibratedContextTokens, calibrateWireRatio, SoftCompactionState } from "../packages/hub/src/context-compaction.js";
import {
  backupDatabase, clearEphemeralDatabases, HUB_DATABASES, HUB_EPHEMERAL_FILES,
  isPlainDatabase, openDatabase, registerDataKey, verifyDatabase,
} from "../packages/hub/src/core/protected-sqlite.js";
import { createArchive, unpackArchive } from "../packages/hub/src/data-archive.js";
import { exportKey } from "../packages/hub/src/data-key.js";
import { TOOL_OVERFLOW_MARKER_RE } from "../packages/hub/src/report-overflow.js";
import { toolOutputArchive } from "../packages/hub/src/tool-output-archive.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { allToolResults, createHubFixture, respond, sendAndWait, textTurn, toolResultText, toolTurn, transportFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const name = "tool-archive.sqlite";
const scope = { conversationId: 7, projectId: "p1", ticketId: "t1", runEpoch: 3, clearEpoch: 1, authorityStamp: "grant-a", nodeId: "left" };
const record = (text: string, toolCallId = "call") => ({ text, toolName: "bash", toolCallId, inputEntryId: 4, resultEntryId: 7 });
const locked = () => {
  const dir = useTempDir("kulo-wave3-"), file = path.join(dir, name), data = randomBytes(32), recovery = randomBytes(32);
  return { dir, file, data, recovery };
};

describe("local disposable archive", () => {
  it("keeps a single 8 MiB Unicode JSON line encrypted, indexed and outside real backup and replication", async () => {
    const { dir, file, data, recovery } = locked();
    const value = '{"payload":"' + "🌱".repeat(2097148) + 'ab"}';
    expect(Buffer.byteLength(value)).toBe(8 * 1024 * 1024);
    expect(toolOutputArchive(dir).stage(scope, "turn", record(value))).toBeUndefined();
    expect(() => openDatabase(file)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
    registerCleanup(registerDataKey(dir, data));
    const store = toolOutputArchive(dir);
    expect(store.stage(scope, "turn", record(value + "x"))).toBeUndefined();
    const ref = store.stage(scope, "turn", record(value))!;
    const handle = 'archive_id="' + ref.archive_id + '"';
    expect(checkpointFacts([{
      role: "toolResult", toolName: "bash", toolCallId: "call", timestamp: 1, isError: false,
      content: [{ type: "text", text: "[KULO_TOOL_OVERFLOW " + handle + "]" }],
    }]).ids).toContain(handle);
    const range = { archive_id: ref.archive_id, start_line: 2222, end_line: 2222 };
    expect(store.read(scope, range, "turn")).toMatchObject({ text: "🌱".repeat(240), source_line: 1, segment: 2222 });
    expect(fs.existsSync(file)).toBe(false);
    expect(store.finish(scope, "turn")).toBe(1);
    expect(store.finish(scope, "turn")).toBe(0);
    expect(isPlainDatabase(file)).toBe(false);
    expect(fs.readFileSync(file).includes(Buffer.from("🌱".repeat(10)))).toBe(false);
    verifyDatabase(file, data);
    const db = openDatabase(file);
    try {
      expect(db.prepare("SELECT count(*) n FROM tool_outputs").get()?.n).toBe(1);
      expect(db.prepare("SELECT count(*) n FROM tool_output_chunks").get()?.n).toBeLessThanOrEqual(128);
      expect(db.prepare("SELECT sum(length(payload)) n FROM tool_output_chunks").get()?.n).toBe(Buffer.byteLength(value));
    } finally { db.close(); }
    expect(store.read(scope, range)).toMatchObject({ status: "ok", text: "🌱".repeat(240) });
    const byCall = store.read(scope, { tool_call_id: "call", start_line: 2222, end_line: 9999, max_bytes: 100_000 });
    expect(Buffer.byteLength(byCall.text!)).toBeLessThanOrEqual(65536);
    expect(byCall.truncated).toBe(true);
    expect(store.read(scope, { tool_call_id: "call" }).end_line).toBeLessThanOrEqual(200);
    for (const change of [{ conversationId: 8 }, { projectId: "p2" }, { ticketId: "t2" }, { runEpoch: 4 },
      { clearEpoch: 2 }, { authorityStamp: "grant-b" }]) {
      expect(store.read({ ...scope, ...change }, range).status).toBe("revoked");
    }
    expect(store.read({ ...scope, nodeId: "right" }, range).status).toBe("unavailable_after_failover");
    expect(CLUSTER_SYNC_SQLITE_DBS).not.toContain(name);
    expect(CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS).toEqual(expect.arrayContaining(HUB_EPHEMERAL_FILES));
    const stage = useTempDir(), restore = useTempDir();
    await expect(backupDatabase(file, path.join(stage, name))).rejects.toThrow();
    expect(HUB_DATABASES).toHaveLength(6);
    for (const dbName of HUB_DATABASES) {
      const persistent = openDatabase(path.join(dir, dbName));
      persistent.exec("CREATE TABLE fixture(n INTEGER)");
      persistent.close();
    }
    const snapshot = await createArchive(dir, stage, { data, recovery, saved: true }, new AbortController().signal);
    await unpackArchive(snapshot, restore, exportKey(recovery));
    expect(fs.readdirSync(restore).sort()).toEqual([...HUB_DATABASES].sort());
    for (const suffix of ["-shm", "-wal"]) fs.writeFileSync(file + suffix, "");
    clearEphemeralDatabases(dir);
    expect(fs.readdirSync(dir).filter(f => f.startsWith(name))).toEqual([]);
    expect(toolOutputArchive(dir).read(scope, range).status).toBe("unavailable_after_failover");
  });

  it("does not publish a revoked batch, and expires published rows without extending TTL on reads", () => {
    const { dir, data, file } = locked();
    registerCleanup(registerDataKey(dir, data));
    const store = toolOutputArchive(dir);
    const prior = store.stage(scope, "turn", record("one\ntwo"))!;
    expect(store.finish({ ...scope, clearEpoch: 5 }, "turn")).toBe(0);
    expect(store.read(scope, prior, "turn").status).not.toBe("ok");
    expect(fs.existsSync(file)).toBe(false);
    const next = store.stage(scope, "second", record("one\r\ntwo"))!;
    expect(store.finish(scope, "second")).toBe(1);
    expect(store.read(scope, next)).toMatchObject({ text: "one\ntwo" });
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_001);
    try { expect(store.read(scope, next).status).toBe("expired"); } finally { now.mockRestore(); }
  });
});

type Hub = Awaited<ReturnType<typeof createHubFixture>>["hub"];
async function cut(hub: Hub) {
  const cv = hub.rootConversation, model = (await cv.agent(BG)).model!;
  await cv.configure({ compaction: { modelOverrides: { [model.provider + "/" + model.modelId]: { keepRecentTokens: 128 } } } }, BG);
  const done = await hub.harness.waitForTask(await cv.compact(undefined, BG), BG);
  if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId) {
    await (await hub.harness.submission(done.state.outcome.result.submissionId, BG))!.wait(BG);
  }
  return (await cv.context(BG)).head;
}

async function history(hub: Hub) {
  for (let i = 1; i <= 4; i++) await sendAndWait(hub, `QUESTION-${i} ${"context ".repeat(100)}`);
  await hub.rootConversation.waitForIdle(BG);
}

describe("wire prefix and durable baseline", () => {
  it.each(["previous_response_id", "server_tool", "history_edit"])("isolates unsafe provider payloads (%s)", async change => {
    let mutate = false;
    const { hub, captures } = await transportFixture(i => respond(i), async payload => {
      if (!mutate) return;
      mutate = false;
      const body = payload as { previous_response_id?: string; input: unknown[]; tools: unknown[] };
      if (change === "server_tool") body.tools.push({ type: "web_search" });
      if (change === "previous_response_id") body.previous_response_id = "continuation";
      if (change === "history_edit") body.input[0] = { role: "user", content: "changed after projection" };
    });
    for (let i = 0; i < 4; i++) {
      mutate = i === 3;
      await sendAndWait(hub, "question " + i + " context ".repeat(100));
    }
    await hub.rootConversation.waitForIdle(BG);
    expect((await cut(hub))?.kind).toBe(CompactionEntry.kind);
    expect(captures).toHaveLength(5);
    const isolated = JSON.parse(captures[4]!.requestJson!);
    expect(isolated.tools?.length ?? 0).toBe(0);
    expect(isolated.prompt_cache_key).toBeUndefined();
    expect(isolated.previous_response_id).toBeUndefined();
    expect(JSON.stringify(isolated.input)).not.toContain("changed after projection");
  });

  it.each([false, true])("shares exactly the proved prefix, discards tool calls and isolates once (tool=%s)", async tool => {
    const { hub, captures } = await transportFixture(i => respond(i, i === 5 && tool ? "kulo_status" : undefined));
    await history(hub);
    const head = await cut(hub);
    expect(head?.kind).toBe(CompactionEntry.kind);
    const bodies = captures.map(c => JSON.parse(c.requestJson!));
    const prior = bodies[3], shared = bodies[4];
    expect(shared.tools).toEqual(prior.tools);
    expect(shared.prompt_cache_key).toBe(prior.prompt_cache_key);
    expect(shared.input.slice(0, -1)).toEqual(prior.input.slice(0, shared.input.length - 1));
    expect(JSON.stringify(shared.input)).toContain("QUESTION-1");
    expect(JSON.stringify(shared.input)).not.toContain("QUESTION-4");
    expect(JSON.stringify(shared.input.at(-1))).toContain("Never call tools");
    expect(bodies).toHaveLength(tool ? 6 : 5);
    if (tool) {
      expect(bodies[5].tools?.length ?? 0).toBe(0);
      expect(bodies[5].prompt_cache_key).toBeUndefined();
      expect(JSON.stringify(head?.model)).toContain("Done 6");
      expect(JSON.stringify(head?.model)).not.toContain("call_5");
    }
    expect((await hub.rootConversation.context(BG)).messages.some(m => m.role === "toolResult")).toBe(false);
    expect((await sendAndWait(hub, "选第 2 个")).status).toBe("done");
    expect(captures.at(-1)!.requestJson).toContain("CarryOver");
  });
});

it("keeps Shell output pending until the answer, preserves its prefix and never spills a temp path", async () => {
  let archiveId = "", staged = false;
  const probe = "WAVE_THREE_MIDDLE";
  const requests: Message[][] = [];
  const fx = await createHubFixture({
    enableLocalEnv: true, hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } },
    orchestrator: (req, { index }) => {
      requests.push([...req.messages]);
      if (index === 0) return toolTurn("bash", { command: "cat logs.txt" }, "large-shell");
      if (index === 1) {
        const msg = toolResultText(allToolResults(req).at(-1));
        archiveId = TOOL_OVERFLOW_MARKER_RE.exec(msg)?.[1] ?? "";
        staged = !fs.existsSync(path.join(fx.stateDir, name));
        return toolTurn("kulo_status");
      }
      if (index === 3) return toolTurn("kulo_tool_output_read", { archive_id: archiveId, start_line: 3001, end_line: 3001 });
      return "finished";
    },
  });
  fs.writeFileSync(path.join(fx.localEnvRoot, "logs.txt"), "line of test output\n".repeat(3000) + probe + "\n" + "tail row\n".repeat(3000));
  await sendAndWait(fx.hub, "Read logs.txt with cat");
  await fx.hub.rootConversation.waitForIdle(BG);
  expect(archiveId).toBeTruthy();
  expect(staged).toBe(true);
  const first = requests[1]!, next = requests[2]!;
  expect(next.slice(0, first.length)).toEqual(first);
  expect(JSON.stringify(next)).not.toMatch(/WAVE_THREE_MIDDLE|full_output|spillPath|fullOutputPath/);
  const file = path.join(fx.stateDir, name);
  expect(isPlainDatabase(file)).toBe(false);
  const actual = (await fx.hub.rootConversation.context(BG)).entries.find(e =>
    e.model?.some(m => m.role === "toolResult" && m.toolCallId === "large-shell"));
  expect(actual).toBeDefined();
  const db = openDatabase(file, { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) n FROM tool_outputs WHERE tool_call_id=?").get("large-shell")?.n).toBe(1);
    expect(db.prepare("SELECT result_entry_id n FROM tool_outputs WHERE tool_call_id=?").get("large-shell")?.n).toBe(actual!.id);
  } finally { db.close(); }
  expect(fs.readdirSync(fx.stateDir, { recursive: true }).some(f => /tool-overflow-.*\.txt/.test(String(f)))).toBe(false);
  expect(fs.readdirSync(fx.localEnvRoot).filter(f => f.endsWith(".txt"))).toEqual(["logs.txt"]);
  await sendAndWait(fx.hub, "Read the missing line");
  expect(toolResultText(allToolResults({ messages: requests.at(-1)! }).at(-1))).toContain(probe);
});

it("discards the entire pending batch on a later health call", async () => {
  let id = "";
  const fx = await createHubFixture({
    enableLocalEnv: true, hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } },
    orchestrator: [
      toolTurn("read", { path: "info.txt" }),
      req => {
        id = TOOL_OVERFLOW_MARKER_RE.exec(toolResultText(allToolResults(req).at(-1)))?.[1] ?? "";
        return toolTurn("kulo_apple_health", { action: "status" });
      },
      "closed",
    ],
  });
  fs.writeFileSync(path.join(fx.localEnvRoot, "info.txt"), "private fixture ".repeat(1850));
  await sendAndWait(fx.hub, "read info.txt");
  await fx.hub.rootConversation.waitForIdle(BG);
  expect(id).toBeTruthy();
  expect(fs.existsSync(path.join(fx.stateDir, name))).toBe(false);
});

it.each(["bash", "powershell"] as const)("disables %s spill, retains diagnostics and refuses to equate partial capture with success", async name => {
  const calls: Record<string, unknown>[] = [];
  const api = { taskId: 9, env: { cwd: ".", exec: async (_form: unknown, opts: any) => {
    calls.push(opts);
    opts.onOutput("pass\n".repeat(9000) + "error TS2304: missing Foo\n" + "tail\n".repeat(9000), BG,
      calls.length === 2 ? { skipped: { bytes: 30, newlines: 1 } } : undefined);
    return { ok: true, value: { exitCode: calls.length === 1 ? 17 : 0 } };
  } } };
  const tool = createKuloShellTool(name);
  for (const partial of [false, true]) {
    const result = await tool.execute({ command: "tsc" }, api as never, BG);
    expect(result.isError).toBe(true);
    expect(result.structuredOutput).toMatchObject({ exitCode: partial ? 0 : 17, truncated: true });
    expect(JSON.stringify(result.output)).toContain("TS2304");
    expect(calls.at(-1)).not.toHaveProperty("spill");
    expect(calls.at(-1)).not.toHaveProperty("window");
    expect(takeShellCapture(BG, 9)?.partial).toBe(partial);
    expect(takeShellCapture(BG, 9)).toBeUndefined();
  }
});
it("folds ANSI progress and runner boilerplate without losing failures", () => {
  for (const cmd of ["vitest", "jest", "pytest", "git status", "git diff", "git log", "tsc", "rg needle", "grep needle"]) {
    const sample = "\u001b[33m20%\u001b[0m\r90%\r100%\n" + "PASS file.ts\n".repeat(60) + "FAIL test.ts:33\n";
    const result = normalizeShellOutput(cmd, sample, 3);
    expect(result.output).toContain("FAIL test.ts:33");
    expect(result.output).toContain("exit=3");
    expect(result.output).not.toContain("\u001b");
    if (["vitest", "jest", "pytest"].includes(cmd)) expect(result.output.length).toBeLessThan(sample.length / 2);
  }
});

it("calibrates only the suffix, and requires two ineffective installations to suspend", () => {
  expect(calibrateWireRatio(7999, 50000)).toBe(1);
  expect(calibrateWireRatio(8000, 45000)).toBe(3);
  expect(calibrateWireRatio(8000, 6000)).toBe(1);
  expect(calibratedContextTokens(150, 2, 8300)).toBe(8600);
  const s = new SoftCompactionState();
  expect(s.phase).toBe("normal");
  expect(s.observe(4000, 3999)).toBe("verify");
  expect(s.observe(4000, 4010)).toBe("suspended");
  expect(s.observe(4000, 1200)).toBe("normal");
});

it("binary-searches cuts among complete old rounds, retaining intent and the recent answer", () => {
  const messages: Message[] = [{ role: "user", content: "keep me", timestamp: 1 }];
  for (let i = 0; i < 8; i++) {
    messages.push(toolTurn("read", { path: "src/test.ts" }, "tc" + i), {
      role: "toolResult", toolName: "read", toolCallId: "tc" + i, isError: false,
      content: [{ type: "text", text: "logs".repeat(1000) }], timestamp: i + 2,
    });
  }
  const source = JSON.stringify(messages);
  expect(compactionCandidate(messages, 20_000).stage).toBe("H0");
  expect(compactionCandidate(messages, 4000).stage).toBe("Hall");
  const media = compactionCandidate([{ role: "user", content: [
    { type: "text", text: "keep the caption" }, { type: "image", mimeType: "image/png", data: "MEDIA_SENTINEL" },
  ], timestamp: 30 }], 500);
  expect(media.stage).toBe("Hvideo");
  expect(JSON.stringify(media)).toContain("keep the caption");
  expect(JSON.stringify(media)).not.toContain("MEDIA_SENTINEL");
  const reduced = compactionCandidate(messages, 600);
  expect(reduced.stage).toBe("Hmid");
  expect(reduced.messages[0]).toBe(messages[0]);
  const calls = reduced.messages.flatMap(m => m.role === "assistant" ? m.content.flatMap(c => c.type === "toolCall" ? [c.id] : []) : []);
  expect(calls).toEqual(reduced.messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []));
  expect(calls).toContain("tc7");
  expect(calls).not.toContain("tc0");
  expect(JSON.stringify(messages)).toBe(source);
});

it("bounds carry, identifiers and the local audit, and never accepts invented content", async () => {
  const facts = checkpointFacts([
    { role: "user", content: [
      ...Array.from({ length: 40 }, (_, i) => "TODO inspect TASK-" + i),
      "https://example.org/page?sig=raw_query_value", "健康记录 PATIENT-611", "api_key=simulated-secret",
      ...Array.from({ length: 240 }, (_, i) => "src/file-" + i + ".ts"),
    ].join("\n"), timestamp: 1 },
    { ...toolTurn("read"), stopReason: "stop", content: [{ type: "text", text: "大".repeat(4000) + "1. Alpha\n2. Beta" }] },
  ]);
  expect(facts.ids).toHaveLength(200);
  expect(Buffer.byteLength(facts.carry)).toBeLessThanOrEqual(1024);
  expect(JSON.stringify(facts)).not.toMatch(/raw_query_value|PATIENT|simulated-secret/);
  expect(facts.ids).toContain("https://example.org/page");
  const audit = vi.fn(async (input: any) => {
    expect(input.localOnly).toBe(true);
    expect(input.allowCloudFallback).toBe(false);
    expect(JSON.parse(input.userContent).candidates).toHaveLength(24);
    return '{"ids":[23,999,"invented"]}';
  });
  const result = await completeCheckpoint("summary", facts, async () => {}, audit);
  expect(audit).toHaveBeenCalledTimes(1);
  expect(result).toContain("TODO inspect TASK-23");
  expect(result).toContain("2. Beta");
  expect(result).not.toContain("invented");
  const partial = await completeCheckpoint("summary", facts, async () => {}, undefined, undefined, 300);
  expect(partial).toContain("Emergency checkpoint");
  expect(partial.length).toBeLessThan(result.length);
});

it("stops an unresponsive audit at its 4-second deadline, preserving deterministic gaps", async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const audit = vi.fn(async () => {
    queueMicrotask(() => controller.abort());
    return new Promise<string>(() => {});
  });
  try {
    const facts = { intent: "", carry: "2. Beta", candidates: ["TODO investigate"], ids: [] };
    const result = await completeCheckpoint("summary", facts, async () => {}, audit);
    expect(timeout).toHaveBeenCalledWith(4000);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(result).toContain("TODO investigate");
    expect(result).toContain("2. Beta");
  } finally { timeout.mockRestore(); }
});

it("rejects a stale summary before it can be installed", async () => {
  let revoke = false;
  const fx = await transportFixture(i => respond(i), async () => {
    if (revoke) {
      revoke = false;
      await fx.hub.personality.addForgottenTerm("QUESTION-1");
    }
  });
  await history(fx.hub);
  revoke = true;
  expect(await cut(fx.hub)).toBeUndefined();
  expect(fx.captures).toHaveLength(4);
});

it("forces both health and credential rewrites through a cacheless, tool-free summary", async () => {
  const tasks: string[] = [], prompts: string[] = [], policies: Array<{cache?: string; session?: string}> = [];
  const { hub } = await createHubFixture({
    respond: async (req, call) => {
      if (JSON.stringify(req.messages[0]).includes("You are a context summarization assistant.")) {
        tasks.push(...(await hub.harness.inspect(BG)).tasks.map(t => t.record.kind));
        prompts.push(JSON.stringify(req.messages));
        policies.push({ cache: call.options?.cacheRetention, session: call.options?.sessionId });
      }
      return "safe reply";
    },
  });
  const cv = hub.rootConversation;
  await cv.commit(async tx => {
    await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: "HEALTH_CANARY_238", timestamp: 1 }] });
    await tx.appendEntry(ToolResultEntry, cv.id, { model: [{
      role: "toolResult", toolName: "kulo_apple_health", toolCallId: "health", isError: false,
      content: [{ type: "text", text: "HEALTH_RESULT_549" }], timestamp: 2,
    }] });
    await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: "SAFE_371 password=simulated_value_763", timestamp: 3 }] });
    await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: "last ".repeat(300), timestamp: 4 }] });
  }, BG);
  const head = await cut(hub);
  expect(head?.kind).toBe(CompactionEntry.kind);
  expect(policies).toEqual([{ cache: "none", session: undefined }]);
  expect(prompts[0]).toContain("SAFE_371");
  expect(JSON.stringify([prompts, head?.model])).not.toMatch(/HEALTH_CANARY|HEALTH_RESULT|simulated_value_763/);
  expect(prompts[0]).not.toContain("toolsAdded");
  expect(tasks).toContain("kulo.redacted-compaction-summary");
});

it.each(["context length exceeded", "429 quota exhausted"])("limits classified failures and never retries quota (%s)", async reason => {
  const requests: string[] = [];
  const { hub } = await createHubFixture({
    respond: (req) => {
      if (JSON.stringify(req.messages[0]).includes("You are a context summarization assistant.")) {
        requests.push(JSON.stringify(req.messages));
        return textTurn("", { stopReason: "error", errorMessage: reason });
      }
      return "ok";
    },
  });
  const cv = hub.rootConversation;
  await cv.commit(async tx => {
    await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: "TODO resolve TASK-4242", timestamp: 1 }] });
    for (let i = 0; i < 8; i++) {
      const id = "tc" + i;
      await tx.appendEntry(ToolResultEntry, cv.id, { model: [
        toolTurn("read", { path: "file.ts" }, id),
        { role: "toolResult", toolName: "read", toolCallId: id, isError: false,
          content: [{ type: "text", text: "line ".repeat(200) }], timestamp: i + 2 },
      ] });
    }
    await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: "new ".repeat(300), timestamp: 11 }] });
  }, BG);
  const head = await cut(hub);
  if (reason.startsWith("429")) {
    expect(requests).toHaveLength(1);
    expect(head).toBeUndefined();
  } else {
    expect(requests).toHaveLength(2);
    expect(requests[1]!.length).toBeLessThan(requests[0]!.length);
    expect(JSON.stringify(head?.model)).toContain("Emergency checkpoint");
    expect(JSON.stringify(head?.model)).toContain("TASK-4242");
  }
});

it("retires an installed old baseline on revocation without reusing its answer", async () => {
  const fx = await transportFixture(i => respond(i));
  await history(fx.hub);
  expect((await cut(fx.hub))?.kind).toBe(CompactionEntry.kind);
  const cv = fx.hub.rootConversation;
  expect((await fx.hub.harness.snapshot(TurnContextDoc, cv.id, BG))?.summaries).toHaveLength(1);
  await fx.hub.personality.addForgottenTerm("QUESTION-1");
  await sendAndWait(fx.hub, "new authorized question");
  expect(fx.captures.at(-1)!.requestJson).toContain("new authorized question");
  expect(fx.captures.at(-1)!.requestJson).not.toMatch(/QUESTION-1|<summary>|Done 5/);
});
