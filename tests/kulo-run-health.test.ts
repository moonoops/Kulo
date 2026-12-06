import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import {
  ORCHESTRATOR_MAX_TURNS, SETTINGS_ASSISTANT_MAX_TURNS, SUBAGENT_MAX_TURNS,
  WORKER_MAX_TURNS, WRAP_UP_MARGIN_TURNS, createRunHealthController, resolveRoleTurnBudget,
} from "../packages/hub/src/index.js";
import { createScriptedModels, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

describe("Run Health Turn Guard", () => {
  it("exports centralized turn budgets and caps subagent overrides", () => {
    expect([ORCHESTRATOR_MAX_TURNS, WORKER_MAX_TURNS, WRAP_UP_MARGIN_TURNS, SUBAGENT_MAX_TURNS, SETTINGS_ASSISTANT_MAX_TURNS])
      .toEqual([60, 120, 2, 25, 25]);
    expect(resolveRoleTurnBudget("orchestrator")).toEqual({ maxTurns: 60, wrapUpTurn: 58 });
    expect(resolveRoleTurnBudget("worker")).toEqual({ maxTurns: 120, wrapUpTurn: 118 });
    expect(resolveRoleTurnBudget("subagent")).toEqual({ maxTurns: 25, wrapUpTurn: 23 });
    expect(resolveRoleTurnBudget("subagent", 120).maxTurns).toBe(25);
    expect(resolveRoleTurnBudget("subagent", 10).maxTurns).toBe(10);
  });

  it("stays silent on normal turns and injects wrap-up reminder only near maxTurns", async () => {
    const dir = useTempDir("kulo-run-health-");
    const seen: string[] = [];
    const scripted = createScriptedModels({
      provider: "rh-min",
      modelId: "m1",
      fallback: [
        () => toolTurn("ping", {}, "c1"),
        (ctx) => {
          seen.push(JSON.stringify(ctx.messages));
          return toolTurn("ping", {}, "c2");
        },
        (ctx) => {
          seen.push(JSON.stringify(ctx.messages));
          return textTurn("done");
        },
      ],
    });
    const storage = await openNodeSqliteStorage(path.join(dir, "test.sqlite"));
    registerCleanup(() => storage.close(BACKGROUND_CONTEXT));
    const runHealth = createRunHealthController({ resolveRole: () => "orchestrator" });
    registerCleanup(() => runHealth.close());
    const pingExt = defineExtension({
      name: "test-ping",
      tools: [defineTool({
        name: "ping", description: "ping", parameters: obj({}),
        execute: async () => ({ output: [{ type: "text", text: "pong" }] }),
      })],
    });
    const registry = createRegistry();
    registry.install(runHealth.extension);
    registry.install(pingExt);
    const harness = await Harness.open(storage, { models: scripted.models, registry }, BACKGROUND_CONTEXT);
    registerCleanup(() => harness.close(BACKGROUND_CONTEXT));
    const conv = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "rh-min", modelId: "m1" }, extensions: [runHealth.extension, pingExt], maxTurns: 4 },
    });
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toContain("[KULO_RUN_HEALTH]");
    expect(seen[1]).toContain("[KULO_RUN_HEALTH]");
    expect(seen[1]).toContain("2/4");
  });
});
