import { LiveDoc } from "@earendil-works/pi-durable";
import { setTimeout as wait } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGate } from "./helpers/temp-env.js";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { holdsSpeechPrefix, parseSpeech } from "../packages/hub/src/speech-format.js";
import { createHubFixture, extractSystemText, respond, sendAndWait, transportFixture, waitForTopicSettled, type HubFixture } from "./helpers/hub-harness.js";

const FIRST = "今天走湖边吧。";
const NEXT = "晚霞正好，白鹭也还在。";
const LAST = "走到桥那边要不要喝杯茶？";
const SEP = "\n<message_break/>\n";
const OPEN = "<messages/>\n";
const message = (...texts: string[]) => OPEN + texts.join(SEP);
const raw = message(FIRST, NEXT, LAST);
const source = { deviceId: "mac", kind: "computer" as const, name: "Mac" };
const replies = (v: Awaited<ReturnType<HubFixture["hub"]["getTopicView"]>>) =>
  v.messages.filter(m => m.role === "assistant");

describe("chat speech", () => {
  it("reserves only the first line, keeps arbitrary prefixes private and never drops oversized text", () => {
    for (let i = 0; i <= raw.length; i++) expect(holdsSpeechPrefix(raw.slice(0, i))).toBe(true);
    for (const plain of ["你好", "原文\n" + raw, "```\n" + raw + "\n```", "<messages/>literal"]) {
      expect(holdsSpeechPrefix(plain)).toBe(false);
      expect(parseSpeech(plain, true)).toEqual({ first: plain, tail: [] });
    }
    expect(parseSpeech(message("", FIRST, NEXT, "", LAST, "See you"), true))
      .toEqual({ first: FIRST, tail: [NEXT, LAST + "\nSee you"] });
    for (const guarded of ["`code`", "- 列表", "https://example.org", "a|b", "approval", "付款前检查", "x".repeat(301)]) {
      expect(parseSpeech(message(FIRST, guarded), true)).toEqual({ first: FIRST + "\n\n" + guarded, tail: [] });
    }
  });

  it("publishes independently committed replies through the tracked input path and replays each once", async () => {
    const { hub, scripted } = await createHubFixture({ orchestrator: [raw, "我说的是那片晚霞。"] });
    await hub.deliverClientMessage({ type: "chat.send", requestId: "chat-1", content: "去哪儿散散心？" }, source.deviceId, BG, source);
    const first = replies(await waitForTopicSettled(hub, "root", v => replies(v).length >= 1));
    expect(first.map(m => m.text)).toEqual([FIRST]);
    expect(first[0]?.speech).toMatchObject({ index: 0, kind: "reply" });
    expect(JSON.stringify(await hub.rootConversation.context(BG))).not.toContain(NEXT);
    const done = replies(await waitForTopicSettled(hub, "root", v => replies(v).length === 3, 4000));
    expect(done.map(m => m.text)).toEqual([FIRST, NEXT, LAST]);
    expect(new Set(done.map(m => m.id)).size).toBe(3);
    expect(new Set(done.map(m => m.responseId)).size).toBe(1);
    expect((await hub.searchConversations({ query: "白鹭" })).items.map(i => i.messageId)).toEqual([done[1]!.id]);
    const published = (await hub.rootConversation.context(BG)).entries.map(e => extractEntryTextAndRole(e, s => s));
    expect(published.flatMap(m => m?.role === "assistant" ? [m.text] : [])).toEqual([FIRST, NEXT, LAST]);
    for (const [index, m] of done.entries()) {
      expect(m.speech).toEqual({ groupId: first[0]!.speech!.groupId, kind: "reply", index });
      if (index) expect(m.createdAt).toBeGreaterThan(done[index - 1]!.createdAt!);
    }
    await sendAndWait(hub, "第二条是什么意思？");
    await waitForTopicSettled(hub, "root", v => replies(v).length === 4, 4000);
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(calls).toHaveLength(2);
    expect(extractSystemText(calls[0]!.ctx)).toContain("<messages/>");
    const request = JSON.stringify(calls[1]!.ctx.messages);
    for (const text of [FIRST, NEXT, LAST]) expect(request.split(text)).toHaveLength(2);
  });

  it("keeps a formal deliverable, single-message request and a verbatim request in single messages", async () => {
    const { hub } = await createHubFixture({ orchestrator: [raw, raw, raw] });
    for (const prompt of ["请整理本周会议的报告", "只用一条回复我", "请原样显示 <messages/> 和 <message_break/>"]) {
      await sendAndWait(hub, prompt);
    }
    const done = replies(await waitForTopicSettled(hub));
    const whole = [FIRST, NEXT, LAST].join("\n\n");
    expect(done.map(m => m.text)).toEqual([whole, whole, raw]);
    expect(done.every(m => !m.speech)).toBe(true);
  });

  it("never serializes the mutable upstream partial, and a second device's interruption survives restart", async () => {
    const sse = (await respond(1).text()).replaceAll("Done 1", JSON.stringify(raw).slice(1, -1));
    const end = sse.indexOf("event: response.completed");
    expect(end).toBeGreaterThan(0);
    const sent = createGate(), finish = createGate();
    const { hub, captures, reopen } = await transportFixture(i => {
      if (i !== 1) return respond(i);
      const bytes = new TextEncoder();
      return new Response(new ReadableStream({
        async start(out) {
          out.enqueue(bytes.encode(sse.slice(0, end)));
          sent.resolve();
          await finish.promise;
          out.enqueue(bytes.encode(sse.slice(end)));
          out.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    });
    const first = sendAndWait(hub, "出去玩吗？");
    await sent.promise;
    try {
      await wait(180); // Cross Durable's 100ms live checkpoint while the final event is held.
      const live = await hub.harness.snapshot(LiveDoc, hub.rootConversation.id, BG);
      expect(JSON.stringify(live)).not.toMatch(/messages\/>|白鹭/);
      expect((await hub.getTopicView()).live.streamingText).toBeFalsy();
    } finally { finish.resolve(); }
    await first;
    expect(replies(await waitForTopicSettled(hub)).map(m => m.text)).toEqual([FIRST]);
    await sendAndWait(hub, "我还是想待在家。", { requestId: "phone-2", source: { deviceId: "phone", kind: "ios", name: "Phone" } });
    await waitForTopicSettled(hub, "root", view => replies(view).length >= 2, 3000);
    await wait(500);
    expect(replies(await hub.getTopicView()).map(m => m.text)).toEqual([FIRST, "Done 2"]);
    const second = await reopen();
    await sendAndWait(second, "刚刚说到哪了？");
    expect(captures).toHaveLength(3);
    for (const req of captures.slice(1)) {
      const body = req.requestJson!;
      expect(body).toContain(FIRST);
      expect(body).not.toMatch(/白鹭|桥那边|resp_1|msg_1|previous_response_id/);
    }
    expect(JSON.stringify(await second.rootConversation.context(BG))).not.toContain(NEXT);
    expect((await second.searchConversations({ query: "白鹭" })).items).toHaveLength(0);
  });

  it.each(["stop", "soul", "close"])("drops the uncommitted tail on %s", async reason => {
    const { hub, identityDir, stateDir, localEnvRoot, close } = await createHubFixture({ orchestrator: [raw, raw] });
    await sendAndWait(hub, "聊聊？");
    expect(replies(await waitForTopicSettled(hub)).map(m => m.text)).toEqual([FIRST]);
    let current = hub;
    if (reason === "stop") await hub.abortForegroundTurn("root", BG);
    if (reason === "soul") writeFileSync(join(identityDir, "SOUL.md"), "只用一条回复我。");
    if (reason === "close") {
      await close();
      current = (await createHubFixture({ config: { identityDir, stateDir, localEnvRoot } })).hub;
    }
    await wait(570);
    expect(replies(await current.getTopicView()).map(m => m.text)).toEqual([FIRST]);
    if (reason === "soul") {
      await sendAndWait(hub, "再聊聊？");
      expect(replies(await waitForTopicSettled(hub)).at(-1)?.text).toEqual([FIRST, NEXT, LAST].join("\n\n"));
    }
  });

  it("rotates the external native session atomically and injects only the published words", async () => {
    const { hub } = await createHubFixture();
    const conv = hub.rootConversation;
    const cid = Number(conv.id);
    const requests: Array<{ prompt: string; sessionId?: string; mainBrain?: unknown }> = [];
    const summaries: string[] = [];
    const runner = new MainBrainAcpRunner({
      harness: hub.harness, onLiveChange: () => {},
      getIdentityDocuments: () => [{ file: "SOUL.md", text: "青色围巾" }],
      updateLivingSummary: async input => { summaries.push(input.assistantText); },
      getSettings: () => ({
        model: { mainBrain: { provider: "acp:antigravity", modelId: "m" }, defaultProvider: "openai", defaultModel: "m" },
        externalClients: { "antigravity:local": { id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 1, models: [{ id: "m", name: "M" }] } as never },
      }),
      envManager: {
        localEnvId: "local",
        listEnvs: () => [{ id: "local", name: "Local", platform: "darwin", online: true, rootDir: "/tmp" } as never],
        getEnvDescriptor: () => ({ id: "local", name: "Local", platform: "darwin", online: true, rootDir: "/tmp" } as never),
        requestExternalAgent: async (_envId, req) => {
          if (req.operation !== "run") return { type: "ok" } as never;
          requests.push(req);
          return { type: "run", run: {
            id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, state: "completed", kind: req.binding.kind,
            sessionId: "session-" + requests.length, text: requests.length === 2 ? raw : "好啊。",
            events: [], permissions: [], nextSequence: 1,
          }} as never;
        },
      },
    });
    const ask = async (text: string) => {
      const sub = await conv.submit({ type: "write", entry: { kind: KuloUserEntry.kind,
        data: { text }, model: [{ role: "user", content: text, timestamp: Date.now() }] } }, BG);
      const status = await sub.status(BG);
      if (status.status !== "done") throw Error("input pending");
      await runner.enqueueTurn({ topicId: "root", conversationId: cid, inputEntryId: Number(status.entry), promptText: text }).done;
    };
    try {
      await ask("在吗？");
      expect(JSON.stringify(requests[0]?.mainBrain)).toContain("<messages/>");
      expect(JSON.stringify(requests[0]?.mainBrain)).toContain("青色围巾");
      await ask("出去走走？");
      expect(requests[1]?.sessionId).toBe("session-1");
      expect(summaries.at(-1)).toEqual(FIRST);
      const state = await hub.harness.snapshot(MainBrainStateDoc, BG);
      expect(state?.sessions[String(cid)]).toBeUndefined();
      expect(state?.watermarks?.[String(cid)]?.syncedThroughEntryId).toBeGreaterThan(0);
      await ask("算了，今天下雨。");
      expect(requests[2]?.sessionId).toBeUndefined();
      expect(requests[2]?.prompt).toContain(FIRST);
      expect(JSON.stringify(requests)).not.toContain(NEXT);
      await wait(530);
      expect(JSON.stringify(await conv.context(BG))).not.toContain(NEXT);
    } finally { runner.close(); }
  });
});
