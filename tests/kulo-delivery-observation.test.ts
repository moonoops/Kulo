import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { deliveryRelay, reviewRequest, reviewSource } from "../packages/hub/src/delivery-observation.js";
import { WorkerRelayEntry } from "../packages/hub/src/state.js";
import { toolTurn } from "./helpers/hub-harness.js";

const base = { ticketId: "ticket", sourceEntryId: 1, runEpoch: 2, memberId: "member", deliverableRevision: "rev", pendingAssets: ["file"] };
const relay = (extra = {}) => ({
  id: 4, conversationId: 1, kind: WorkerRelayEntry.kind, data: {
    requestId: "kulo:relay:ticket:2", ...base, state: "ready", ...extra,
  },
}) as unknown as EntryRecord;
const tool = "kulo_inspect_asset";
const asset = { id: "file", name: "private file" };
const body = { inspection: "text", asset, contentProvided: true, offset: 0, nextOffset: null, totalLength: 4, truncated: false, text: "实😀测" };
const result = (content: unknown, id = "call"): ToolResultMessage => ({
  role: "toolResult", toolName: tool, toolCallId: id, isError: false, timestamp: 1,
  content: [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }], details: body,
});
const prompt: Message = { role: "user", content: "private prompt", timestamp: 1 };
async function capture(results: ToolResultMessage[], actual: Message[] = results, target = "file") {
  const entry = relay(), run = [entry];
  for (const m of results) {
    const request = toolTurn(tool, { asset_id: target }, m.toolCallId);
    for (const msg of [request, m]) run.push({
      id: 5 + run.length, conversationId: 1, kind: msg.role === "assistant" ? AssistantEntry.kind : ToolResultEntry.kind, model: [msg],
    } as unknown as EntryRecord);
  }
  const source = reviewSource(entry, run, 7)!;
  const finish = reviewRequest(source, [prompt, ...actual], { provider: "openai", id: "example" }, "high", 4832,
    { systemHash: "system", toolsHash: "tools", messageDigests: ["one"] });
  return finish(toolTurn("kulo_publish_asset", { asset_id: "file" }, "publish"));
}

describe("attachment evidence at the review adapter", () => {
  it("keeps only digests and scoped facts, never estimating a missing bill at zero", async () => {
    const trace = await capture([result(body)]);
    expect(trace).toMatchObject({ model: { model: "example", effort: "high" }, input: sha256("private prompt"), maxTokens: 4832,
      files: [{ inspection: "complete", decision: "publish", digest: sha256(body.text), entries: [7] }] });
    expect(trace.estimatedUSD).toBeUndefined();
    expect(trace.wire).toBeUndefined();
    expect(JSON.stringify(trace)).not.toMatch(/private|实😀测/);
  });

  it("ignores a complete page hidden in details, another file, or a previous turn", async () => {
    const full = result(body);
    for (const candidate of [result("archived"), result({ asset, inspection: "metadata", contentProvided: false }),
      result({ ...body, inspection: "transcript" }), result({ ...body, asset: { id: "other" } }), { ...full, isError: true }]) {
      expect((await capture([candidate])).files[0]).toMatchObject({ inspection: "unknown" });
    }
    expect((await capture([full], [result("truncated")])).files[0]?.inspection).toBe("unknown");
    expect((await capture([full], [full, prompt])).files[0]?.inspection).toBe("none");
    expect((await capture([], [full])).files[0]?.inspection).toBe("none");
    expect((await capture([full], [full], "other")).files[0]?.inspection).toBe("none");
  });

  it("does not fill in the missing first page from durable results absent from this request", async () => {
    const last = result({ ...body, offset: 3, text: "测" }, "last");
    const first = result({ ...body, nextOffset: 3, truncated: true, text: "实😀" }, "first");
    const pages = [last, first];
    expect((await capture(pages, [last])).files[0]?.inspection).toBe("partial");
    expect((await capture(pages)).files[0]).toMatchObject({ inspection: "complete", digest: sha256(body.text) });
    const overlap = result({ ...body, offset: 1, text: "😀测" }, "overlap");
    expect((await capture([last, first, overlap])).files[0]?.digest).toBe(sha256(body.text));
    expect((await capture([first, result({ ...body, text: "另😀测" }, "changed")])).files[0]?.inspection).toBe("unknown");
  });

  it("never attributes an unverifiable, private, stale or ambiguous manifest", () => {
    for (const invalid of [{ runEpoch: 1 }, { memberId: undefined }, { deliverableRevision: undefined },
      { sourceEntryId: 5 }, { excludeFromMemory: true }, { privateContext: true }, { combinedMembers: [] },
      { combinedMembers: [base, { ...base, ticketId: "peer" }] }]) expect(deliveryRelay(relay(invalid))).toBeUndefined();
  });
});
