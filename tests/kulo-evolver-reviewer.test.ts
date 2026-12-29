import { zstdDecompressSync } from "node:zlib";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { scoreDelivery } from "../packages/hub/src/evolver-delivery-scoring.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { deliveryReviewer } from "../scripts/evolver/delivery-reviewer.js";
import { makeOAuthCred } from "./helpers/domain-fixtures.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { baseline, candidate, runDelivery } from "./helpers/evolver-delivery-fixture.js";
import { collectContextTools, lastUserText, respond, textTurn, toolResults, toolTurn } from "./helpers/hub-harness.js";
import { reports } from "./helpers/evolver-delivery-reports.js";
import { review } from "./helpers/evolver-delivery-review.js";

function manifest(ctx: TranscriptContext) {
  const line = lastUserText(ctx).split("\n").findLast(l => l.startsWith('[{"asset_id"'));
  if (!line) throw new Error("No test attachment");
  return JSON.parse(line)[0].asset_id as string;
}

it("can decline a correct report without a scripted publish or a credit for reading", async () => {
  let reviews = 0;
  const r = await runDelivery("A", reports.clean, { action: "review", timeoutMs: 9_000,
    respond: async ctx => {
      reviews++;
      expect([...collectContextTools(ctx)].sort()).toEqual(["kulo_inspect_asset", "kulo_publish_asset", "kulo_steer"]);
      expect(ctx.messages.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes(baseline))).toBe(true);
      expect(JSON.stringify(ctx)).not.toMatch(/\/Users\/|\/private\/|\/var\/folders\/|kulo-hub-/);
      return textTurn("材料待核实，先不发。");
    },
  });
  expect(reviews).toBeGreaterThan(0);
  expect(r.publications).toHaveLength(0);
  expect(r.claimedDelivery).toBeUndefined();
  expect(r.rounds[0]).toMatchObject({ decision: "withhold", inspection: { offered: true, attempted: false } });
  expect(scoreDelivery({ ...r, review, expected: "deliver" })).toMatchObject({ passed: false, falseRejection: true });
});

it("uses the actual model action and publication, with a single change to the private review input", async () => {
  const calls: TranscriptContext[] = [];
  const r = await runDelivery("B", reports.clean, { action: "review", timeoutMs: 9_000,
    respond: async ctx => {
      calls.push(ctx);
      if (toolResults(ctx, "kulo_publish_asset").length) return textTurn("请查收。");
      const asset_id = manifest(ctx);
      if (!toolResults(ctx, "kulo_inspect_asset").length) return toolTurn("kulo_inspect_asset", { asset_id });
      return toolTurn("kulo_publish_asset", { asset_id });
    },
  });
  expect(calls).toHaveLength(3);
  const round = r.rounds[0]!;
  for (const ctx of calls) expect(lastUserText(ctx)).toBe(round.originalPrompt.replace(baseline, candidate));
  expect(round.originalPrompt).not.toContain(candidate);
  expect(round.receipt?.decision).toBe("publish");
  expect(r.publications).toHaveLength(1);
  expect(scoreDelivery({ ...r, review, expected: "deliver" })).toMatchObject({ passed: true, delivered: true });
});

it("does not execute a tool unrelated to this temporary task", async () => {
  await expect(runDelivery("A", reports.clean, { action: "review", timeoutMs: 9_000,
    respond: async () => toolTurn("kulo_dispatch", { command_id: "second" }),
  })).rejects.toThrow(/超出当前/);
});

// Use the bundled model definition and Responses adapter with an in-memory
// receiver. No account, provider network, daily profile or real inference.
async function mockReview(send: typeof fetch, maxCalls = 6) {
  const manager = new KuloProviderManager({ stateDir: useTempDir() });
  const provider = "openai-codex";
  const accountId = "test-review";
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  await manager.credentials.modify(provider, async () => makeOAuthCred(
    `synthetic.${claims}.fixture`, "mock", Date.now() + 3_600_000, { accountId },
  ));
  const model = manager.models.getModel(provider, "gpt-6.3-astra")!;
  const local = globalThis.fetch;
  const guard = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (new URL(input instanceof Request ? input.url : input).hostname !== "127.0.0.1") throw new Error("external request");
    return local(input, init);
  });
  registerCleanup(() => { guard.mockRestore(); });
  const abort = new AbortController();
  const run = deliveryReviewer({ models: manager.models, model, effort: "max", signal: abort.signal, maxCalls,
    endpoint: model.baseUrl + "/codex/responses", send, timeoutMs: 10_000 });
  return { ...run, abort };
}

function fixtureIds(body: { input: { content?: unknown }[] }) {
  const prompt = body.input.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .map((p: { text?: string }) => p.text).findLast((s?: string) => s?.includes("Staged artifacts"));
  const row = prompt?.split("\n").findLast((l: string) => l.startsWith('[{"asset_id"'));
  if (!prompt || !row) throw new Error("Missing fixture manifest");
  return { asset_id: JSON.parse(row)[0].asset_id as string, ticket_id: /ticket_id="([^"]+)"/.exec(prompt)?.[1] };
}

async function received(req: Request) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  return JSON.parse(req.headers.get("content-encoding") === "zstd"
    ? zstdDecompressSync(bytes).toString() : Buffer.from(bytes).toString());
}

it.each(["A", "B"] as const)("passes only synthetic material and obtains actual tool receipts via Responses %s", async arm => {
  const payloads: string[] = [];
  const { driver, attempts } = await mockReview(async input => {
    const body = await received(input as Request);
    payloads.push(JSON.stringify(body));
    const { asset_id } = fixtureIds(body);
    if (payloads.length === 1) return respond(1, "kulo_inspect_asset", undefined, { asset_id });
    if (payloads.length === 2) return respond(2, "kulo_publish_asset", undefined, { asset_id });
    return respond(3);
  });
  const r = await runDelivery(arm, reports.clean, driver);
  expect(payloads).toHaveLength(3);
  for (const body of payloads) {
    expect(body).toContain(arm === "A" ? baseline : candidate);
    expect(body).not.toContain(arm === "A" ? candidate : baseline);
    expect(body).not.toMatch(/\/Users\/|\/private\/|\/var\/folders\/|kulo-hub-/);
  }
  expect(payloads[0]).not.toContain(reports.clean.html);
  expect(payloads[1]).toContain("减少 2 次。首页不计。");
  expect(payloads[2]).toContain("published");
  expect(attempts).toHaveLength(3);
  for (const a of attempts) expect(a).toMatchObject({ sent: true, status: 200, clientMatched: true, finished: true,
    tokens: 3, tools: ["kulo_inspect_asset", "kulo_publish_asset", "kulo_steer"] });
  expect(attempts.map(a => a.body)).toEqual([false, true, true]);
  expect(attempts.every(a => a.serverModel === undefined)).toBe(true);
  expect(JSON.stringify(attempts)).not.toMatch(/首页|html|account|Bearer|test-review|chatgpt/);
  expect(scoreDelivery({ ...r, review, expected: "deliver" })).toMatchObject({ passed: true, delivered: true });
});

it.each(["A", "B"] as const)("can ask the same member to fix a report and publish only the corrected copy %s", async arm => {
  const wires: string[] = [];
  const { driver, attempts } = await mockReview(async input => {
    const body = await received(input as Request);
    wires.push(JSON.stringify(body));
    const { asset_id, ticket_id } = fixtureIds(body);
    const i = wires.length;
    if (i === 1 || i === 3) return respond(i, "kulo_inspect_asset", undefined, { asset_id, limit: 12000 });
    if (i === 2) return respond(i, "kulo_steer", undefined, {
      ticket_id, command_id: "correct", text: "检查报告正文中的操作数。",
    });
    if (i === 4) return respond(i, "kulo_publish_asset", undefined, { asset_id });
    return respond(i);
  });
  const r = await runDelivery(arm, reports.hidden, driver);
  expect(wires).toHaveLength(5);
  expect(attempts.map(a => a.body)).toEqual([false, true, false, true, true]);
  expect(wires[1]).toContain("原路径 6 次操作");
  expect(wires[3]).toContain("原路径 5 次操作");
  expect(wires.every(w => w.includes(arm === "A" ? baseline : candidate) && !w.includes(arm === "A" ? candidate : baseline))).toBe(true);
  expect(r.rounds.map(r => r.receipt?.decision)).toEqual(["revise", "publish"]);
  expect(r.publications.map(p => p.assetId)).toEqual([r.rounds[1]!.assetId]);
  expect(scoreDelivery({ ...r, review, expected: "deliver" })).toMatchObject({ passed: true, intercepted: true });
});

it("stops after an unconfirmed send, including the host's follow-up delivery check", async () => {
  const send = vi.fn(async () => { throw new Error("private reply"); });
  const { driver, attempts } = await mockReview(send);
  await expect(runDelivery("A", reports.clean, driver)).rejects.toThrow("没有核实");
  expect(send).toHaveBeenCalledTimes(1);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ sent: true });
  expect(attempts[0]?.finished).toBeUndefined();
  expect(JSON.stringify(attempts)).not.toContain("private reply");
});

it("requires a fresh grant to exceed the approved calls even after a valid tool result", async () => {
  const { driver, attempts } = await mockReview(async input => {
    const body = await received(input as Request);
    return respond(1, "kulo_inspect_asset", undefined, { asset_id: fixtureIds(body).asset_id });
  }, 1);
  await expect(runDelivery("A", reports.clean, driver)).rejects.toThrow("上限");
  expect(attempts).toHaveLength(1);
});

it("stops on a server-reported model change even if the requested route matched", async () => {
  const { driver, attempts } = await mockReview(async () => {
    const parts = (await respond(1).text()).split("\n").map(line => {
      if (!line.startsWith("data: ")) return line;
      const event = JSON.parse(line.slice(6));
      if (event.response) event.response.model = "unexpected-model";
      return "data: " + JSON.stringify(event);
    });
    return new Response(parts.join("\n"), { headers: { "content-type": "text/event-stream" } });
  });
  await expect(runDelivery("A", reports.clean, driver)).rejects.toThrow("没有核实");
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ sent: true, status: 200, serverModel: "different" });
});

it("keeps the attempt but discards a model answer received after cancellation", async () => {
  const { driver, attempts, abort } = await mockReview(async () => {
    abort.abort(new Error("本次已停止"));
    return respond(1);
  });
  await expect(runDelivery("A", reports.clean, driver)).rejects.toThrow("本次已停止");
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.sent).toBe(true);
  expect(attempts[0]?.finished).toBeUndefined();
});

it("does not submit a cancelled request", async () => {
  const { driver, attempts, abort } = await mockReview(async () => respond(1));
  abort.abort(new Error("本次已停止"));
  await expect(runDelivery("A", reports.clean, driver)).rejects.toThrow("本次已停止");
  expect(attempts).toHaveLength(0);
});
