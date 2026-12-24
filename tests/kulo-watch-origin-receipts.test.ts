import { describe, expect, it, vi } from "vitest";
import { clientDeliveryIntent } from "../packages/hub/src/delivery-receipts.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const path = "/api/client/commands";

it("preserves Watch control identity only for a verified source and the exact same turn or task", () => {
  const source = { deviceId: "watch", kind: "watchos", name: "Watch" } as const;
  for (const control of [
    { type: "chat.abort", topicId: "room", expectedConversationId: 7, expectedWorkspaceTurnId: "first", requestId: "abort" },
    { type: "ticket.steer", ticketId: "ticket", text: "change", commandId: "steer" },
  ] as const) {
    const direct = clientDeliveryIntent(control, "watch")!;
    const relay = { ...control, originDeviceId: "watch" };
    expect(clientDeliveryIntent(relay, "phone", source)).toEqual(direct);
    expect(clientDeliveryIntent(relay, "phone")?.fingerprint).not.toBe(direct.fingerprint);
    expect(clientDeliveryIntent(relay, "phone", { ...source, deviceId: "another" })?.fingerprint).not.toBe(direct.fingerprint);
    const changed = relay.type === "chat.abort" ? { ...relay, expectedWorkspaceTurnId: "next" } : { ...relay, ticketId: "another" };
    expect(clientDeliveryIntent(changed, "phone", source)?.fingerprint).not.toBe(direct.fingerprint);
  }
});

describe.skipIf(!hasWatchTestConnector)("paired Watch delivery receipts", () => {
  it("replays one message after a lost acknowledgement in either direction and denies changed identities or content", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const coder = await f.hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: null });
    const room = await f.hub.collaboration.saveTopic({ title: "Test", members: ["kulo", coder.id] });
    for (const viaPhone of [false, true]) {
      const requestId = viaPhone ? "relay-first" : "direct-first";
      const command = { type: "chat.send", topicId: room.id, requestId, content: "@Coder review", whenBusy: "followUp",
        expectedConversationId: room.conversationId, expectedWorkspaceRevision: room.collaboration!.revision };
      const relay = { ...command, originDeviceId: f.watch.deviceId };
      const submit = (phone: boolean) => phone ? f.request(path, "POST", relay, f.phone.clientToken) : f.request(path, "POST", command);
      const first = await submit(viaPhone);
      expect(first.status, JSON.parse(first.data).code).toBe(200);
      const again = await submit(!viaPhone);
      expect(again.status, JSON.parse(again.data).code).toBe(200);
      expect(JSON.parse(again.data).ack).toMatchObject({ ...JSON.parse(first.data).ack, deduplicated: true });
      for (const change of [{ content: "different" }, { expectedWorkspaceRevision: 777 }, { topicId: "root" }]) {
        const bad = await f.request(path, "POST", { ...relay, ...change }, f.phone.clientToken);
        expect(bad.status).toBe(409);
        expect(JSON.parse(bad.data).code).toBe("request_intent_conflict");
      }
      // Omitting the origin makes this the phone's own request, even though it has a paired Watch.
      expect((await f.request(path, "POST", command, f.phone.clientToken)).status).toBe(409);
      expect((await f.request(path, "POST", relay, android.clientToken)).status).toBe(403);
      await vi.waitFor(async () => {
        const view = await f.hub.getTopicView(room.id);
        const messages = view.messages.filter(m => m.requestId === requestId && m.role === "user");
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ sourceDeviceKind: "watchos" });
        expect(view.messages.filter(m => m.role === "assistant" && m.author?.id === coder.id)).toHaveLength(viaPhone ? 2 : 1);
      }, { timeout: 8_000 });
    }
    expect((await f.admin("/api/devices/" + f.watch.deviceId, "DELETE", { force: true })).status).toBe(200);
    expect((await f.request(path, "POST", {
      type: "chat.send", topicId: room.id, requestId: "direct-first", content: "@Coder review", whenBusy: "followUp",
      expectedConversationId: room.conversationId, expectedWorkspaceRevision: room.collaboration!.revision, originDeviceId: f.watch.deviceId,
    }, f.phone.clientToken)).status).toBe(403);
    const rejected = await f.request(path, "POST", { type: "chat.send", topicId: room.id, requestId: "revoked",
      originDeviceId: f.watch.deviceId, content: "should not be delivered" }, f.phone.clientToken);
    expect(rejected.status).toBe(403);
    expect((await f.hub.getTopicView(room.id)).messages.some(m => m.requestId === "revoked")).toBe(false);
  }, 25_000);
});
