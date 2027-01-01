import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { configure, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { WorkspaceCollaboration } from "../packages/hub/src/workspace-collaboration.js";
import { prepareWorkspaceAssignment, recordWorkspaceAssignment } from "../packages/hub/src/workspace-assignment.js";
import { readWorkspaceRequest } from "../packages/hub/src/workspace-assignment-intent.js";
import { workspacePrompt, workspaceToolAllowed, workspaceTools } from "../packages/hub/src/workspace-context.js";
import { workspaceSpeakerEnabled } from "../packages/hub/src/workspace-system-agents.js";
import { workspaceCandidates, workspaceSelection } from "../packages/hub/src/workspace-executor.js";
import { chooseWorkspaceMembers, workspaceNames, workspaceRoute } from "../packages/hub/src/workspace-routing.js";
import { picked } from "./selected-mentions.js";

const model = { defaultProvider: "openai", defaultModel: "test", thinkingLevel: "off" as const };
const planTools = ["kulo_main_checkin", "kulo_schedule", "kulo_assistant_watch", "kulo_assistant_digests", "kulo_assistant_event_read", "kulo_assistant_read"];
const named = ["kulo_service", "kulo_evolve", "kulo_dispatch", ...planTools, "web_search", "untrusted"];
const tools = named.map(name => ({ name }));

function fixture() {
  const st: KuloDurableState = KuloStateDoc.definition.initial();
  st.workspaceAgents = {};
  for (const [cid, id, name] of [[1, "kulo", "Kulo"], [2, "orchestrator", "小管家"], [3, "evolver", "复盘员"], [4, "custom", "Orchestrator"]] as const) {
    const topicId = id === "kulo" ? "root" : "direct-" + id;
    st.workspaceAgents[id] = {
      id, name, topicId, memory: id + "-private", instructions: id + "-custom", revision: 1,
      assistant: model, enabled: true, systemRole: id === "custom" ? "orchestrator" : id,
    };
    st.topics![topicId] = { id: topicId, title: name, conversationId: cid, createdAt: 1, updatedAt: 1,
      collaboration: { kind: "direct", members: [id], revision: 1 } };
    st.conversationToTopic![String(cid)] = topicId;
  }
  const group = st.topics!.group = { id: "group", title: "项目讨论", conversationId: 5, createdAt: 1, updatedAt: 1,
    collaboration: { kind: "topic" as const, members: ["custom", "orchestrator", "evolver"], adminId: "evolver", revision: 2 } };
  st.conversationToTopic!["5"] = "group";
  const topic = (cid: number) => st.topics![st.conversationToTopic![String(cid)]!]!;
  const route = (cid: number) => workspaceRoute(st, topic(cid), "Kulo", model)!;
  const surface = (cid: number) => workspaceTools(topic(cid), tools).map(t => t.name);
  return { st, group, route, topic, surface };
}

describe("specialist authority derives from the stored direct identity", () => {
  it("rolls back both conversations on a failed bootstrap and both sides of a failed grant", async ({ onTestFinished }) => {
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    onTestFinished(() => harness.close(BG));
    await harness.root(BG);
    let fail = true;
    const ws = new WorkspaceCollaboration({
      harness, uploads: {} as never, redact: text => text, busy: async () => false, publish: async () => {},
      configure: async (tx, cid, t) => {
        await configure(tx, cid, { tools: [] });
        if (fail && t.collaboration?.members[0] === "evolver") throw new Error("fixture bootstrap failure");
      },
      closeSideQuestions: async () => [], abortSideQuestions: async () => {}, recheckVoiceTargets: async () => {},
    });
    await expect(ws.ensureSystemAgents()).rejects.toThrow("fixture bootstrap failure");
    expect((await harness.snapshot(KuloStateDoc, BG))?.workspaceAgents).toBeUndefined();
    fail = false;
    await Promise.all([ws.ensureSystemAgents(), ws.ensureSystemAgents()]);
    expect((await ws.listAgents()).map(a => a.id)).toEqual(["kulo", "orchestrator", "evolver"]);
    const before = await harness.snapshot(KuloStateDoc, BG);
    expect(Object.keys(before!.topics!)).toHaveLength(3);
    expect(before!.workspaceAgents!.evolver).toMatchObject({ enabled: false, avatar: "programmer" });
    const draft = { ...before!.workspaceAgents!.evolver!, enabled: true };
    const notify = ws.onSystemAgentChange = vi.fn(async () => {});
    ws.onSystemAgentUpdate = async () => { throw new Error("fixture grant failure"); };
    await expect(ws.saveAgent(draft)).rejects.toThrow("fixture grant failure");
    expect(notify).not.toHaveBeenCalled();
    expect(await harness.snapshot(KuloStateDoc, BG)).toEqual(before);
    ws.onSystemAgentUpdate = undefined;
    const saved = await ws.saveAgent(draft);
    expect(saved).toMatchObject({ enabled: true, bindingRevision: 2 });
    expect(notify).toHaveBeenCalledTimes(1);
    await expect(ws.saveAgent(draft)).rejects.toMatchObject({ code: "collaboration_changed" });
    await ws.ensureSystemAgents();
    expect((await ws.listAgents())[2]).toEqual(saved);
  });

  it("keeps direct tools and fixed instructions out of custom and shared contexts", () => {
    const { st, group, surface, topic } = fixture();
    expect(surface(1)).toEqual(named);
    expect(surface(2)).toEqual(["kulo_service", ...planTools, "web_search"]);
    expect(surface(3)).toEqual(["kulo_service", "kulo_evolve", "web_search"]);
    expect(surface(4)).toEqual(["kulo_service", "kulo_dispatch", "web_search"]);
    expect(surface(5)).toEqual(["kulo_dispatch", "web_search"]);
    const specialist = workspacePrompt(st, 2);
    expect(JSON.stringify(specialist.docs)).toContain("Kulo's built-in plan management service");
    expect(JSON.stringify(specialist.docs)).not.toMatch(/orchestrator-custom|orchestrator-private/);
    expect(JSON.stringify(workspacePrompt(st, 4).docs)).toContain("custom-custom");
    expect(workspaceToolAllowed("kulo_service", false, workspacePrompt(st, 4).toolTopic)).toBe(true);
    expect(workspaceToolAllowed("kulo_dispatch", true, group, "evolver")).toBe(false);
    expect(workspaceToolAllowed("kulo_evolve", true, group, "evolver")).toBe(false);
    expect(workspaceToolAllowed("kulo_schedule", true, group, "orchestrator")).toBe(false);
    expect(workspaceCandidates(st, 1, { model }).map(a => a.id)).toEqual(["custom"]);
    expect(workspaceSelection(st, { model }, "orchestrator")).toBeUndefined();
    expect(workspaceSelection(st, { model }, "evolver")).toBeUndefined();
    expect(workspaceSpeakerEnabled(st, { ...topic(2), id: "another" })).toBe(false);
  });

  it("denies disabled direct, voice, mention, quoted reply and stale permission while leaving the group available", async () => {
    const { st, group, route, topic } = fixture();
    const e = st.workspaceAgents!.evolver!;
    e.enabled = false;
    expect(() => route(3)).toThrow(/Evolver 已关闭/);
    expect(() => workspacePrompt(st, 3, "Kulo", "voice")).toThrow(/Evolver 已关闭/);
    expect(workspaceSpeakerEnabled(st, topic(3))).toBe(false);
    expect(workspaceNames(st, "Kulo").some(a => a.id === e.id)).toBe(false);
    const active = route(5);
    expect(active).not.toHaveProperty("adminId");
    const router = vi.fn(async () => '{"id":"custom"}').mockResolvedValueOnce('{"ids":null}');
    const choose = (text: string, reply?: typeof e, selected?: typeof e) =>
      chooseWorkspaceMembers(active, text, reply, router, undefined, selected ? picked(text, selected) : {});
    await expect(choose("@复盘员 帮我看看")).rejects.toMatchObject({ code: "workspace_mention_required" });
    expect(router).toHaveBeenCalledOnce();
    router.mockClear();
    await expect(choose("@复盘员 帮我看看", undefined, e)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await expect(choose("你说呢", e)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    expect(router).not.toHaveBeenCalled();
    expect((await choose("@小管家 你好")).recipients.map(m => m.id)).toEqual(["custom"]);
    await expect(choose("@小管家 你好", undefined, st.workspaceAgents!.orchestrator)).rejects.toMatchObject({ code: "workspace_agent_unavailable" });
    await expect(choose("你说呢", st.workspaceAgents!.orchestrator)).rejects.toMatchObject({ code: "workspace_agent_unavailable" });
    expect((await choose("@全员 各自回答")).recipients.map(m => m.id)).toEqual(["custom"]);
    expect((await choose("评价一下")).recipients.map(m => m.id)).toEqual(["custom"]);
    expect(router).toHaveBeenCalledTimes(3);
    router.mockClear().mockResolvedValueOnce('{"id":"evolver"}');
    expect((await choose("@Orchestrator 回复", undefined, st.workspaceAgents!.custom)).recipients[0]?.id).toBe("custom");
    expect(group.collaboration.members).toEqual(["custom", "orchestrator", "evolver"]);
    const mixed = workspaceRoute(st, { ...group, collaboration: { ...group.collaboration, members: [...group.collaboration.members, "kulo"] } }, "Kulo", model)!;
    await expect(chooseWorkspaceMembers(mixed, "评价一下", undefined, router)).rejects.toMatchObject({ code: "assistant_model_invalid_response" });
    expect(router).toHaveBeenCalledOnce();
    expect(JSON.stringify(router.mock.calls)).not.toMatch(/复盘员|小管家/);
    st.workspaceReplies = { "5": { author: e, revision: 2, cursor: 0, sourceSubmissionId: 7, remaining: [] } };
    expect(workspaceSpeakerEnabled(st, group)).toBe(false);
    st.workspaceReplies["5"]!.author = st.workspaceAgents!.custom!;
    expect(workspaceSpeakerEnabled(st, group)).toBe(true);
  });

  it("keeps a service request out of worker rules and rechecks deferred recipients at submission", () => {
    const { st } = fixture();
    const names = workspaceNames(st, "Kulo");
    const request = readWorkspaceRequest("以后写代码都交给小管家。", names);
    const draft = prepareWorkspaceAssignment(st, 1, request, ["kulo"], [], true);
    expect(draft.snapshot.blocked).toContain("kulo_service");
    expect(draft.changes).toEqual([]);
    expect(draft.intent).toBeUndefined();
    const text = "@Orchestrator @复盘员 请回答";
    const refs = picked(text, st.workspaceAgents!.custom!, st.workspaceAgents!.evolver!);
    const batch = prepareWorkspaceAssignment(st, 5, readWorkspaceRequest(text, names, refs.workspaceMentions), ["custom", "evolver"], [], true);
    st.workspaceAgents!.evolver!.enabled = false;
    expect(() => recordWorkspaceAssignment(st, 5, 4, batch)).toThrow(/Evolver 已关闭/);
    st.workspaceAgents!.evolver!.enabled = true;
    st.workspaceAgents!.evolver!.bindingRevision = 3;
    expect(() => recordWorkspaceAssignment(st, 5, 4, batch)).toThrow(/成员或点名内容已经改变/);
  });
});
