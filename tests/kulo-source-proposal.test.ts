import { describe, expect, it } from "vitest";
import { materializeSourceProposal, parseSourceProposal } from "@kulo/protocol";

const path = "packages/hub/src/reply.ts", before = "a".repeat(64);
const secondary = "packages/desktop/src/entry.ts";
const files = new Map([
  [path, { digest: before, text: "甲→乙→丙" }],
  [secondary, { digest: "b".repeat(64), text: "reply now" }],
]);
const make = (edits: unknown[]) => parseSourceProposal({ format: "kulo-source-v1", edits });
const edit = { path, before, find: "甲", replace: "丙📝" };

describe("portable source proposals", () => {
  it("resolves spans on the original text, preserving non-ASCII and literal replacement tokens", () => {
    const proposal = make([
      { ...edit, find: "丙", replace: "$&" }, edit,
      { path: secondary, before: "b".repeat(64), find: " now", replace: "" },
    ]);
    expect(materializeSourceProposal(proposal, files)).toEqual([
      { path, before, text: "丙📝→乙→$&" },
      { path: secondary, before: "b".repeat(64), text: "reply" },
    ]);
    expect(files.get(path)?.text).toBe("甲→乙→丙");
  });
  it("rejects ambiguous, overlapping or stale edits before returning any results", () => {
    for (const edits of [
      [{ ...edit, find: "→" }], [edit, { ...edit, find: "甲→乙" }], [edit, { ...edit, path: secondary }],
    ]) expect(() => materializeSourceProposal(make(edits), files)).toThrow();
    expect(files.get(path)?.text).toBe("甲→乙→丙");
  });
  it("keeps paths inside package sources and leaves execution fields to the controller", () => {
    for (const fields of [{ path: "packages/hub/src/../../../notes" }, { target: "test" }, { approved: true }])
      expect(() => make([{ ...edit, ...fields }])).toThrow();
    expect(() => parseSourceProposal({ ...make([edit]), allowed: [path] })).toThrow();
  });
});
