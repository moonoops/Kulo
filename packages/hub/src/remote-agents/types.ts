import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { hubFetch, readBoundedResponseText, type HubFetchOptions } from "../core/http-client.js";
import { compact } from "../core/validation.js";
import { validateTargetUrl, type HttpUrlPolicy } from "../net-policy.js";

export const REMOTE_AGENT_VAULT_PREFIX = "remote-agent:" as const;
export const REMOTE_BRIDGE_VAULT_PREFIX = "remote-bridge:" as const;
export const MAX_REMOTE_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_REMOTE_POLL_MS = 2_500;

export interface RemoteAgentArtifactInput {
  name: string;
  mimeType?: string;
  text?: string;
  contentBase64?: string;
  url?: string;
}

export interface RemoteAgentAttention {
  reason: P.PersonalBridgeAttentionReason;
  detail: string;
  actionUrl?: string;
  options?: string[];
}

export interface RemoteAgentSecretResolver {
  getVaultSecret(ref: string): Promise<Record<string, string> | undefined>;
  resolveProviderApiKey(providerIds: readonly string[], expectedOrigin?: string): Promise<string | undefined>;
  isKnownSecret?(text: string): boolean;
  redact(text: string): string;
}

export interface RemoteAgentBaseContext {
  binding: P.ExternalAgentBinding;
  secrets: RemoteAgentSecretResolver;
  signal?: AbortSignal;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  now?: () => number;
}

export interface RemoteAgentProbeContext extends RemoteAgentBaseContext {
  modelId?: string;
}

export interface RemoteAgentStartContext extends RemoteAgentBaseContext {
  runId: string;
  taskId: string;
  runEpoch: number;
  title: string;
  goal: string;
  scope: string;
  acceptance?: string;
  contextSummary?: string;
  prompt: string;
  developerInstructions?: string;
  modelId?: string;
  sessionId?: string;
  privacyTier: P.RemoteAgentPrivacyTier;
  attachments: readonly P.ExternalAgentInputAttachment[];
  publicWebhookBaseUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface RemoteAgentPollContext extends RemoteAgentBaseContext {
  runId: string;
  taskId: string;
  runEpoch: number;
  externalTaskId: string;
  sessionId?: string;
  metadata?: Record<string, unknown>;
}

export interface RemoteAgentReplyContext extends RemoteAgentPollContext {
  message: string;
}

export interface RemoteAgentCancelContext extends RemoteAgentPollContext {}

export interface RemoteAgentProbeResult {
  ok: boolean;
  version?: string;
  models: P.ExternalAgentModelInfo[];
  capabilities: P.ExternalAgentCapabilities;
  authenticated: boolean | null;
  error?: string;
}

export interface RemoteAgentStartResult {
  externalTaskId: string;
  state: P.ExternalAgentRun["state"];
  sessionId?: string;
  text?: string;
  progressSummary?: string;
  pollAfterMs?: number;
  artifacts?: RemoteAgentArtifactInput[];
  attention?: RemoteAgentAttention;
  metadata?: Record<string, unknown>;
}

export interface RemoteAgentPollResult {
  state: P.ExternalAgentRun["state"];
  text?: string;
  progressSummary?: string;
  error?: string;
  pollAfterMs?: number;
  artifacts?: RemoteAgentArtifactInput[];
  attention?: RemoteAgentAttention;
  metadata?: Record<string, unknown>;
}

export interface RemoteAgentDriver {
  readonly kind: P.ExternalAgentKind;
  readonly plane: "hub";
  readonly requiresPublicIngress?: boolean;
  probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult>;
  start(ctx: RemoteAgentStartContext): Promise<RemoteAgentStartResult>;
  poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult>;
  reply?(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void>;
  cancel?(ctx: RemoteAgentCancelContext): Promise<void>;
}

export interface RemoteAgentRunRecord {
  runId: string;
  taskId: string;
  runEpoch: number;
  kind: P.ExternalAgentKind;
  binding: P.ExternalAgentBinding;
  externalTaskId?: string;
  sessionId?: string;
  state: P.ExternalAgentRun["state"];
  text: string;
  progressSummary?: string;
  error?: string;
  events: P.ExternalAgentRuntimeEvent[];
  nextSequence: number;
  attention?: RemoteAgentAttention;
  artifacts?: RemoteAgentArtifactInput[];
  metadata?: Record<string, unknown>;
  privacyTier: P.RemoteAgentPrivacyTier;
  startedAt: number;
  updatedAt: number;
  nextPollAt: number;
  pollFailures: number;
  quiescent?: boolean;
  viaOfficialRelay?: boolean;
}

export const DEFAULT_REMOTE_CAPABILITIES: Readonly<P.ExternalAgentCapabilities> = Object.freeze({
  mainBrain: false,
  resume: true,
  cancel: true,
  models: false,
  permissions: false,
  collaboration: false,
  terminalEvidence: "none",
});

const PEM_PRIVATE_KEY_RE = /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/i;
const SENSITIVE_FILE_NAME_RE = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|credentials\.json|id_rsa|id_ed25519|id_ecdsa|.*\.pem|.*\.p12|.*\.key)$/i;

export function assertRemotePrivacyGuard(input: {
  privacyTier: P.RemoteAgentPrivacyTier;
  viaOfficialRelay?: boolean;
  texts: readonly (string | undefined)[];
  attachments?: readonly Pick<P.ExternalAgentInputAttachment, "name" | "size">[];
  isKnownSecret?: (text: string) => boolean;
}): void {
  const enforcePublicSafe = input.privacyTier === "public_safe" || Boolean(input.viaOfficialRelay);
  if (!enforcePublicSafe) return;
  let totalTextBytes = 0;
  for (const raw of input.texts) {
    if (!raw) continue;
    totalTextBytes += Buffer.byteLength(raw, "utf8");
    if (PEM_PRIVATE_KEY_RE.test(raw)) {
      throw new KuloHttpError(403, "remote_privacy_blocked", "安全拦截：public_safe 外包通道禁止发送私钥内容。");
    }
    if (input.isKnownSecret?.(raw)) {
      throw new KuloHttpError(403, "remote_privacy_blocked", "安全拦截：检测到已托管密钥，已阻止通过 public_safe 通道外发。");
    }
    if (P.redactSensitiveText(raw) !== raw) {
      throw new KuloHttpError(403, "remote_privacy_blocked", "安全拦截：任务正文包含敏感凭据模式，已阻止通过 public_safe 通道外发。");
    }
  }
  if (input.viaOfficialRelay && totalTextBytes > P.OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES) {
    throw new KuloHttpError(413, "remote_payload_too_large", "官方中继单次任务载荷不得超过 256KB。");
  }
  for (const att of input.attachments ?? []) {
    if (SENSITIVE_FILE_NAME_RE.test(att.name)) {
      throw new KuloHttpError(403, "remote_privacy_blocked", `安全拦截：禁止通过 public_safe 通道外发敏感附件（${att.name}）。`);
    }
    if (input.viaOfficialRelay && typeof att.size === "number" && att.size > P.OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES) {
      throw new KuloHttpError(413, "remote_payload_too_large", `官方中继附件体积不得超过 256KB（${att.name}）。`);
    }
  }
}

export function remoteUrlPolicy(allowPrivateNetwork = false): HttpUrlPolicy {
  return {
    allowHttp: allowPrivateNetwork,
    allowPrivateNetwork,
    allowPrivateHttp: allowPrivateNetwork,
    blockCloudMetadata: true,
    dnsCheck: !allowPrivateNetwork,
    codePrefix: "remote_agent",
  };
}

export function resolveRemoteEndpointUrl(
  rawUrl: string | undefined,
  defaultUrl: string,
  allowPrivateNetwork = false,
): URL {
  const candidate = rawUrl?.trim() || defaultUrl;
  return validateTargetUrl(candidate, remoteUrlPolicy(allowPrivateNetwork));
}

export async function resolveDriverApiKey(
  ctx: RemoteAgentBaseContext,
  opts: {
    defaultVaultRef: string;
    providerIds?: readonly string[];
    expectedOrigin: string;
    secretKeys?: readonly string[];
  },
): Promise<string | undefined> {
  const ref = ctx.binding.credentialRef?.trim() || opts.defaultVaultRef;
  const vaultFields = await ctx.secrets.getVaultSecret(ref);
  if (vaultFields) {
    // Never forward a stored API key to a mismatched origin if vault entry recorded an origin.
    const boundOrigin = vaultFields.origin?.trim();
    if (boundOrigin && boundOrigin !== opts.expectedOrigin) {
      throw new KuloHttpError(403, "remote_credential_origin_mismatch", "已保存的云端凭据域名与当前接口地址不一致，已拒绝发送密钥。");
    }
    for (const key of opts.secretKeys ?? ["apiKey", "token", "key", "secret"]) {
      const val = vaultFields[key]?.trim();
      if (val) return val;
    }
  }
  if (opts.providerIds?.length) {
    return ctx.secrets.resolveProviderApiKey(opts.providerIds, opts.expectedOrigin);
  }
  return undefined;
}

export async function remoteJsonFetch<T = Record<string, unknown>>(
  url: string | URL,
  ctx: RemoteAgentBaseContext,
  opts: Omit<HubFetchOptions, "policy" | "baseFetch" | "redact" | "signal"> & { expectedStatus?: readonly number[] } = {},
): Promise<{ status: number; data: T; rawText: string; headers: Headers }> {
  const { expectedStatus, ...fetchOpts } = opts;
  const res = await hubFetch(url, {
    ...fetchOpts,
    signal: ctx.signal,
    baseFetch: ctx.baseFetch,
    policy: remoteUrlPolicy(ctx.allowPrivateNetwork),
    redact: (t) => ctx.secrets.redact(t),
    redirect: "safe",
  });
  const rawText = await readBoundedResponseText(res, fetchOpts.maxBytes ?? MAX_REMOTE_RESPONSE_BYTES);
  const ok = expectedStatus ? expectedStatus.includes(res.status) : res.ok;
  if (!ok) {
    const snippet = ctx.secrets.redact(rawText).replace(/\s+/g, " ").trim().slice(0, 300);
    throw new KuloHttpError(
      res.status >= 400 && res.status < 600 ? res.status : 502,
      "remote_agent_upstream_error",
      `远端 Agent 接口返回 HTTP ${res.status}${snippet ? `：${snippet}` : ""}`,
    );
  }
  let data = {} as T;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText) as T;
    } catch {
      data = { text: rawText } as unknown as T;
    }
  }
  return { status: res.status, data, rawText, headers: res.headers };
}

export function remoteRunToExternalRun(record: Readonly<RemoteAgentRunRecord>, afterSequence?: number): P.ExternalAgentRun {
  const events = afterSequence !== undefined
    ? record.events.filter((e) => e.sequence > afterSequence)
    : [...record.events];
  return compact({
    id: record.runId,
    taskId: record.taskId,
    runEpoch: record.runEpoch,
    kind: record.kind,
    sessionId: record.sessionId ?? record.externalTaskId,
    state: record.state,
    text: record.text,
    events,
    permissions: [],
    nextSequence: record.nextSequence,
    quiescent: record.quiescent,
    error: record.error,
  });
}
