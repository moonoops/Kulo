import fs from "node:fs";
import path from "node:path";
import {
  EXTERNAL_AGENT_KINDS, EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, validateCustomAcpArgs,
  type ExternalAgentBinding, type ExternalAgentContextUsage, type ExternalAgentInputAttachment,
  type ExternalAgentKind, type ExternalAgentRequest, type ExternalAgentResponse,
} from "@kulo/protocol";
import { isValidQuotaProbeResult } from "./external-agent-quota.js";
import { CTRL_RE, FORBIDDEN, isObj, isSafeId, sha256, V, type Pred } from "./external-agent-rpc.js";
import { canonicalExecutionPath } from "./isolation.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

export type ExternalImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export const EXTERNAL_DEVELOPER_INSTRUCTIONS_MAX_CHARS = 24_000;
export const EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS = 8;

const IMAGE_MIMES = new Set<ExternalImageMimeType>(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^[a-zA-Z0-9:_-]{1,128}$/;

const { str: S, optStr: OS, clean: C, bool: B, optBool: OB, fin: F, int: I, oneOf: E, opt: O, list: L, shape: H } = V;
const paths = (max = 5000, len = 4096) => L(max, S(len));
const isKind: Pred = (v) => EXTERNAL_AGENT_KINDS.includes(v as ExternalAgentKind);
const absClean = (max: number): Pred => (v) => C(max)(v) && path.isAbsolute(v as string);
const shaStr: Pred = (v) => typeof v === "string" && SHA256_RE.test(v);
const noNull = (max: number, min = 1): Pred => (v) => S(max, min)(v) && !(v as string).includes("\0");

const okBinding = (v: unknown): v is ExternalAgentBinding =>
  H({ kind: isKind, envId: isSafeId, executable: OS(), agentRef: OS(), cdpUrl: OS() })(v) &&
  ((v as Record<string, unknown>).acpArgs === undefined ||
    ((v as Record<string, unknown>).kind === "acp" && validateCustomAcpArgs((v as Record<string, unknown>).acpArgs).ok));

const okDiff = H({
  hasChanges: B, truncated: B, unifiedPreview: S(64_000, 0),
  added: paths(), modified: paths(), deleted: paths(), conflictFiles: paths(),
  emptyDirsAdded: O(paths()), emptyDirsDeleted: O(paths()), modeChanged: O(paths()),
  sensitivePaths: O(paths()), autoExecPaths: O(paths()),
});
const okReportFile = H({
  originalPath: S(4096), snapshotPath: S(4096), name: OS(240), mimeType: OS(120),
  caption: OS(500), size: I(0, 25 * 1024 * 1024), sha256: shaStr,
});
const okReport = H({
  reportId: isSafeId, state: E(["progress", "blocked", "ready", "failed"]), summary: S(4000),
  deliverable: O(S(60_000, 0)), question: O(S(2000, 0)), files: O(L(16, okReportFile)), at: F(),
});
const okAttach = H({
  id: OS(200), name: C(240), mimeType: C(120), path: absClean(4096),
  size: O(I(0, 50 * 1024 * 1024)), sha256: O(shaStr),
}, true);
const okMainBrain = H({
  mode: (v) => v === "main_brain", conversationId: I(0),
  turnToken: (v) => typeof v === "string" && TOKEN_RE.test(v) && !FORBIDDEN.has(v),
  systemPromptAppend: O(noNull(64_000, 0)),
  agentName: (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(v) && !FORBIDDEN.has(v),
}, true);

export function isValidExternalContextUsage(v: unknown): v is ExternalAgentContextUsage {
  return H({ usedTokens: F(0), contextWindow: O(F(0, Infinity, true)), percent: O(F(0, 100)), updatedAt: F(0, Infinity, true) }, true)(v) &&
    ((v as Record<string, unknown>).percent === undefined || (v as Record<string, unknown>).contextWindow !== undefined);
}

export function isValidExternalToolRequestMessage(msg: unknown, rawBytes?: number): boolean {
  if (!isObj(msg) || (rawBytes !== undefined && rawBytes > 130_000)) return false;
  if (!H({
    requestId: (v) => typeof v === "string" && /^[a-f0-9]{32}$/.test(v),
    runId: (v) => typeof v === "string", taskId: (v) => typeof v === "string",
    runEpoch: (v) => typeof v === "number" && Number.isSafeInteger(v),
    cwd: (v) => typeof v === "string", allowSubagents: B, args: isObj,
  })(msg)) return false;
  if (msg.scopeKind === "main") {
    return E(MAIN_BRAIN_MCP_TOOL_NAMES)(msg.name) && I(0)(msg.conversationId) &&
      typeof msg.turnToken === "string" && TOKEN_RE.test(msg.turnToken);
  }
  return (msg.scopeKind === undefined || msg.scopeKind === "ticket") &&
    msg.conversationId === undefined && msg.turnToken === undefined && E(EXTERNAL_AGENT_MCP_TOOL_NAMES)(msg.name);
}

const req = (f: Record<string, Pred>) => H({ operation: S(16), ...f }, true);
const REQ_SPECS: Record<string, Pred> = {
  detect: req({ kind: isKind, executable: OS() }),
  probe: req({ binding: okBinding, modelId: OS(512) }),
  quota: req({ binding: okBinding }),
  diff: req({ taskId: isSafeId, filePath: OS(4096) }),
  apply: req({ taskId: isSafeId, projectId: isSafeId, directoryId: O(isSafeId), grantRevision: O(I(1)), allowConflicts: OB, paths: O(L(2000, noNull(4096))) }),
  inspect: req({ runId: isSafeId, afterSequence: O(I(0)), compact: OB, ackReportIds: O(L(32, isSafeId)) }),
  cancel: req({ runId: isSafeId }),
  close: req({ runId: isSafeId, discardStaged: OB }),
  steer: req({ runId: isSafeId, prompt: noNull(256_000), attachments: O(L(EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS, okAttach)) }),
  respond: req({ runId: isSafeId, permissionId: isSafeId, choiceId: noNull(200) }),
  run: req({
    binding: okBinding, taskId: isSafeId, runEpoch: I(0), requestId: isSafeId, prompt: S(256_000, 0),
    developerInstructions: O(noNull(EXTERNAL_DEVELOPER_INSTRUCTIONS_MAX_CHARS, 0)),
    attachments: O(L(EXTERNAL_INPUT_ATTACHMENTS_MAX_ITEMS, okAttach)),
    cwd: absClean(8192), workspaceMode: O(E(["staged", "direct", "read_only"])),
    modelId: OS(512), thinkingLevel: OS(512), serviceTier: OS(128), sessionId: OS(512),
    readOnly: B, allowSubagents: B, taskTools: OB, hasConnections: OB, memoryEnabled: OB,
    memoryMode: O(E(["hindsight", "builtin"])), projectId: O(isSafeId), directoryId: O(isSafeId),
    grantRevision: O(I(1)), timeoutMs: I(1000, 86_400_000),
    mcpServers: O((v) => Array.isArray(v) && v.length === 0), mainBrain: O(okMainBrain),
  }),
};

export const isExternalAgentRequest = (v: unknown): v is ExternalAgentRequest =>
  isObj(v) && typeof v.operation === "string" && Boolean(REQ_SPECS[v.operation]?.(v));

const okModel = H({
  id: S(4096), name: S(4096, 0), isDefault: OB, effortCapability: O(E(["unknown", "unsupported", "supported"])),
  defaultServiceTier: O(S(128)), efforts: O(L(32, S(64))),
  serviceTiers: O(L(32, H({ id: S(64), name: O(S(128, 0)), description: O(S(512, 0)) }))),
});
const okDetection = H({
  kind: isKind, installed: B, desktopAppInstalled: OB,
  authenticated: (v) => v === null || typeof v === "boolean",
  executable: OS(), version: OS(200), error: OS(4000), models: L(1000, okModel),
  capabilities: H({ resume: B, cancel: B, models: B, permissions: B, collaboration: B, terminalEvidence: E(["native", "observed", "none"]) }),
});
const okRun = H({
  id: isSafeId, taskId: isSafeId, runEpoch: I(0), kind: isKind,
  state: E(["starting", "running", "waiting", "completed", "failed", "cancelled", "uncertain"]),
  text: S(256_000, 0), streamingThinking: O(S(128_000, 0)),
  events: (v) => Array.isArray(v) && v.length <= 401,
  permissions: L(64, H({ id: isSafeId, title: S(4000, 0), choices: L(20, H({ id: S(200), label: S(500, 0) }), 1) })),
  nextSequence: I(1), quiescent: OB, sessionId: OS(512), stagedCwd: OS(8192), scratchNotesDir: OS(8192),
  stagedDiff: O(okDiff), uncertainReason: O(E(["timeout", "disconnect", "env_restart", "closed"])),
  phase: O(E(["starting", "investigating", "editing", "verifying", "responding", "waiting_permission"])),
  touchedFiles: O(paths(25, 1024)),
  readOnlyViolation: O(H({ mutatedPaths: paths(50), totalCount: I(1), discardedFromClone: B })),
  pendingReports: O(L(16, okReport)), latestQuota: O(isValidQuotaProbeResult),
  contextUsage: O(isValidExternalContextUsage), activeSessionMode: OS(128), error: OS(4000),
});
const okEvType = E(["message", "thought", "tool", "permission", "state", "error"]);

export function isExternalAgentResponse(v: unknown): v is ExternalAgentResponse {
  if (!isObj(v)) return false;
  if (v.type === "detection") return okDetection(v.detection);
  if (v.type === "quota") return H({ type: S(16), quota: isValidQuotaProbeResult }, true)(v);
  if (v.type === "diff") return isObj(v.diff) && S(256_000, 0)(v.diff.diff) && OS(4096)(v.diff.filteredPath) && okDiff(v.diff);
  if (v.type === "apply") return H({ cleanedUp: B, appliedAdded: paths(), appliedModified: paths(), appliedDeleted: paths() })(v.applied);
  if (v.type !== "run" || !okRun(v.run)) return false;
  const r = v.run as Record<string, unknown>;
  let prev = 0;
  for (const ev of r.events as unknown[]) {
    if (!isObj(ev) || !I(prev + 1, Number(r.nextSequence) - 1)(ev.sequence) || !F()(ev.at) ||
      !okEvType(ev.type) || !S(16_000, 0)(ev.text)) return false;
    prev = Number(ev.sequence);
  }
  return true;
}

export function normalizeExternalImageMimeType(raw: string): ExternalImageMimeType | undefined {
  const c = raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  const n = c === "image/jpg" ? "image/jpeg" : c;
  return IMAGE_MIMES.has(n as ExternalImageMimeType) ? (n as ExternalImageMimeType) : undefined;
}

export function prependKuloInstructions(developerInstructions: string | undefined, prompt: string): string {
  const t = developerInstructions?.trim();
  return t ? `<kulo_instructions>\n${t}\n</kulo_instructions>\n\n${prompt}` : prompt;
}

export interface ResolvedExternalImage {
  name: string; mimeType: ExternalImageMimeType; path: string; size: number; base64?: string;
}

function hasSymlinkUnderRoot(rawPath: string, expectedDir: string): boolean {
  const root = path.resolve(expectedDir), rel = path.relative(root, path.resolve(rawPath));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    try { if (fs.lstatSync(cur).isSymbolicLink()) return true; } catch { return true; }
  }
  return false;
}

/** Runtime-only attachment resolution rejecting symlinks before containment and verifying fd size/sha256. */
export function resolveSafeExternalImages(opts: {
  attachments?: readonly ExternalAgentInputAttachment[]; expectedInputsDir?: string;
  overlapsProtected?: (canonicalPath: string) => boolean;
  maxCount: number; maxFileBytes: number; maxTotalBytes: number; readBytes: boolean;
  onSkip?: (reason: string) => void;
}): ResolvedExternalImage[] {
  const { attachments, expectedInputsDir: dir, overlapsProtected, maxCount, maxFileBytes, maxTotalBytes, readBytes, onSkip } = opts;
  if (!attachments?.length || !dir || maxCount <= 0 || !fs.existsSync(dir)) return [];
  let root: string;
  try { root = canonicalExecutionPath(dir); } catch { return []; }

  const out: ResolvedExternalImage[] = [], seen = new Set<string>();
  let total = 0;
  for (const item of attachments) {
    const mimeType = normalizeExternalImageMimeType(item.mimeType);
    if (!mimeType) continue;
    const skip = (m: string) => onSkip?.(`Skipped image "${item.name}": ${m}`);
    if (out.length >= maxCount) { skip(`max ${maxCount} inline images`); continue; }
    if (!path.isAbsolute(item.path) || CTRL_RE.test(item.path)) { skip("invalid path"); continue; }
    let canon: string;
    try {
      const st0 = fs.lstatSync(item.path);
      if (!st0.isFile() || st0.isSymbolicLink() || hasSymlinkUnderRoot(item.path, dir)) { skip("symlinks or non-files disallowed"); continue; }
      canon = canonicalExecutionPath(item.path);
    } catch { skip("file unavailable"); continue; }
    if (!isWithinCanonicalDir(canon, root) || overlapsProtected?.(canon)) { skip("outside authorized task inputs"); continue; }
    if (seen.has(canon)) continue;
    let fd: number | undefined;
    try {
      fd = fs.openSync(canon, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0) { skip("empty or non-file"); continue; }
      if (item.size !== undefined && st.size !== item.size) { skip("size mismatch"); continue; }
      if (st.size > maxFileBytes || total + st.size > maxTotalBytes) { skip("exceeds byte budget"); continue; }
      let base64: string | undefined;
      if (readBytes || item.sha256) {
        const buf = Buffer.alloc(st.size);
        let off = 0;
        for (let n = 1; off < st.size && n > 0; off += n) n = fs.readSync(fd, buf, off, st.size - off, off);
        if (off !== st.size) { skip("truncated read"); continue; }
        if (item.sha256 && sha256(buf) !== item.sha256) { skip("digest mismatch"); continue; }
        if (readBytes) base64 = buf.toString("base64");
      }
      seen.add(canon); total += st.size;
      out.push({ name: item.name, mimeType, path: canon, size: st.size, ...(base64 !== undefined ? { base64 } : {}) });
    } catch { skip("unreadable"); }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }
  return out;
}

export const resolveDriverImages = (
  ctx: { attachments?: readonly ExternalAgentInputAttachment[]; inputsDir?: string; overlapsProtected?: (p: string) => boolean; event: (t: "state", m: string) => void },
  maxFileBytes: number, maxTotalBytes: number, readBytes: boolean,
): ResolvedExternalImage[] => resolveSafeExternalImages({
  attachments: ctx.attachments, expectedInputsDir: ctx.inputsDir, overlapsProtected: ctx.overlapsProtected,
  maxCount: 4, maxFileBytes, maxTotalBytes, readBytes, onSkip: (r) => ctx.event("state", r),
});

export function buildAcpPromptBlocks(opts: {
  promptText: string; supportsImage: boolean; attachments?: readonly ExternalAgentInputAttachment[];
  expectedInputsDir?: string; overlapsProtected?: (canonicalPath: string) => boolean; onSkip?: (reason: string) => void;
}): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [{ type: "text", text: opts.promptText }];
  if (opts.supportsImage && opts.attachments?.length) {
    for (const img of resolveDriverImages({
      attachments: opts.attachments, inputsDir: opts.expectedInputsDir, overlapsProtected: opts.overlapsProtected,
      event: (_t, r) => opts.onSkip?.(r),
    }, 3 * 1024 * 1024, 4 * 1024 * 1024, true)) {
      blocks.push({ type: "image", mimeType: img.mimeType, data: img.base64! });
    }
  }
  return blocks;
}
