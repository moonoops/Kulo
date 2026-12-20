import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir as within } from "./platform-fs.js";
import { CTRL_RE } from "./external-agent-rpc.js";

export const PI_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

const PI_ISOLATION_ERR_CODE = "main_brain_isolation_failed" as const;
const isoErr = (detail: string) =>
  Object.assign(new Error(`${PI_ISOLATION_ERR_CODE}: ${detail}`), { code: PI_ISOLATION_ERR_CODE });

export function isValidPiSessionId(value: unknown): value is string {
  return typeof value === "string" && PI_SESSION_ID_RE.test(value.trim());
}

export function piSessionsDirPath(stateDir: string, mode: "main" | "worker" = "main"): string {
  return path.join(path.resolve(stateDir), mode === "main" ? "main-brain-pi-sessions" : "worker-pi-sessions");
}

export function piIsolatedRunsDirPath(stateDir: string): string {
  return path.join(path.resolve(stateDir), "main-brain-pi-runs");
}

export function resolveSourcePiAgentDir(opts?: { homeDir?: string; sourceAgentDir?: string; stateDir?: string }): string {
  const home = opts?.homeDir ?? os.homedir();
  const defaultDir = path.join(home, ".pi", "agent");
  const raw = opts?.sourceAgentDir?.trim() || process.env.PI_CODING_AGENT_DIR?.trim() || defaultDir;
  const candidate = path.resolve(raw);
  if (opts?.stateDir) {
    try {
      const cCand = canon(candidate);
      const cState = canon(path.resolve(opts.stateDir));
      if (within(cCand, cState) || within(cState, cCand)) return path.resolve(defaultDir);
    } catch { /* candidate may not exist yet */ }
  }
  return candidate;
}

export interface PiMcpServerSpec {
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface PreparedPiRunDir {
  agentDir: string;
  sessionDir: string;
  sourceAgentDir: string;
  mcpConfigPath?: string;
  systemPromptPath?: string;
  /** Re-links or re-copies `models-store.json` from `sourceAgentDir` after a catalog refresh. */
  syncModelsStore(): boolean;
  cleanup(): void;
}

function linkOrCopyReadOnlyFile(src: string, dst: string): boolean {
  if (!fs.existsSync(src)) return false;
  try {
    const st = fs.statSync(src);
    if (!st.isFile()) return false;
    const resolvedSrc = fs.realpathSync(src);
    if (process.platform !== "win32") {
      try {
        if (fs.lstatSync(dst).isSymbolicLink() && fs.realpathSync(dst) === resolvedSrc) return true;
      } catch { /* missing or broken target — recreate below */ }
      fs.rmSync(dst, { force: true });
      try {
        fs.symlinkSync(resolvedSrc, dst);
        return true;
      } catch { /* fall back to private copy below */ }
    } else {
      fs.rmSync(dst, { force: true });
    }
    fs.writeFileSync(dst, fs.readFileSync(resolvedSrc), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function linkOrCopyAuthFile(src: string, dst: string): { copied: boolean; mtimeMs?: number } {
  if (!fs.existsSync(src)) return { copied: false };
  try {
    const st = fs.statSync(src);
    if (!st.isFile()) return { copied: false };
    const resolvedSrc = fs.realpathSync(src);
    if (process.platform !== "win32") {
      try {
        // Pi's FileAuthStorageBackend locks the resolved target file (#11655) and writes in-place,
        // so symlinking auth.json shares live OAuth/DPoP refreshes atomically with ~/.pi/agent/auth.json.
        fs.symlinkSync(resolvedSrc, dst);
        return { copied: false };
      } catch { /* fall back to private copy below */ }
    }
    const content = fs.readFileSync(resolvedSrc);
    fs.writeFileSync(dst, content, { mode: 0o600 });
    return { copied: true, mtimeMs: st.mtimeMs };
  } catch {
    return { copied: false };
  }
}

function writeBackCopiedAuthIfUpdated(src: string, dst: string, baselineMtimeMs?: number): void {
  try {
    if (!fs.existsSync(dst)) return;
    const dstStat = fs.lstatSync(dst);
    if (dstStat.isSymbolicLink() || !dstStat.isFile()) return;
    if (baselineMtimeMs !== undefined && dstStat.mtimeMs <= baselineMtimeMs) return;
    if (fs.existsSync(src)) {
      const srcStat = fs.statSync(src);
      if (srcStat.mtimeMs >= dstStat.mtimeMs) return;
    }
    const resolvedSrc = fs.existsSync(src) ? fs.realpathSync(src) : src;
    fs.writeFileSync(resolvedSrc, fs.readFileSync(dst), { mode: 0o600 });
  } catch { /* non-fatal */ }
}

/**
 * Prepares a private per-run `PI_CODING_AGENT_DIR` under `stateDir` for Pi RPC turns.
 * - Keeps `auth.json`, `models.json`, and `models-store.json` (Pi's remote model catalog cache)
 *   shared with the user's `~/.pi/agent` without exposing user extensions/skills/MCPs.
 * - Writes an ephemeral `mcp.json` containing only Kulo's loopback MCP server with `exposure: "direct"` and
 *   `autoEnableCodemode: false` so every enabled Kulo capability is declared directly without codemode overhead.
 * - Persists conversation history in a dedicated `sessionDir` outside `~/.pi/agent/sessions`.
 */
export function preparePiRunDir(opts: {
  stateDir: string;
  mode: "main" | "worker" | "probe";
  servers?: readonly PiMcpServerSpec[];
  systemPrompt?: string;
  homeDir?: string;
  sourceAgentDir?: string;
}): PreparedPiRunDir {
  const home = opts.homeDir ?? os.homedir();
  const stateRoot = path.resolve(opts.stateDir);
  const runsRoot = ensurePrivateDir(piIsolatedRunsDirPath(stateRoot));
  const sessionDir = ensurePrivateDir(piSessionsDirPath(stateRoot, opts.mode === "worker" ? "worker" : "main"));
  const sourceAgentDir = resolveSourcePiAgentDir({
    homeDir: home,
    sourceAgentDir: opts.sourceAgentDir,
    stateDir: stateRoot,
  });

  const cRuns = canon(runsRoot);
  const cDefaultPi = canon(path.join(home, ".pi"));
  if (within(cRuns, cDefaultPi) || within(cDefaultPi, cRuns)) {
    throw isoErr("isolated Pi agentDir overlaps ~/.pi");
  }
  try {
    const cSrc = canon(sourceAgentDir);
    if (within(cRuns, cSrc) || within(cSrc, cRuns)) {
      throw isoErr("isolated Pi agentDir overlaps source PI_CODING_AGENT_DIR");
    }
  } catch (err) {
    if ((err as { code?: string })?.code === PI_ISOLATION_ERR_CODE) throw err;
  }

  const runId = `${opts.mode}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const agentDir = ensurePrivateDir(path.join(runsRoot, runId));

  const srcAuth = path.join(sourceAgentDir, "auth.json");
  const dstAuth = path.join(agentDir, "auth.json");
  const authLink = linkOrCopyAuthFile(srcAuth, dstAuth);

  // Share user-defined custom models.json and Pi's refreshed remote catalog cache (models-store.json).
  linkOrCopyReadOnlyFile(path.join(sourceAgentDir, "models.json"), path.join(agentDir, "models.json"));
  const srcModelsStore = path.join(sourceAgentDir, "models-store.json");
  const dstModelsStore = path.join(agentDir, "models-store.json");
  const syncModelsStore = () => linkOrCopyReadOnlyFile(srcModelsStore, dstModelsStore);
  syncModelsStore();

  // Minimal deterministic settings: quiet startup, preserve thinking stream, enable auto-compaction.
  const settings = {
    quietStartup: true,
    hideThinkingBlock: false,
    compaction: { enabled: true },
  };
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });

  let mcpConfigPath: string | undefined;
  const servers = opts.servers ?? [];
  if (servers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const s of servers) {
      const safeName = s.name.replace(/[^A-Za-z0-9_-]/g, "_") || "kulo-brain";
      const headers = s.headers?.length
        ? Object.fromEntries(s.headers.map((h) => [h.name, h.value]))
        : undefined;
      mcpServers[safeName] = {
        url: s.url,
        ...(headers ? { headers } : {}),
        exposure: "direct",
        timeout: 120,
      };
    }
    mcpConfigPath = path.join(agentDir, "mcp.json");
    fs.writeFileSync(
      mcpConfigPath,
      `${JSON.stringify({ autoEnableCodemode: false, mcpServers }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  let systemPromptPath: string | undefined;
  const trimmedPrompt = opts.systemPrompt?.trim();
  if (trimmedPrompt && !CTRL_RE.test(trimmedPrompt.replace(/[\r\n\t]/g, ""))) {
    systemPromptPath = path.join(agentDir, "system-prompt.md");
    fs.writeFileSync(systemPromptPath, `${trimmedPrompt}\n`, { mode: 0o600 });
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (authLink.copied) writeBackCopiedAuthIfUpdated(srcAuth, dstAuth, authLink.mtimeMs);
    try {
      // fs.rmSync removes symlinks themselves without touching symlink targets (e.g. ~/.pi/agent/auth.json).
      fs.rmSync(agentDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  };

  return {
    agentDir,
    sessionDir,
    sourceAgentDir,
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(systemPromptPath ? { systemPromptPath } : {}),
    syncModelsStore,
    cleanup,
  };
}

/**
 * Non-secret local credential check for quick `detect` scans: checks whether `~/.pi/agent/auth.json`
 * has at least one stored credential entry. Returns `true` if found, `null` otherwise (deferring
 * authoritative auth discovery—including env API keys—to `probe`).
 */
export function detectPiStoredAuth(opts?: { homeDir?: string; sourceAgentDir?: string }): boolean | null {
  try {
    const dir = resolveSourcePiAgentDir(opts);
    const authFile = path.join(dir, "auth.json");
    if (!fs.existsSync(authFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(authFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entries = Object.values(parsed as Record<string, unknown>);
    return entries.some((v) => Boolean(v && typeof v === "object" && ("type" in v)));
  } catch {
    return null;
  }
}

const PI_AUTH_EXPIRED_RE = /\b(?:invalid_grant|unauthorized_client|no credentials for provider|not logged in|not authenticated|auth_required|run \/login to sign in again|sign-in is no longer valid|401)\b/i;
const PI_QUOTA_RE = /\b(?:quota|rate.?limit|resource_exhausted|429|monthly allowance|peruserquota.*exceeded|limit reached)\b/i;
const PI_REFRESH_RE = /\b(?:token refresh failed|use_dpop_nonce|invalid_dpop_proof|dpop|oauth.*timed out)\b/i;
const PI_MODEL_RE = /\b(?:model not found|unknown model|unsupported model|no models available)\b/i;

/**
 * Classifies Pi RPC/provider errors into Kulo's canonical Main Brain failure markers
 * without leaking any credential details.
 */
export function diagnosePiFailure(error: unknown, modelId?: string): Error | undefined {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const msg = raw.trim();
  if (!msg) return undefined;
  const label = modelId ? ` (${modelId})` : "";
  if (PI_AUTH_EXPIRED_RE.test(msg)) {
    return Object.assign(
      new Error(`auth_required: Pi sign-in expired or missing credentials${label}. Run \`pi auth login google-ai-ultra\` (or \`/login\` in pi).`),
      { code: "pi_auth_expired" },
    );
  }
  if (PI_REFRESH_RE.test(msg)) {
    return Object.assign(
      new Error(`pi_credential_refresh_failed: Pi failed to refresh OAuth credentials${label}: ${msg.slice(0, 240)}`),
      { code: "pi_credential_refresh_failed" },
    );
  }
  if (PI_QUOTA_RE.test(msg)) {
    return Object.assign(
      new Error(`quota_exhausted: Pi provider quota or rate limit reached${label}: ${msg.slice(0, 240)}`),
      { code: "pi_quota_exhausted" },
    );
  }
  if (PI_MODEL_RE.test(msg)) {
    return Object.assign(
      new Error(`model_not_found: Pi could not resolve model${label}: ${msg.slice(0, 240)}`),
      { code: "pi_model_not_found" },
    );
  }
  return undefined;
}
