import { defineExtension, type Extension, type ToolRegistration, type Wrap } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExecutionTrustMode } from "@kulo/protocol";

export const ORCHESTRATOR_DEFAULT_BASH_TIMEOUT_SECONDS = 60;
export const ORCHESTRATOR_MAX_BASH_TIMEOUT_SECONDS = 300;
export const TRUSTED_ORCHESTRATOR_DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const TRUSTED_ORCHESTRATOR_MAX_BASH_TIMEOUT_SECONDS = 600;
export const DEFAULT_WORKER_SHELL_TIMEOUT_SECONDS = 120;
export const MAX_WORKER_SHELL_TIMEOUT_SECONDS = 1800;
export const MIN_SHELL_TIMEOUT_SECONDS = 1;
export const BASH_TIMING_DIAGNOSTIC_THRESHOLD_MS = 10_000;

export type ShellRole = "orchestrator" | "worker";
export type ShellTimeoutPolicy = {
  readonly defaultSeconds: number;
  readonly minSeconds: number;
  readonly maxSeconds: number;
};

export function resolveShellTimeoutPolicy(role: ShellRole, trusted: boolean): ShellTimeoutPolicy {
  if (role === "worker") {
    return {
      defaultSeconds: DEFAULT_WORKER_SHELL_TIMEOUT_SECONDS,
      minSeconds: MIN_SHELL_TIMEOUT_SECONDS,
      maxSeconds: MAX_WORKER_SHELL_TIMEOUT_SECONDS,
    };
  }
  return {
    defaultSeconds: trusted
      ? TRUSTED_ORCHESTRATOR_DEFAULT_BASH_TIMEOUT_SECONDS
      : ORCHESTRATOR_DEFAULT_BASH_TIMEOUT_SECONDS,
    minSeconds: MIN_SHELL_TIMEOUT_SECONDS,
    maxSeconds: trusted
      ? TRUSTED_ORCHESTRATOR_MAX_BASH_TIMEOUT_SECONDS
      : ORCHESTRATOR_MAX_BASH_TIMEOUT_SECONDS,
  };
}

export interface WorkerBashWrapOptions {
  now?: () => number;
  slowThresholdMs?: number;
}

export interface OrchestratorBashWrapOptions extends WorkerBashWrapOptions {
  getExecutionTrustMode: () => ExecutionTrustMode;
}

type ShellWrapOptions =
  | ({ role: "orchestrator" } & OrchestratorBashWrapOptions)
  | ({ role: "worker" } & WorkerBashWrapOptions);

type ShellToolName = "bash" | "powershell";

const SHELL_GUIDANCE = {
  bash: {
    commandDescription: "Bash command to execute",
    detachedHint: "nohup CMD > LOG 2>&1 &",
    cleanupTarget: "process group",
  },
  powershell: {
    commandDescription: "PowerShell command to execute",
    detachedHint: "Start-Process or Start-Job",
    cleanupTarget: "process tree",
  },
} as const;

const LEGACY_TIMEOUT_DESCRIPTION = /\s*(?:Optionally provide a timeout in seconds\.?|(?:Timeout in seconds\s*)?\((?:optional,\s*)?no default timeout\)\.?|(?:There is\s+)?no default timeout\.?)/gi;

function timeoutDescription(role: ShellRole): string {
  const standard = resolveShellTimeoutPolicy(role, false);
  if (role === "worker") {
    return `Timeout in seconds (optional, default ${standard.defaultSeconds}s, max ${standard.maxSeconds}s, range ${standard.minSeconds}–${standard.maxSeconds}s).`;
  }
  const trusted = resolveShellTimeoutPolicy(role, true);
  return `Timeout in seconds (optional). Sandboxed mode defaults to ${standard.defaultSeconds}s with a ${standard.maxSeconds}s maximum. Trusted mode defaults to ${trusted.defaultSeconds}s with a ${trusted.maxSeconds}s maximum. Minimum ${standard.minSeconds}s in both modes.`;
}

function describeShell(original: string, timeout: string, detached: string): string {
  const description = original.replace(LEGACY_TIMEOUT_DESCRIPTION, "").trim();
  return [
    description,
    description.includes(timeout) ? "" : timeout,
    description.includes(detached) ? "" : detached,
  ].filter(Boolean).join("\n");
}

type EffectiveTimeout =
  | { seconds: number; clamped: false }
  | { seconds: number; clamped: true; from: unknown };

function clampTimeout(raw: unknown, policy: ShellTimeoutPolicy): EffectiveTimeout {
  if (raw === undefined) return { seconds: policy.defaultSeconds, clamped: false };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { seconds: policy.defaultSeconds, clamped: true, from: raw };
  }
  const seconds = Math.min(policy.maxSeconds, Math.max(policy.minSeconds, raw));
  return raw === seconds ? { seconds, clamped: false } : { seconds, clamped: true, from: raw };
}

function timeoutFields(timeout: EffectiveTimeout, policy: ShellTimeoutPolicy): string {
  const field = `timeout=${timeout.seconds}s`;
  if (!timeout.clamped) return field;
  return `${field} timeout_clamped=${formatClampedValue(timeout.from)}->${timeout.seconds}s max=${policy.maxSeconds}s`;
}

function formatClampedValue(value: unknown): string {
  try {
    return String(value).replaceAll("\r", "\\r").replaceAll("\n", "\\n");
  } catch {
    return "<invalid>";
  }
}

function isTimeoutError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "timeout" ||
    error instanceof Error && /^Command timed out after\b/i.test(error.message);
}

function wrapShellTool(name: ShellToolName, options: ShellWrapOptions): Wrap<ToolRegistration> {
  const guidance = SHELL_GUIDANCE[name];
  // Registry resolution can repeat between model requests. Only execute reads the current trust mode.
  const timeout = timeoutDescription(options.role);
  const detached = `For detached work, use \`${guidance.detachedHint}\`. Timeout or cleanup terminates the ${guidance.cleanupTarget}.`;
  const parameters = obj({
    command: str({ description: guidance.commandDescription }),
    timeout: opt(num({ description: timeout })),
  }, { open: true });
  const now = options.now ?? Date.now;
  const slowThresholdMs = options.slowThresholdMs ?? BASH_TIMING_DIAGNOSTIC_THRESHOLD_MS;

  return {
    tool: name,
    wrap(tool: ToolRegistration): ToolRegistration {
      return {
        ...tool,
        description: describeShell(tool.description, timeout, detached),
        parameters,
        async execute(args, api, context) {
          const trusted = options.role === "orchestrator" && options.getExecutionTrustMode() === "trusted";
          const policy = resolveShellTimeoutPolicy(options.role, trusted);
          const effective = clampTimeout((args as { timeout?: unknown } | undefined)?.timeout, policy);
          const effectiveArgs = { ...(args as object), timeout: effective.seconds };
          const startedAt = now();
          const elapsed = () => Math.max(0, Math.round(now() - startedAt));

          let result;
          try {
            result = await tool.execute(effectiveArgs, api, context);
          } catch (error) {
            try {
              if (!context.abortSignal?.aborted && isTimeoutError(error)) {
                const durationMs = elapsed();
                api.diagnostic({
                  severity: "info",
                  code: "bash_timing",
                  message: `[KULO_BASH timed_out elapsed=${durationMs}ms ${timeoutFields(effective, policy)} detached_hint="${guidance.detachedHint}"]`,
                });
              }
            } catch { /* Preserve the shell's original error if reporting fails. */ }
            throw error;
          }

          const durationMs = elapsed();
          if (result.structuredOutput !== undefined && (durationMs >= slowThresholdMs || effective.clamped)) {
            const exitCode = (result.structuredOutput as { exitCode?: unknown } | null)?.exitCode;
            const exit = typeof exitCode === "number" ? ` exit=${exitCode}` : "";
            api.diagnostic({
              severity: "info",
              code: effective.clamped ? "bash_timeout_clamped" : "bash_timing",
              message: `[KULO_BASH elapsed=${durationMs}ms ${timeoutFields(effective, policy)}${exit}]`,
            });
          }
          return result;
        },
      };
    },
  };
}

export function createOrchestratorBashWrapExtension(options: OrchestratorBashWrapOptions): Extension {
  const settings = { ...options, role: "orchestrator" } as const;
  return defineExtension({
    name: "kulo-orchestrator-bash",
    wraps: [wrapShellTool("bash", settings), wrapShellTool("powershell", settings)],
  });
}

export function createWorkerBashWrapExtension(options: WorkerBashWrapOptions = {}): Extension {
  const settings = { ...options, role: "worker" } as const;
  return defineExtension({
    name: "kulo-worker-bash",
    wraps: [wrapShellTool("bash", settings), wrapShellTool("powershell", settings)],
  });
}
