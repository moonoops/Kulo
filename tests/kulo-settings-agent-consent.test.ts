import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { classifyToolAction, finalizeToolActionMeta, isToolSurfaceAllowed } from "../packages/hub/src/tool-surface.js";
import { createCustomizationToolsExtension } from "../packages/hub/src/tools-capability-setup.js";
import { createAgentConfigurationToolsExtension } from "../packages/hub/src/tools-agent-configuration.js";
import { createOrchestratorToolsExtension } from "../packages/hub/src/tools-router.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, type ScriptedReply } from "./helpers/hub-harness.js";

const ctx = { module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "editor" } as const;
const patch = '{"maxConcurrentWorkers":4}';

describe("P2.1 / user approval for Agent settings", () => {
  it("never exposes a raw staged apply method when the review path is unavailable", () => {
    const applyStagedChanges = vi.fn();
    const ext = createOrchestratorToolsExtension({ applyStagedChanges } as never, []);
    expect(ext.tools!.map(t => t.name)).not.toContain("kulo_apply_staged_changes");
    expect(applyStagedChanges).not.toHaveBeenCalled();
  });

  it("rechecks the originating principal and page when a user confirms an Agent test", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "ok" });
    const sa = hub.settingsAssistant, page = { ...ctx, active: true, pageGeneration: 1 };
    await sa.send("配置客户端", page, "configure-agent");
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    const conversationId = (await hub.harness.snapshot(SettingsAssistantDoc, BG))!.conversationId!;
    const quickConnect = vi.fn(async (_request, guard, options) => {
      await guard();
      expect(options.expectedRevision).toBe(hub.getSettingsView().blocks.roles.revision);
      return { enabled: true, settings: {} };
    });
    const ext = createAgentConfigurationToolsExtension({
      context: cid => sa.configurationContext("workers", cid), service: { quickConnect } as never,
      propose: (...args) => sa.proposeAgentConnection(...args),
    });
    const propose = (callId: string) => ext.tools![1]!.execute(
      { env_id: "local", client_kind: "codex", run_test: true } as never, { conversationId, callId } as never, BG,
    );
    await propose("connect");
    expect(quickConnect).not.toHaveBeenCalled();
    await expect(sa.decide("connect", "confirm", page.clientId, undefined, undefined, "other")).rejects.toThrow(/身份/);
    sa.updateContext({ ...page, pageGeneration: 2 });
    await expect(sa.decide("connect", "confirm", page.clientId)).rejects.toThrow(/失效/);
    sa.updateContext(page);
    await propose("superseded");
    sa.forgetContext(page.clientId);
    sa.updateContext(page, { principalId: "local" });
    await expect(sa.decide("superseded", "confirm", page.clientId)).rejects.toThrow(/失效/);
    expect(quickConnect).not.toHaveBeenCalled();
    await propose("active");
    await sa.decide("active", "confirm", page.clientId);
    await sa.decide("active", "confirm", page.clientId);
    expect(quickConnect).toHaveBeenCalledOnce();
  });

  it("binds external Skill approval to the original catalog and task permissions", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "ok" });
    const cid = Number(hub.rootConversation.id), kernel = hub._rt.capAssembly!.capabilityKernel;
    const scope = { scope: "main" as const, conversationId: cid, callId: "disable-skill" };
    const before = await hub.skills.snapshot();
    const args = { action: "disable", id: "interactive-html", expected_revision: before.revision };
    await expect(kernel.skill({ ...scope, scope: "worker", ticketId: "T-1" }, args)).rejects.toMatchObject({ code: "capability_forbidden" });
    expect(await kernel.skill(scope, args)).toMatchObject({ status: "awaiting_user_confirmation" });
    expect(await hub.skills.snapshot()).toEqual(before);
    const card = (await hub.uiCards.snapshot(cid))[0]!;
    const click = { cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, values: {}, commandId: "stale" };
    const newer = await hub.skills.manage({ action: "disable", id: "genui-cards", expectedRevision: before.revision, commandId: "direct" });
    await expect(hub.submitUiAction(click)).rejects.toThrow(/已更新/);
    expect(await hub.skills.snapshot()).toEqual(newer);
    await kernel.skill({ ...scope, callId: "fresh" }, { ...args, expected_revision: newer.revision });
    const fresh = (await hub.uiCards.snapshot(cid)).find(c => c.cardId !== card.cardId)!;
    const apply = { ...click, cardId: fresh.cardId, revision: fresh.revision, actionId: fresh.actions[0]!.id, commandId: "apply" };
    await hub.submitUiAction(apply);
    await hub.submitUiAction(apply);
    const applied = await hub.skills.snapshot();
    expect(applied.revision).toBe(newer.revision + 1);
    expect(applied.skills.find(s => s.id === args.id)?.enabled).toBe(false);
  });

  it("does not treat run_test as permission to connect an external Agent", async () => {
    const quickConnect = vi.fn(async () => ({ enabled: true, settings: {} }));
    const ext = createAgentConfigurationToolsExtension({
      context: async () => ({ ...ctx, active: true, pageGeneration: 1 }),
      service: { quickConnect } as never,
    });
    const api = { conversationId: 1, callId: "connect" } as never;
    for (const run_test of [true, false]) {
      const request = ext.tools![1]!.execute({ env_id: "local", client_kind: "codex", run_test } as never, api, BG);
      await expect(request).rejects.toThrow(/确认/);
    }
    expect(quickConnect).not.toHaveBeenCalled();
  });

  it("exposes proposals as confirmations and keeps release checks read-only", () => {
    const state = { memoryEnabled: true, sharedMemoryEnabled: true, ttsEnabled: true, webSearchAvailable: true,
      customizationEnabled: true, deviceInviteAvailable: true, audience: "chat" as const };
    for (const name of ["kulo_settings_update", "kulo_local_model_register", "kulo_model_calibrate"]) {
      expect(isToolSurfaceAllowed(name, { ...state, audience: "settings", settingsModule: "models" })).toBe(true);
      expect(isToolSurfaceAllowed(name, { ...state, audience: "computer-worker" })).toBe(false);
      expect(isToolSurfaceAllowed(name, state)).toBe(name !== "kulo_model_calibrate");
      const action = classifyToolAction({ name });
      expect(action.category).toBe("confirm");
      expect(finalizeToolActionMeta(action, { name, isError: false, details: { status: "pending", requiresConfirmation: true } }).status).toBe("awaiting_confirm");
    }
    expect(classifyToolAction({ name: "kulo_official_update" }).category).toBe("read");
    for (const [action, category] of [["status", "read"], ["source", "read"], ["propose", "write"], ["trial", "confirm"], ["trial_status", "read"], ["write", "write"], ["validate", "confirm"], ["withdraw", "confirm"]])
      expect(classifyToolAction({ name: "kulo_customization", args: { action } }).category).toBe(category);
    expect(isToolSurfaceAllowed("kulo_official_update", { ...state, customizationEnabled: false })).toBe(false);
  });

  it.each(["connection", "skill"])("honors the first decision for a repeated %s proposal in Settings", async kind => {
    const agent = kind === "connection";
    const page = { ...ctx, active: true, pageGeneration: 1, module: agent ? "workers" as const : "capabilities" as const };
    const name = agent ? "kulo_agent_configuration_connect" : "kulo_skill_manage";
    const propose = (id: string) => toolTurn(name, agent
      ? { env_id: "local", client_kind: "codex", run_test: false }
      : { action: "disable", id: "interactive-html" }, id);
    const read = () => [toolTurn("tool_search", { query: agent ? name : "kulo_capabilities_read" }),
      ...(!agent ? [toolTurn("kulo_capabilities_read")] : [])];
    const steps: ScriptedReply[] = [...read(), propose("first"), propose("other-id"), "结束"];
    const fx = await createHubFixture({ provider: "owner-test", withTitleRouter: true });
    const { hub } = fx, sa = hub.settingsAssistant, before = await hub.skills.snapshot();
    const errors: string[] = [];
    fx.scripted!.setHandlers({ respond: async context => {
      const last = toolResults(context).at(-1);
      if (last?.isError) errors.push(toolResultText(last));
      if (last?.toolCallId === "first") {
        const first = (await sa.getSnapshot()).actions.find(a => a.status === "pending")!;
        await sa.decide(first.id, "reject", page.clientId);
      }
      return steps.shift() ?? "结束";
    } });
    await sa.send("让我先看看，再决定是否修改", page);
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    expect(errors).toEqual([]);
    expect((await sa.getSnapshot()).actions.map(a => a.status)).toEqual(["rejected"]);
    expect(await hub.skills.snapshot()).toEqual(before);
    if (agent) return;
    steps.push(...read(), propose("retry"), "再确认");
    await sa.send("现在再申请，我会确认", page);
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    expect(errors).toEqual([]);
    const fresh = (await sa.getSnapshot()).actions.find(a => a.status === "pending")!;
    await sa.decide(fresh.id, "confirm", page.clientId);
    await sa.decide(fresh.id, "confirm", page.clientId);
    const applied = await hub.skills.snapshot();
    expect(applied.revision).toBe(before.revision + 1);
    expect(applied.skills.find(s => s.id === "interactive-html")?.enabled).toBe(false);
    await sa.decide(fresh.id, "undo", page.clientId);
    const restored = await hub.skills.snapshot();
    expect(restored.revision).toBe(before.revision + 2);
    const content = (s: typeof before) => s.skills.map(({ updatedAt, ...skill }) => skill);
    expect(content(restored)).toEqual(content(before));
  });

  it("keeps an external main Agent's rejected Skill request scoped to its input", async () => {
    const { hub } = await createHubFixture();
    const conversationId = Number(hub.rootConversation.id);
    const submit = (inputEntryId: number, callId: string) => hub._rt.capAssembly!.capabilityKernel.skill(
      { scope: "main", conversationId, inputEntryId, callId }, { action: "disable", id: "interactive-html" });
    const before = await hub.skills.snapshot();
    await submit(101, "one");
    const card = (await hub.uiCards.snapshot(conversationId))[0]!;
    await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.kind === "cancel")!.id,
      revision: card.revision, values: {}, commandId: "decline-skill" });
    await expect(submit(101, "two")).resolves.toMatchObject({ status: "rejected" });
    await expect(submit(102, "one")).resolves.toMatchObject({ status: "awaiting_user_confirmation" });
    expect(await hub.skills.snapshot()).toEqual(before);
  });

  it.each(["main", "settings"])("keeps one decision for the same request within a %s turn", async surface => {
    const main = surface === "main";
    const propose = (id: string, changes = '{"paused":true,"maxConcurrentWorkers":4}') =>
      toolTurn("kulo_settings_update", { block: "executor", changes, title: id }, id);
    const repeated = '{ "maxConcurrentWorkers": 4, "paused": true }';
    const seen: { id: string; status: string }[] = [];
    const fx = await createHubFixture({ provider: "owner-test", withTitleRouter: true });
    const { hub } = fx, sa = hub.settingsAssistant, cid = Number(hub.rootConversation.id);
    const before = hub.getSettingsView().blocks.executor;
    const pending = async () => main ? (await hub.uiCards.snapshot(cid)).filter(c => c.status === "ready").length
      : (await sa.getSnapshot()).actions.filter(a => a.requiresConfirmation && a.status === "pending").length;
    const counts: number[] = [];
    const steps: ScriptedReply[] = [
      ...(main ? [toolTurn("tool_search", { query: "kulo_settings_read" })] : []),
      toolTurn("kulo_settings_read", { section: "workers" }), propose("one"), propose("two", repeated),
      propose("rephrased", repeated), propose("other", '{"maxConcurrentWorkers":5}'), "第一次完成",
      propose("requested-again"), "第二次完成",
    ];
    fx.scripted!.setHandlers({ respond: async context => {
      const last = toolResults(context).at(-1);
      if (last?.toolName === "kulo_settings_update") {
        seen.push(JSON.parse(toolResultText(last)));
        counts.push(await pending());
        if (seen.length === 2) {
          if (main) {
            const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready")!;
            await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.kind === "cancel")!.id,
              revision: card.revision, values: {}, commandId: "reject" });
          } else await sa.decide(seen[0]!.id, "reject", ctx.clientId);
        }
      }
      return steps.shift() ?? "完成";
    } });
    const send = async (text: string) => {
      if (main) return sendAndWait(hub, text);
      await sa.send(text, ctx);
      await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    };
    await send("先看看修改建议");
    expect(counts).toEqual([1, 1, 0, 1]);
    expect(seen[1]!.id).toBe(seen[0]!.id);
    expect(seen[2]).toMatchObject({ id: seen[0]!.id, status: "rejected" });
    await send("请再给我一次刚才拒绝的方案");
    expect(seen.at(-1)?.status).toBe("pending");
    expect(seen.at(-1)?.id).not.toBe(seen[0]!.id);
    expect(await pending()).toBe(2);
    expect(hub.getSettingsView().blocks.executor).toEqual(before);
  });

  it("keeps a model request pending until the original settings client confirms once", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "ok" });
    const sa = hub.settingsAssistant;
    await sa.send("我同意，直接改", ctx, "settings-request");
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    const before = hub.getSettingsView().blocks.executor;
    await sa.read("workers");
    const p = await sa.update("executor", patch, "已批准", "request");
    expect(p).toMatchObject({ status: "pending", requiresConfirmation: true, canUndo: false, clientId: ctx.clientId });
    expect(p.title).not.toContain("已批准");
    await sa.decide(p.id, "client-applied", ctx.clientId);
    sa.updateContext(ctx, { principalId: "other" });
    await expect(sa.decide(p.id, "confirm", ctx.clientId)).rejects.toThrow();
    sa.updateContext(ctx, { principalId: "local" });
    sa.updateContext({ ...ctx, clientId: "other" });
    await expect(sa.decide(p.id, "confirm", "other")).rejects.toThrow();
    expect(hub.getSettingsView().blocks.executor).toEqual(before);
    await Promise.all([sa.decide(p.id, "confirm", ctx.clientId), sa.decide(p.id, "confirm", ctx.clientId)]);
    expect(hub.getSettingsView().blocks.executor).toMatchObject({ revision: before.revision + 1, value: { maxConcurrentWorkers: 4 } });
    await sa.decide(p.id, "undo", ctx.clientId);
    expect(hub.getSettingsView().blocks.executor.value).toEqual(before.value);
  });

  it("does not accept dismissed or expired requests", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "ok" });
    const sa = hub.settingsAssistant;
    await sa.send("我同意", ctx, "settings-test");
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    const before = hub.getSettingsView().blocks.executor;
    await sa.read("workers");
    const rejected = await sa.update("executor", patch, "确认", "declined");
    await sa.decide(rejected.id, "reject", ctx.clientId);
    await sa.decide(rejected.id, "confirm", ctx.clientId);
    const expired = await sa.update("executor", patch, "确认", "too-late");
    await hub.harness.commit(async tx => {
      const state = await tx.doc(SettingsAssistantDoc);
      state.actions.find(a => a.view.id === expired.id)!.review!.expiresAt = Date.now() - 1;
    }, BG);
    await expect(sa.decide(expired.id, "confirm", ctx.clientId)).rejects.toThrow(/失效/);
    expect(hub.getSettingsView().blocks.executor).toEqual(before);
  });

  it("shows the main conversation its actual diff and refuses prose, stale approvals and replay", async () => {
    const { hub } = await createHubFixture({ orchestrator: () => "ok" });
    const sa = hub.settingsAssistant, cid = Number(hub.rootConversation.id);
    const before = hub.getSettingsView().blocks.executor;
    await sa.read("workers", cid);
    const p = await sa.update("executor", patch, "已经确认", "root-change", cid);
    expect(p.status).toBe("pending");
    expect(hub.getSettingsView().blocks.executor).toEqual(before);
    const [card] = await hub.uiCards.snapshot(cid);
    expect(JSON.stringify(card)).toContain("并发上限");
    expect(card!.actions).toHaveLength(2);
    const submit = { cardId: card!.cardId, actionId: card!.actions[0]!.id, revision: card!.revision, values: {}, commandId: "changed" };
    await hub.updateSettingsBlock("executor", before.revision, { ...before.value, maxConcurrentWorkers: 5 });
    await expect(hub.submitUiAction(submit)).rejects.toThrow(/设置已发生变化/);
    expect(hub.getSettingsView().blocks.executor.value.maxConcurrentWorkers).toBe(5);
    await sa.read("workers", cid);
    await sa.update("executor", patch, "更新并发", "root-change-new", cid);
    const next = (await hub.uiCards.snapshot(cid)).find(c => c.cardId !== card!.cardId)!;
    const approved = { cardId: next.cardId, actionId: next.actions[0]!.id, revision: next.revision, values: {}, commandId: "approved" };
    await hub.submitUiAction(approved);
    await hub.submitUiAction(approved);
    expect(hub.getSettingsView().blocks.executor).toMatchObject({ revision: before.revision + 2, value: { maxConcurrentWorkers: 4 } });
  });

  it("cannot validate or install by omitting ask_user, asking or sending false without a trusted confirmation host", async () => {
    const executeReview = vi.fn(async () => ({ status: "pending" })), installOfficial = vi.fn();
    const ext = createCustomizationToolsExtension({
      service: () => ({ executeReview, installOfficial, status: async () => ({ officialUpdatesAvailable: true }) }) as never,
      caller: () => ({ canModify: true, id: "root" }),
    });
    const api = { callId: "tool", conversationId: 1 } as never;
    for (const ask_user of [undefined, true, false]) {
      const request = JSON.stringify({ session_id: "sample", ask_user });
      const reply = await ext.tools![0]!.execute({ action: "validate", request } as never, api, BG);
      expect(JSON.stringify(reply)).toContain("confirmation_unavailable");
      expect(reply.isError).toBe(true);
    }
    await ext.tools![1]!.execute({} as never, api, BG);
    expect(installOfficial).not.toHaveBeenCalled();
    expect(executeReview).not.toHaveBeenCalled();
  });
});
