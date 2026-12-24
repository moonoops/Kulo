import type { KuloHub } from "@kulo/hub";
import { EnvManager } from "../../packages/env/src/bridge.js";
import type {
  AgentTaskKind, ExternalAgentBinding, ExternalAgentKind, ExternalAgentRequest, ExternalAgentResponse,
  ExternalAgentRun, ExternalClientConnection, MAIN_BRAIN_SUPPORTED_KINDS, RolePreset, StagedWorkspaceDiffSummary,
} from "@kulo/protocol";
import { vi } from "vitest";
import { registerCleanup } from "./temp-env.js";

export interface MockExternalRunHelpers {
  req: Extract<ExternalAgentRequest, { operation: "run" }>;
  run: ExternalAgentRun;
  emitText: (text: string) => void;
  emitEvent: (type: ExternalAgentRun["events"][number]["type"], text: string) => void;
  requestPermission: (id: string, title: string, choices?: Array<{ id: string; label: string }>) => void;
  finish: (state?: "completed" | "failed" | "cancelled" | "uncertain", error?: string) => void;
  setStagedDiff: (diff: StagedWorkspaceDiffSummary, stagedCwd?: string) => void;
  callHubTool: (hub: KuloHub, name: string, args: Record<string, unknown>) => Promise<unknown>;
}

export interface InstallMockExternalWorkerOptions {
  kind?: ExternalAgentKind;
  /** Opt in only when the mock represents a client that confirmed the requested model. */
  confirmSelectedModel?: boolean;
  envId?: string;
  onRun?: (h: MockExternalRunHelpers) => void | Promise<void>;
  onCancel?: (run: ExternalAgentRun) => void;
  onRespond?: (run: ExternalAgentRun, permissionId: string, choiceId: string) => void;
  onDiff?: (taskId: string) => StagedWorkspaceDiffSummary | undefined;
  onApply?: (taskId: string, paths?: string[]) => { appliedAdded: string[]; appliedModified: string[]; appliedDeleted: string[]; cleanedUp: boolean };
}

export function defaultMockExternalClient(opts: {
  id?: string; kind?: ExternalAgentKind; envId?: string; verifiedAt?: number;
} = {}): ExternalClientConnection {
  const kind = opts.kind ?? "codex", envId = opts.envId ?? "local";
  return {
    id: opts.id ?? `${kind}:${envId}`,
    kind, envId, label: `${kind} (${envId})`, executable: process.execPath,
    verifiedAt: opts.verifiedAt ?? 1_700_000_000_000, updatedAt: 1_700_000_000_000,
    models: [{ id: "mock-model-default", name: "Mock Default", isDefault: true, efforts: ["low", "medium", "high"], effortCapability: "supported" }],
    capabilities: { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" },
  };
}

/** Synthetic verified chat connection, separate from legacy worker-only fixtures. */
export function mockChatClient(kind: typeof MAIN_BRAIN_SUPPORTED_KINDS[number] = "codex", envId = "local"): ExternalClientConnection {
  const client = defaultMockExternalClient({ kind, envId });
  return {
    ...client, version: "1.2.3", ...(kind === "codex" ? { accountRef: "c".repeat(64) } : {}),
    capabilities: { ...client.capabilities!, mainBrain: true },
  };
}

export const ALL_MOCK_TASK_KINDS: readonly AgentTaskKind[] = [
  "coding", "debugging", "review", "architecture", "design", "research", "writing",
];

export function defaultMockExternalRole(opts: {
  id?: string; kind?: ExternalAgentKind; envId?: string; clientId?: string;
  readOnly?: boolean; allowSubagents?: boolean; verifiedAt?: number; defaultFor?: AgentTaskKind[];
} = {}): RolePreset {
  const kind = opts.kind ?? "codex", envId = opts.envId ?? "local", verifiedAt = opts.verifiedAt ?? 1_700_000_000_000;
  return {
    id: opts.id ?? "coder",
    label: "External Coder",
    whenToUse: "Handles implementation, research, review, and automation tasks via external agent.",
    prompt: "Execute the assigned Kulo ticket accurately.",
    enabled: true,
    readOnly: Boolean(opts.readOnly),
    allowSubagents: opts.allowSubagents ?? true,
    provider: "native-client-only",
    modelId: "mock-model-default",
    thinkingLevel: "high",
    externalClientId: opts.clientId ?? `${kind}:${envId}`,
    external: { kind, envId, executable: process.execPath, verifiedAt },
    ...(opts.defaultFor ? { dispatchPolicy: { defaultFor: opts.defaultFor } } : {}),
  };
}

export function defaultMockRolesAndClients(opts: {
  envId?: string; kind?: ExternalAgentKind; roleId?: string; includeReadOnly?: boolean; defaultFor?: AgentTaskKind[];
} = {}) {
  const envId = opts.envId ?? "local", kind = opts.kind ?? "codex", roleId = opts.roleId ?? "coder";
  const client = defaultMockExternalClient({ kind, envId });
  const roles: Record<string, RolePreset> = {
    [roleId]: defaultMockExternalRole({ id: roleId, kind, envId, clientId: client.id, defaultFor: opts.defaultFor }),
    ...(opts.includeReadOnly ? {
      scout: {
        ...defaultMockExternalRole({ id: "scout", kind, envId, clientId: client.id, readOnly: true, allowSubagents: false }),
        label: "External Scout", dispatchPolicy: { defaultFor: [] },
      },
    } : {}),
  };
  return { roles, externalClients: { [client.id]: client } };
}

/** Installs deterministic mock ExternalAgent responses on EnvManager (single or all instances). */
export function installMockExternalWorker(hubOrOpts?: KuloHub | InstallMockExternalWorkerOptions, maybeOpts?: InstallMockExternalWorkerOptions) {
  const hasHub = Boolean(hubOrOpts && typeof hubOrOpts === "object" && "envManager" in hubOrOpts);
  const hub = hasHub ? (hubOrOpts as KuloHub) : undefined;
  const opts = (hasHub ? maybeOpts : (hubOrOpts as InstallMockExternalWorkerOptions | undefined)) ?? {};
  const runs = new Map<string, ExternalAgentRun>();
  const diffs = new Map<string, StagedWorkspaceDiffSummary>();

  const impl = async (envId: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
    if (req.operation === "detect" || req.operation === "probe" || req.operation === "prewarm") {
      const b: ExternalAgentBinding = "binding" in req ? req.binding : { kind: req.kind, envId };
      const c = defaultMockExternalClient({ kind: b.kind, envId: b.envId || envId });
      return {
        type: "detection",
        detection: {
          kind: b.kind, installed: true, authenticated: true, executable: b.executable ?? process.execPath,
          version: "0.2.0-mock", models: c.models,
          capabilities: c.capabilities!, capabilityHints: { nativeWebSearch: false, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
        },
      };
    }
    if (req.operation === "quota") {
      return { type: "quota", quota: { kind: req.binding.kind, status: "unavailable", checkedAt: Date.now(), details: [] } };
    }
    if (req.operation === "inspect") {
      const r = runs.get(req.runId);
      if (!r) throw new Error(`Unknown mock external run ${req.runId}`);
      const after = req.afterSequence ?? 0;
      return { type: "run", run: structuredClone({ ...r, events: r.events.filter((e) => e.sequence > after) }) };
    }
    if (req.operation === "cancel") {
      const r = runs.get(req.runId);
      if (!r) throw new Error(`Unknown mock external run ${req.runId}`);
      r.state = "cancelled";
      r.quiescent = true;
      opts.onCancel?.(r);
      return { type: "run", run: structuredClone(r) };
    }
    if (req.operation === "respond") {
      const r = runs.get(req.runId);
      if (!r) throw new Error(`Unknown mock external run ${req.runId}`);
      r.permissions = r.permissions.filter((p) => p.id !== req.permissionId);
      if (!r.permissions.length && r.state === "waiting") r.state = "running";
      opts.onRespond?.(r, req.permissionId, req.choiceId);
      return { type: "run", run: structuredClone(r) };
    }
    if (req.operation === "diff") {
      const d = opts.onDiff?.(req.taskId) ?? diffs.get(req.taskId) ?? { hasChanges: false, added: [], modified: [], deleted: [], unifiedPreview: "", diff: "" };
      return { type: "diff", diff: d };
    }
    if (req.operation === "apply") {
      const a = opts.onApply?.(req.taskId, req.paths) ?? { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
      return { type: "apply", applied: a };
    }
    if (req.operation === "close") {
      const r = runs.get(req.runId);
      if (r) { r.quiescent = true; if (r.state === "running" || r.state === "starting") r.state = "cancelled"; }
      return { type: "run", run: structuredClone(r ?? { id: req.runId, taskId: req.runId, runEpoch: 1, kind: opts.kind ?? "codex", state: "cancelled", text: "", events: [], permissions: [], nextSequence: 1, quiescent: true }) };
    }
    const existing = runs.get(req.requestId);
    if (existing) return { type: "run", run: structuredClone(existing) };

    const run: ExternalAgentRun = {
      id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
      ...(opts.confirmSelectedModel && req.modelId ? { confirmedModelId: req.modelId } : {}),
      sessionId: req.sessionId ?? `mock-sess-${req.taskId}-${req.runEpoch}`, state: "running",
      phase: "investigating", text: "", events: [{ sequence: 1, at: Date.now(), type: "state", text: "Task accepted" }],
      permissions: [], nextSequence: 2, quiescent: false,
    };
    runs.set(req.requestId, run);
    const helpers: MockExternalRunHelpers = {
      req, run,
      emitText: (txt) => {
        run.text = (run.text + txt).slice(-256_000);
        run.events.push({ sequence: run.nextSequence++, at: Date.now(), type: "message", text: txt });
      },
      emitEvent: (type, text) => {
        if (type === "message") return helpers.emitText(text);
        run.events.push({ sequence: run.nextSequence++, at: Date.now(), type, text });
      },
      requestPermission: (id, title, choices = [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }]) => {
        run.state = "waiting";
        run.phase = "waiting_permission";
        run.permissions.push({ id, title, choices });
        run.events.push({ sequence: run.nextSequence++, at: Date.now(), type: "permission", text: title });
      },
      finish: (state = "completed", error) => {
        run.state = state;
        run.quiescent = true;
        if (error) run.error = error;
        run.events.push({ sequence: run.nextSequence++, at: Date.now(), type: state === "failed" ? "error" : "state", text: error ?? state });
      },
      setStagedDiff: (diff, stagedCwd) => {
        run.stagedDiff = diff;
        if (stagedCwd) run.stagedCwd = stagedCwd;
        diffs.set(req.taskId, diff);
      },
      callHubTool: (targetHub, name, args) =>
        targetHub._rt.externalRuntime.createToolHandler()({ envId, runId: run.id, taskId: run.taskId, runEpoch: run.runEpoch, name, args }),
    };
    queueMicrotask(async () => {
      if (opts.onRun) await opts.onRun(helpers);
      else { helpers.emitText("Mock external run completed."); helpers.finish("completed"); }
    });
    return { type: "run", run: structuredClone(run) };
  };

  const spy = hub ? vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(impl)
    : vi.spyOn(EnvManager.prototype, "requestExternalAgent").mockImplementation(impl);
  registerCleanup(() => spy.mockRestore());
  return { spy, runs, diffs };
}
