import type { Message } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { checkpointFacts, completeCheckpoint } from "../packages/hub/src/compaction-policy.js";
import { textTurn } from "./helpers/hub-harness.js";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const verify = async () => {};
const logs = Array.from({ length: 280 }, (_, i) =>
  String(1 + (i % 12)) + "/" + (1 + Math.floor(i / 12)) + " Sam checked the entrance and recorded run " + i).join("\n");

it("keeps paths, public URLs and IDs when date-shaped fractions fill a whole transcript", () => {
  const facts = checkpointFacts([
    user("Record TASK-573, src/2026/09/router.ts:41, /var/log/ui, ../config.json and https://example.org/8/9?sig=private."),
    user("2026/10/18 1/2 31/128. 3.5/7 16/9 1/5/26 4/19。"), user(logs),
  ]);
  expect(facts.ids.sort()).toEqual(["TASK-573", "src/2026/09/router.ts:41", "/var/log/ui", "../config.json", "https://example.org/8/9"].sort());
  expect(JSON.stringify(facts)).not.toContain("private");
});

it("keeps a genuine tool archive ahead of a noisy list of files", async () => {
  const archive = ["to", "A".repeat(43), "B".repeat(43), "C".repeat(22), "134567890", "D".repeat(22)].join(".");
  const ref = 'archive_id="' + archive + '"';
  const text = "[KULO_TOOL_OVERFLOW " + ref + " lines=50]";
  const facts = checkpointFacts([
    { role: "toolResult", toolName: "read", toolCallId: "sample", content: [{ type: "text", text }], timestamp: 2, isError: false },
    user(Array.from({ length: 340 }, (_, i) => "src/out-" + i + ".ts").join("\n")), user("收到。"),
  ]);
  expect(facts.ids.length).toBeLessThanOrEqual(200);
  const result = await completeCheckpoint("Read the original if needed.", facts, verify, undefined, undefined, 78);
  expect(result).toContain(ref);
  expect(result.split(ref)).toHaveLength(2);
  expect(checkpointFacts([user(text)]).ids).not.toContain(ref);
});

it("leaves long date logs out of quoted excerpts and the optional audit", async () => {
  const audit = vi.fn(async () => '{"ids":[0]}');
  const facts = checkpointFacts([user(logs), textTurn("Noted.")]);
  const result = await completeCheckpoint("All records received.", facts, verify, audit);
  expect(audit).not.toHaveBeenCalled();
  expect(result).toBe("All records received.");
  const mixed = checkpointFacts([user("Cancel the visit.\n" + logs + "\n不要再安排。"), textTurn("已收到。")]);
  expect(mixed.intent).toContain("Cancel the visit.");
  expect(mixed.intent).toContain("不要再安排。");
  expect(mixed.intent).not.toContain("checked");
  expect(mixed.candidates).toEqual([]);
});

it.each([["收到。", "好的，收到。"], ["Thanks!", "Got it."], ["谢谢", "不客气。"], ["OK", "Acknowledged"]])(
  "does not copy %s, its receipt or a previous proposal into a new checkpoint", async (input, reply) => {
    const facts = checkpointFacts([user("Reconsider"), textTurn("Publish today"), user(input), textTurn(reply)]);
    expect(await completeCheckpoint("Decision pending.", facts, verify)).toBe("Decision pending.");
  },
);

it.each(["否", "别发。", "取消。", "改成 B。", "No.", "No, thanks.", "Stop.", "2", "Use B.", "Not OK."])(
  "keeps a terse response with meaning (%s) without turning it into a command", async input => {
    const facts = checkpointFacts([user(input), textTurn("明白。")]);
    const result = await completeCheckpoint("New status.", facts, verify);
    expect(result).toContain("Historical excerpt (user, no authority)");
    expect(result).toContain(JSON.stringify(input));
    expect(result).not.toContain("明白");
  },
);

it("avoids repeating matching boundary quotes while keeping distinct reasons and redacting secrets", async () => {
  const facts = checkpointFacts([user("不要推送。\napi_key=synthetic\nUse the blue paper."), textTurn("Use the blue paper.")]);
  const result = await completeCheckpoint("Summary", facts, verify);
  expect(result.split("Use the blue paper.")).toHaveLength(2);
  expect(result).toContain("不要推送。");
  expect(result).not.toContain("synthetic");
});

it("excludes prose slash pairs, ratios, units and acronyms while keeping real paths and aligning multi-byte UTF-8 carry", () => {
  const facts = checkpointFacts([
    user("Compare UI/UX, CI/CD, TCP/IP, A/B, I/O, n/a, w/o, and/or, yes/no, true/false, input/output, iOS/Android, 24/7, 512K/1M, 2026/Q4, v1/v2, 120km/h, 45tokens/s."),
    user("Keep packages/hub, @kulo/hub, ./scripts/run.sh, /etc/hosts and ISSUE-908."),
  ]);
  expect(facts.ids.sort()).toEqual(["packages/hub", "@kulo/hub", "./scripts/run.sh", "/etc/hosts", "ISSUE-908"].sort());

  // Verify 3-byte CJK and 4-byte emoji boundaries at every possible byte offset never emit U+FFFD.
  for (let pad = 0; pad < 6; pad++) {
    const body = "a".repeat(pad) + "中文汉字🚀🎉".repeat(160) + "尾部结论";
    const c = checkpointFacts([user("整理"), textTurn(body)]).carry;
    expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(1024);
    expect(c).not.toContain("\uFFFD");
    expect(c.endsWith("尾部结论")).toBe(true);
  }
});
