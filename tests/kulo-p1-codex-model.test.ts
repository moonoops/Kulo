import fs from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as P from "@kulo/protocol";
import {
  EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse,
} from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { createFakeAcpPipe, type FakeRpcHandler } from "./helpers/acp-harness.js";
import { makeExecutable, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
const modelId = "fixture-B", otherModel = "fixture-A", prompt = "fixture-sensitive-task";
const identity = () => ({
  account: { type: "chatgpt", email: "sample@example.invalid", planType: "plus" },
  userId: "fixture-native-user", workspaceRouting: { chatgptAccountId: "fixture-account" },
});
const catalog = () => [
  { id: otherModel, model: otherModel, isDefault: true }, { id: modelId, model: modelId },
];

function fixture(root = useTempDir("kulo-p1-codex-"), envId = "device-1") {
  stubEnv({ OPENAI_API_KEY: "", CODEX_API_KEY: "" });
  const native = {
    account: identity() as Record<string, unknown>, models: catalog() as Record<string, unknown>[],
    receipt: modelId as string | undefined, threadId: "fixture-thread",
    switchDuringOpen: false, noise: false, accountError: false, ignoreEphemeral: false,
  };
  const thread: FakeRpcHandler = (_msg, pipe) => {
    if (native.switchDuringOpen) native.account.userId = "switched-user";
    if (native.noise) {
      pipe.options.onStderr(Buffer.from("fixture-native-user"));
      pipe.emit({ method: "item/agentMessage/delta", params: { delta: "unexpected output" } });
      pipe.emit({ method: "turn/completed", params: { turn: { status: "completed" } } });
    }
    return { thread: { id: native.threadId, ephemeral: !native.ignoreEphemeral && _msg.params?.ephemeral === true }, model: native.receipt };
  };
  const fake = createFakeAcpPipe({
    handlers: {
      "account/read": (msg, pipe) => {
        if (!native.accountError) return native.account;
        pipe.replyError(msg.id!, -32603, "sample@example.invalid");
      },
      "model/list": () => ({ data: native.models }),
      "thread/start": thread, "thread/resume": thread,
    },
    onCodexTurn(params, pipe) {
      pipe.emit({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: "fixture-turn", status: "completed" } } });
    },
  });
  const rootDir = join(root, "workspace");
  const registry = new ProjectDirectoryRegistry({
    deviceId: envId, filePath: join(root, "private", "grants.json"), scratchRoot: join(root, "scratch"),
  });
  const service = new ExternalAgentService({ envId, rootDir, projectRegistry: registry, pipeFactory: fake.pipeFactory });
  registerCleanup(() => service.close());
  // Only invoke node --version. All app-server messages stay in the synthetic pipe.
  const binding = { kind: "codex", envId, executable: process.execPath } as const;
  const probe = async () => {
    const result = await service.request({ operation: "probe", binding });
    if (result.type !== "detection") throw new Error("No detection");
    expect(isExternalAgentResponse(result)).toBe(true);
    return result.detection;
  };
  const validRequest = async (): Promise<Run> => {
    const det = await probe();
    if (!det.version || !det.accountRef) throw new Error("Missing probe evidence");
    fake.sent.length = 0;
    return {
      operation: "run", binding, taskId: "fixture-task", requestId: "fixture-run", runEpoch: 1,
      prompt, modelId, modelRequirement: { modelId, version: det.version, accountRef: det.accountRef },
      cwd: join(rootDir, "task"), readOnly: true, workspaceMode: "read_only", allowSubagents: false, timeoutMs: 15_000,
    };
  };
  const read = async (req: P.ExternalAgentRequest) => {
    const result = await service.request(req);
    if (result.type !== "run" || !isExternalAgentResponse(result)) throw new Error("Invalid run response");
    return result.run;
  };
  const run = async (req: Run) => {
    const initial = await read(req);
    expect(initial.state).toBe("starting");
    expect(initial.confirmedModelId).toBeUndefined();
    return waitFor(async () => {
      const entry = await read({ operation: "inspect", runId: req.requestId });
      return entry.quiescent && entry;
    });
  };
  return { root, fake, service, native, probe, validRequest, run, read };
}

function expectNoExecution(f: ReturnType<typeof fixture>, run: P.ExternalAgentRun) {
  expect(run.state).toBe("failed");
  expect(run.confirmedModelId).toBeUndefined();
  expect(run.permissions).toEqual([]);
  expect(run.text).toBe("");
  expect(run.events.every((e) => e.type === "error")).toBe(true);
  expect(JSON.stringify(run)).not.toMatch(/sample@example|fixture-native-user|fixture-account|unexpected output/);
  expect(f.fake.sent.some((r) => r.method === "turn/start")).toBe(false);
  expect(JSON.stringify(f.fake.sent)).not.toContain(prompt);
}

it("runs the connect-client check in memory and never advertises its temporary thread for resume", async () => {
  const f = fixture();
  const base = await f.validRequest();
  const taskId = "agent-setup-1234567890abcdef12345678";
  const done = await f.run({ ...base, taskId, requestId: taskId + ":verify" });
  expect(f.fake.sent.find(m => m.method === "thread/start")?.params?.ephemeral).toBe(true);
  expect(done).toMatchObject({ state: "completed", confirmedModelId: modelId });
  expect(done.sessionId).toBeUndefined();
  expect(f.fake.sent.filter(m => m.method === "turn/start")).toHaveLength(1);
});

it("stops before sending a connectivity check if Codex ignores ephemeral mode", async () => {
  const f = fixture();
  const base = await f.validRequest();
  f.native.ignoreEphemeral = true;
  const taskId = "agent-setup-1234567890abcdef12345678";
  const done = await f.run({ ...base, taskId, requestId: taskId + ":verify" });
  expectNoExecution(f, done);
  expect(done.error).toMatch(/临时会话/);
});

it("advertises exact-model support and gives the same local account reference across two Env instances and restarts", async () => {
  expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain(P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY);
  const f = fixture(), peer = fixture(f.root);
  const [first, second] = await Promise.all([f.probe(), peer.probe()]);
  expect(P.isExternalAccountRef(first.accountRef)).toBe(true);
  expect(second.accountRef === first.accountRef).toBe(true);
  expect(JSON.stringify(first)).not.toMatch(/fixture-native-user|fixture-account|sample@example/);
  expect(f.fake.sent.filter((m) => m.method === "account/read").every((m) => m.params?.refreshToken === false)).toBe(true);
  const file = join(f.service.rootDir, ".codex-account-key");
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  await f.service.close();
  await peer.service.close();
  const next = fixture(f.root);
  next.native.account.account = { type: "chatgpt", planType: "pro", email: "changed@example.invalid" };
  expect((await next.probe()).accountRef === first.accountRef).toBe(true);
  expect((await fixture().probe()).accountRef === first.accountRef).toBe(false);
  expect((await fixture(f.root, "device-2").probe()).accountRef === first.accountRef).toBe(false);
  next.native.account.workspaceRouting = { chatgptAccountId: "switched-workspace" };
  expect((await next.probe()).accountRef === first.accountRef).toBe(false);
});

it("does not derive identity from an email, a subscription name, a key-based login or an unreadable identity", async () => {
  const f = fixture();
  for (const account of [
    {}, { ...identity(), userId: undefined }, { ...identity(), userId: null },
    { ...identity(), account: { type: "apiKey" } }, { ...identity(), workspaceRouting: {} },
  ]) {
    f.native.account = account;
    expect((await f.probe()).accountRef).toBeUndefined();
  }
  f.native.accountError = true;
  expect((await f.probe()).accountRef).toBeUndefined();
  expect(fs.existsSync(join(f.service.rootDir, ".codex-account-key"))).toBe(false);
  f.native.accountError = false;
  f.native.account = identity();
  delete f.native.account.workspaceRouting;
  expect(P.isExternalAccountRef((await f.probe()).accountRef)).toBe(true);
});

it("will not use a corrupt, redirected or exposed local key to bind an identity", async () => {
  const f = fixture(), req = await f.validRequest();
  const file = join(f.service.rootDir, ".codex-account-key");
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o644);
    expect((await f.probe()).accountRef).toBeUndefined();
    fs.chmodSync(file, 0o600);
    fs.renameSync(file, file + ".old");
    fs.symlinkSync(file + ".old", file);
    expect((await f.probe()).accountRef).toBeUndefined();
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, "truncated", { mode: 0o600 });
  expect((await f.probe()).accountRef).toBeUndefined();
  expectNoExecution(f, await f.run(req));
});

it("fails before opening an app server when the installed version cannot be established", async () => {
  const f = fixture(), req = await f.validRequest();
  const win = process.platform === "win32";
  req.binding.executable = makeExecutable(f.root, win ? "version.cmd" : "version", win ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  expectNoExecution(f, await f.run(req));
  expect(f.fake.sent.length).toBe(0);
});

it("accepts only the native thread's exact receipt, persists it, and replays the request id without launching twice", async () => {
  const f = fixture();
  const req = await f.validRequest();
  const done = await f.run(req);
  expect(done).toMatchObject({ state: "completed", confirmedModelId: modelId, sessionId: f.native.threadId });
  expect(f.fake.sent.map((x) => x.method)).toEqual([
    "initialize", "initialized", "model/list", "account/read", "thread/start", "account/read", "turn/start",
  ]);
  expect(f.fake.sent.at(-1)?.params).toMatchObject({ model: modelId, sandboxPolicy: { type: "readOnly" } });
  await f.service.close();
  const receipt = fs.readdirSync(f.service.rootDir).find((file) => /^[a-f0-9]{64}\.json$/.test(file))!;
  expect(fs.readFileSync(join(f.service.rootDir, receipt), "utf8")).not.toMatch(/fixture-native-user|fixture-account|sample@example/);
  const after = fixture(f.root);
  expect((await after.read(req)).confirmedModelId).toBe(modelId);
  expect((await after.read({ operation: "inspect", runId: req.requestId, compact: true })).confirmedModelId).toBe(modelId);
  expect(after.fake.sent.length).toBe(0);
  await expect(after.read({ ...req, modelRequirement: { ...req.modelRequirement!, accountRef: "a".repeat(64) } })).rejects.toThrow("reused");
});

it.each([
  "version drift", "account unavailable", "account switched", "workspace switched", "missing catalog", "wrong catalog",
  "catalog alias", "conflicting catalog", "duplicate catalog", "default A returned", "receipt missing", "account changed after open",
] as const)("sends no task and returns no confirmed model on %s", async (fault) => {
  const f = fixture(), req = await f.validRequest();
  const n = f.native;
  n.noise = true;
  switch (fault) {
    case "version drift": req.modelRequirement!.version = "older-version"; break;
    case "account unavailable": n.accountError = true; break;
    case "account switched": n.account.userId = "different-user"; break;
    case "workspace switched": n.account.workspaceRouting = { chatgptAccountId: "different-workspace" }; break;
    case "missing catalog": n.models = []; break;
    case "wrong catalog": n.models = [catalog()[0]!]; break;
    case "catalog alias": n.models = [{ id: "some-alias", model: modelId }]; break;
    case "conflicting catalog": n.models = [{ id: modelId, model: otherModel }]; break;
    case "duplicate catalog": n.models.push({ id: modelId, model: modelId }); break;
    case "default A returned": n.receipt = otherModel; break;
    case "receipt missing": n.receipt = undefined; break;
    case "account changed after open": n.switchDuringOpen = true; break;
  }
  const failed = await f.run(req);
  expectNoExecution(f, failed);
  if (fault === "version drift") expect(f.fake.sent.length).toBe(0);
  if (!["default A returned", "receipt missing", "account changed after open"].includes(fault)) {
    expect(f.fake.sent.some((r) => r.method === "thread/start")).toBe(false);
  }
});

it("requires fresh evidence on every resume and verifies the native thread ID", async () => {
  const f = fixture(), req = await f.validRequest();
  const { sessionId } = await f.run(req);
  for (const [i, receipt] of [undefined, otherModel, modelId, modelId].entries()) {
    f.fake.sent.length = 0;
    f.native.receipt = receipt;
    f.native.threadId = i === 2 ? "wrong-thread" : sessionId!;
    const result = await f.run({ ...req, sessionId, requestId: "resume-" + i, runEpoch: i + 2 });
    expect(f.fake.sent.some((r) => r.method === "thread/resume")).toBe(true);
    if (i < 3) expectNoExecution(f, result);
    else expect(result).toMatchObject({ state: "completed", confirmedModelId: modelId, sessionId });
  }
});

it("does not silently downgrade unsupported adapters, main-brain paths or malformed pins", async () => {
  const f = fixture(), req = await f.validRequest();
  const pin = req.modelRequirement!;
  const invalid = [
    { ...req, binding: { ...req.binding, kind: "antigravity" } }, { ...req, binding: { ...req.binding, kind: "claude-code" } },
    { ...req, binding: { ...req.binding, version: "wrong" } },
    { ...req, modelRequirement: undefined, mainBrain: { mode: "main_brain", agentName: "test", conversationId: 1, turnToken: "test" } },
    { ...req, modelId: undefined }, { ...req, modelId: otherModel },
    ...["x".repeat(257), "bad id", "bad\u200bid"].map((id) => ({ ...req, modelId: id, modelRequirement: { ...pin, modelId: id } })),
    ...[null, {}, { ...pin, version: "" }, { ...pin, accountRef: "A".repeat(64) }, { ...pin, extra: true }].map((modelRequirement) => ({ ...req, modelRequirement })),
  ];
  for (const bad of invalid) {
    expect(isExternalAgentRequest(bad)).toBe(false);
    await expect(f.service.request(bad as Run)).rejects.toThrow("Invalid external agent request");
  }
  await expect(f.service.request({ ...req, binding: { ...req.binding, envId: "another-device" } })).rejects.toThrow("another device");
  expect(f.fake.sent.length).toBe(0);
  expect(isExternalAgentRequest({ ...req, modelId: "x".repeat(512), modelRequirement: undefined })).toBe(true);
});

it("keeps a resumed worker bound to its thread even without exact model verification", async () => {
  const f = fixture(), req = await f.validRequest();
  delete req.modelRequirement;
  const { sessionId } = await f.run(req);
  expect(sessionId).toBe(f.native.threadId);
  f.fake.sent.length = 0;
  f.native.threadId = "different-thread";
  const failed = await f.run({ ...req, sessionId, requestId: "resume", runEpoch: 2 });
  expect(f.fake.sent.find(m => m.method === "thread/resume")?.params?.threadId).toBe(sessionId);
  expectNoExecution(f, failed);
  expect(failed.sessionId).toBe(sessionId);
  expect(failed.error).toMatch(/native session ID/i);
});

it("keeps unpinned legacy runs usable with old Codex handshakes and no guessed receipt after restart", async () => {
  const f = fixture(), req = await f.validRequest();
  delete req.modelRequirement;
  f.native.receipt = undefined;
  f.native.accountError = true;
  const done = await f.run(req);
  expect(done.state).toBe("completed");
  expect(done.confirmedModelId).toBeUndefined();
  expect(f.fake.sent.some((r) => r.method === "account/read")).toBe(false);
  expect(isExternalAgentResponse({ type: "run", run: { ...done, confirmedModelId: "bad\nmodel" } })).toBe(false);
  await f.service.close();
  const restored = fixture(f.root);
  expect((await restored.read(req)).confirmedModelId).toBeUndefined();
  await restored.service.close();
  const file = fs.readdirSync(f.service.rootDir).find((name) => /^[a-f0-9]{64}\.json$/.test(name))!;
  const path = join(f.service.rootDir, file);
  const data = JSON.parse(fs.readFileSync(path, "utf8"));
  data.run.confirmedModelId = "bad\u200bid";
  fs.writeFileSync(path, JSON.stringify(data));
  expect((await fixture(f.root).read(req)).confirmedModelId).toBeUndefined();
});
