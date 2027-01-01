import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { buildOfflineReport, type StoredRun } from "../packages/env/src/external-agent-persist.js";
import { sha256 } from "../packages/env/src/external-agent-rpc.js";
import { isExternalAgentRequest, isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

const chunk = 256 * 1024;
function fixture() {
  const root = useTempDir("report-file"), cwd = path.join(root, "scratch", "work");
  const store = path.join(root, ".kulo-env", "external-agents");
  const bytes = Buffer.alloc(chunk + 3, 123);
  const original = path.join(cwd, "draft.html");
  writeFile(original, bytes);
  const st: StoredRun = {
    version: 1, cwd, readOnly: false, fingerprint: "fixture", executable: "acp",
    run: { id: "run-one", taskId: "task-one", runEpoch: 3, kind: "acp", state: "completed", quiescent: true,
      text: "", permissions: [], nextSequence: 1, events: [] },
  };
  const { entry } = buildOfflineReport(st, store, { state: "ready", summary: "draft", files: [{ path: "draft.html" }] }, () => false, x => x);
  st.pendingReports = [entry];
  const file = entry.files![0]!;
  const receipt = path.join(store, sha256(st.run.id) + ".json");
  const save = () => writeJson(receipt, st);
  save();
  fs.unlinkSync(original);
  const request = {
    operation: "read_report_file" as const, taskId: st.run.taskId, runId: st.run.id,
    runEpoch: st.run.runEpoch, reportId: entry.reportId, fileIndex: 0, offset: 0,
  };
  return { root, st, file, save, bytes, request, receipt };
}

async function local(root: string) {
  const manager = new EnvManager({ localRootDir: root });
  registerCleanup(() => manager.close());
  await manager.start();
  return manager;
}

describe("offline external report file RPC", () => {
  it("carries the public selection through the offline outbox without broadening another file's grant", () => {
    const { root, st } = fixture();
    const dir = path.join(root, ".kulo-env", "external-agents");
    writeFile(path.join(st.cwd, "final.txt"), "public");
    writeFile(path.join(st.cwd, "notes.txt"), "private");
    const args = { state: "ready", summary: "review only", public_text: "share",
      files: [{ path: "final.txt", public: true, caption: "final" }, { path: "notes.txt" }] };
    const { entry } = buildOfflineReport(st, dir, args, () => false, x => x);
    expect(entry.publicText).toBe("share");
    expect(entry.files?.map(f => f.public)).toEqual([true, undefined]);
    const response = { type: "run", run: { ...st.run, pendingReports: [entry] } };
    expect(isExternalAgentResponse(response)).toBe(true);
    expect(() => buildOfflineReport(st, dir, { ...args, state: "blocked" }, () => false, x => x)).toThrow();
    expect(() => buildOfflineReport(st, dir, { ...args, public_text: "a".repeat(4001) }, () => false, x => x)).toThrow();
  });

  it("reads a pending snapshot after restart using only its run and report identity", async () => {
    const { root, bytes, request } = fixture();
    const env = await local(root);
    const first = await env.requestExternalAgent("local", request);
    expect(first).toEqual({ type: "report_file", offset: 0, data: bytes.subarray(0, chunk).toString("base64") });
    expect(await env.requestExternalAgent("local", { ...request, offset: chunk }))
      .toEqual({ type: "report_file", offset: chunk, data: bytes.subarray(chunk).toString("base64") });
  });

  it("does not trust persisted paths on acknowledgement", async () => {
    const { root, file, request, save } = fixture();
    const outside = path.join(root, "unrelated");
    writeFile(outside, "unchanged");
    file.snapshotPath = outside;
    save();
    const env = await local(root);
    await env.requestExternalAgent("local", { operation: "inspect", runId: request.runId, ackReportIds: [request.reportId] });
    expect(fs.existsSync(outside)).toBe(true);
  });

  it("restricts the request shape and canonical Base64 response to exactly one bounded range", () => {
    const { request } = fixture();
    expect(isExternalAgentRequest(request)).toBe(true);
    for (const change of [
      { taskId: undefined }, { runEpoch: 0 }, { fileIndex: 16 }, { fileIndex: -1 }, { offset: -1 }, { offset: 0.5 },
      { offset: P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES }, { path: "/private" }, { reportId: "../../outside" }, { size: 1 },
    ]) expect(isExternalAgentRequest({ ...request, ...change })).toBe(false);
    const response = { type: "report_file", data: "YQ==", offset: 0 };
    expect(isExternalAgentResponse(response)).toBe(true);
    for (const data of ["", "YQ", "YQ==\n", "YQ===", "YR==", Buffer.alloc(chunk + 1).toString("base64")]) {
      expect(isExternalAgentResponse({ ...response, data })).toBe(false);
    }
    expect(isExternalAgentResponse({ ...response, path: "/private" })).toBe(false);
    expect(isExternalAgentResponse({ ...response, offset: P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES - 1, data: "YWI=" })).toBe(false);
  });

  it("refuses a different task, epoch, report, file, EOF, revoked grant and an aborted read", async () => {
    const { root, request, bytes } = fixture();
    const env = await local(root);
    for (const change of [
      { runId: "absent" }, { taskId: "other" }, { runEpoch: 4 }, { reportId: "outbox-" + "0".repeat(20) },
      { fileIndex: 1 }, { offset: bytes.length },
    ]) await expect(env.requestExternalAgent("local", { ...request, ...change })).rejects.toThrow();
    await expect(env.requestExternalAgent("local", request, AbortSignal.abort())).rejects.toThrow("aborted");
    const revoked = fixture();
    revoked.st.projectId = "revoked";
    revoked.st.grantRevision = 1;
    revoked.save();
    const second = await local(revoked.root);
    await expect(second.requestExternalAgent("local", revoked.request)).rejects.toThrow("revoked");
  });

  it("rejects a malformed or over-budget stored report, including otherwise valid file indices", async () => {
    for (const size of [-1, P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES + 1, P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES]) {
      const { root, request, st, file, save } = fixture();
      st.pendingReports![0]!.files!.push({ ...file, size }, { ...file, size: P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES });
      save();
      const env = await local(root);
      await expect(env.requestExternalAgent("local", request)).rejects.toThrow("unavailable");
    }
  });

  it("does not mix bytes from a replacement between verified chunks", async () => {
    const { root, request, file, bytes } = fixture();
    const env = await local(root);
    expect((await env.requestExternalAgent("local", request)).type).toBe("report_file");
    fs.renameSync(file.snapshotPath, file.snapshotPath + ".old");
    writeFile(file.snapshotPath, Buffer.alloc(bytes.length, 42), 0o600);
    await expect(env.requestExternalAgent("local", { ...request, offset: chunk })).rejects.toThrow("unavailable");
  });

  it.each(["symlink", "directory", "hardlink", "changed", "renamed"] as const)(
    "refuses %s substitution during retrieval and ACK cleanup", async kind => {
      const { root, request, bytes, file, save } = fixture();
      const target = file.snapshotPath, dir = path.dirname(target), other = path.join(root, "other");
      if (kind === "directory") {
        fs.renameSync(dir, other);
        fs.symlinkSync(other, dir, "dir");
      } else if (kind === "symlink") {
        fs.renameSync(target, other);
        fs.symlinkSync(other, target);
      } else if (kind === "hardlink") fs.linkSync(target, other);
      else if (kind === "changed") fs.writeFileSync(target, Buffer.alloc(bytes.length, 42));
      else {
        file.snapshotPath = target + "-unexpected";
        fs.renameSync(target, file.snapshotPath);
        save();
      }
      const env = await local(root);
      await expect(env.requestExternalAgent("local", request)).rejects.toThrow("unavailable");
      await env.requestExternalAgent("local", { operation: "inspect", runId: request.runId, ackReportIds: [request.reportId] });
      expect(fs.existsSync(file.snapshotPath)).toBe(true);
    },
  );

  it("keeps the snapshot retrievable on failed ACK persistence, then drops it durably once", async () => {
    const { root, request, file, receipt } = fixture();
    const manager = await local(root);
    const ack = { operation: "inspect" as const, runId: request.runId, ackReportIds: [request.reportId] };
    fs.renameSync(receipt, receipt + ".bak");
    fs.mkdirSync(receipt);
    await expect(manager.requestExternalAgent("local", ack)).rejects.toThrow();
    fs.rmdirSync(receipt);
    fs.renameSync(receipt + ".bak", receipt);
    expect(fs.existsSync(file.snapshotPath)).toBe(true);
    expect((await manager.requestExternalAgent("local", request)).type).toBe("report_file");
    await manager.requestExternalAgent("local", ack);
    expect(fs.existsSync(file.snapshotPath)).toBe(false);
    expect(await manager.requestExternalAgent("local", ack)).toMatchObject({ type: "run", run: { state: "completed" } });
    await manager.close();
    const restored = await local(root);
    await expect(restored.requestExternalAgent("local", request)).rejects.toThrow("unavailable");
  });

  it("retrieves the original snapshot over the authenticated peer socket until acknowledged", async () => {
    const { root, request, bytes, file } = fixture();
    const host = await createEnvWsHost({ peer: "fixture" }, { workerEnvIds: ["peer"] });
    await startEnvAgent({ rootDir: root, envId: "peer", authToken: "fixture", hubUrl: host.url, reconnect: false });
    expect(host.manager.getEnvDescriptor("peer")?.capabilities).toContain(P.EXTERNAL_AGENT_REPORT_FILE_CAPABILITY);
    const parts: Buffer[] = [];
    for (const offset of [0, chunk]) {
      const r = await host.manager.requestExternalAgent("peer", { ...request, offset });
      if (r.type !== "report_file") throw new Error("Missing snapshot");
      expect(r.offset).toBe(offset);
      parts.push(Buffer.from(r.data, "base64"));
    }
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
    await host.manager.requestExternalAgent("peer", { operation: "inspect", runId: request.runId, ackReportIds: [request.reportId] });
    expect(fs.existsSync(file.snapshotPath)).toBe(false);
    await expect(host.manager.requestExternalAgent("peer", request)).rejects.toThrow("unavailable");
  });

  it("does not send to an old Env and rejects a mismatched range on a current one", async () => {
    const { request } = fixture();
    const host = await createEnvWsHost({ peer: "fixture" }, { workerEnvIds: ["peer"] });
    const old = await host.connect("peer", "fixture", ["external-agents"]);
    await expect(host.manager.requestExternalAgent("peer", request)).rejects.toThrow("update");
    expect(old.messages.some(m => m.type === "hub.external_agent_request")).toBe(false);
    const current = await host.connect("peer", "fixture", ["external-agents", P.EXTERNAL_AGENT_REPORT_FILE_CAPABILITY]);
    const pending = host.manager.requestExternalAgent("peer", request);
    const message = await current.waitForJson<{ requestId: string }>(m => m.type === "hub.external_agent_request");
    current.send({ type: "env.external_agent_result", requestId: message.requestId, result: { type: "report_file", offset: 1, data: "YQ==" } });
    await expect(pending).rejects.toThrow("Invalid external agent response");
  });
});
