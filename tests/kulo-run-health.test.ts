import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import {
  ORCHESTRATOR_MAX_TURNS,
  SETTINGS_ASSISTANT_MAX_TURNS,
  SUBAGENT_MAX_TURNS,
  WORKER_MAX_TURNS,
  WRAP_UP_MARGIN_TURNS,
  createRunHealthController,
  resolveRoleTurnBudget,
} from "../packages/hub/src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("Minimal Run Health Turn Guard", () => {
  it("exports centralized turn budgets and never widens subagent budget", () => {
    expect(ORCHESTRATOR_MAX_TURNS).toBe(60);
    expect(WORKER_MAX_TURNS).toBe(120);
    expect(WRAP_UP_MARGIN_TURNS).toBe(2);
    expect(SUBAGENT_MAX_TURNS).toBe(25);
    expect(SETTINGS_ASSISTANT_MAX_TURNS).toBe(25);

    expect(resolveRoleTurnBudget("orchestrator")).toEqual({ maxTurns: 60, wrapUpTurn: 58 });
    expect(resolveRoleTurnBudget("worker")).toEqual({ maxTurns: 120, wrapUpTurn: 118 });
    expect(resolveRoleTurnBudget("subagent")).toEqual({ maxTurns: 25, wrapUpTurn: 23 });
    expect(resolveRoleTurnBudget("subagent", 120).maxTurns).toBe(25);
    expect(resolveRoleTurnBudget("subagent", 10).maxTurns).toBe(10);
  });

  it("stays silent on normal turns and injects wrap-up reminder only near maxTurns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-run-health-min-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const seenMessages: string[] = [];
    let callNum = 0;
    const provider = fauxProvider({ provider: "rh-min", models: [{ id: "m1" }] });
    provider.setResponses([
      () => fauxAssistantMessage([fauxToolCall("ping", {}, { id: "c1" })], { stopReason: "toolUse" }),
      (req) => {
        seenMessages.push(JSON.stringify(req.messages));
        callNum += 1;
        return fauxAssistantMessage([fauxToolCall("ping", {}, { id: "c2" })], { stopReason: "toolUse" });
      },
      (req) => {
        seenMessages.push(JSON.stringify(req.messages));
        callNum += 1;
        return fauxAssistantMessage([fauxText("done")]);
      },
    ]);

    const models = createModels();
    models.setProvider(provider.provider);
    const storage = await openNodeSqliteStorage(path.join(dir, "test.sqlite"));
    cleanups.push(() => storage.close(BACKGROUND_CONTEXT));

    const runHealth = createRunHealthController({ resolveRole: () => "orchestrator" });
    cleanups.push(() => runHealth.close());
    const pingExt = defineExtension({
      name: "test-ping",
      tools: [defineTool({ name: "ping", description: "ping", parameters: obj({}), execute: async () => ({ output: [{ type: "text", text: "pong" }] }) })],
    });
    const registry = createRegistry();
    registry.install(runHealth.extension);
    registry.install(pingExt);

    const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
    cleanups.push(() => harness.close(BACKGROUND_CONTEXT));
    const conv = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "rh-min", modelId: "m1" }, extensions: [runHealth.extension, pingExt], maxTurns: 4 },
    });

    const sub = await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT);

    expect(callNum).toBe(2);
    expect(seenMessages[0]).not.toContain("[KULO_RUN_HEALTH]");
    expect(seenMessages[1]).toContain("[KULO_RUN_HEALTH]");
    expect(seenMessages[1]).toContain("2/4");
  });
});
