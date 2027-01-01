import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { ExternalAgentToolError } from "./external-agent-tools.js";
import { sha256Hex, stagedInfoOf } from "./ticket-card-view.js";
import { isInsideDir, pathApiForPlatform } from "./ticket-dispatch.js";

type Ticket = Readonly<P.TicketRecord>;

/** Use the same draft identity for live submissions and delayed receipts.
 * Never substitute the live project for an unconfirmed staged workspace. */
export function reportDraft(t: Ticket, raw: string, platform?: string) {
  const api = pathApiForPlatform(platform);
  const staged = stagedInfoOf(t);
  const scratch = t.scratchDir && api.isAbsolute(raw) && isInsideDir(api, t.scratchDir, raw);
  const allowedRoot = scratch ? t.scratchDir
    : staged.kind === "external" ? (staged.active ? staged.stagedCwd : undefined) : t.workspaceDir;
  if (!allowedRoot) throw new ExternalAgentToolError("artifact_workspace_unavailable", "未确认本次任务的暂存目录，无法提交文件。");
  const resolvedPath = api.resolve(allowedRoot, raw);
  if (t.executionRoute && t.scratchDir && isInsideDir(api, api.join(t.scratchDir, "inputs"), resolvedPath)) {
    throw new ExternalAgentToolError("report_input_forbidden", "输入材料只能读取，不能作为生成的成果提交。");
  }
  return { allowedRoot, resolvedPath };
}

/** An outbox belongs to Env, not to the worker. Never open a path supplied by a peer. */
export async function readPendingFile(
  manager: Pick<EnvManager, "requestExternalAgent">, t: Ticket,
  report: P.ExternalAgentPendingReport, fileIndex: number, checkGrant: () => Promise<unknown>, signal?: AbortSignal,
) {
  const runId = t.externalExecution?.runId;
  const file = report.files?.[fileIndex];
  if (!runId || !file || !Number.isSafeInteger(file.size) || file.size < 1 ||
      file.size > P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES || !/^[0-9a-f]{64}$/.test(file.sha256)) {
    throw new Error("离线交卷文件快照信息无效。");
  }
  const bytes = Buffer.alloc(file.size);
  for (let offset = 0; offset < file.size; offset += P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const res = await manager.requestExternalAgent(t.envId, {
      operation: "read_report_file", runId, taskId: t.id, runEpoch: t.runEpoch,
      reportId: report.reportId, fileIndex, offset,
    }, signal);
    signal?.throwIfAborted();
    await checkGrant();
    const expected = Math.min(P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES, file.size - offset);
    if (res.type !== "report_file" || res.offset !== offset || typeof res.data !== "string"
        || res.data.length !== Math.ceil(expected / 3) * 4 || bytes.write(res.data, offset, expected, "base64") !== expected
        || bytes.toString("base64", offset, offset + expected) !== res.data) {
      throw new Error("离线交卷文件快照分块无效。");
    }
  }
  if (sha256Hex(bytes) !== file.sha256) throw new Error("离线交卷文件快照校验失败。");
  return bytes;
}
