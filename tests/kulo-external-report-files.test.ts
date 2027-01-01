import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { readPendingFile, reportDraft } from "../packages/hub/src/external-report-files.js";

const t = {
  id: "ticket", runEpoch: 2, envId: "peer", workspaceDir: "/project", scratchDir: "/scratch",
  externalExecution: { runId: "run", workspaceMode: "direct" },
} as P.TicketRecord;
const bytes = Buffer.alloc(P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES + 9, 0x8c);
const report: P.ExternalAgentPendingReport = {
  reportId: "outbox-1234567890abcdef1234", state: "ready", summary: "ready", at: 1,
  files: [{ originalPath: "result.html", snapshotPath: "/must-not-be-sent", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") }],
};
const chunk = (offset: number) => ({
  type: "report_file" as const, offset, data: bytes.subarray(offset, offset + P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES).toString("base64"),
});

it("uses only the bound run and pending file index, rechecks grant after every chunk and compares the assembled digest", async () => {
  const check = vi.fn(async () => undefined);
  const requests = vi.fn(async (_env: string, req: P.ExternalAgentRequest) => {
    if (req.operation !== "read_report_file") throw Error("wrong operation");
    expect(req).toEqual({ operation: "read_report_file", taskId: "ticket", runEpoch: 2, runId: "run",
      reportId: report.reportId, fileIndex: 0, offset: check.mock.calls.length * P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES });
    return chunk(req.offset);
  });
  const received = await readPendingFile({ requestExternalAgent: requests }, t, report, 0, check);
  expect(received.equals(bytes)).toBe(true);
  expect(check).toHaveBeenCalledTimes(2);
  expect(requests).toHaveBeenCalledTimes(2);
});

it.each(["offset", "short", "overflow", "digest", "revoked", "aborted"])("never accepts a broken response (%s)", async variant => {
  const controller = new AbortController();
  const read = vi.fn(async (_env: string, req: P.ExternalAgentRequest) => {
    if (req.operation !== "read_report_file") throw Error("wrong operation");
    const part = chunk(req.offset);
    if (variant === "offset") part.offset += 1;
    if (variant === "short") part.data = part.data.slice(4);
    if (variant === "overflow") part.data += "AAAA";
    if (variant === "digest") part.data = "AAAA" + part.data.slice(4);
    if (variant === "aborted") controller.abort();
    return part;
  });
  const check = async () => { if (variant === "revoked") throw new Error("revoked"); };
  await expect(readPendingFile({ requestExternalAgent: read }, t, report, 0, check, controller.signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(variant === "digest" ? 2 : 1);
});

it("binds the same preview path during prompt delivery and catch-up, including scratch and Windows paths", () => {
  expect(reportDraft(t, "result.html")).toEqual({ allowedRoot: "/project", resolvedPath: "/project/result.html" });
  expect(reportDraft(t, "/scratch/result.html").allowedRoot).toBe("/scratch");
  expect(reportDraft({ ...t, workspaceDir: "C:\\app", scratchDir: "D:\\tmp" }, "file.html", "win32").resolvedPath).toBe("C:\\app\\file.html");
  const staged = { ...t, externalExecution: { ...t.externalExecution!, workspaceMode: "staged" as const } };
  expect(() => reportDraft(staged, "result.html")).toThrow(/暂存目录/);
});
