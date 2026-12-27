import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultQuietHours } from "@kulo/protocol";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { BackstageBudgetDoc } from "../packages/hub/src/backstage-review.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { followupScope, readFollowupWords } from "../packages/hub/src/personal-followup-evidence.js";
import { FOLLOWUP_DAY, FOLLOWUP_GAP, FOLLOWUP_SOURCE, parsePersonalCandidate } from "../packages/hub/src/personal-followup-state.js";
import { ProactiveDeliveryDoc, consumePrivateAttachNextInTx } from "../packages/hub/src/proactive-delivery.js";
import { setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc } from "../packages/hub/src/subconscious-tending.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { prepareMainBrainNaturalTurnInTx } from "../packages/hub/src/work-handoff.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

afterEach(() => vi.restoreAllMocks());

const source = "我明天可能给朋友试试手冲咖啡";
const draft = "上次说的手冲咖啡，后来有机会给朋友试试吗？";
const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const proposal = (sourceId: number) => ({ candidate: { sourceId, reason: "continuation", afterMinutes: 30, validMinutes: 180 } });
const minute = 60_000;

async function fixture() {
  const inputs: string[] = [], reviews: string[] = [];
  let id = 0;
  const options = {
    verdict: { outcome: "publish_requested", disposition: "deliver", draftText: draft, whyEvidence: "用户提过试喝咖啡", whyDelivery: "现在合适" },
    onReview: undefined as undefined | (() => Promise<void>),
    json: undefined as string | undefined,
  };
  const { hub } = await createHubFixture({
    prefix: "kulo-personal-followup-", provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
    respond: async req => {
      const data = JSON.stringify(req);
      if (data.includes("OPTIONAL future conversation")) {
        inputs.push(data);
        return textTurn(options.json ?? JSON.stringify(proposal(id)));
      }
      if (data.includes("无会话零工具幕后审议引擎") || data.includes("isolated zero-tool backstage review engine")) {
        reviews.push(data);
        await options.onReview?.();
        return textTurn(JSON.stringify(options.verdict));
      }
      return textTurn("OK");
    },
  });
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
  const cid = Number(hub.rootConversation.id), { harness } = hub;
  let time = new Date().setHours(10, 0, 0, 0);
  vi.spyOn(Date, "now").mockImplementation(() => time);
  await harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).quietHours = { ...defaultQuietHours(), enabled: false };
    await setSubconsciousRuntimeModeInTx(tx, "active");
  }, BG);
  const state = async () => (await harness.snapshot(SubconsciousTendingDoc, BG))!;
  const delivery = async () => (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
  const pass = hub._rt.superagent.runPersonalFollowupPass;
  const advance = (ms: number) => { time += ms; };
  const append = async (text = source, flags: JsonObject = {}) => {
    id = await harness.commit(async tx => {
      const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: time, ...flags },
        model: [{ role: "user", content: "SHOULD_NEVER_USE_MODEL_INPUT", timestamp: time }],
      });
      await tx.appendEntry(assistant, cid as ConversationId, { data: {}, model: [textTurn("SHOULD_NEVER_USE_ASSISTANT")] });
      return Number(entry.id);
    }, BG);
    return id;
  };
  const schedule = async (text = source) => {
    const entryId = await append(text);
    expect(await pass()).toBe("idle");
    expect((await state()).personal?.pending?.ids).toContain(entryId);
    advance(FOLLOWUP_GAP + 1);
    expect(await pass()).toBe("scheduled");
    return entryId;
  };
  const pubs = () => harness.commit(async tx => {
    const page = await tx.scanEntries({ conversationId: cid as ConversationId, order: "ascending" }, 50);
    return page.items.filter(ContentPublicationEntry.is).map(e => e.data);
  }, BG);
  return { hub, harness, cid, state, delivery, options, advance, time: () => time, pass, append, schedule, pubs, inputs, reviews };
}

describe("P2 personal follow-up", () => {
  it("collects only new direct chat once without a connector, goal or ticket and publishes a single attributed follow-up", async () => {
    const f = await fixture();
    expect(await f.pass()).toBe("idle");
    expect(f.inputs).toHaveLength(0);
    const id = await f.schedule();
    const candidate = (await f.state()).personal?.candidates[0];
    expect(candidate).toMatchObject({ sourceId: id, attempts: 0 });
    expect(JSON.stringify(candidate)).not.toContain(source);
    expect(f.inputs).toHaveLength(1);
    expect(f.inputs[0]).toContain(source);
    expect(f.inputs[0]).not.toContain("SHOULD_NEVER");
    expect(await f.pass()).toBe("idle");
    f.advance(31 * minute);
    expect(await f.pass()).toBe("published");
    expect(f.reviews).toHaveLength(1);
    expect(f.reviews[0]).toContain(source);
    expect(await f.pubs()).toEqual([expect.objectContaining({
      fallbackText: draft, speech: { kind: "followup", index: 0, groupId: candidate!.key },
    })]);
    const records = Object.values((await f.delivery()).records);
    expect(records).toEqual([expect.objectContaining({
      wakeId: candidate!.key, track: "unrequested", sourceApp: FOLLOWUP_SOURCE, deliveryStatus: "published", publicationRef: expect.any(String),
    })]);
    expect((await f.state()).whyRecords[candidate!.key]?.publicationRef).toBe(records[0]?.publicationRef);
    expect((await f.state()).lastPersonalContactAt).toBe(f.time());
    f.advance(3 * FOLLOWUP_DAY);
    expect(await f.pass()).toBe("idle");
    expect(f.inputs).toHaveLength(1);
    expect(f.reviews).toHaveLength(1);
    expect(await f.pubs()).toHaveLength(1);
  });
});

describe("P2 follow-up boundaries", () => {
  it.each(["这件事改期了", "咖啡已经给朋友试过了", "这件事不用再问了"])("abandons an outdated lead after a new message (%s)", async latest => {
    const f = await fixture();
    await f.schedule();
    await f.append(latest);
    expect(await f.pass()).toBe("idle");
    f.advance(31 * minute);
    await f.pass();
    await f.pass();
    expect(f.inputs).toHaveLength(1);
    expect(f.reviews).toHaveLength(0);
    expect((await f.state()).personal?.candidates).toEqual([]);
    expect(await f.pubs()).toHaveLength(0);
  });

  it("never rebuilds disabled-period messages, shadow input or backup contacts; malformed evidence cannot schedule a lead", async () => {
    const f = await fixture();
    await f.harness.commit(tx => setSubconsciousRuntimeModeInTx(tx, "shadow"), BG);
    const skipped = await f.append();
    await f.pass();
    // Isolated evaluation in shadow. Feed the parser a fixture answer only, with no model or delivery authorization.
    const shadow = await f.harness.commit(async tx => {
      const scope = await followupScope(tx, {
        memoryActive: () => true, getRootConversationId: () => f.cid, getIdentityDir: () => "", redactAsst: t => t,
      }, true);
      const words = await readFollowupWords(tx, scope!, skipped, f.time());
      return parsePersonalCandidate(JSON.stringify(proposal(skipped)), words!, f.cid, f.time());
    }, BG);
    expect(shadow).toMatchObject({ sourceId: skipped });
    expect((await f.state()).dailyQuota).toEqual({});
    f.advance(FOLLOWUP_DAY);
    await f.harness.commit(tx => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    await f.pass();
    expect((await f.state()).personal).toBeUndefined();
    expect(f.inputs).toHaveLength(0);
    expect(parsePersonalCandidate(JSON.stringify(proposal(skipped)), [], f.cid, f.time())).toBeUndefined();
    expect(parsePersonalCandidate(JSON.stringify({ candidate: { ...proposal(skipped).candidate, text: "a draft" } }),
      [{ id: skipped, text: source, createdAt: f.time() }], f.cid, f.time())).toBeUndefined();
    await f.schedule();
    await f.hub._rt.superagent.startPersonalFollowups(true);
    f.advance(35 * minute);
    await f.pass();
    expect((await f.state()).personal).toBeUndefined();
    expect(f.reviews).toHaveLength(0);
  });

  it("drops sensitive turns, quotes, forwards and system messages without calling the provider", async () => {
    const f = await fixture();
    for (const flags of [{ privateHealth: true }, { privateContext: true }, { replyTo: { id: 1 } }, { forwarded: true }, { requestId: "kulo:agenda" }]) {
      await f.append(source, flags);
      await f.pass();
      f.advance(FOLLOWUP_GAP + 1);
      await f.pass();
    }
    expect(f.inputs).toHaveLength(0);
    expect(f.reviews).toHaveLength(0);
    expect((await f.state()).personal?.candidates).toEqual([]);
  });

  it("keeps strict quiet hours binding, with no morning replay after expiry", async () => {
    const f = await fixture();
    f.advance(12 * 60 * minute + 45 * minute);
    await f.harness.commit(async tx => { (await tx.doc(AssistantDoc)).quietHours = { ...defaultQuietHours(), mode: "strict" }; }, BG);
    await f.schedule();
    f.advance(31 * minute);
    await f.pass();
    expect(f.reviews).toHaveLength(0);
    expect((await f.state()).personal?.candidates).toEqual([]);
    f.advance(10 * 60 * minute);
    await f.pass();
    expect(f.reviews).toHaveLength(0);
    expect(await f.pubs()).toHaveLength(0);
  });

  it.each(["deliver", "record"])("lets the reviewer choose %s in the default smart quiet window", async disposition => {
    const f = await fixture();
    f.advance(12 * 60 * minute + 45 * minute);
    await f.harness.commit(async tx => { delete (await tx.doc(AssistantDoc)).quietHours; }, BG);
    await f.schedule();
    if (disposition === "record") Object.assign(f.options.verdict, { disposition, outcome: "silent_decided" });
    f.advance(31 * minute);
    expect(await f.pass()).toBe(disposition === "deliver" ? "published" : "record");
    expect(f.reviews[0]?.replaceAll("\\", "")).toContain('"smartQuiet":true');
    expect(await f.pubs()).toHaveLength(disposition === "deliver" ? 1 : 0);
  });

  it("rechecks strict hours if the setting changes while Kulo is deciding", async () => {
    const f = await fixture();
    f.advance(12 * 60 * minute + 45 * minute);
    await f.harness.commit(async tx => { delete (await tx.doc(AssistantDoc)).quietHours; }, BG);
    await f.schedule();
    f.options.onReview = () => f.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).quietHours = { ...defaultQuietHours(), mode: "strict" };
    }, BG);
    f.advance(31 * minute);
    await f.pass();
    expect(f.reviews).toHaveLength(1);
    expect(await f.pubs()).toHaveLength(0);
  });

  it("blocks publication if the user updates their plans during the last model call", async () => {
    const f = await fixture();
    await f.schedule();
    f.options.onReview = async () => { await f.append("改期了，别再问了"); };
    f.advance(31 * minute);
    await f.pass();
    expect(f.reviews).toHaveLength(1);
    expect(await f.pubs()).toHaveLength(0);
    expect((await f.state()).lastPersonalContactAt).toBeUndefined();
  });

  it("uses the current SOUL and rejects a draft when it changes during review", async () => {
    const f = await fixture();
    const save = async (content: string) => f.hub.identityFiles.save({
      file: "SOUL.md", expected: (await f.hub.identityFiles.read("SOUL.md")).version,
      content, summary: "调整表达偏好", dualSignConfirmed: true,
    });
    await save("先关心咖啡的口感");
    await f.schedule();
    f.options.onReview = async () => { await save("不要再问咖啡的口感"); };
    f.advance(31 * minute);
    await f.pass();
    expect(f.reviews[0]).toContain("先关心咖啡的口感");
    expect(await f.pubs()).toHaveLength(0);
  });

  it("automatically re-arms due work after startup with no new foreground activity", async () => {
    const f = await fixture();
    await f.schedule();
    f.advance(31 * minute);
    await f.hub._rt.superagent.startPersonalFollowups(false);
    await vi.waitFor(async () => expect(await f.pubs()).toHaveLength(1), { timeout: 3000 });
    expect(f.reviews).toHaveLength(1);
    await f.hub._rt.superagent.startPersonalFollowups(false);
    expect(await f.pass()).toBe("idle");
  });

  it("allows multiple distinct contacts in a day with feedback and preference context, and deduplicates parallel claims", async () => {
    const f = await fixture();
    await f.schedule();
    f.advance(31 * minute);
    const results = await Promise.all([f.pass(), f.pass()]);
    expect(results.sort()).toEqual(["idle", "published"]);
    f.advance(minute);
    await f.hub.identityFiles.saveProactivePreferences({
      expected: (await f.hub.identityFiles.read("proactive-preferences.md")).version,
      content: "- 可以主动和我聊聊海边散步", summary: "调整联系偏好",
    });
    const feedback = "以后多主动找我聊聊。明天下午我准备去看海。";
    await f.schedule(feedback);
    f.options.verdict.draftText = "明天去海边，想好去哪一段散步了吗？";
    f.advance(31 * minute);
    expect(await f.pass()).toBe("published");
    expect(f.reviews).toHaveLength(2);
    for (const req of [f.inputs[1], f.reviews[1]]) {
      expect(req?.replaceAll("\\", "")).toContain('"userSpokeAfter":true');
      expect(req?.replaceAll("\\", "")).toMatch(/"explicitFeedback":\[\{[^}]+以后多主动找我聊聊/);
    }
    expect(f.reviews[1]).toContain("可以主动和我聊聊海边散步");
    expect((await f.pubs()).map(p => p.fallbackText)).toEqual([draft, f.options.verdict.draftText]);
    expect(JSON.stringify((await f.state()).personal)).not.toContain(feedback);
  });

  it("keeps an unrelated lead for a fresh decision, with silence as context and no automatic chase", async () => {
    const f = await fixture();
    await f.schedule();
    f.advance(5 * minute);
    await f.schedule("明天下午我准备去看海。");
    f.advance(26 * minute);
    expect(await f.pass()).toBe("published");
    expect((await f.state()).personal?.candidates).toHaveLength(1);
    Object.assign(f.options.verdict, { disposition: "record", outcome: "silent_decided" });
    f.advance(5 * minute);
    expect(await f.pass()).toBe("record");
    expect(f.reviews[1]?.replaceAll("\\", "")).toContain('"userSpokeAfter":false');
    expect(await f.pass()).toBe("idle");
    expect(f.inputs).toHaveLength(2);
    expect(await f.pubs()).toHaveLength(1);
  });

  it("passes earlier explicit feedback as context only, and excludes private or synthetic feedback", async () => {
    const f = await fixture();
    const feedback = "别再问我咖啡的事，你可以少主动一点。";
    await f.append("多主动一点 PRIVATE_NOTE", { privateContext: true });
    await f.append("多主动一点 INTERNAL_NOTE", { requestId: "kulo:agenda" });
    await f.append(feedback);
    await f.pass();
    f.advance(FOLLOWUP_GAP + 1);
    expect(await f.pass()).toBe("idle");
    expect((await f.state()).personal?.pending).toBeUndefined();
    expect(f.inputs).toHaveLength(0);
    await f.schedule("我明天下午准备去海边散步。");
    Object.assign(f.options.verdict, { disposition: "record", outcome: "silent_decided" });
    f.advance(31 * minute);
    expect(await f.pass()).toBe("record");
    for (const req of [f.inputs[0], f.reviews[0]]) {
      expect(req).toContain(feedback);
      expect(req).not.toMatch(/PRIVATE_NOTE|INTERNAL_NOTE/);
    }
    expect(JSON.stringify(await f.state())).not.toContain(feedback);
    expect(await f.pubs()).toHaveLength(0);
  });

  it("enforces an explicit muted topic even if the smart reviewer wanted to deliver", async () => {
    const f = await fixture();
    f.advance(12 * 60 * minute + 45 * minute);
    await f.harness.commit(async tx => { delete (await tx.doc(AssistantDoc)).quietHours; }, BG);
    await f.schedule();
    await f.hub.identityFiles.saveProactivePreferences({
      expected: (await f.hub.identityFiles.read("proactive-preferences.md")).version,
      content: "- 关于「手冲咖啡」以后别再主动提醒我", summary: "关闭咖啡话题",
    });
    f.advance(31 * minute);
    await f.pass();
    expect(f.reviews).toHaveLength(0);
    expect(await f.pubs()).toHaveLength(0);
  });

  it("bounds retries and advances the input watermark only after a terminal decision", async () => {
    const f = await fixture();
    f.options.json = "invalid JSON";
    const id = await f.append();
    await f.pass();
    f.advance(FOLLOWUP_GAP + 1);
    expect(await f.pass()).toBe("retry");
    expect((await f.state()).personal?.watermark).toBeLessThan(id);
    f.advance(FOLLOWUP_GAP + 1);
    expect(await f.pass()).toBe("record");
    expect((await f.state()).personal?.watermark).toBe(id);
    await f.pass();
    expect(f.inputs).toHaveLength(2);
  });

  it.each(["forget", "disable", "shadow", "off"])("cleans a pending lead on %s", async change => {
    const f = await fixture();
    await f.schedule();
    if (change === "forget") await f.hub.personality.addForgottenTerm("手冲咖啡");
    if (change === "disable") {
      const mem = f.hub.memoryRuntime.builtinMemory;
      await mem.setEnabled(false, (await mem.getStateView()).revision);
    }
    if (change === "shadow") await f.harness.commit(tx => setSubconsciousRuntimeModeInTx(tx, "shadow"), BG);
    if (change === "off") await f.hub.ambientModel.configure({ mode: "off" });
    f.advance(31 * minute);
    await f.pass();
    expect((await f.state()).personal).toBeUndefined();
    expect(f.reviews).toHaveLength(0);
    expect(await f.pubs()).toHaveLength(0);
  });

  it.each(["wake_owner", "record", "guilt", "invalid"])("doesn't turn a %s verdict into a public message or new task", async kind => {
    const f = await fixture();
    await f.schedule();
    if (kind === "guilt") f.options.verdict.draftText = "你怎么还不回我，我一直在等你";
    else if (kind === "invalid") f.options.verdict.disposition = "notify";
    else Object.assign(f.options.verdict, { disposition: kind, outcome: kind === "record" ? "silent_decided" : "prepared" });
    f.advance(31 * minute);
    await f.pass();
    expect(await f.pubs()).toHaveLength(0);
    expect((await f.state()).lastPersonalContactAt).toBeUndefined();
    expect(JSON.stringify(await f.harness.snapshot(BackstageBudgetDoc, BG))).not.toContain(f.options.verdict.draftText);
  });

  it("retains a reference only, hydrates it once for a relevant private turn and never publishes an attachment", async () => {
    const f = await fixture();
    await f.schedule();
    Object.assign(f.options.verdict, { disposition: "attach_next", outcome: "prepared" });
    f.advance(31 * minute);
    expect(await f.pass()).toBe("attached");
    const items = (await f.delivery()).attachNext[f.cid];
    expect(items).toEqual([expect.objectContaining({ summary: "", sourceApp: FOLLOWUP_SOURCE })]);
    expect(JSON.stringify(await f.state())).not.toContain(source);
    expect(JSON.stringify(await f.state())).not.toContain(draft);
    const hint = (id: number) => f.harness.commit(tx => prepareMainBrainNaturalTurnInTx(tx, {
      cid: f.cid, inputEntryIds: [id], projectScope: null, scoped: false, authorId: "kulo", harness: f.harness, redact: t => t,
    }), BG);
    expect((await hint(await f.append("我在看地图")))?.pendingAttach.ids).toHaveLength(0);
    const id = await f.append("想聊聊手冲咖啡");
    const pending = (await hint(id))!.pendingAttach;
    expect(pending.block).toContain(source);
    expect(await f.harness.commit(tx => consumePrivateAttachNextInTx(tx, f.cid, pending.tokens, f.harness), BG)).toBe(1);
    expect((await hint(id))?.pendingAttach.ids).toEqual([]);
    expect(await f.pubs()).toHaveLength(0);
  });
});
