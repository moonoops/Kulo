import { describe, expect, it, vi } from "vitest";
import { parseSorterOutput } from "../packages/hub/src/assistant-matter.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";

const event = {
  appId: "sample.pickup", appLabel: "取件", threadHint: "件号 A",
  title: "预约改期", body: "今天 15:10 到前台 2 号柜取件。",
};
const sorted = {
  disposition: "notify_brain", urgency: "normal", category: "delivery", suggested: "remind",
  title: "取件改到 15:10", digest: "地点为前台 2 号柜。",
};

async function setup(decision: object) {
  const { hub } = await createHubFixture({ fallback: "ok" });
  await hub.configureAssistantNotifications({ enabled: true });
  const ledger = hub.assistantLedger;
  const recent = vi.spyOn(ledger, "recentDigests");
  const ambient = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async request =>
    JSON.stringify(request.diagnosticPurpose === "assistant_sorter" ? { ...sorted, ...decision } : { action: "ignore" }));
  const send = async (body = event.body) => {
    const { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ ...event, body })],
    }), s => s);
    const eventIds = inserted.map(e => e.id);
    hub.assistantSorter.enqueue(inserted);
    await hub.assistantSorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
    return (await ledger.sorterHistory({ eventIds }))[0]!;
  };
  const calls = () => ambient.mock.calls.map(([r]) => r.diagnosticPurpose);
  const cards = async () => (await hub.getAssistantItemsSnapshot()).items;
  return { send, ambient, calls, recent, cards, hub, ledger };
}

describe("model-selected card on the initial assistant pass", () => {
  it("uses a self-contained card once, without preloading personal digests, and coordinates a later update", async () => {
    const { send, ambient, calls, recent, cards } = await setup({ cardKind: "fyi" });
    const first = await send();
    expect(first).toMatchObject({ decision: { cardKind: "fyi" }, outcome: "delivered" });
    expect(ambient.mock.calls[0]![0].systemPrompt).toContain("cardKind");
    expect(calls()).toEqual(["assistant_sorter"]);
    expect(recent).not.toHaveBeenCalled();
    expect(await cards()).toMatchObject([{ kind: "fyi", title: sorted.title, summary: sorted.digest }]);
    await send("同一件改到了另一处");
    expect(calls()).toEqual(["assistant_sorter", "assistant_sorter", "assistant_coordinator"]);
    expect(recent).toHaveBeenCalledOnce();
    expect(await cards()).toHaveLength(1);
  });

  it.each([{}, { cardKind: "alert", suggested: "verify" }])(
    "retains coordination when the sorter leaves the decision open or asks for verification (%j)", async decision => {
      const { send, calls, cards } = await setup(decision);
      await send();
      expect(calls()).toEqual(["assistant_sorter", "assistant_coordinator"]);
      expect(await cards()).toEqual([]);
    });

  it("checks whether the user already replied before committing a ready card", async () => {
    const { hub, ledger, calls, cards, send } = await setup({ cardKind: "alert" });
    const push = hub.assistantCoordinator.enqueueEscalation.bind(hub.assistantCoordinator);
    vi.spyOn(hub.assistantCoordinator, "enqueueEscalation").mockImplementationOnce(payload => {
      vi.spyOn(ledger, "inspectOutgoingResolution").mockResolvedValue({ replied: true, settled: true });
      push(payload);
    });
    expect(await send()).toMatchObject({ outcome: "suppressed", recipients: [{ reason: "already_replied" }] });
    expect(calls()).toEqual(["assistant_sorter"]);
    expect(await cards()).toEqual([]);
  });

  it("recovers the selected card from the dispatch ledger without another inference or duplicated publication", async () => {
    const { hub, ledger, calls, cards, send } = await setup({ cardKind: "fyi" });
    vi.spyOn(hub.assistantCoordinator, "enqueueEscalation").mockImplementationOnce(() => {});
    const initial = await send();
    expect(initial.outcome).toBe("pending");
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect((await ledger.sorterHistory({ digestIds: [initial.digest.id] }))[0]?.outcome).toBe("delivered");
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect(calls()).toEqual(["assistant_sorter"]);
    expect(await cards()).toHaveLength(1);
  });

  it("honors a withdrawal between the initial decision and dispatch", async () => {
    const { hub, ledger, calls, cards, send } = await setup({ cardKind: "alert" });
    vi.spyOn(hub.assistantCoordinator, "enqueueEscalation").mockImplementationOnce(() => {});
    const initial = await send();
    expect(initial.outcome).toBe("pending");
    await hub.configureAssistantNotifications({ muteApp: event.appId });
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect((await ledger.sorterHistory({ digestIds: [initial.digest.id] }))[0]?.outcome).toBe("invalid");
    expect(calls()).toEqual(["assistant_sorter"]);
    expect(await cards()).toEqual([]);
  });

  it("settles an interrupted acknowledgement against the existing delivery receipt", async () => {
    const { hub, ledger, calls, cards, send } = await setup({ cardKind: "fyi" });
    vi.spyOn(ledger, "settleDispatch").mockResolvedValueOnce(0);
    const initial = await send();
    expect(initial.outcome).toBe("pending");
    expect(await cards()).toHaveLength(1);
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect((await ledger.sorterHistory({ digestIds: [initial.digest.id] }))[0]).toMatchObject({
      outcome: "delivered", recipients: [{ outcome: "deduplicated" }],
    });
    expect(calls()).toEqual(["assistant_sorter"]);
    expect(await cards()).toHaveLength(1);
  });

  it("does not permit a card hint to grant actions or select a recipient", () => {
    for (const cardKind of ["wake_chat", "resolve_item", { itemId: "other" }]) {
      expect(() => parseSorterOutput(JSON.stringify({ ...sorted, cardKind }), event)).toThrow(/sorter_/);
    }
  });
});
