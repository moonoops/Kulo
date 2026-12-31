import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RecoveryManager, createReleaseManifest, writeReleaseManifest } from "@kulo/recovery";
import { KuloCustomizationService } from "../packages/hub/src/customization.js";
import { withTrackedDesktop } from "./helpers/tracked-desktop.js";
import { writeBuildInputs } from "../packages/desktop/scripts/payload.mjs";
import * as runtime from "../packages/hub/src/runtime-build.js";
import { customizationSourceIdentity, packageBuildSource } from "../packages/hub/src/customization-source.js";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import { MAIN_BRAIN_MCP_TOOL_NAMES, type ChatAttachment, type MainBrainMcpToolName } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { externalChatTools } from "../packages/hub/src/workspace-context.js";
import { ChatAttachmentGrantsDoc } from "../packages/hub/src/chat-attachment-deliveries.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { configureFauxBackground, createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { legacyPlanTopic } from "./helpers/legacy-plan-topic.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { openTrialLab } from "../scripts/evolver/trial-lab.mjs";
import * as copies from "../scripts/evolver/delivery-copy.mjs";
import { digest, planSourceCandidate } from "../scripts/evolver/source-candidate.mjs";
import { baseline } from "./helpers/evolver-delivery-guidance.js";
import { scriptedDelivery } from "./helpers/scripted-delivery.js";
import { useTempDir, waitFor, writeTree } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

async function fixture(withWebSource = false) {
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, ...(withWebSource && {
      customization: { dataDir: useTempDir(), appRoot: useTempDir(), sourceRoot: useTempDir(), nodePath: process.execPath },
    }) },
    respond: () => JSON.stringify({ title: "会议", digest: "会议", category: "schedule", situationKey: "calendar",
      urgency: "normal", disposition: "archive", matchedRuleIds: [] }),
  });
  const main = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
  capture.mockRestore();
  const client = mockChatClient("pi");
  const modelId = "local-demo/test";
  client.models[0]!.id = modelId;
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
  }, BG);
  await hub.refreshLiveSettings();
  const ws = hub.collaboration;
  const assistant = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
    provider: "acp:pi" as const, clientId: client.id, modelId, thinkingLevel: "high" as const,
  } };
  const pin = async (id: string) => {
    const agent = (await ws.listAgents()).find(a => a.id === id)!;
    return ws.saveAgent({ ...agent, ...(id === "evolver" ? { enabled: true } : {}), assistant });
  };
  const plan = await pin("orchestrator"), review = await pin("evolver");
  let current: MockExternalRunHelpers | undefined;
  installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: run => { current = run; } });
  const ask = async (topicId: string, text: string, attachments?: ChatAttachment[], selected?: typeof review) => {
    current = undefined;
    await hub.sendUserMessage(text, { topicId, ...selected && picked(text, selected), ...(attachments && { attachments, principalId: "local" }) });
    const active = await waitFor(() => current, 4000);
    const { taskId, requestId, mainBrain, runEpoch } = active.req;
    const { conversationId, turnToken } = mainBrain!;
    const call = (name: MainBrainMcpToolName, args: Record<string, unknown>) => main({
      name, args, envId: client.envId, conversationId, turnToken, runId: requestId, runEpoch, taskId,
      cwd: ".", scopeKind: "main", allowSubagents: false,
    });
    const finish = async () => {
      active.emitText("检查完毕");
      active.finish();
      return waitForTopicSettled(hub, topicId);
    };
    return { call, finish, active, tools: mainBrain!.enabledMcpTools!, prompt: mainBrain!.staticPrompt!, conversationId };
  };
  return { hub, ws, pin, plan, review, ask };
}

describe("Pi specialist private tools", () => {
  it.each([false, true])("discards the Pi session after a one-time review with reply access %s", async include => {
    const { hub, review, ask } = await fixture();
    const prior = await ask(review.topicId, "普通问题");
    await prior.finish();
    const e = await ask(review.topicId, "回顾我的对话");
    expect(e.active.req.sessionId).toBeTruthy();
    const pending = e.call("kulo_evolve", { action: "observe", days: 3, ...(include ? { include_delivery_replies: true } : {}) });
    const card = await waitFor(async () => (await hub.uiCards.snapshot(e.conversationId))
      .find(row => row.status === "ready" && row.title?.includes("复盘主对话")), 4000);
    await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认")!.id,
      revision: card.revision, commandId: randomUUID(), values: {} });
    const out = await pending;
    expect((await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions[String(e.conversationId)]).toBeUndefined();
    expect(out).toMatchObject({ coverage: { days: 3, complete: false }, observations: [] });
    if (include) {
      expect(JSON.stringify(card)).toContain("原话");
      expect(out).toMatchObject({ coverage: { deliveryReplies: { included: 0, truncated: false } } });
    } else expect(out).not.toHaveProperty("coverage.deliveryReplies");
    expect(JSON.stringify(out)).not.toMatch(/observe:|grant|sourceEntryId|conversationId/);
    await e.finish();
    const next = await ask(review.topicId, "其他话题");
    expect(next.active.req.sessionId).toBeUndefined();
    await next.finish();
    const normal = await ask(review.topicId, "继续上个话题");
    expect(normal.active.req.sessionId).toBeTruthy();
    await normal.finish();
  });

  it("expires a pending observation on stop and withholds a response after revocation", async () => {
    const { hub, ask, review } = await fixture();
    for (const stop of [true, false]) {
      const e = await ask(review.topicId, "复盘近期表现");
      const pending = e.call("kulo_evolve", { action: "observe", days: 2 }).catch(() => undefined);
      const card = await waitFor(async () => (await hub.uiCards.snapshot(e.conversationId))
        .find(row => row.status === "ready" && row.title?.includes("复盘主对话")), 4000);
      const accept = () => hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认")!.id,
        revision: card.revision, commandId: randomUUID(), values: {} });
      if (stop) {
        await hub._rt.mainBrain.runner.abortConversation(e.conversationId);
        expect(await pending).toBeUndefined();
        await expect(accept()).rejects.toThrow();
        continue;
      }
      await accept();
      expect(await pending).toHaveProperty("observations");
      const history = hub.memoryRuntime.builtinMemory.history;
      await history.setEnabled(false, (await history.options()).revision);
      e.active.emitText("迟到的复盘");
      e.active.finish();
      await waitFor(() => !hub._rt.mainBrain.runner.isBusy(e.conversationId), 4000);
      const view = await hub.getTopicView(review.topicId);
      expect(JSON.stringify([view.messages, view.live])).not.toContain("迟到的复盘");
    }
  });

  it("accepts a bounded proposal but never a decision, and keeps the legacy primary surface unchanged", () => {
    const valid = (args: unknown) => validateMainBrainToolArguments("kulo_evolve", args);
    expect(valid({ action: "schedule", app_id: "calendar", schedule_kind: "daily", hour: 8, minute: 0, max_calls: 4 })).toBe(true);
    expect(valid({ action: "observe", include_delivery_replies: true })).toBe(true);
    expect(valid({ action: "observe", include_delivery_replies: "yes" })).toBe(false);
    expect(valid({ action: "experiment", max_calls: 35 })).toBe(false);
    expect(valid({ action: "authorize" })).toBe(false);
    expect(valid({ action: "feedback", approve: true })).toBe(false);
    const main = externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, false, false);
    expect(main).not.toContain("kulo_evolve");
    expect(main).not.toContain("kulo_customization");
    expect(main).not.toContain("kulo_service");
    expect(main).toContain("kulo_schedule");
  });

  async function sourceSetup(web = false) {
    const { hub, review, ask } = await fixture(true);
    const directory = useTempDir(), dataDir = useTempDir(), base = useTempDir();
    const path = web ? "packages/web/src/reply.ts" : "packages/hub/src/reply.ts", original = 'export const reply = "旧回复";\n';
    writeTree(directory, { [path]: original, "tests/private.test.ts": "fixture", "package.json": "{}" });
    writeTree(base, { "dist/runtime.js": "hello", "web/dist/index.html": "hello" });
    const source = { directory, version: "0.2.0", ...await customizationSourceIdentity(directory) };
    const recovery = new RecoveryManager(dataDir, { shellVersion: source.version });
    const manifest = await createReleaseManifest(base, { kind: "official", version: source.version, shellVersion: source.version, sourceTreeHash: source.treeHash });
    writeReleaseManifest(base, manifest);
    await recovery.initializeBaseline(base, manifest);
    const runner = { build: vi.fn(), probe: vi.fn() };
    const owner = vi.fn(async (_review: { scope: { operation: string }; diff: string }) => true);
    const service = new KuloCustomizationService({ dataDir, recovery, source, runner, authorizeReview: owner });
    vi.spyOn(hub, "customizationService").mockResolvedValue(service);
    return { hub, review, ask, path, original, runner, recovery, directory, owner };
  }

  function mockCopy(path: string, original: string) {
    return vi.spyOn(copies, "prepareDeliverySource").mockImplementation((_base, allowed, changes) => {
      const files = new Map([[path, Buffer.from(original)]]);
      const { bindings, review } = planSourceCandidate({ files, allowed, changes });
      return { review, directories: [], bindings: { ...bindings, judgeHash: digest("judge"), isolationHash: digest("guest") },
        edits: changes.map((c: { path: string; text: string }) => ({ path: c.path, original, proposed: c.text })), stage: vi.fn() };
    });
  }

  it.each(["approved", "reject", "owner cancels", "owner unavailable", "stop", "worker failed", "lost receipt", "project"] as const)("routes a scoped source trial through the independent controller (%s)", async variant => {
    const { hub, review, ask, path, directory, original, runner } = await sourceSetup(variant === "project");
    const server = await ask(review.topicId, "只试附件交付的第一个用例");
    const cid = server.conversationId;
    const call = (action: string, request: object) => server.call("kulo_customization", { action, request: JSON.stringify(request) });
    const { id } = await call("prepare", { summary: "试验回复" }) as { id: string };
    const { assetId } = await call("propose", { session_id: id, edits: [{ path, find: "旧回复", replace: "新回复" }] }) as { assetId: string };
    const plan = mockCopy(path, original);
    const privateDetail = "private diagnostic " + randomUUID();
    const authorize = vi.fn(async () => {
      if (variant === "owner unavailable") throw new Error(privateDetail);
      return variant !== "owner cancels";
    });
    const dispatch = vi.fn(async (_target, step, signal: AbortSignal) => {
      if (variant === "project") {
        expect(step.tests).toEqual(["tests/private.test.ts"]);
        const success = step.arm === "A";
        return { ...step, observation: { caseId: 1, success, passed: success ? 3 : 2, skipped: 1,
          failed: success ? 0 : 1, failedLines: success ? [] : [42] } };
      }
      if (step.arm === "B" && variant === "worker failed") return step;
      if (step.arm === "B" && variant === "lost receipt") throw new Error(privateDetail);
      if (variant === "stop") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ...step, observation: { ...scriptedDelivery(), caseId: 1, stateId: digest(step.stepId), elapsedMs: 10,
        prompts: [{ settings: digest("tools"), sentenceHash: digest(baseline), inspected: true, calls: 2 }] } };
    });
    const close = await openTrialLab({ dataDir: hub.config.customization!.dataDir, ledgerDir: useTempDir(), base: directory,
      owner: "local", target: "fixture", allowed: [path], authorize, dispatch });
    const ready = (label: string) => waitFor(async () => (await hub.uiCards.snapshot(cid)).find(c =>
      c.status === "ready" && c.actions.some(a => a.label === label)), 4000);
    const choose = async (label: string) => {
      const card = await ready(label);
      return hub.submitUiAction({ cardId: card.cardId, revision: card.revision,
        actionId: card.actions.find(a => a.label === label)!.id, commandId: randomUUID(), values: {} });
    };
    try {
      const req = { asset_id: assetId, cases: variant === "project" ? ["tests/private.test.ts"] : [1] };
      const pending = await call("trial", req) as { trial_id: string };
      expect(pending).toMatchObject({ status: "pending" });
      expect(authorize).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      await server.finish();
      await choose(variant === "reject" ? "拒绝" : "授权");
      const status = () => hub._rt.specialists.trials.status(cid, pending.trial_id);
      if (variant === "reject") {
        expect((await status()).status).toBe("rejected");
        expect(dispatch).not.toHaveBeenCalled();
        expect(authorize).not.toHaveBeenCalled();
      } else if (variant === "owner cancels" || variant === "owner unavailable") {
        const expected = variant === "owner cancels" ? "cancelled" : "failed";
        await waitFor(async () => (await status()).status === expected, 4000);
        if (expected === "failed") expect((await status()).summary).toContain("本人授权");
        expect(authorize).toHaveBeenCalledOnce();
        expect(dispatch).not.toHaveBeenCalled();
      } else if (variant === "worker failed" || variant === "lost receipt") {
        const expected = variant === "worker failed" ? "failed" : "interrupted";
        await waitFor(async () => (await status()).status === expected, 4000);
        const result = (await status()).summary;
        expect(result).toContain("H1 候选");
        expect(result).toContain(expected === "failed" ? "试验未完成" : "结果未知");
        expect(dispatch).toHaveBeenCalledTimes(2);
      } else {
        await waitFor(() => dispatch.mock.calls.length > 0, 4000);
        if (variant === "stop") {
          await choose("停止本次试验");
          await waitFor(() => dispatch.mock.calls[0]![2].aborted, 4000);
          expect(dispatch).toHaveBeenCalledOnce();
          await waitFor(async () => (await status()).status === "cancelled", 4000);
        } else {
          await waitFor(async () => (await status()).status === "completed", 4000);
          expect(dispatch.mock.calls.map(([,step]) => step.arm)).toEqual(["A", "B"]);
          const follow = await ask(review.topicId, "刚才结果呢");
          const answer = await follow.call("kulo_customization", { action: "trial_status",
            request: JSON.stringify({ trial_id: pending.trial_id }) });
          expect(answer).toMatchObject({ status: "completed", summary: expect.stringContaining(
            variant === "project" ? "候选  通过 2，失败 1，跳过 1（测试第 42 行）" : "2/2") });
          const importDraft = () => follow.call("kulo_customization", { action: "prepare",
            request: JSON.stringify({ summary: "把这版带回，不要生效", trial_id: pending.trial_id }) });
          if (variant === "project") {
            const draft = await importDraft() as { id: string };
            expect(draft).toMatchObject({ trialId: pending.trial_id, status: "prepared", changedFiles: [path] });
            expect(draft.id).not.toBe(id);
            await expect(follow.call("kulo_customization", { action: "read", request: JSON.stringify({ session_id: draft.id, path }) }))
              .resolves.toMatchObject({ content: original.replace("旧回复", "新回复") });
            const reviewDraft = await follow.call("kulo_customization", { action: "validate", request: JSON.stringify({ session_id: draft.id }) });
            expect(reviewDraft).toMatchObject({ status: "awaiting_user_confirmation", operation: "validate" });
            expect(JSON.stringify(await ready("仅验证"))).toContain("失败 1");
          } else await expect(importDraft()).rejects.toThrow();
          await follow.finish();
          expect((await hub.uiCards.snapshot(cid)).filter(c => c.title === "源码试验结果")).toHaveLength(1);
          expect((await hub.uiCards.snapshot(hub.rootConversation.id)).some(c => c.title === "源码试验结果")).toBe(false);
        }
      }
      expect((await status()).summary ?? "").not.toContain(privateDetail);
      expect(runner.build).not.toHaveBeenCalled();
    } finally {
      await close();
      plan.mockRestore();
    }
  });

  it("requires a fresh private decision for a tested source copy and its withdrawal", async () => {
    const { hub, review, ask, path, directory, original, runner } = await sourceSetup();
    const nextText = original.replace("旧回复", "新回复");
    const inputs = { "package.json": '{"name":"kulo-monorepo","version":"0.2.0"}', "packages/hub/package.json": '{"name":"@kulo/hub"}',
      "packages/hub/src/index.ts": "export {};", "pnpm-lock.yaml": "lockfileVersion: '9.0'" };
    writeTree(directory, inputs);
    const attachment = hub.uploads.saveUpload({ ownerId: "local", name: "改动.json", mimeType: "application/json",
      bytes: Buffer.from(JSON.stringify({ format: "kulo-source-v1", edits: [
        { path, before: digest(original), find: "旧回复", replace: "新回复" },
      ] })) });
    const start = await ask(review.topicId, "试试这次改动", [attachment]);
    const cid = start.conversationId, sourceCopy = useTempDir();
    writeTree(sourceCopy, { ...inputs, [path]: original });
    const read = () => readFileSync(join(sourceCopy, path), "utf8");
    const plan = mockCopy(path, original);
    const authorize = vi.fn(async () => true), authorizeCopy = vi.fn(async () => true);
    const dispatch = vi.fn(async (_target, step) => ({ ...step,
      observation: { caseId: 1, success: true, passed: 1, failed: 0, skipped: 0, failedLines: [] } }));
    const lab = { dataDir: hub.config.customization!.dataDir, ledgerDir: useTempDir(), base: directory, sourceCopy,
      owner: "local", target: "fixture", allowed: [path], authorize, authorizeCopy, dispatch };
    let close = await openTrialLab(lab);
    const choose = async (label: string) => {
      const card = await waitFor(async () => (await hub.uiCards.snapshot(cid)).find(c =>
        c.status === "ready" && c.actions.some(a => a.label === label)), 4000);
      expect(JSON.stringify(card)).not.toContain(sourceCopy);
      await hub.submitUiAction({ cardId: card.cardId, revision: card.revision,
        actionId: card.actions.find(a => a.label === label)!.id, commandId: randomUUID(), values: {} });
    };
    try {
      const { trial_id } = await start.call("kulo_customization", { action: "trial",
        request: JSON.stringify({ asset_id: attachment.id, cases: ["tests/private.test.ts"] }) }) as { trial_id: string };
      await start.finish();
      await choose("授权");
      const status = (id: string) => hub._rt.specialists.trials.status(cid, id);
      await waitFor(async () => (await status(trial_id)).status === "completed", 4000);
      expect(read()).toBe(original);
      expect(authorizeCopy).not.toHaveBeenCalled();
      await close();
      const query = await ask(review.topicId, "控制端断开后，当前程序用上这个候选版了吗？");
      const answer = await query.call("kulo_customization", { action: "trial_status", request: JSON.stringify({ trial_id }) });
      expect(answer).toMatchObject({ status: "completed", running: { inputs: "unverified" } });
      expect(JSON.stringify(answer)).not.toMatch(/baseline|sourceInputsHash|dependencyLockHash|新回复|旧回复/);
      await query.finish();
      const stored = await hub._rt.specialists.cards.sourceTrial(cid, trial_id);
      expect(stored?.build?.candidate).toMatch(/^[a-f0-9]{64}$/);
      expect(stored?.build?.baseline).not.toEqual(stored?.build?.candidate);
      close = await openTrialLab(lab);
      const copy = async (action: "source_apply" | "source_restore", button: string) => {
        const turn = await ask(review.topicId, "核对开发副本");
        const request = (fields: object) => turn.call("kulo_customization", { action, request: JSON.stringify(fields) });
        await expect(request({ trial_id, target: directory })).rejects.toThrow();
        const pending = await request({ trial_id }) as { change_id: string };
        expect(pending).toMatchObject({ status: "pending" });
        await turn.finish();
        await choose(button);
        return pending.change_id;
      };
      const refused = await copy("source_apply", "拒绝");
      expect((await status(refused)).status).toBe("rejected");
      expect(authorizeCopy).not.toHaveBeenCalled();
      const written = await copy("source_apply", "确认");
      await waitFor(async () => (await status(written)).status === "completed", 4000);
      expect(read()).toBe(nextText);
      expect(readFileSync(join(directory, path), "utf8")).toBe(original);
      expect(authorizeCopy).toHaveBeenCalledOnce();
      const check = await ask(review.topicId, "现在运行的是这份吗？");
      const state = await check.call("kulo_customization", { action: "source_status", request: JSON.stringify({ trial_id }) });
      expect(state).toMatchObject({ status: "copied" });
      expect(JSON.stringify(state)).not.toContain(sourceCopy);
      await check.finish();
      // Build the receipt from the approved copy. Undoing a source edit
      // later must not be confused with switching the runtime back.
      const { appRoot, dataDir } = hub.config.customization!, version = "0.2.0";
      writeTree(appRoot, { "dist/runtime.js": "export {};", "web/dist/index.html": "<main></main>" });
      const prepared = await packageBuildSource(sourceCopy, undefined, version);
      await writeBuildInputs(appRoot, sourceCopy, prepared);
      const release = await createReleaseManifest(appRoot, { kind: "official", shellVersion: version, version,
        sourceTreeHash: prepared.source.treeHash });
      writeReleaseManifest(appRoot, release);
      await new RecoveryManager(dataDir, { shellVersion: version }).initializeBaseline(appRoot, release);
      const restored = await copy("source_restore", "回退");
      await waitFor(async () => (await status(restored)).status === "completed", 4000);
      expect(read()).toBe(original);
      const inspect = runtime.inspectTrialBuild;
      const current = vi.spyOn(runtime, "inspectTrialBuild").mockImplementation((host, pair) =>
        inspect(host, pair, join(appRoot, "dist/runtime.js")));
      try {
        await withTrackedDesktop(dataDir, version, async save => {
          save({ retryDelivery: { status: "published", publicationCount: 1 } });
          const follow = await ask(review.topicId, "副本刚撤回，现在应用用的是哪一版？");
          const result = await follow.call("kulo_customization", { action: "trial_status", request: JSON.stringify({ trial_id }) });
          expect(result).toMatchObject({ status: "completed",
            running: { inputs: "candidate", artifact: release.artifactHash.slice(0, 16) } });
          expect(JSON.stringify(result)).not.toMatch(/retryDelivery|originalScenario|inventoryHash|receipt|sourceInputsHash/);
          await follow.finish();
          current.mockImplementationOnce(async (host, pair) => {
            const state = await inspect(host, pair, join(appRoot, "dist/runtime.js"));
            await hub.harness.commit(async tx => { delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[attachment.id]; }, BG);
            return state;
          });
          await expect(status(trial_id)).rejects.toThrow();
        });
      } finally { current.mockRestore(); }
      expect(authorizeCopy).toHaveBeenCalledTimes(2);
      expect(authorize).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(runner.build).not.toHaveBeenCalled();
    } finally {
      await close();
      plan.mockRestore();
    }
  });

  it.each(["cancel", "schedule", "withdraw"] as const)("reviews a returned proposal only from the Evolver chat and binds approval to those exact changes (%s)", async mode => {
    const { hub, review, ask, path, directory, original, runner, recovery, owner } = await sourceSetup(mode !== "cancel");
    const upload = (before: string, replace: string) => hub.uploads.saveUpload({
      ownerId: "local", name: "开发环境带回的方案.json", mimeType: "application/json",
      bytes: Buffer.from(JSON.stringify({ format: "kulo-source-v1", edits: [{ path, before, find: "旧回复", replace }] })),
    });
    const before = digest(original), attachment = upload(before, "外部修订"), stale = upload(digest("previous"), "旧基线");
    const unsent = upload(before, "其他改动");
    const session = await ask(review.topicId, "看看外面带回来的版本，先核对再决定。", [attachment, stale]);
    const cid = session.conversationId;
    const request = (asset_id: string) => session.call("kulo_customization", {
      action: "trial", request: JSON.stringify({ asset_id, cases: mode === "cancel" ? [1] : ["tests/private.test.ts"] }),
    });
    const plan = mockCopy(path, original);
    const authorize = vi.fn(async () => mode !== "cancel");
    const dispatch = vi.fn(async (_target, step) => ({ ...step,
      observation: { caseId: 1, success: true, passed: 1, failed: 0, skipped: 0, failedLines: [] } }));
    const close = await openTrialLab({ dataDir: hub.config.customization!.dataDir, ledgerDir: useTempDir(), base: directory,
      owner: "local", target: "fixture", allowed: [path], authorize, dispatch });
    try {
      await expect(request(unsent.id)).rejects.toThrow();
      await expect(request(stale.id)).resolves.toMatchObject({ status: "unavailable" });
      expect(plan).not.toHaveBeenCalled();
      const pending = await request(attachment.id) as { trial_id: string };
      expect(pending).toMatchObject({ status: "pending" });
      expect(plan.mock.calls[0]?.[2]).toEqual([{ path, before, text: original.replace("旧回复", "外部修订") }]);
      expect(authorize).not.toHaveBeenCalled();
      await session.finish();
      const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.actions.some(a => a.label === "授权"))!;
      expect(JSON.stringify(card)).toContain(hub.uploads.getUpload(attachment.id)!.record.sha256!.slice(0, 12));
      await hub.submitUiAction({ cardId: card.cardId, revision: card.revision,
        actionId: card.actions.find(a => a.label === "授权")!.id, commandId: randomUUID(), values: {} }, { approverPrincipalId: "local" });
      await waitFor(async () => (await hub._rt.specialists.trials.status(cid, pending.trial_id)).status ===
        (mode === "cancel" ? "cancelled" : "completed"), 4000);
      expect(authorize).toHaveBeenCalledOnce();
      expect(authorize).toHaveBeenCalledWith(expect.objectContaining({
        target: "fixture", edits: [{ path, original, proposed: original.replace("旧回复", "外部修订") }],
      }), expect.anything());
      expect(dispatch).toHaveBeenCalledTimes(mode === "cancel" ? 0 : 2);
      expect(runner.build).not.toHaveBeenCalled();
      const next = await ask(review.topicId, "把这次带回来的版本准备成副本。");
      const draft = () => next.call("kulo_customization", { action: "prepare", request: JSON.stringify({
        summary: "外部修订", trial_id: pending.trial_id,
      }) });
      if (mode === "cancel") {
        await expect(draft()).rejects.toThrow();
        await next.finish();
        return;
      }
      const { id } = await draft() as { id: string };
      await next.call("kulo_customization", { action: "validate", request: JSON.stringify({ session_id: id }) });
      await next.finish();
      const revised = original.replace("旧回复", "外部修订");
      runner.build.mockImplementation(async ({ sourceRoot, outputRoot }) => {
        expect(readFileSync(join(sourceRoot, path), "utf8")).toBe(revised);
        writeTree(outputRoot, { "dist/runtime.js": "hello", "web/dist/index.html": revised });
        return { checks: ["typecheck", "build", "build:web", "runtime:base-reused", "test",
          "candidate-test-plan:web-v1", "frontend-regression", "host-native:not-rerun"] };
      });
      runner.probe.mockResolvedValue({ checks: ["isolated-runtime-start", "http-ui-assets", "settings-contract"] });
      const click = async (label: string) => {
        const c = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.actions.some(a => a.label === label))!;
        expect(JSON.stringify(c)).toContain("外部修订");
        expect(JSON.stringify(c)).not.toContain("其他改动");
        return hub.submitUiAction({ cardId: c.cardId, revision: c.revision, commandId: randomUUID(),
          actionId: c.actions.find(a => a.label === label)!.id, values: {} }, { approverPrincipalId: "local" });
      };
      expect(owner).not.toHaveBeenCalled();
      await click("仅验证");
      expect(runner.build).toHaveBeenCalledOnce();
      expect((await recovery.inspect()).pending).toBeNull();
      if (mode === "withdraw") {
        await hub.harness.commit(async tx => { delete (await tx.doc(ChatAttachmentGrantsDoc)).byAsset[attachment.id]; }, BG);
        await expect(click("安排生效")).rejects.toThrow();
        expect((await recovery.inspect()).pending).toBeNull();
        expect(owner).toHaveBeenCalledOnce();
        const later = await ask(review.topicId, "那份附件已撤回，核对能否再读取副本。");
        await expect(later.call("kulo_customization", { action: "read",
          request: JSON.stringify({ session_id: id, path }) })).rejects.toThrow();
        await later.finish();
      } else {
        await click("安排生效");
        expect(owner.mock.calls.map(([r]) => r.scope.operation)).toEqual(["validate", "apply"]);
        for (const [r] of owner.mock.calls) expect(r.diff).toContain("+" + revised.trim());
        const { pending, current } = await recovery.inspect();
        expect(pending?.id).not.toBe(current?.id);
        expect(readFileSync(join(pending!.root, "web/dist/index.html"), "utf8")).toBe(revised);
        const undo = await ask(review.topicId, "这份先不用了，帮我撤回。");
        const request = (extra = {}) => undo.call("kulo_customization", {
          action: "withdraw", request: JSON.stringify({ session_id: id, ...extra }),
        });
        await expect(request({ approved: true })).rejects.toThrow();
        await expect(request()).resolves.toMatchObject({ status: "awaiting_user_confirmation", operation: "withdraw" });
        await click("拒绝");
        await expect(request()).resolves.toMatchObject({ status: "denied" });
        await undo.finish();
        const later = await ask(review.topicId, "这次我确定了，重新给我看原版差异。");
        await expect(later.call("kulo_customization", { action: "withdraw", request: JSON.stringify({ session_id: id }) }))
          .resolves.toMatchObject({ status: "awaiting_user_confirmation", operation: "withdraw" });
        await later.finish();
        expect((await recovery.inspect()).pending?.id).toBe(pending!.id);
        expect(owner).toHaveBeenCalledTimes(2);
        await click("确认撤回");
        expect(owner.mock.calls.map(([r]) => r.scope.operation)).toEqual(["validate", "apply", "withdraw"]);
        expect(owner.mock.calls[2]![0].diff).toContain("-" + revised.trim());
        expect((await recovery.inspect()).pending).toBeNull();
      }
      expect(readFileSync(join(directory, path), "utf8")).toBe(original);
    } finally { await close(); plan.mockRestore(); }
  });

  it("hands a verified source proposal to the Evolver conversation without running or editing the candidate", async () => {
    const { hub, review, ask, path, original, runner, recovery } = await sourceSetup();
    const e = await ask(review.topicId, "给我一个可以拿到另一个环境看的修改方案，先不要运行。");
    const call = (action: string, request: object) => e.call("kulo_customization", { action, request: JSON.stringify(request) });
    const { id: session_id, revision } = await call("prepare", { summary: "核对回复" }) as { id: string; revision: number };
    await expect(call("source", { session_id, query: "reply" })).resolves.toMatchObject({ paths: [path] });
    await expect(call("source", { session_id, path })).resolves.toMatchObject({ content: original });
    await expect(call("source", { session_id, tests: true })).resolves.toMatchObject({ paths: ["tests/private.test.ts"] });
    await expect(call("source", { session_id, path: "tests/private.test.ts" })).rejects.toThrow();
    const edit = { path, find: "旧回复", replace: "新回复" };
    await expect(call("propose", { session_id, edits: [edit], approved: true })).rejects.toThrow();
    await expect(call("propose", { session_id, edits: [{ ...edit, find: "不存在" }] })).rejects.toThrow();
    const result = await call("propose", { session_id, edits: [edit] }) as { assetId: string };
    expect(result).toMatchObject({ status: "proposed", paths: [path] });
    // Connecting the test machine is explicit. An absent lab cannot grant the
    // VM permission or change the local copy.
    const trial = { asset_id: result.assetId, cases: [4, 6] };
    await expect(call("trial", trial)).resolves.toMatchObject({ status: "unavailable" });
    await expect(call("trial", { ...trial, cases: ["tests/private.test.ts"] })).resolves.toMatchObject({ status: "unavailable" });
    await expect(call("trial", { ...trial, cases: ["tests/../other.test.ts"] })).rejects.toThrow();
    await expect(call("trial", { ...trial, cases: [1, "tests/private.test.ts"] })).rejects.toThrow();
    await expect(call("trial", { ...trial, target: "other" })).rejects.toThrow();
    await expect(call("trial", { ...trial, approved: true })).rejects.toThrow();
    const file = hub.uploads.getUpload(result.assetId)!;
    expect(file.record.referenceScopes).toEqual([`conversation:${e.conversationId}`]);
    const proposal = JSON.parse(hub.uploads.readUploadBytes(file).toString("utf8"));
    expect(proposal).toEqual({ format: "kulo-source-v1", edits: [{ ...edit, before: createHash("sha256").update(original).digest("hex") }] });
    // Only the saved attachment and the other checkout are needed. Neither app
    // identity nor a live Kulo session is carried across.
    const external = useTempDir();
    writeTree(external, { [path]: original });
    const cli = resolve("scripts/review-evolver-proposal.mjs");
    const tsx = import.meta.resolve("tsx");
    const diff = () => execFileSync(process.execPath, ["--import", tsx, cli, file.filePath],
      { cwd: external, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    const patch = diff();
    expect(patch).toContain('+export const reply = "新回复";');
    execFileSync("git", ["apply", "--check", "-"], { cwd: external, input: patch });
    expect(readFileSync(join(external, path), "utf8")).toBe(original);
    writeTree(external, { [path]: original + "// newer\n" });
    expect(diff).toThrow();
    await expect(call("write", { session_id, path, content: "overwritten", expected_revision: revision })).rejects.toThrow();
    await expect(call("source", { session_id, path })).resolves.toMatchObject({ content: original });
    await expect(call("status", { session_id })).resolves.toMatchObject({ session: { status: "prepared", revision, changedFiles: [] } });
    expect(runner.build).not.toHaveBeenCalled();
    expect((await recovery.inspect()).pending).toBeNull();
    await e.finish();
    const delivered = (await hub.getTopicView(review.topicId, BG)).messages.filter(m =>
      m.parts?.some(part => "assetId" in part && part.assetId === result.assetId));
    expect(delivered.map(m => m.author?.id)).toEqual([review.id]);
  });

  it("offers the existing Web draft tool only in a configured Evolver DM and never accepts an apply command", async () => {
    const { hub, review, plan, ask } = await fixture(true);
    const prepare = vi.fn(async () => ({ id: "draft", revision: 1 }));
    const status = vi.fn(async () => ({ session: { id: "draft", applicationState: "pending" } }));
    vi.spyOn(hub, "customizationService").mockResolvedValue({ prepare, status, close: vi.fn() } as never);
    const e = await ask(review.topicId, "准备一份界面改动草稿");
    const input = { action: "prepare", request: JSON.stringify({ summary: "调整对比度" }) };
    expect(e.tools).toContain("kulo_customization");
    expect(validateMainBrainToolArguments("kulo_customization", input)).toBe(true);
    expect(validateMainBrainToolArguments("kulo_customization", { action: "apply" })).toBe(false);
    await expect(e.call("kulo_customization", input)).resolves.toMatchObject({ id: "draft" });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ summary: "调整对比度" }),
      expect.objectContaining({ id: `conversation:${e.conversationId}`, canModify: true }));
    await expect(e.call("kulo_customization", { action: "apply" })).rejects.toThrow();
    await e.finish();
    await expect(e.call("kulo_customization", input)).rejects.toThrow();
    const query = await ask(review.topicId, "上次那一份生效了吗？");
    const read = { action: "status", request: JSON.stringify({ session_id: "draft" }) };
    expect(validateMainBrainToolArguments("kulo_customization", read)).toBe(true);
    await expect(query.call("kulo_customization", read)).resolves.toMatchObject({ session: { applicationState: "pending" } });
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ id: `conversation:${e.conversationId}` }), "draft");
    expect(prepare).toHaveBeenCalledTimes(1);
    await query.finish();
    const group = await legacyPlanTopic(hub, "讨论草稿", [plan.id, review.id]);
    const g = await ask(group.id, "@Evolver 说说刚才的方案", undefined, review);
    expect(g.tools).not.toContain("kulo_customization");
    await expect(g.call("kulo_customization", input)).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await expect(g.call("kulo_customization", { action: "trial", request: JSON.stringify({ asset_id: "fixture", cases: [1] }) }))
      .rejects.toMatchObject({ code: "workspace_scope_denied" });
    await g.finish();
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("runs the bound private role tool through the active Hub turn, excluding groups, ordinary chats and stale calls", async () => {
    const { hub, plan, review, ask, pin } = await fixture();
    const ws = hub.collaboration;
    const o = await ask(plan.topicId, "帮我管理订阅");
    expect(o.tools).toContain("kulo_schedule");
    expect(o.tools).not.toContain("kulo_evolve");
    expect(o.tools).not.toContain("kulo_dispatch");
    expect(o.prompt).toContain("Kulo's built-in plan management service");
    expect(o.prompt).not.toContain("kulo_assistant_watch");
    await expect(o.call("kulo_service", { service: "orchestrator", action: "list" })).resolves.toEqual({ tasks: [] });
    await expect(o.call("kulo_schedule", { action: "checkin_list" })).resolves.toEqual({ checkins: [] });
    await expect(o.call("kulo_schedule", { action: "watch_list" })).resolves.toMatchObject({ rules: [] });
    const { checkin } = await o.call("kulo_schedule", { action: "checkin_create", title: "晨会",
      instruction: "整理进展", schedule_kind: "daily", hour: 9, minute: 30, enabled: false }) as { checkin: { id: string } };
    await expect(o.call("kulo_schedule", { action: "checkin_delete", checkin_id: checkin.id })).resolves.toMatchObject({ deleted: true });
    const { rule } = await o.call("kulo_schedule", { action: "watch_create", label: "重要消息",
      mode: "continuous", keywords: ["urgent"] }) as { rule: { id: string } };
    await expect(o.call("kulo_schedule", { action: "watch_delete", rule_id: rule.id })).resolves.toMatchObject({ deleted: true });
    await expect(o.call("kulo_evolve", { action: "diagnose" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await o.finish();
    const e = await ask(review.topicId, "帮我检查分拣记录");
    expect(e.tools).toContain("kulo_evolve");
    expect(e.tools).not.toContain("kulo_customization");
    expect(e.tools).not.toContain("kulo_schedule");
    expect(e.tools).not.toContain("kulo_dispatch");
    expect(e.prompt).toContain("Your fixed role is Evolver");
    await expect(e.call("kulo_service", { service: "evolver", action: "cases" })).resolves.toEqual({ cases: [] });
    await expect(e.call("kulo_service", { service: "orchestrator", action: "list" })).rejects.toMatchObject({ code: "specialist_denied" });
    await expect(e.call("kulo_evolve", { action: "status" })).resolves.toEqual({ enabled: true, runs: [] });
    await expect(e.call("kulo_evolve", { action: "adopt" })).rejects.toThrow();
    await expect(e.call("kulo_evolve", { action: "status", sourceEntryId: 1 })).rejects.toThrow();
    await expect(e.call("kulo_schedule", { action: "watch_list" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await e.finish();
    await expect(e.call("kulo_evolve", { action: "status" })).rejects.toThrow();
    const group = await legacyPlanTopic(hub, "复盘讨论", [plan.id, review.id]);
    const g = await ask(group.id, "@Evolver 帮我检查分拣记录", undefined, review);
    expect(g.tools).not.toContain("kulo_evolve");
    expect(g.tools).not.toContain("kulo_service");
    await expect(g.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await g.finish();
    const ordinary = await ws.saveAgent({ name: "Dev", assistant: plan.assistant, instructions: "", memory: "" });
    const d = await ask(ordinary.topicId, "看看状态");
    expect(d.tools).toContain("kulo_service");
    expect(d.tools).not.toContain("kulo_evolve");
    expect(d.tools).not.toContain("kulo_schedule");
    await expect(d.call("kulo_service", { service: "evolver", action: "cases" })).rejects.toMatchObject({ code: "specialist_denied" });
    await expect(d.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await d.finish();
    const root = await pin("kulo");
    const k = await ask(root.topicId, "看看状态");
    expect(k.tools).not.toContain("kulo_evolve");
    expect(k.tools).not.toContain("kulo_service");
    await expect(k.call("kulo_evolve", { action: "status" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await expect(k.call("kulo_service", { service: "directory", action: "list" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await k.finish();
  }, 20_000);

  it("requires approval in the originating Pi conversation and rejects model-supplied decisions", async () => {
    const { hub, review, ask } = await fixture();
    await configureFauxBackground(hub);
    await hub.configureAssistantNotifications({ enabled: true });
    const { inserted } = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ appId: "calendar", appLabel: "日程", body: "会议改期" })],
    }), s => s);
    hub.assistantSorter.enqueue(inserted);
    await hub.assistantSorter.flushAll();
    const [row] = await hub.assistantLedger.sorterHistory({ eventIds: [inserted[0]!.id] });
    const e = await ask(review.topicId, "这条改期应该提醒");
    const proposed = await e.call("kulo_evolve", { action: "feedback", digest_ids: [row!.digest.id],
      expected_rule_ids: [], expected_notify: true });
    expect(proposed).toMatchObject({ phase: "authorization" });
    const card = (await hub.uiCards.snapshot(e.conversationId)).find(c => c.actions.some(a => a.label === "授权"));
    expect(card?.originConversationId).toBe(e.conversationId);
    expect((await hub.uiCards.snapshot(hub.rootConversation.id)).some(c => c.cardId === card!.cardId)).toBe(false);
    await expect(e.call("kulo_evolve", { action: "authorize" })).rejects.toThrow();
    await expect(e.call("kulo_evolve", { action: "stop", id: "synthetic" })).rejects.toThrow();
    expect((await hub.harness.snapshot(EvolverDoc, BG))?.labels).toEqual({});
    await e.finish();
  });

  it("withholds stale output and tool access when the pinned role is revoked during generation", async () => {
    const { hub, review, ask } = await fixture();
    const e = await ask(review.topicId, "请检查");
    // Simulate a delayed cancellation reaching the native runner after the durable change.
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents!.evolver!.enabled = false;
      st.topics![review.topicId]!.collaboration!.enabled = false;
    }, BG);
    await expect(e.call("kulo_evolve", { action: "status" })).rejects.toThrow();
    e.active.emitText("迟到的回复");
    e.active.finish();
    await waitFor(() => !hub._rt.mainBrain.runner.isBusy(e.conversationId), 4000);
    const view = await hub.getTopicView(review.topicId);
    expect(JSON.stringify([view.messages, view.live])).not.toContain("迟到的回复");
    expect((await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions[String(e.conversationId)]).toBeUndefined();
  });
});
