import path from "node:path";
import { expect, it } from "vitest";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { createGate, useTempDir, waitFor } from "./helpers/temp-env.js";

it.each(["released", "failed", "aborted", "changed grant"])(
  "rechecks a project relay after native session cleanup (%s)", async outcome => {
    const root = useTempDir("kulo-resume-");
    const cwd = path.join(root, "project");
    const registry = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: path.join(root, ".kulo-env", "grants.json"), scratchRoot: path.join(root, "scratch"),
    });
    const grant = registry.authorize({ projectId: "project", operationId: "grant", path: cwd, create: true });
    const cleanup = createGate();
    let pipes = 0;
    const fake = createFakeAcpPipe({ onTurn: t => { t.emitText("OK"); t.finish("end_turn"); } });
    const env = new ExternalAgentService({
      envId: "local", rootDir: root, projectRegistry: registry,
      mainBrainToolHandler: async () => ({ ok: true }),
      pipeFactory: async options => {
        const pipe = await fake.pipeFactory(options);
        if (++pipes > 1) return pipe;
        return { ...pipe, cleanup: async () => { await cleanup.promise; return outcome !== "failed"; } };
      },
    });
    const request = (n: number, sessionId?: string): Extract<ExternalAgentRequest, { operation: "run" }> => ({
      operation: "run", binding: { kind: "antigravity", envId: "local", executable: process.execPath },
      taskId: "main-brain-conv-4", requestId: "turn-" + n, runEpoch: n, prompt: "turn " + n,
      cwd, readOnly: false, allowSubagents: false, timeoutMs: 10_000, ...(sessionId ? { sessionId } : {}),
      projectId: "project", directoryId: grant.directoryId, grantRevision: grant.revision,
      mainBrain: { mode: "main_brain", conversationId: 4, turnToken: "token-" + n, agentName: "Kulo", posture: "federated_os" },
    });
    try {
      await env.request(request(1));
      const previous = await waitFor(async () => {
        const r = await env.request({ operation: "inspect", runId: "turn-1" });
        return r.type === "run" && r.run.state === "completed" && r.run;
      }, 4000);
      expect(previous.sessionId).toBeTruthy();
      expect(previous.quiescent).toBe(false);
      const signal = new AbortController();
      const next = env.request(request(2, previous.sessionId), signal.signal).catch(e => e as Error);
      const competing = outcome === "released" ? env.request(request(3, previous.sessionId)).catch(e => e as Error) : undefined;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(pipes).toBe(1);
      if (outcome === "aborted") signal.abort();
      if (outcome === "changed grant") registry.authorize({ projectId: "project", operationId: "regrant", path: cwd });
      cleanup.resolve();
      const result = await next;
      if (outcome === "released") {
        expect(result).toMatchObject({ type: "run" });
        expect(await competing).toMatchObject({ message: expect.stringContaining("cleanup") });
        await waitFor(async () => {
          const r = await env.request({ operation: "inspect", runId: "turn-2" });
          return r.type === "run" && r.run.sessionId === previous.sessionId && r.run.state === "completed";
        }, 4000);
        expect(pipes).toBe(2);
      } else {
        if (outcome === "changed grant") expect(result).toMatchObject({ type: "run", run: { state: "failed" } });
        else expect(result).toMatchObject({ message: expect.stringContaining(outcome === "aborted" ? "aborted" : "cleanup") });
        expect(pipes).toBe(1);
      }
    } finally {
      cleanup.resolve();
      await env.close();
    }
  },
);
