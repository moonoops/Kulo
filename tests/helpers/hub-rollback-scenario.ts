// Imported in each isolated source tree by scripts/verify-hub-rollback.mjs.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { DeviceInterconnectionManager } from "../../packages/hub/src/devices.js";
import { MemoryKeyStore } from "./domain-fixtures.js";
import { configureFauxBackground, createHubFixture, sendAndWait, waitForTopicSettled } from "./hub-harness.js";

const phase = process.env.KULO_REHEARSAL_PHASE;
const dir = resolve("..", "data");
const manifest = join(dir, "scenario.json");
const save = (data: object) => fs.writeFileSync(manifest, JSON.stringify(data), { mode: 0o600 });
const config = {
  stateDir: join(dir, "hub"), identityDir: join(dir, "identity"), localEnvRoot: join(dir, "work"),
  model: { subscriptionModels: { openai: [{ id: "test-model" }] } },
};

it("preserves the owner's records and revocations through " + phase, async () => {
  if (!phase || resolve(process.env.TMPDIR ?? "", "data") !== dir) throw new Error("Run only in a temporary rehearsal tree");
  const fx = await createHubFixture({ config, enableLocalEnv: false, fallback: "Noted.",
    hubInit: { dataProtection: { keyStore: new MemoryKeyStore("synthetic-rollback-fixture") } } });
  const { hub } = fx;
  try {
    const bm = hub.memoryRuntime.builtinMemory;
    const devices = new DeviceInterconnectionManager(config.stateDir, hub.envManager);
    const cid = +hub.rootConversation.id;
    const identity = { cid, owner: devices.hubId, node: devices.localNodeId,
      members: (await hub.collaboration.listAgents()).map(a => [a.id, a.topicId]).sort() };
    expect(identity.owner).toBeTruthy();
    expect(identity.node).toBeTruthy();
    expect(identity.members.map(([id]) => id)).toEqual(expect.arrayContaining(["kulo", "evolver"]));
    const retain = (content: string, sourceId: string, supersedesId?: string) => bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "tool", sourceId,
      evidenceLevel: "user_decision", category: "decision", content, supersedesId,
    });
    const background = () => hub.ambientModel.completeZeroToolJson({ systemPrompt: "classify", userContent: "test", maxTokens: 512 });
    if (phase === "baseline") {
      await configureFauxBackground(hub);
      expect(await background()).toBe("Noted.");
      expect((await sendAndWait(hub, "Before upgrade")).status).toBe("done");
      const old = await retain("CalendarPalette orange", "r1");
      save({ identity, old: old.id });
      return;
    }
    // An unavailable account could mask an accidentally revived grant.
    vi.spyOn(fx.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const previous = JSON.parse(fs.readFileSync(manifest, "utf8"));
    expect(identity).toEqual(previous.identity);
    expect((await hub.getTopicView("root")).messages.some(m => m.text === "Before upgrade")).toBe(true);
    if (phase === "upgrade") {
      expect(await background()).toBe("Noted.");
      const asset = hub.uploads.saveUpload({ name: "new.txt", bytes: Buffer.from("new attachment"), ownerId: "sender" });
      const message = { type: "chat.send" as const, topicId: "root", requestId: "after-upgrade",
        content: "Record the test shipment.", whenBusy: "steer" as const, attachments: [asset] };
      await hub.deliverClientMessage(message, "sender");
      const view = await waitForTopicSettled(hub, "root", v => v.messages.filter(m => m.role === "assistant").length === 2);
      const input = view.messages.find(m => m.requestId === message.requestId)!;
      const corrected = await retain("CalendarPalette green", "r2", previous.old);
      await bm.history.drain();
      const ref = (await bm.history.recent(cid, Number.MAX_SAFE_INTEGER)).matches.find(m => m.excerpt === message.content)!.ref;
      expect((await bm.history.read(cid, { ref })).text).toBe(message.content);
      await bm.history.setEnabled(false, (await bm.history.options()).revision);
      await hub.ambientModel.configure({ mode: "off" });
      save({ ...previous, ref, corrected: corrected.id, message, input: input.id, asset: asset.id });
      return;
    }
    const records = await bm.store.recall("CalendarPalette", { callerRole: "router", bank: "private" });
    expect(records.map(r => r.id)).toEqual([previous.corrected]);
    await expect(bm.history.read(cid, { ref: previous.ref })).rejects.toMatchObject({ status: 403 });
    expect(fs.readFileSync(hub.uploads.getUpload(previous.asset)!.filePath, "utf8")).toBe("new attachment");
    expect((await hub.ambientModel.status()).mode).toBe("off");
    await expect(background()).rejects.toThrow();
    await expect(hub.deliverClientMessage(previous.message, "sender")).resolves.toMatchObject({ deduplicated: true });
    expect(fx.scripted!.calls).toHaveLength(0);
    const messages = (await hub.getTopicView("root")).messages;
    expect(messages.filter(m => m.requestId === previous.message.requestId)).toMatchObject([{
      id: previous.input, text: previous.message.content, attachments: [{ id: previous.asset }],
    }]);
    if (phase === "rollback") {
      expect((await sendAndWait(hub, "Back on prior build")).status).toBe("done");
      const view = await waitForTopicSettled(hub, "root", v => v.messages.filter(m => m.role === "assistant").length === 3);
      const answer = view.messages.findLast(m => m.role === "assistant")!;
      expect(answer.text).toBe("Noted.");
      save({ ...previous, answerId: answer.id });
    }
    if (phase === "forward") {
      expect(messages.some(m => m.text === "Back on prior build")).toBe(true);
      expect(messages.find(m => m.id === previous.answerId)).toMatchObject({ role: "assistant", text: "Noted." });
    }
  } finally { await fx.close(); }
});
