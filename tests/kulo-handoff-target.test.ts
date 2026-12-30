import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ComputerUseTool } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, seedKuloTicket } from "./helpers/hub-harness.js";

afterEach(() => vi.restoreAllMocks());

const scope = { ticketId: "T-HANDOFF", envId: "local", runEpoch: 1 };
const sessionId = "shared-session";
const event = { type: "input_text" as const, text: "test" };

async function setup(inheritBrowser = false) {
  const { hub } = await createHubFixture();
  const computer = hub._rt.computer;
  const env = makeEnvDescriptor({ capabilities: ["agent-browser", "agent-desktop"] });
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockReturnValue(env);
  const input = vi.spyOn(hub.envManager, "sendComputerPreviewInput").mockReturnValue(true);
  const use = vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_, req) =>
    ({ tool: req.tool, action: req.action, platform: env.platform, ok: true }));
  await seedKuloTicket(hub, scope.envId, scope.ticketId, {
    status: "running", workerConversationId: 42, originTopicId: "root", originConversationId: Number(hub.rootConversation.id),
    ...(inheritBrowser ? { inheritedBrowserSession: { sessionId, envId: scope.envId } } : {}),
  });
  const ticket = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[scope.ticketId]!;
  const handoff = (target: ComputerUseTool) =>
    computer.requestExternalTicketHandoff(scope, { sessionId, target, reason: "验证" }, "handoff");
  const wait = () => hub.harness.commit(async tx => {
    (await tx.doc(KuloStateDoc)).tickets[scope.ticketId]!.status = "waiting";
  }, BG);
  return { hub, computer, input, use, ticket, handoff, wait };
}

it("never grants browser input or retains a browser for a desktop handoff with the same session ID", async () => {
  const { hub, computer, input, use, ticket, handoff, wait } = await setup();
  computer.ensureTicketSession(ticket, "browser", sessionId);
  const [browser] = await hub.listComputerPreviews("root");
  expect(browser?.tool).toBe("browser");
  await handoff("desktop");
  await wait();
  expect(await hub.sendComputerPreviewInput(browser!.id, "root", event)).toBe(false);
  expect(input).not.toHaveBeenCalled();
  expect(await hub.listComputerPreviews("root")).toMatchObject([{ tool: "desktop", handoff: { target: "desktop", interactive: false } }]);
  await Promise.all(computer.buildTicketSessionCleanupTasks(ticket.id, { park: true }));
  expect(use.mock.calls.map(([, r]) => r)).toEqual([{ tool: "browser", action: "close", sessionId }]);
});

it("cleans an untracked inherited browser even if its ID matches a parked desktop", async () => {
  const { computer, use, ticket, handoff, wait } = await setup();
  await handoff("desktop");
  await wait();
  await Promise.all(computer.buildTicketSessionCleanupTasks(ticket.id, {
    park: true, inheritedBrowserSession: { envId: scope.envId, sessionId },
  }));
  expect(use.mock.calls.map(([, r]) => r)).toEqual([{ tool: "browser", action: "close", sessionId }]);
});

it("parks only the handed-off browser and accepts its input", async () => {
  const { hub, computer, input, use, ticket, handoff, wait } = await setup();
  computer.ensureTicketSession(ticket, "browser", "other");
  await handoff("browser");
  await wait();
  await Promise.all(computer.buildTicketSessionCleanupTasks(ticket.id, { park: true }));
  expect(use.mock.calls.map(([, r]) => r)).toEqual([{ tool: "browser", action: "close", sessionId: "other" }]);
  const previews = await hub.listComputerPreviews("root");
  expect(previews).toMatchObject([{ tool: "browser", handoff: { target: "browser", interactive: true } }]);
  expect(await hub.sendComputerPreviewInput(previews[0]!.id, "root", event)).toBe(true);
  expect(input).toHaveBeenCalledWith(scope.envId, { tool: "browser", sessionId }, event);
  computer.setInitialSettings({ browserEnabled: false, desktopEnabled: true });
  expect(await hub.sendComputerPreviewInput(previews[0]!.id, "root", event)).toBe(false);
  expect(input).toHaveBeenCalledTimes(1);
});

it.each(["browser", "desktop"] as const)("rejects a disabled %s handoff even when its sibling is enabled", async target => {
  const { hub, computer, handoff } = await setup();
  computer.setInitialSettings({ browserEnabled: target !== "browser", desktopEnabled: target !== "desktop" });
  await expect(handoff(target)).rejects.toThrow("操控已关闭");
  expect(await hub.listComputerPreviews("root")).toEqual([]);
  expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[scope.ticketId]?.waiting).toBeUndefined();
});

it.each([false, true])("uses the external worker's live desktop session for handoff (inherited browser: %s)", async inherited => {
  const { hub, computer, use } = await setup(inherited);
  const desktop = hub._rt.capAssembly!.externalWorkerCapabilities.desktop!;
  const request = vi.spyOn(computer, "requestExternalTicketHandoff");
  const worker = { taskId: scope.ticketId, envId: scope.envId, runEpoch: scope.runEpoch, runId: "run" };
  await desktop(worker, { action: "snapshot", app: "Finder" });
  const snapshot = use.mock.calls[0]![1];
  expect(snapshot).toMatchObject({ tool: "desktop", action: "snapshot", sessionId: expect.any(String) });
  if (snapshot.tool !== "desktop" || snapshot.action !== "snapshot") throw new Error("Missing desktop snapshot");
  expect(snapshot.sessionId).not.toBe(sessionId);
  await desktop(worker, { action: "handoff", app: "Finder", reason: "验证" });
  expect(request.mock.calls[0]![1]).toMatchObject({ target: "desktop", sessionId: snapshot.sessionId });
});

it.each(["browser", "desktop"] as const)("honors a pinned %s session when both IDs are present", async target => {
  const { hub, computer, use } = await setup();
  const call = hub._rt.capAssembly!.capabilityKernel[target];
  const request = vi.spyOn(computer, "requestExternalTicketHandoff");
  const ctx = { ...scope, browserSessionId: "pinned-browser", desktopSessionId: "pinned-desktop" };
  if (target === "browser") vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(scope.envId);
  await call(ctx, target === "browser" ? { action: "snapshot" } : { action: "snapshot", app: "Finder" });
  expect(use.mock.calls[0]![1]).toMatchObject({ tool: target, sessionId: `pinned-${target}` });
  await call(ctx, { action: "handoff", reason: "验证" });
  expect(request.mock.calls[0]![1]).toMatchObject({ target, sessionId: `pinned-${target}` });
});
