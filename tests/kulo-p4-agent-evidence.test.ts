import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { connectAcp, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { connectClaude } from "../packages/env/src/external-agent-claude.js";
import * as E from "../packages/env/src/external-agent-evidence.js";
import type { StoredRun } from "../packages/env/src/external-agent-persist.js";
import { isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { arbitrateCapabilities } from "../packages/hub/src/capability-arbitrator.js";
import { withoutAccountRef } from "../packages/hub/src/external-client-evidence.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
const observedModel = "observed-model", requestedModel = "requested-model";
const binding = { kind: "codex", envId: "local", executable: process.execPath } as const;
const baseCaps: P.ExternalAgentCapabilities = {
  mainBrain: true, models: true, resume: true, permissions: true, cancel: true, collaboration: true, terminalEvidence: "native",
};
function data(kind: P.ExternalAgentKind = "codex") {
  const req: Run = {
    operation: "run", taskId: "fixture", requestId: "task-1", runEpoch: 1, cwd: useTempDir("kulo-p4-evidence-"),
    binding: { ...binding, kind }, readOnly: true, allowSubagents: false, timeoutMs: 4000,
    prompt: "task", modelId: requestedModel,
  };
  const stored: StoredRun = {
    cwd: req.cwd, executable: process.execPath, fingerprint: "opaque", version: 1, readOnly: true,
    run: { id: req.requestId, taskId: req.taskId, runEpoch: 1, kind, state: "completed", text: "done", permissions: [], events: [], nextSequence: 1 },
    evidence: E.initialEvidence(req, process.execPath),
  };
  return { req, stored };
}

function fakeContext(kind: P.ExternalAgentKind) {
  const { req, stored } = data(kind);
  const fake = createFakeAcpPipe({
    handlers: { initialize: () => ({
      protocolVersion: 1, agentInfo: { name: "fixture", version: "test-v1" },
      agentCapabilities: { promptCapabilities: { image: false }, mcpCapabilities: { http: true } },
    }) },
    configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: observedModel,
      options: [{ value: observedModel, name: "Current" }] }],
    onTurn: t => { t.emitText("ok"); t.finish(); },
  });
  const complete = vi.fn();
  const ctx: ExternalDriverContext = {
    binding: req.binding, executable: process.execPath, cwd: req.cwd, timeoutMs: 4000, prompt: "hello", readOnly: true,
    controlRoot: join(req.cwd, "control"), servers: [], pipe: fake.pipeFactory, permission: async () => "deny",
    event: vi.fn(), session: vi.fn(), submitted: vi.fn(), complete,
    observe: ev => E.recordNativeIdentity(stored, ev),
  };
  return { ctx, stored, fake, complete };
}

describe("per-client capability observations", () => {
  it.each(["antigravity", "hermes", "openclaw", "dsh", "opencode", "acp"] as const)(
    "observes %s ACP version and session model independently of the requested model", async kind => {
      const { ctx, stored, complete } = fakeContext(kind);
      const result = await connectAcp(ctx, false);
      registerCleanup(() => result.driver.close());
      await waitFor(() => complete.mock.calls.length > 0, 4000);
      expect(complete.mock.calls[0]?.[0]).toBe("completed");
      expect(stored.evidence).toMatchObject({
        source: "acp", mode: "read_only", version: "test-v1", modelId: observedModel, deviceId: binding.envId,
      });
      expect(stored.evidence!.accountRef).toBeUndefined();
      expect(stored.run.confirmedModelId).toBeUndefined();
      expect(result.capabilityHints).toMatchObject({ httpMcp: true, imageInput: false });
      E.recordCompletion(stored, false, false);
      expect(Object.keys(stored.evidence!.verified)).toEqual(["execute"]);
    },
  );

  it("records Claude Code's SDK result and drops ambiguous multi-model runs from reuse", async () => {
    const { ctx, stored, complete } = fakeContext("claude-code");
    const query = (({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const input = prompt[Symbol.asyncIterator]().next();
      return {
        initializationResult: async () => ({}), supportedModels: async () => [{ value: "default", displayName: "Default" }],
        close: () => {}, interrupt: async () => {},
        async *[Symbol.asyncIterator]() {
          await input;
          yield { type: "system", subtype: "init", claude_code_version: "fixture-1" };
          yield { type: "assistant", message: { model: observedModel, content: [{ type: "text", text: "received" }] } };
          yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" };
        },
      };
    }) as unknown as Parameters<typeof connectClaude>[2];
    const result = await connectClaude(ctx, false, query);
    registerCleanup(() => result.driver.close());
    await waitFor(() => complete.mock.calls.length > 0, 4000);
    expect(complete.mock.calls[0]?.[0]).toBe("completed");
    expect(stored.evidence).toMatchObject({ source: "claude_sdk", modelId: observedModel, version: "fixture-1" });
    E.recordNativeIdentity(stored, { modelId: "different-model" });
    expect(stored.evidence!.modelId).toBeUndefined();
    expect(stored.evidence!.mixed).toBe(true);
  });

  it("can only attach evidence to the exact active account, executable, device, native model, version and mode", () => {
    const { stored } = data();
    const accountRef = "a".repeat(64);
    const det: P.ExternalAgentDetection = {
      ...binding, installed: true, authenticated: true, accountRef, version: "1.0.0", capabilities: baseCaps,
      models: [{ id: observedModel, name: "A" }, { id: requestedModel, name: "B" }],
    };
    expect(stored.evidence!.modelId).toBeUndefined();
    E.recordNativeIdentity(stored, { modelId: observedModel, version: "1.0.0" });
    E.recordCompletion(stored, true, true);
    E.attachMatchingHistory(det, binding, [stored]);
    expect(det.models[0]!.observations).toBeUndefined();
    E.recordNativeIdentity(stored, { accountRef });
    for (const patch of [{ authenticated: false }, { version: "2.0" }, { accountRef: "b".repeat(64) }, { executable: "/other" }, { error: "expired" }]) {
      const d = { ...structuredClone(det), ...patch };
      E.attachMatchingHistory(d, binding, [stored]);
      expect(d.models[0]!.observations).toBeUndefined();
    }
    E.attachMatchingHistory(det, { ...binding, envId: "remote" }, [stored]);
    E.attachMatchingHistory(det, { ...binding, agentRef: "other" }, [stored]);
    expect(det.models[0]!.observations).toBeUndefined();
    E.attachMatchingHistory(det, binding, [stored]);
    expect(det.models[1]!.observations).toBeUndefined();
    expect(det.models[0]!.observations).toEqual([{ mode: "read_only", verified: {
      execute: expect.any(Number), resume: expect.any(Number), attachments: expect.any(Number),
    } }]);
    expect(JSON.stringify(det.models)).not.toContain(accountRef);
    expect(isExternalAgentResponse({ type: "detection", detection: det })).toBe(true);
    const observation = det.models[0]!.observations![0]!;
    Object.assign(observation.verified, { unknown: 123 });
    expect(isExternalAgentResponse({ type: "detection", detection: det })).toBe(false);
  });

  it("does not claim a supported chat or duplicate native tools after permissions or transport change", () => {
    const client = { ...binding, id: "codex:local", version: "1", verifiedAt: 1, updatedAt: 1, capabilities: baseCaps,
      models: [{ id: observedModel, name: "A" }] };
    expect(P.canUseExternalChat(withoutAccountRef(client))).toBe(false);
    expect(P.verifiedChatModel(client, { clientId: client.id, provider: "acp:codex", modelId: observedModel })).toBe(false);
    const opts: P.CapabilityArbitrationInput = {
      kind: "hermes", scope: "main", posture: "federated_os", nativeWebSearch: true,
      host: { memoryEnabled: true, allowCollab: true, hasConnections: true, hasSkills: true, androidOnline: true, browserEnabled: true, desktopEnabled: true },
    };
    expect(arbitrateCapabilities(opts).enabledMcpTools).not.toContain("kulo_web");
    expect(arbitrateCapabilities({ ...opts, httpMcp: false })).toMatchObject({
      enabledMcpTools: [], suppressedReasons: { kulo_dispatch: "http_mcp_unavailable" },
    });
  });
});
