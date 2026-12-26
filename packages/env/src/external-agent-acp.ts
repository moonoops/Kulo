import os from "node:os";
import path from "node:path";
import { KULO_VERSION, type AgentCapabilityHints, type ExternalAgentKind, type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult } from "@kulo/protocol";
import { asObj, asStr, errCode, errMsg, PROXY_KEYS, runBoundedProcess, withRpcProbeSession, type ExternalAgentPipeFactory, type RpcValue } from "./external-agent-rpc.js";
import { preserveWindowsCoreEnv } from "./platform-process.js";
import { isGrokNotSignedInText, isGrokShellRouteUnavailableText, isGrokTeamManagedOutput, parseGrokBillingPayload, quotaStatus, sanitizeQuotaError } from "./external-agent-quota.js";

export const ACP_ACTIVITY_KINDS = new Set(
  "plan current_mode_update config_option_update compaction_update compaction_summary_chunk usage_update notice session_info_update".split(" "),
);

export function acpClientCapabilities(noLocalClient?: boolean) {
  return { fs: { readTextFile: !noLocalClient, writeTextFile: !noLocalClient }, terminal: !noLocalClient, session: { tokenUsage: {} } };
}

export interface AcpFlavorSpec {
  readonly kind: ExternalAgentKind; readonly binary: string; readonly acpArgs: readonly string[];
  readonly readOnlyArgs?: readonly string[]; readonly probeArgs?: readonly string[]; readonly versionArgs?: readonly string[];
  readonly macAppPaths?: (h: string) => readonly string[]; readonly extraToolDirs?: (h: string) => readonly string[];
  readonly approvedEnvKeys?: readonly string[]; readonly readableSkillSubdirs?: readonly string[];
  readonly initializeMeta?: Record<string, unknown>; readonly cancelMeta?: Record<string, unknown>;
  readonly initializeTimeoutMs?: number; readonly modelAdvertisementGraceMs?: number;
  readonly supportsHttpMcpWithoutCap?: boolean; readonly closeSessionOnWarmRelease?: boolean;
  readonly disableWarmPoolWithMcp?: boolean; readonly capabilityHints?: AgentCapabilityHints;
  readonly probeInitializeOnly?: boolean; readonly preferSetSessionModel?: boolean;
  /** Flavor ignores `_meta.reasoningEffort` in `session/set_model` (avoids redundant agent rebuilds). */
  readonly ignoresSetModelReasoningEffort?: boolean;
  readonly xaiPromptCompletionFallback?: boolean; readonly sessionLoadReplayIdleReadiness?: boolean;
  readonly detectAuth?: (exe: string, pathEnv: string) => Promise<boolean | null>;
}

const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_SET = new Set<string>(EFFORT_RANK);

export function sortEffortTokens(efforts: readonly string[]): string[] {
  const out = [...new Set(efforts.map((r) => r.trim()).filter(Boolean))];
  const rank = (t: string) => EFFORT_RANK.indexOf(t.toLowerCase() as typeof EFFORT_RANK[number]);
  return out.length > 1 && out.every((t) => rank(t) >= 0) ? out.sort((a, b) => rank(a) - rank(b)) : out;
}

/** Grok CLI `grok models` exits 0; only output text reports login state. */
export function parseGrokModelsOutput(output: string): { authenticated: boolean | null; models: ExternalAgentModelInfo[] } {
  const authenticated = /you are logged in/i.test(output) ? true : /not authenticated|not logged in/i.test(output) ? false : null;
  const seen = new Set<string>(), models: ExternalAgentModelInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*[*-]\s+(\S+)(.*)$/), id = m?.[1]?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = id.split(/[-_]/g).map((p) => (p.toLowerCase() === "grok" ? "Grok" : p)).join(" ");
    models.push({ id, name, ...(/\(default\)/i.test(m?.[2] ?? "") ? { isDefault: true } : {}) });
  }
  return { authenticated, models };
}

export async function detectGrokAuthenticated(
  exe: string, pathEnv: string,
  runner: (e: string, a: readonly string[], p: string, ms?: number) => Promise<{ code: number | null; output: string }> =
    (e, a, p, timeoutMs = 10_000) => runBoundedProcess({
      executable: e, args: a, timeoutMs, timeoutMessage: "Probe timed out",
      env: preserveWindowsCoreEnv({ HOME: os.homedir(), PATH: p, ...(process.env.XAI_API_KEY ? { XAI_API_KEY: process.env.XAI_API_KEY } : {}) }),
    }),
): Promise<boolean | null> {
  if (process.env.XAI_API_KEY?.trim()) return true;
  try {
    const res = await runner(exe, ["models"], pathEnv, 10_000);
    return res.code === 0 ? parseGrokModelsOutput(res.output).authenticated : null;
  } catch { return null; }
}

export type GrokQuotaCliRunner = (
  exe: string, args: readonly string[], pathEnv: string, timeoutMs?: number, signal?: AbortSignal,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

function runGrokQuotaCli(executable: string, args: readonly string[], pathEnv: string, timeoutMs = 2_500, signal?: AbortSignal) {
  const env: NodeJS.ProcessEnv = preserveWindowsCoreEnv({ HOME: os.homedir(), PATH: pathEnv });
  for (const k of PROXY_KEYS) if (process.env[k]) env[k] = process.env[k];
  return runBoundedProcess({ executable, args, env, timeoutMs, signal, timeoutMessage: "Grok usage timed out", abortMessage: "Quota check aborted" });
}

export async function probeGrokQuota(o: {
  executable: string; cwd: string; pathEnv: string; pipeFactory: ExternalAgentPipeFactory; runtimePaths: string[];
  runner?: GrokQuotaCliRunner; hasApiKey?: boolean; signal?: AbortSignal; cliTimeoutMs?: number; stdioTimeoutMs?: number; redact?: (v: string) => string;
}): Promise<ExternalAgentQuotaProbeResult> {
  const unauth = () => quotaStatus("grok", (o.hasApiKey ?? Boolean(process.env.XAI_API_KEY?.trim())) ? "api_key_billing" : "unauthenticated");
  if (o.signal?.aborted) return quotaStatus("grok", "unavailable", "Quota check aborted");
  let fallback = false, err1: string | undefined;
  try {
    const cli = await (o.runner ?? runGrokQuotaCli)(o.executable, ["usage", "--json"], o.pathEnv, o.cliTimeoutMs ?? 2_500, o.signal);
    const out = `${cli.stdout}\n${cli.stderr}`.trim();
    if (cli.code === 0) {
      if (isGrokTeamManagedOutput(out)) {
        return { kind: "grok", status: "ok", source: "live", fetchedAt: Date.now(), planLabel: "Team", windows: [] };
      }
      try {
        const m = cli.stdout.trim() ? parseGrokBillingPayload(JSON.parse(cli.stdout.trim()), Date.now()) : undefined;
        if (m) return m;
      } catch { /* ignore */ }
      err1 = "Unrecognized Grok usage output";
    } else if (isGrokNotSignedInText(out)) return unauth();
    else if (isGrokShellRouteUnavailableText(out)) fallback = true;
    else err1 = sanitizeQuotaError(out || `Grok usage failed (${cli.code ?? "signal"})`, o.redact);
  } catch (e) {
    if (o.signal?.aborted) return quotaStatus("grok", "unavailable", "Quota check aborted");
    err1 = sanitizeQuotaError(errMsg(e, "Grok usage failed"), o.redact);
  }
  if (!fallback) return quotaStatus("grok", "unavailable", err1 ?? "Grok quota unavailable");
  try {
    return await withRpcProbeSession(
      {
        executable: o.executable, args: ["agent", "stdio"], cwd: o.cwd,
        runtimePaths: o.runtimePaths, pipeFactory: o.pipeFactory, timeoutMs: o.stdioTimeoutMs ?? 5_500, signal: o.signal,
      },
      async (rpc, rem) => {
        await rpc.call("initialize", {
          protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "kulo", version: KULO_VERSION }, _meta: { clientType: "extension" },
        }, rem());
        return parseGrokBillingPayload(await rpc.call("_x.ai/billing", {}, rem()), Date.now())
          ?? quotaStatus("grok", "unavailable", "Missing Grok quota metrics");
      },
    );
  } catch (e) {
    const msg = errMsg(e, String(e));
    if (errCode(e) === -32000 || /-32000/.test(msg) || isGrokNotSignedInText(msg)) return unauth();
    return quotaStatus("grok", "unavailable", sanitizeQuotaError(msg, o.redact));
  }
}

function splitEffortSuffix(rawId: string, baseIds: readonly string[]): { baseId: string; effort?: string } | undefined {
  if (!baseIds.length || rawId.includes("?")) return undefined;
  if (baseIds.includes(rawId)) return { baseId: rawId };
  for (const baseId of baseIds) {
    if (rawId.startsWith(`${baseId}-`) && EFFORT_SET.has(rawId.slice(baseId.length + 1).toLowerCase())) {
      return { baseId, effort: rawId.slice(baseId.length + 1).toLowerCase() };
    }
  }
}

export function extractModelsFromAcpModelState(
  state: RpcValue, knownBaseIds?: readonly string[],
): { models: ExternalAgentModelInfo[]; currentModelId?: string; effortModelIds?: Record<string, Record<string, string>> } {
  const baseIds = knownBaseIds?.length
    ? [...new Set(knownBaseIds.map((id) => id.trim()).filter(Boolean))].sort((a, b) => b.length - a.length) : [];
  const rawCur = asStr(state.currentModelId).trim().split("?")[0] || undefined;
  const currentModelId = rawCur ? (splitEffortSuffix(rawCur, baseIds)?.baseId ?? rawCur) : undefined;
  const listed: Array<{ id: string; name: string }> = [];
  const perModel = new Map<string, string[]>(), unsup = new Set<string>();
  const variantMap = new Map<string, Record<string, string>>();
  const add = (list: string[], v: unknown) => { const t = asStr(v).trim(); if (t && !list.includes(t)) list.push(t); };
  const recordVariant = (baseId: string, eff: string | null | undefined, rawId: string) => {
    const k = eff?.trim().toLowerCase();
    if (!k || rawId === baseId) return;
    const m = variantMap.get(baseId) ?? (variantMap.set(baseId, {}), variantMap.get(baseId)!);
    if (!m[k]) m[k] = rawId;
  };
  for (const raw of Array.isArray(state.availableModels) ? state.availableModels : []) {
    const e = asObj(raw), rawId = asStr(e.modelId).trim() || asStr(e.id).trim();
    if (!rawId) continue;
    const qi = rawId.indexOf("?"), noQ = qi >= 0 ? rawId.slice(0, qi) : rawId;
    const sfx = qi < 0 ? splitEffortSuffix(noQ, baseIds) : undefined, baseId = sfx?.baseId ?? noQ;
    if (!baseId) continue;
    if (!listed.some((x) => x.id === baseId)) listed.push({ id: baseId, name: asStr(e.name).trim() || baseId });
    const efforts = perModel.get(baseId) ?? (perModel.set(baseId, []), perModel.get(baseId)!), meta = asObj(e._meta);
    if (e.supportsReasoningEffort === false || meta.supportsReasoningEffort === false) { unsup.add(baseId); continue; }
    if (sfx?.effort) { add(efforts, sfx.effort); recordVariant(baseId, sfx.effort, rawId); }
    if (qi >= 0) {
      const q = new URLSearchParams(rawId.slice(qi + 1));
      const qEff = q.get("thinkingLevel") ?? q.get("thoughtLevel") ?? q.get("effort") ?? q.get("reasoningEffort");
      add(efforts, qEff);
      recordVariant(baseId, qEff, rawId);
    }
    for (const x of Array.isArray(e.efforts) ? e.efforts : Array.isArray(e.supportedEfforts) ? e.supportedEfforts : []) add(efforts, x);
    for (const lv of Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : []) {
      add(efforts, typeof lv === "string" ? lv : asStr(asObj(lv).value).trim() || asStr(asObj(lv).id).trim());
    }
  }
  const anyEff = [...perModel.entries()].some(([id, list]) => !unsup.has(id) && list.length > 0);
  const models: ExternalAgentModelInfo[] = listed.map((item) => {
    const u = unsup.has(item.id), sorted = u ? [] : sortEffortTokens(perModel.get(item.id) ?? []);
    const effortCapability = sorted.length ? "supported" : u || anyEff ? "unsupported" : "unknown";
    return { ...item, ...(sorted.length ? { efforts: sorted } : {}), effortCapability, ...(currentModelId === item.id ? { isDefault: true } : {}) };
  });
  const effortModelIds = variantMap.size ? Object.fromEntries(variantMap) : undefined;
  return { models, currentModelId, ...(effortModelIds ? { effortModelIds } : {}) };
}

export const extractModelsFromAcpInitialize = (init: RpcValue) => {
  const ms = asObj(asObj(init._meta).modelState);
  return Array.isArray(ms.availableModels) ? extractModelsFromAcpModelState(ms) : { models: [] };
};

export const isThoughtCfg = (r: RpcValue) => r.category === "thought_level" || r.category === "thinking" || /^(?:thought_level|thinking|thinking_level|reasoning_effort|effort|effortLevel)$/i.test(asStr(r.id));
export function flattenOpts(items: unknown, out: RpcValue[] = []): RpcValue[] {
  for (const i of Array.isArray(items) ? items : []) { const r = asObj(i); if (typeof r.value === "string") out.push(r); else flattenOpts(r.options, out); }
  return out;
}
export const modeFromCfg = (opts: unknown) => {
  for (const o of Array.isArray(opts) ? opts : []) { const r = asObj(o); if (r.category === "mode" || r.id === "mode") { const v = asStr(r.currentValue).trim(); if (v) return v; } }
};
export const modeFromSession = (s: RpcValue) => modeFromCfg(s.configOptions) || asStr(asObj(s.modes).currentModeId).trim() || undefined;

export function modelsFromConfig(session: RpcValue, opts?: { hadThoughtConfig?: boolean }): {
  models: ExternalAgentModelInfo[]; configId?: string; thoughtConfigId?: string; currentModelId?: string; currentModeId?: string;
  effortModelIds?: Record<string, Record<string, string>>;
} {
  const rawModels: Array<{ id: string; name: string }> = [], efforts: string[] = [];
  let configId: string | undefined, thoughtConfigId: string | undefined, currentModel: string | undefined;
  for (const opt of Array.isArray(session.configOptions) ? session.configOptions : []) {
    const r = asObj(opt);
    if (!configId && (r.category === "model" || r.id === "model")) {
      configId = asStr(r.id) || undefined; currentModel = asStr(r.currentValue) || undefined;
      for (const m of flattenOpts(r.options)) rawModels.push({ id: asStr(m.value), name: asStr(m.name) || asStr(m.value) });
    }
    if (!thoughtConfigId && isThoughtCfg(r)) {
      thoughtConfigId = asStr(r.id) || undefined;
      for (const e of flattenOpts(r.options)) { const v = asStr(e.value); if (v && !efforts.includes(v)) efforts.push(v); }
    }
  }
  const st = extractModelsFromAcpModelState(asObj(session.models), rawModels.length ? rawModels.map((m) => m.id) : undefined);
  currentModel ||= st.currentModelId;
  const byId = new Map(st.models.map((m) => [m.id, m])), src = rawModels.length ? rawModels : st.models.map(({ id, name }) => ({ id, name }));
  const shared = efforts.length ? sortEffortTokens(efforts) : [], perModel = st.models.some((m) => m.effortCapability === "supported" || m.effortCapability === "unsupported");
  const models: ExternalAgentModelInfo[] = src.map((item) => {
    const fm = byId.get(item.id), def = currentModel === item.id ? { isDefault: true } : {};
    if (perModel && fm) {
      if (fm.effortCapability === "unsupported") return { ...item, effortCapability: "unsupported", ...def };
      if (fm.efforts?.length) return { ...item, efforts: [...fm.efforts], effortCapability: "supported", ...def };
    }
    if (shared.length) return { ...item, efforts: [...shared], effortCapability: "supported", ...def };
    const unsup = (thoughtConfigId !== undefined && !shared.length) || (opts?.hadThoughtConfig && currentModel === item.id);
    return { ...item, effortCapability: unsup ? "unsupported" : "unknown", ...def };
  });
  return {
    models, configId, thoughtConfigId, currentModelId: currentModel, currentModeId: modeFromSession(session),
    ...(st.effortModelIds ? { effortModelIds: st.effortModelIds } : {}),
  };
}

const SENSITIVE_FILES = new Set("config.toml hosts.yml hosts.yaml mcp.json settings.json credentials auth oauth token tokens secret secrets cookies binarycookies".split(" "));
const SENSITIVE_RE = /^(?:\.env(?:\.[^/]+)?|\.[^/]*credentials[^/]*|(?:auth|credentials?|oauth|tokens?|secrets?)(?:[._-][a-z0-9_-]+)?\.(?:json|ya?ml|toml|txt|ini|conf|enc|dat|bin|key|pem)|.*\.(?:env|pem|key|p12|pfx|sqlite3?|db|cookies)(?:-(?:wal|shm))?)$/i;
export function isSensitiveCredentialFilename(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return !base || SENSITIVE_FILES.has(base) || SENSITIVE_RE.test(base);
}

export function isAcpAuthRequiredError(error: unknown): boolean {
  const msg = errMsg(error, typeof error === "string" ? error : "");
  if (/\b(?:authentication required|auth_required|not signed in|not authenticated|not logged in|please sign in|login required)\b/i.test(msg)) return true;
  return errCode(error) === -32000 && (!msg.trim() || /auth|sign.?in|log.?in|unauthoriz|credential|token/i.test(msg));
}

const hp = (h: string, rels: readonly string[]) => rels.map((r) => path.join(h, ...r.split("/")));
const AGY_BINS = [".gemini/antigravity/bin", ".gemini/antigravity-cli/bin", "Library/Application Support/Antigravity/bin"];
const AGY_APPS = ["Gemini.app/Contents/Helpers/agy", "Antigravity.app/Contents/Resources/app/bin/agy"];
const fl = (
  kind: ExternalAgentKind, binary: string, acpArgs: readonly string[],
  extra: Omit<AcpFlavorSpec, "kind" | "binary" | "acpArgs"> & { dirs?: readonly string[] } = {},
): AcpFlavorSpec => {
  const { dirs, ...rest } = extra;
  return { kind, binary, acpArgs, ...(dirs ? { extraToolDirs: (h) => hp(h, dirs) } : {}), ...rest };
};

export const ACP_FLAVORS: Partial<Record<ExternalAgentKind, AcpFlavorSpec>> = {
  antigravity: fl("antigravity", "agy", ["acp", "--process-per-session"], {
    // Resuming a still-open agy session keeps the expired MCP mount and
    // registers the next turn under a different name. Close before releasing.
    closeSessionOnWarmRelease: true,
    approvedEnvKeys: ["GEMINI_API_KEY"], dirs: AGY_BINS,
    macAppPaths: (h) => [
      ...AGY_APPS.map((r) => `/Applications/${r}`),
      "/Applications/Antigravity.app/Contents/Resources/bin/agy",
      "/Applications/Antigravity.app/Contents/Helpers/agy",
      ...hp(h, [...AGY_APPS.map((r) => `Applications/${r}`), ...AGY_BINS.map((d) => `${d}/agy`)]),
    ],
    readableSkillSubdirs: [
      ".gemini/antigravity/builtin/skills", ".gemini/antigravity-cli/builtin/skills",
      ".gemini/config/skills", ".gemini/skills", ".agents/skills",
    ],
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  grok: fl("grok", "grok", ["agent", "stdio"], {
    readOnlyArgs: ["--permission-mode", "default", "agent", "stdio"], probeArgs: ["agent", "stdio"],
    approvedEnvKeys: ["XAI_API_KEY"], dirs: [".grok/bin"], readableSkillSubdirs: [".grok/skills", ".grok/rules"],
    initializeMeta: { clientType: "extension" }, cancelMeta: { cancelTrigger: "ctrl_c" }, initializeTimeoutMs: 25_000,
    probeInitializeOnly: true, preferSetSessionModel: true, xaiPromptCompletionFallback: true,
    sessionLoadReplayIdleReadiness: true, detectAuth: detectGrokAuthenticated,
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  cursor: fl("cursor", "cursor-agent", ["acp"], {
    dirs: [".cursor/bin"], readableSkillSubdirs: [".cursor/rules", ".cursor/skills"],
    capabilityHints: { nativeWebSearch: false, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  opencode: fl("opencode", "opencode", ["acp"], {
    modelAdvertisementGraceMs: 2_500, dirs: [".opencode/bin"],
    readableSkillSubdirs: [".opencode/skills", ".config/opencode/skills"],
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  "gemini-cli": fl("gemini-cli", "gemini", ["--acp"], {
    approvedEnvKeys: ["GEMINI_API_KEY"], readableSkillSubdirs: [".gemini/skills"],
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  kiro: fl("kiro", "kiro-cli", ["acp", "--agent-engine=v3", "--auth-method=cli"], {
    approvedEnvKeys: ["KIRO_API_KEY"], dirs: [".kiro/bin"],
    readableSkillSubdirs: [".kiro/steering", ".kiro/skills"],
    capabilityHints: { nativeWebSearch: false, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  copilot: fl("copilot", "copilot", ["--acp"], {
    capabilityHints: { nativeWebSearch: false, imageInput: true, nativeBrowser: false, posture: "isolated_brain" },
  }),
  dsh: fl("dsh", "dsh", ["--profile", "acp"], {
    approvedEnvKeys: ["DEEPSEEK_API_KEY"],
    closeSessionOnWarmRelease: true,
    macAppPaths: (h) => [
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      ...hp(h, ["Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"]),
    ],
    capabilityHints: { nativeWebSearch: false, imageInput: false, nativeBrowser: false, posture: "isolated_brain" },
  }),
  hermes: fl("hermes", "hermes-acp", [], {
    dirs: [".local/bin"],
    macAppPaths: (h) => [
      "/Applications/Hermes Agent.app/Contents/Resources/agent-payload/bin/hermes-acp",
      ...hp(h, ["Applications/Hermes Agent.app/Contents/Resources/agent-payload/bin/hermes-acp"]),
    ],
    readableSkillSubdirs: [".hermes/skills", ".agents/skills"],
    initializeTimeoutMs: 25_000,
    supportsHttpMcpWithoutCap: true,
    // Keep warm pool disabled with MCP: hermes-acp stores MCP servers in a process-global registry
    // (`tools/mcp/manager.py:_select_new_servers`), ignores re-registration for an existing server name,
    // caches tools/list globally, and sends static auth with no per-session discriminator (so concurrent
    // conversations on a shared warm process cannot be authorized or isolated across ephemeral turn MCPs).
    disableWarmPoolWithMcp: true,
    // hermes-acp `set_session_model` discards `_meta.reasoningEffort` via `**kwargs` and rebuilds
    // `state.agent` wholesale (including synchronous model/endpoint probes), so never call it unless
    // `modelId` actually changed.
    ignoresSetModelReasoningEffort: true,
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  }),
  openclaw: fl("openclaw", "openclaw", ["acp"], {
    readableSkillSubdirs: [".openclaw/skills", ".agents/skills"],
    initializeTimeoutMs: 20_000,
    capabilityHints: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  }),
};

export const getAcpFlavor = (kind: ExternalAgentKind): AcpFlavorSpec | undefined => ACP_FLAVORS[kind];
export const acpReadableSkillSubdirs = (kind: ExternalAgentKind): readonly string[] => ACP_FLAVORS[kind]?.readableSkillSubdirs ?? [];
export const acpCapabilityHints = (kind: ExternalAgentKind): AgentCapabilityHints | undefined => ACP_FLAVORS[kind]?.capabilityHints;
