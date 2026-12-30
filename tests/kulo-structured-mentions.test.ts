import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TopicAssistant } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { resolveNaturalTurnWorkTransferPlan } from "../packages/hub/src/work-handoff-parse.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { readWorkspaceRequest } from "../packages/hub/src/workspace-assignment-intent.js";
import { chooseWorkspaceMembers, planWorkspaceMessage } from "../packages/hub/src/workspace-routing.js";
import { createHubFixture, lastUserText, waitForTopicSettled } from "./helpers/hub-harness.js";
import { picked } from "./selected-mentions.js";

const assistant = { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" } satisfies TopicAssistant;
const astra = { id: "a", name: "Astra", assistant };
const neon = { id: "n", name: "Neon", assistant };
const group = { members: [astra, neon], otherNames: [], revision: 3, direct: false };

describe("only a roster selection in a group is a mention", () => {
  it.each(["后面没有再@你了", "让 @Astra 写代码", "@Neon 请处理", "@未知 你好", "@all", "@所有人",
    "＠Ａｓｔｒａ", "hi@astra.example", "@scope/package", "介绍一下 @你和@我", "给 @小林 写代码"])(
    "keeps %s literal before ordinary group routing", async text => {
      const router = vi.fn(async () => '{"id":"n"}');
      const plan = await chooseWorkspaceMembers(group, text, undefined, router, undefined, { workspaceMentions: [] });
      expect(plan.body).toBe(text);
      expect(plan.request.mentions).toEqual([]);
      expect(plan.request.directives).toEqual([]);
      expect(router).toHaveBeenCalledOnce();
      expect(plan.recipients).toEqual([neon]);
    },
  );

  it("keeps selected occurrences separate from identical strings and deduplicates only the reply audience", () => {
    const text = "  📦 ㍿ @Astra @Neon @Astra，@Neon @Astra ";
    const { workspaceMentions } = picked(text, astra, neon, astra, neon, astra);
    const selected = workspaceMentions.slice(1, 4);
    const plan = planWorkspaceMessage(group, text, undefined, { workspaceMentions: selected, expectedWorkspaceRevision: 3 });
    expect(plan.recipients.map(r => r.id)).toEqual(["n", "a"]);
    expect(plan.request.mentions).toEqual(selected);
    expect(plan.request.tokens.filter(t => t.at).map(t => t.id)).toEqual(["n", "a", "n"]);
  });

  it("rejects forged, missing, stale, duplicated and overlapping selections before dispatch", () => {
    const text = "@Astra @Neon";
    const [a, b] = picked(text, astra, neon).workspaceMentions;
    const expectChanged = { code: "workspace_mention_changed" };
    for (const workspaceMentions of [[{ ...a!, id: "n" }], [{ ...a!, id: "missing" }], [{ ...a!, name: "Earlier" }],
      [{ ...a!, start: -1 }], [{ ...a!, end: 5 }], [{ ...a!, start: 0.5 }], [{ ...a!, id: "*" }],
      [a!, a!], [b!, a!], [a!, { ...b!, start: 5 }], Array(65).fill(a)]) {
      expect(() => planWorkspaceMessage(group, text, undefined, { workspaceMentions })).toThrowError(expect.objectContaining(expectChanged));
    }
    expect(() => planWorkspaceMessage(group, text, undefined, { ...picked(text, astra), expectedWorkspaceRevision: 2 }))
      .toThrowError(expect.objectContaining(expectChanged));
  });

  it("never interprets a hand-typed name as an assignment or an address even with Chinese names", () => {
    const names = [astra, { id: "c", name: "小林" }];
    for (const text of ["让 @小林 写代码", "请@小林整理材料", "让 @Astra 开发", "以后编程工作都交给＠Ａｓｔｒａ"]) {
      expect(readWorkspaceRequest(text, names)).toMatchObject({ tokens: [], mentions: [], directives: [] });
    }
    expect(readWorkspaceRequest("让小林写代码", names).directives).toMatchObject([{ id: "c", action: "assign" }]);
  });

  it("requires a real group selection or a natural-language instruction before targeting a transfer", () => {
    const state = KuloStateDoc.definition.initial();
    state.workspaceAgents = { a: { id: "a", name: "Astra", instructions: "", memory: "", topicId: "direct", revision: 1 } };
    state.topics = { team: { id: "team", title: "team", conversationId: 2, createdAt: 1, updatedAt: 1,
      collaboration: { kind: "topic", revision: 3, members: ["kulo", "a"] } } };
    const goals = { example: { id: "example", topicId: "root", owner: "kulo", status: "active", assistantDistillation: "test goal" } };
    function target(text: string, topicId = "root", selected = false) {
      const cid = topicId === "root" ? 1 : 2;
      const entry = { id: 5, kind: "kulo.user", conversationId: cid, data: { text, kuloContentVersion: 1, attachments: [],
        ...(selected && { workspaceGroup: true, workspaceAssignment: { mentions: picked(text, astra).workspaceMentions } }) } };
      return resolveNaturalTurnWorkTransferPlan(state, goals, { topicId, callerId: "kulo", isWorker: false }, cid,
        [entry as unknown as import("@earendil-works/pi-durable").EntryRecord])?.targetAgentId;
    }
    expect(target("帮我跟进 goal:example，联系人是 x@Astra.com")).toBe("kulo");
    expect(target("帮我跟进后续，联系人是 x@Astra.com")).toBeUndefined();
    expect(target("请 @Astra 接手目标 goal:example")).toBeUndefined();
    expect(target("请 Astra 接手目标 goal:example")).toBe("a");
    expect(target("@Astra 接手目标 goal:example", "team")).toBeUndefined();
    expect(target("@Astra 接手目标 goal:example", "team", true)).toBe("a");
    expect(target("@Astra 接手目标 goal:example", "root", true)).toBeUndefined();
  });

  it("sends the original private message with an attachment through admission and preserves literal @ text for the model", async () => {
    const { hub, scripted } = await createHubFixture({ fallback: "收到" });
    const a = await hub.collaboration.saveAgent({ name: "Astra", avatar: "game", instructions: "", memory: "" });
    const n = await hub.collaboration.saveAgent({ name: "Neon", avatar: "rabbit", instructions: "", memory: "" });
    const attachment = hub.uploads.saveUpload({ ownerId: hub.envManager.localEnvId, name: "example.txt",
      mimeType: "text/plain", bytes: Buffer.from("sample") });
    const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
    for (const [index, topicId] of ["root", n.topicId].entries()) {
      const content = "后面没有再@你了，@Astra 也可能只是用户名。";
      const message = { type: "chat.send" as const, topicId, requestId: randomUUID(), content,
        ...(index ? picked(content, a) : { attachments: [attachment] }) };
      await hub.deliverClientMessage(message);
      const { messages } = await waitForTopicSettled(hub, topicId);
      const row = messages.find(m => m.requestId === message.requestId)!;
      expect(row.text).toBe(content);
      expect(row.workspaceMentions).toBeUndefined();
      if (!index) expect(row.attachments?.[0]?.id).toBe(attachment.id);
      else expect(messages.at(-1)?.author?.id).toBe(n.id);
      expect(lastUserText(scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!.ctx)).toContain(content);
    }
    expect(router).not.toHaveBeenCalled();
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets).toEqual({});
  });
});
