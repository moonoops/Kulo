import fs from "node:fs";
import path from "node:path";
import * as P from "@kulo/protocol";
import { isValidQuotaProbeResult } from "./external-agent-quota.js";
import * as R from "./external-agent-rpc.js";
import { canonicalExecutionPath } from "./isolation.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

export type ExternalImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export const EXTERNAL_DEVELOPER_INSTRUCTIONS_MAX_CHARS = 24_000;
export const EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS = 12;

const IMAGE_MIMES = new Set<ExternalImageMimeType>(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TOKEN_RE = /^[a-zA-Z0-9:_-]{1,128}$/;
const { isObj, isSafeId, V } = R;
const { anyStr: AS, str: S, optStr: OS, clean: C, re: Re, bool: B, optBool: OB, fin: F, int: I, oneOf: E, opt: O, list: L, shape: H } = V;
const paths = (max = 5000, len = 4096) => L(max, S(len));
const PL = paths();
const OP = O(PL);
const OId = O(isSafeId);
const isKind: R.Pred = E(P.EXTERNAL_AGENT_KINDS);
const absClean = (max: number): R.Pred => (v) => C(max)(v) && path.isAbsolute(v as string);
const safeBundlePath = (v: unknown) => absClean(4096)(v) && !(v as string).split(/[\\/]/).includes("..");
const shaStr = Re(/^[a-f0-9]{64}$/);
const noNull = (max: number, min = 1): R.Pred => (v) => S(max, min)(v) && !(v as string).includes("\0");
const okPosture = E("isolated_brain federated_os");
const ALL_MCP_TOOL_NAMES = [...new Set([...P.MAIN_BRAIN_MCP_TOOL_NAMES, ...P.EXTERNAL_AGENT_MCP_TOOL_NAMES])];
const okMainMcpTools = O(L(32, E(P.MAIN_BRAIN_MCP_TOOL_NAMES)));
const okCapabilityHints = H({
  httpMcp: OB, nativeWebSearch: OB, imageInput: OB, audioInput: OB, nativeBrowser: OB, posture: O(okPosture),
}, true);

const okBinding = (v: unknown): v is P.ExternalAgentBinding =>
  H({ kind: isKind, envId: isSafeId, executable: OS(), agentRef: OS(), cdpUrl: OS() })(v) &&
  ((v as R.RpcValue).acpArgs === undefined || ((v as R.RpcValue).kind === "acp" && P.validateCustomAcpArgs((v as R.RpcValue).acpArgs).ok));
const okModelRequirement = H({
  modelId: P.isExactModelId, version: (v) => C(200)(v) && R.trim(v) === v, accountRef: P.isExternalAccountRef,
}, true);
const okDiff = H({
  hasChanges: B, truncated: B, unifiedPreview: S(64_000, 0), added: PL, modified: PL, deleted: PL, conflictFiles: PL,
  emptyDirsAdded: OP, emptyDirsDeleted: OP, modeChanged: OP, sensitivePaths: OP, autoExecPaths: OP,
});
const okReportFile = H({
  originalPath: S(4096), snapshotPath: S(4096), name: OS(240), mimeType: OS(120),
  public: OB, caption: OS(500), size: I(0, P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES), sha256: shaStr,
});
const okProposedFact = H({
  title: O(noNull(240)), content: noNull(8000), category: O(noNull(64)),
}, true);
const okReport = H({
  reportId: isSafeId, state: E("progress blocked ready failed"), summary: S(4000),
  publicText: O(noNull(4000)), deliverable: O(S(60_000, 0)), question: O(S(2000, 0)), files: O(L(16, okReportFile)),
  proposedFacts: O(L(16, okProposedFact)), at: F(),
});
const okAttach = H({
  id: OS(200), name: C(240), mimeType: C(120), path: absClean(4096), size: O(I(0, 50 * 1024 * 1024)), sha256: O(shaStr),
}, true);
const okMainBrain = H({
  mode: (v) => v === "main_brain", conversationId: I(0), turnToken: Re(TOKEN_RE, true),
  systemPromptAppend: O(noNull(64_000, 0)), agentName: Re(/^[a-zA-Z0-9_-]{1,64}$/, true),
  memberId: OId, posture: O(okPosture), warmSession: OB,
  skillBundlePaths: O(L(64, safeBundlePath)),
  enabledMcpTools: okMainMcpTools,
  livingSummary: O(noNull(64_000, 0)),
  staticPrompt: O(noNull(64_000, 0)),
  sessionSeed: O(noNull(32_000, 0)),
  contextDelta: O(noNull(16_000, 0)),
  reanchorInstructions: OB,
}, true);
const okPrewarmMainBrain = H({
  mode: (v) => v === "main_brain", agentName: Re(/^[a-zA-Z0-9_-]{1,64}$/, true), posture: O(okPosture),
}, true);
const okToolBase = H({ requestId: Re(/^[a-f0-9]{32}$/), runId: AS, taskId: AS, runEpoch: I(), cwd: AS, allowSubagents: B, args: isObj });

export function isValidExternalContextUsage(v: unknown): v is P.ExternalAgentContextUsage {
  return H({ usedTokens: F(0), contextWindow: O(F(0, Infinity, true)), percent: O(F(0, 100)), updatedAt: F(0, Infinity, true) }, true)(v) &&
    ((v as R.RpcValue).percent === undefined || (v as R.RpcValue).contextWindow !== undefined);
}
export function isValidExternalToolRequestMessage(msg: unknown, rawBytes?: number): boolean {
  if (!isObj(msg) || (rawBytes !== undefined && rawBytes > 130_000) || !okToolBase(msg)) return false;
  if (!O(C(256))(msg.callId) || !O(P.isMcpTextBudget)(msg.inlineTextBytes)) return false;
  if (msg.scopeKind === "main") return E(P.MAIN_BRAIN_MCP_TOOL_NAMES)(msg.name) && I(0)(msg.conversationId) && Re(TOKEN_RE)(msg.turnToken);
  return (msg.scopeKind === undefined || msg.scopeKind === "ticket") &&
    msg.conversationId === undefined && msg.turnToken === undefined && E(P.EXTERNAL_AGENT_MCP_TOOL_NAMES)(msg.name);
}

const req = (f: Record<string, R.Pred>) => H({ operation: S(16), ...f }, true);
const runReq = (f: Record<string, R.Pred> = {}) => req({ runId: isSafeId, ...f });
const completionImage = H({
  data: (v) => typeof v === "string" && v.length <= 5_592_408 && v.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.byteLength(v, "base64") <= 4 * 1024 * 1024,
  mimeType: E("image/png image/jpeg image/webp"),
}, true);
const completionRequest = req({
  binding: H({ kind: E("pi antigravity"), envId: isSafeId, executable: O(absClean(8192)), version: O(C(200)), verifiedAt: I(1) }, true),
  modelId: P.isExactModelId, thinkingLevel: C(64), systemPrompt: noNull(64_000), userContent: noNull(256_000, 0),
  maxTokens: I(1, 65_536), reportBudget: O(v => v === true), reportUsage: O(v => v === true),
  images: O(L(5, completionImage)), purpose: O(E("kulo_review backstage_review")),
});
const REQ_SPECS: Record<string, R.Pred> = {
  model_complete: v => isObj(v) && completionRequest(v) && (!v.reportUsage || !!v.reportBudget) &&
    (!!R.trim(v.userContent) || R.arr(v.images).length > 0) && !!R.trim(v.systemPrompt) &&
    (R.asObj(v.binding).kind === "pi"
      ? P.isPiModelId(v.modelId) && E(P.FALLBACK_EXTERNAL_EFFORTS.pi!)(v.thinkingLevel)
      : !v.reportBudget && !R.arr(v.images).length && R.trim(v.thinkingLevel) === v.thinkingLevel),
  detect: req({ kind: isKind, executable: OS() }),
  probe: req({ binding: okBinding, modelId: OS(512) }),
  quota: req({ binding: okBinding }),
  prewarm: req({
    binding: okBinding, mainBrain: O(okPrewarmMainBrain), cwd: O(absClean(8192)), modelId: OS(512), thinkingLevel: OS(512),
    skillBundlePaths: O(L(64, safeBundlePath)),
  }),
  diff: req({ taskId: isSafeId, filePath: OS(4096) }),
  apply: req({ taskId: isSafeId, projectId: isSafeId, directoryId: OId, grantRevision: O(I(1)), allowConflicts: OB, expectedDigest: O(shaStr), paths: O(L(2000, noNull(4096))) }),
  inspect: runReq({ afterSequence: O(I(0)), compact: OB, ackReportIds: O(L(32, isSafeId)) }),
  read_report_file: runReq({
    taskId: isSafeId, runEpoch: I(1), reportId: Re(/^outbox-[a-f0-9]{20}$/),
    fileIndex: I(0, 15), offset: I(0, P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES - 1),
  }),
  cancel: runReq(),
  close: runReq({ discardStaged: OB }),
  steer: runReq({ prompt: noNull(256_000), attachments: O(L(EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS, okAttach)) }),
  respond: runReq({ permissionId: isSafeId, choiceId: noNull(200), operationHash: O(shaStr) }),
  answer: runReq({ clarificationId: isSafeId, cancel: OB,
    answers: L(8, H({ questionId: C(160), optionIndex: O(I(0, 39)), text: O(noNull(4000)) }, true)) }),
  run: req({
    workspaceEpoch: O(I(0)), checkpointParentRequestId: OId,
    binding: okBinding, taskId: isSafeId, runEpoch: I(0), requestId: isSafeId, prompt: S(256_000, 0),
    developerInstructions: O(noNull(EXTERNAL_DEVELOPER_INSTRUCTIONS_MAX_CHARS, 0)),
    attachments: O(L(EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS, okAttach)),
    cwd: absClean(8192), workspaceMode: O(E("staged direct read_only")), modelId: OS(512), modelRequirement: O(okModelRequirement), thinkingLevel: OS(512),
    serviceTier: OS(128), sessionId: OS(512), readOnly: B, allowSubagents: B, taskTools: OB, hasConnections: OB,
    memoryEnabled: OB, memoryMode: O(E("builtin")), projectId: OId, directoryId: OId,
    grantRevision: O(I(1)), timeoutMs: I(1000, 86_400_000),
    mcpServers: O((v) => Array.isArray(v) && v.length === 0), mainBrain: O(okMainBrain),
    skillBundlePaths: O(L(64, safeBundlePath)), enabledMcpTools: O(L(32, E(ALL_MCP_TOOL_NAMES))),
    kuloWebFetchOnly: O(v => v === true), browserPoolEnabled: OB, desktopEnabled: OB, androidAvailable: OB, livingSummary: O(noNull(64_000, 0)),
  }),
};
export const isExternalAgentRequest = (v: unknown): v is P.ExternalAgentRequest =>
  isObj(v) && typeof v.operation === "string" && Boolean(REQ_SPECS[v.operation]?.(v)) &&
  (v.operation !== "run" || !v.mainBrain || okMainMcpTools(v.enabledMcpTools)) &&
  (v.operation !== "run" || !isObj(v.mainBrain) || v.mainBrain.memberId === undefined ||
    (v.mainBrain.posture === "isolated_brain" && v.readOnly === true && !!R.trim(v.mainBrain.staticPrompt))) &&
  (v.operation !== "answer" || Array.isArray(v.answers) && (v.cancel === true ? !v.answers.length : v.answers.length > 0)) &&
  (v.operation !== "run" || !v.mainBrain || R.asObj(v.binding).kind !== "codex" || (v.modelRequirement !== undefined && R.asObj(v.mainBrain).posture !== "federated_os")) &&
  (v.modelRequirement === undefined || (v.operation === "run" && isObj(v.binding) &&
    v.binding.kind === "codex" && isObj(v.modelRequirement) && v.modelRequirement.modelId === v.modelId &&
    (v.binding.version === undefined || v.binding.version === v.modelRequirement.version)));

const okModel = H({
  observations: O(L(5, H({
    mode: E("direct read_only staged isolated_brain federated_os"),
    verified: H(Object.fromEntries(P.EXTERNAL_AGENT_FEATURES.map((name) => [name, O(I(1))])), true),
  }, true))),
  id: S(4096), name: S(4096, 0), isDefault: OB, effortCapability: O(E("unknown unsupported supported")),
  defaultServiceTier: O(S(128)), efforts: O(L(32, S(64))),
  serviceTiers: O(L(32, H({ id: S(64), name: O(S(128, 0)), description: O(S(512, 0)) }))),
});
const okDetection = H({
  kind: isKind, installed: B, desktopAppInstalled: OB, authenticated: (v) => v === null || typeof v === "boolean",
  executable: OS(), version: OS(200), accountRef: O(P.isExternalAccountRef), error: OS(4000), models: L(1000, okModel),
  capabilities: H({ resume: B, cancel: B, models: B, permissions: B, collaboration: B, mainBrain: OB, terminalEvidence: E("native observed none") }),
  capabilityHints: O(okCapabilityHints),
});
const okRun = H({
  mainBrainFailure: O(H({
    receipt: E("not_submitted dispatch_rejected unconfirmed submitted"), cause: O(E("timeout disconnect")),
  }, true)),
  workspaceEpoch: O(I(0)),
  clarifications: O(L(8, H({
    id: isSafeId, requestId: (v) => C(256)(v) || I()(v),
    questions: L(8, H({ id: C(160), header: S(240, 0), question: S(4000), isOther: B,
      options: L(40, H({ label: S(240), description: S(600, 0) }, true)) }, true), 1),
  }, true))),
  id: isSafeId, taskId: isSafeId, runEpoch: I(0), kind: isKind, state: E("starting running waiting completed failed cancelled uncertain"),
  text: S(256_000, 0), streamingThinking: O(S(128_000, 0)), events: (v) => Array.isArray(v) && v.length <= 401,
  permissions: L(64, H({
    id: isSafeId, title: S(4000, 0),
    choices: L(20, H({ id: S(200), label: S(500, 0), kind: OS(64) }), 1),
    toolKind: OS(64), locations: O(paths(16, 4096)), command: OS(P.EXTERNAL_PERMISSION_COMMAND_MAX_CHARS), commandTruncated: OB,
    operationHash: O(shaStr), verifiedReadPath: OS(4096),
  })),
  nextSequence: I(1), quiescent: OB, sessionId: OS(512), confirmedModelId: O(P.isExactModelId),
  stagedCwd: OS(8192), scratchNotesDir: OS(8192), stagedDiff: O(okDiff),
  uncertainReason: O(E("timeout disconnect env_restart closed")),
  phase: O(E("starting investigating editing verifying responding waiting_permission")),
  touchedFiles: O(paths(25, 1024)), readOnlyViolation: O(H({ mutatedPaths: paths(50), totalCount: I(1), discardedFromClone: B })),
  pendingReports: O(L(16, okReport)), latestQuota: O(isValidQuotaProbeResult),
  contextUsage: O(isValidExternalContextUsage), tokenUsage: O(P.isExternalAgentTokenUsage), activeSessionMode: OS(128), compacted: OB, error: OS(4000),
});
const okEvType = E("message thought tool permission state error");
const okStreamEvent = H({ sequence: I(1), at: F(0), type: okEvType, text: S(16_000, 0) }, true);
const okStreamDelta = H({
  workspaceEpoch: O(I(0)),
  envId: isSafeId, runId: isSafeId, taskId: isSafeId, runEpoch: I(0), sequence: I(0),
  event: O(okStreamEvent), state: O(E("starting running waiting completed failed cancelled uncertain")),
  sessionId: OS(512), textDelta: O(S(256_000, 0)), thinkingDelta: O(S(128_000, 0)),
  error: OS(4000), contextUsage: O(isValidExternalContextUsage), tokenUsage: O(P.isExternalAgentTokenUsage), activeSessionMode: OS(128), compacted: OB,
}, true);
export function isValidExternalStreamDelta(v: unknown): v is P.ExternalAgentStreamDelta {
  return okStreamDelta(v);
}
const okQuotaResp = H({ type: S(16), quota: isValidQuotaProbeResult }, true);
const okReportChunk = H({
  type: S(16), offset: I(0, P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES - 1),
  data: S(4 * Math.ceil(P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES / 3)),
}, true);
const okApplyResp = H({ cleanedUp: B, appliedAdded: PL, appliedModified: PL, appliedDeleted: PL });

export function isExternalAgentResponse(v: unknown): v is P.ExternalAgentResponse {
  if (!isObj(v)) return false;
  if (v.type === "model_completion") return H({
    type: S(16), modelId: P.isExactModelId, text: noNull(256_000, 0),
    failure: O(E(P.PI_COMPLETION_FAILURES)), effectiveMaxTokens: O(I(1, 65_536)), tokens: O(I(0)), costUSD: O(F(0)),
    completionUsage: O(H({ stop: E("stop length other"), outputTokens: O(I(0)), hasText: B }, true)),
    firstResponseMs: O(I(0, P.MODEL_TIMEOUTS.totalMs)),
  }, true)(v) && (v.failure ? v.text === "" : !!R.trim(v.text) &&
    (!v.completionUsage || (R.asObj(v.completionUsage).stop === "stop" && R.asObj(v.completionUsage).hasText === true)));
  if (v.type === "detection") return okDetection(v.detection) &&
    (R.asObj(v.detection).accountRef === undefined || R.asObj(v.detection).kind === "codex");
  if (v.type === "quota") return okQuotaResp(v);
  if (v.type === "report_file") {
    if (!okReportChunk(v) || typeof v.data !== "string" || typeof v.offset !== "number") return false;
    const bytes = Buffer.from(v.data, "base64");
    return bytes.length > 0 && bytes.length <= P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES &&
      v.offset + bytes.length <= P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES && bytes.toString("base64") === v.data;
  }
  if (v.type === "diff") return isObj(v.diff) && S(256_000, 0)(v.diff.diff) && OS(4096)(v.diff.filteredPath) && okDiff(v.diff);
  if (v.type === "apply") return okApplyResp(v.applied);
  if (v.type !== "run" || !okRun(v.run)) return false;
  const r = v.run as R.RpcValue;
  if (r.mainBrainFailure !== undefined && (
    (r.state !== "failed" && r.state !== "uncertain") ||
    (R.asObj(r.mainBrainFailure).receipt === "dispatch_rejected" && r.kind !== "antigravity")
  )) return false;
  if (r.clarifications !== undefined) {
    if (r.kind !== "codex" || r.state !== "waiting") return false;
    const groups = r.clarifications as P.ExternalAgentClarification[];
    if (!groups.length || new Set(groups.map((q) => q.id)).size !== groups.length
      || new Set(groups.map((q) => q.requestId)).size !== groups.length) return false;
    for (const group of groups) {
      if (new Set(group.questions.map((q) => q.id)).size !== group.questions.length
        || group.questions.some((q) => R.FORBIDDEN.has(q.id) || !q.question.trim() || q.options.some((o) => !o.label.trim()))) return false;
    }
  }
  if (r.confirmedModelId !== undefined && r.kind !== "codex") return false;
  let prev = 0;
  for (const ev of r.events as unknown[]) {
    if (!isObj(ev) || !I(prev + 1, Number(r.nextSequence) - 1)(ev.sequence) || !F()(ev.at) || !okEvType(ev.type) || !S(16_000, 0)(ev.text)) return false;
    prev = Number(ev.sequence);
  }
  return true;
}

export function normalizeExternalImageMimeType(raw: string): ExternalImageMimeType | undefined {
  const c = raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  const n = c === "image/jpg" ? "image/jpeg" : c;
  return IMAGE_MIMES.has(n as ExternalImageMimeType) ? (n as ExternalImageMimeType) : undefined;
}
export const prependKuloInstructions = (dev: string | undefined, prompt: string): string =>
  dev?.trim() ? `<kulo_instructions>\n${dev.trim()}\n</kulo_instructions>\n\n${prompt}` : prompt;

export interface ResolvedExternalImage { name: string; mimeType: ExternalImageMimeType; path: string; size: number; base64?: string; }

function hasSymlinkUnderRoot(rawPath: string, expectedDir: string): boolean {
  const root = path.resolve(expectedDir);
  const rel = R.relUnder(root, path.resolve(rawPath));
  if (!rel) return false;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (R.tryOr(() => fs.lstatSync(cur).isSymbolicLink(), true)) return true;
  }
  return false;
}

export interface ResolvedExternalAudio { name: string; mimeType: string; path: string; size: number; base64?: string }

function resolveSafeExternalMedia<M extends string>(opts: {
  attachments?: readonly P.ExternalAgentInputAttachment[]; expectedInputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean; maxCount: number; maxFileBytes: number;
  maxTotalBytes: number; readBytes: boolean; onSkip?: (reason: string) => void;
  label: "image" | "audio"; normalizeMime: (raw: string) => M | undefined;
}): Array<{ name: string; mimeType: M; path: string; size: number; base64?: string }> {
  const { attachments, expectedInputsDir: dir, overlapsProtected, maxCount, maxFileBytes, maxTotalBytes, readBytes, onSkip, label, normalizeMime } = opts;
  const root = attachments?.length && dir && maxCount > 0 && fs.existsSync(dir) ? R.tryOr(() => canonicalExecutionPath(dir), "") : "";
  if (!root) return [];
  // Env builds this path under its already canonical scratch root. Re-resolving a
  // replaced task or inputs directory must not authorize the symlink destination.
  if (path.relative(dir!, root)) {
    onSkip?.(`Skipped ${label}s: task inputs directory changed`);
    return [];
  }
  const out: Array<{ name: string; mimeType: M; path: string; size: number; base64?: string }> = [];
  const seen = new Set<string>();
  let total = 0;
  const loadOne = (item: P.ExternalAgentInputAttachment, mimeType: M) => {
    if (out.length >= maxCount) return `max ${maxCount} inline ${label}s`;
    if (!path.isAbsolute(item.path) || R.CTRL_RE.test(item.path)) return "invalid path";
    const canon = R.tryOr(() => {
      const st0 = fs.lstatSync(item.path);
      return !st0.isFile() || st0.isSymbolicLink() || hasSymlinkUnderRoot(item.path, dir!) ? null : canonicalExecutionPath(item.path);
    }, undefined);
    if (canon === undefined) return "file unavailable";
    if (canon === null) return "symlinks or non-files disallowed";
    if (!isWithinCanonicalDir(canon, root) || overlapsProtected?.(canon)) return "outside authorized task inputs";
    if (seen.has(canon)) return undefined;
    let fd: number | undefined;
    try {
      fd = fs.openSync(canon, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0) return "empty or non-file";
      if (item.size !== undefined && st.size !== item.size) return "size mismatch";
      if (st.size > maxFileBytes || total + st.size > maxTotalBytes) return "exceeds byte budget";
      let base64: string | undefined;
      if (readBytes || item.sha256) {
        const buf = fs.readFileSync(fd);
        if (buf.length !== st.size) return "truncated read";
        if (item.sha256 && R.sha256(buf) !== item.sha256) return "digest mismatch";
        if (readBytes) base64 = buf.toString("base64");
      }
      seen.add(canon);
      total += st.size;
      return R.defined({ name: item.name, mimeType, path: canon, size: st.size, base64 });
    } catch {
      return "unreadable";
    } finally {
      if (fd !== undefined) R.ignore(() => fs.closeSync(fd!));
    }
  };
  for (const item of attachments!) {
    const mimeType = normalizeMime(item.mimeType);
    if (!mimeType) continue;
    const res = loadOne(item, mimeType);
    if (typeof res === "string") onSkip?.(`Skipped ${label} "${item.name}": ${res}`);
    else if (res) out.push(res);
  }
  return out;
}

/** Runtime-only attachment resolution rejecting symlinks before containment and verifying fd size/sha256. */
export function resolveSafeExternalImages(opts: {
  attachments?: readonly P.ExternalAgentInputAttachment[]; expectedInputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean; maxCount: number; maxFileBytes: number;
  maxTotalBytes: number; readBytes: boolean; onSkip?: (reason: string) => void;
}): ResolvedExternalImage[] {
  return resolveSafeExternalMedia({ ...opts, label: "image", normalizeMime: normalizeExternalImageMimeType });
}

export function resolveSafeExternalAudio(opts: {
  attachments?: readonly P.ExternalAgentInputAttachment[]; expectedInputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean; maxCount: number; maxFileBytes: number;
  maxTotalBytes: number; readBytes: boolean; onSkip?: (reason: string) => void;
}): ResolvedExternalAudio[] {
  return resolveSafeExternalMedia({ ...opts, label: "audio", normalizeMime: P.normalizeExternalAudioMimeType });
}

export const resolveDriverImages = (
  ctx: { attachments?: readonly P.ExternalAgentInputAttachment[]; inputsDir?: string; overlapsProtected?: (p: string) => boolean; event: (t: "state", m: string) => void },
  maxFileBytes: number, maxTotalBytes: number, readBytes: boolean,
): ResolvedExternalImage[] =>
  resolveSafeExternalImages({
    attachments: ctx.attachments, expectedInputsDir: ctx.inputsDir, overlapsProtected: ctx.overlapsProtected,
    maxCount: 4, maxFileBytes, maxTotalBytes, readBytes, onSkip: (r) => ctx.event("state", r),
  });

export function buildAcpPromptBlocks(opts: {
  promptText: string; supportsImage: boolean; supportsAudio?: boolean; attachments?: readonly P.ExternalAgentInputAttachment[];
  expectedInputsDir?: string; overlapsProtected?: (canonicalPath: string) => boolean; onSkip?: (reason: string) => void;
}): Array<Record<string, unknown>> {
  const imgs = opts.supportsImage && opts.attachments?.length
    ? resolveSafeExternalImages({
      attachments: opts.attachments, expectedInputsDir: opts.expectedInputsDir, overlapsProtected: opts.overlapsProtected,
      maxCount: 4, maxFileBytes: 3 * 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024, readBytes: true, onSkip: opts.onSkip,
    }) : [];
  const audios = opts.supportsAudio && opts.attachments?.length
    ? resolveSafeExternalAudio({
      attachments: opts.attachments, expectedInputsDir: opts.expectedInputsDir, overlapsProtected: opts.overlapsProtected,
      maxCount: 4, maxFileBytes: 15 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024, readBytes: true, onSkip: opts.onSkip,
    }) : [];
  return [
    { type: "text", text: opts.promptText },
    ...imgs.map((img) => ({ type: "image", mimeType: img.mimeType, data: img.base64! })),
    ...audios.map((aud) => ({ type: "audio", mimeType: aud.mimeType, data: aud.base64! })),
  ];
}
