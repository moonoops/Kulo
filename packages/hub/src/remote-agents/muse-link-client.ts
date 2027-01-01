import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import WebSocket from "ws";
import { KuloHttpError } from "../core/errors.js";
import { hubFetch } from "../core/http-client.js";
import { compact, isRecord } from "../core/validation.js";
import { MuseNoiseTransport, MuseNoiseXXInitiator } from "./muse-noise.js";
import { remoteUrlPolicy } from "./types.js";

/**
 * Outbound Meta Muse message sender built on the official `meta/muse-gadget-sdk`
 * device API + Noise XX (`/v1/noise` -> `POST /chat/stream`) protocol.
 *
 * Inbound replies from Muse continue to arrive over Kulo's OAuth Streamable HTTP MCP
 * (`post_message` with `reply_to_task_id` and rich `artifacts`).
 */

export const MUSE_SDK_DEFAULT_API_BASE = "https://api.muse.ai";
export const MUSE_SDK_ALLOWED_API_BASES = new Set([
  "https://api.muse.ai",
  "https://hatch-api.meta.ai",
]);
export const MUSE_SDK_DEFAULT_NOISE_HOST = "hatch.metaaivm.com";
export const MUSE_SDK_ALLOWED_NOISE_HOSTS = new Set([MUSE_SDK_DEFAULT_NOISE_HOST]);
export const MUSE_SDK_MAX_IMAGE_BYTES = P.MUSE_SDK_MAX_IMAGE_BYTES;
export const MUSE_SDK_IMAGE_MIME_TYPES = new Set<string>(P.MUSE_SDK_IMAGE_MIME_TYPES);

const SDK_TOKEN_RE = /^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function isValidMuseSdkToken(raw: string): boolean {
  return SDK_TOKEN_RE.test(raw.trim());
}
const MAX_INLINE_REQUEST_BYTES = 64 * 1024;
const REQUEST_CHUNK_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 45_000;
const USER_AGENT = "kulo-musegadget/0.2.0";

export interface StoredMuseSdkCredentials {
  accessToken: string;
  refreshToken: string;
  nodeId: string;
  apiUrlV2: string;
  noiseHost: string;
  preferredVmId?: string;
  sdkToken?: string;
  sessionId?: string;
}

export interface MuseSdkPublicMetadata {
  nodeId: string;
  sessionId?: string;
  apiUrlV2: string;
  noiseHost: string;
  hasSdkToken: boolean;
}

export interface MuseSdkImageInput {
  bytes: Buffer;
  mimeType: string;
  filename?: string;
}

export function validateMuseSdkImage(img: MuseSdkImageInput): void {
  const mime = img.mimeType.split(";")[0]!.trim().toLowerCase();
  if (!MUSE_SDK_IMAGE_MIME_TYPES.has(mime)) {
    throw new KuloHttpError(400, "muse_sdk_unsupported_file", "Muse Link SDK 仅支持发送 JPEG / PNG / GIF / WebP 图片。");
  }
  if (!img.bytes.byteLength) {
    throw new KuloHttpError(400, "muse_sdk_empty_file", "图片内容为空。");
  }
  if (img.bytes.byteLength > MUSE_SDK_MAX_IMAGE_BYTES) {
    throw new KuloHttpError(413, "muse_sdk_file_too_large", "Muse Link SDK 单张图片上限为 2 MiB，请压缩后重试。");
  }
}

function normalizeMuseApiBase(raw: unknown, allowPrivateNetwork?: boolean): string {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (!trimmed) return MUSE_SDK_DEFAULT_API_BASE;
  if (MUSE_SDK_ALLOWED_API_BASES.has(trimmed)) return trimmed;
  if (allowPrivateNetwork) {
    const parsed = URL.parse(trimmed);
    if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) return parsed.origin;
  }
  throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 中的 api_url_v2 不在 Meta Muse 官方允许列表中。");
}

function normalizeMuseNoiseHost(raw: unknown, allowPrivateNetwork?: boolean): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return MUSE_SDK_DEFAULT_NOISE_HOST;
  if (MUSE_SDK_ALLOWED_NOISE_HOSTS.has(trimmed)) return trimmed;
  if (allowPrivateNetwork && /^[a-z0-9.:\[\]-]{1,128}$/i.test(trimmed)) return trimmed;
  throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 中的 noise_host 不在 Meta Muse 官方允许列表中。");
}

export function parseMuseSdkConfigPatch(input: {
  pairingJson?: string;
  sdkToken?: string;
  sessionId?: string;
  existing?: StoredMuseSdkCredentials;
  allowPrivateNetwork?: boolean;
}): StoredMuseSdkCredentials {
  let accessToken = input.existing?.accessToken ?? "";
  let refreshToken = input.existing?.refreshToken ?? "";
  let nodeId = input.existing?.nodeId ?? "";
  let apiUrlV2 = input.existing?.apiUrlV2 ?? MUSE_SDK_DEFAULT_API_BASE;
  let noiseHost = input.existing?.noiseHost ?? MUSE_SDK_DEFAULT_NOISE_HOST;
  let preferredVmId = input.existing?.preferredVmId;

  if (input.pairingJson?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.pairingJson.trim());
    } catch {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 必须是有效的 JSON 对象。");
    }
    if (!isRecord(parsed)) {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 必须是 JSON 对象。");
    }
    accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
    refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "";
    nodeId = typeof parsed.node_id === "string" ? parsed.node_id.trim() : "";
    if (!accessToken || !refreshToken) {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 缺少 access_token 或 refresh_token。");
    }
    if (!nodeId || nodeId.length > 64 || !/^[A-Za-z0-9._-]+$/.test(nodeId)) {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "pairing.json 缺少有效的 node_id（请使用最新版 muse-gadget-sdk 配对）。");
    }
    apiUrlV2 = normalizeMuseApiBase(parsed.api_url_v2, input.allowPrivateNetwork);
    noiseHost = normalizeMuseNoiseHost(parsed.noise_host, input.allowPrivateNetwork);
    const pref = typeof parsed.preferred_vm_id === "string" ? parsed.preferred_vm_id.trim() : "";
    preferredVmId = pref && pref.length <= 64 ? pref : undefined;
  }

  if (!accessToken || !refreshToken || !nodeId) {
    throw new KuloHttpError(400, "invalid_muse_sdk_config", "请先粘贴 muse-gadget-sdk 配对生成的 pairing.json。");
  }

  let sdkToken = input.existing?.sdkToken;
  if (input.sdkToken !== undefined) {
    const cleanTok = input.sdkToken.trim();
    if (cleanTok) {
      if (!SDK_TOKEN_RE.test(cleanTok) && !input.allowPrivateNetwork) {
        throw new KuloHttpError(400, "invalid_muse_sdk_config", "SDK Token 格式无效（应为 gadgets.muse.ai 签发的 mgst_...）。");
      }
      sdkToken = cleanTok;
    }
  }

  const sessionId = input.sessionId !== undefined
    ? (input.sessionId.trim().slice(0, 128) || undefined)
    : input.existing?.sessionId;

  return compact({
    accessToken,
    refreshToken,
    nodeId,
    apiUrlV2,
    noiseHost,
    preferredVmId,
    sdkToken,
    sessionId,
  });
}

export function vaultRecordToMuseSdkCredentials(rec: Record<string, string> | undefined): StoredMuseSdkCredentials | undefined {
  if (!rec?.accessToken || !rec.refreshToken || !rec.nodeId) return undefined;
  return compact({
    accessToken: rec.accessToken,
    refreshToken: rec.refreshToken,
    nodeId: rec.nodeId,
    apiUrlV2: rec.apiUrlV2 || MUSE_SDK_DEFAULT_API_BASE,
    noiseHost: rec.noiseHost || MUSE_SDK_DEFAULT_NOISE_HOST,
    preferredVmId: rec.preferredVmId || undefined,
    sdkToken: rec.sdkToken || undefined,
    sessionId: rec.sessionId || undefined,
  });
}

export function museSdkCredentialsToVaultRecord(creds: StoredMuseSdkCredentials): Record<string, string> {
  const out: Record<string, string> = {
    accessToken: creds.accessToken,
    refreshToken: creds.refreshToken,
    nodeId: creds.nodeId,
    apiUrlV2: creds.apiUrlV2,
    noiseHost: creds.noiseHost,
  };
  if (creds.preferredVmId) out.preferredVmId = creds.preferredVmId;
  if (creds.sdkToken) out.sdkToken = creds.sdkToken;
  if (creds.sessionId) out.sessionId = creds.sessionId;
  return out;
}

export function museSdkPublicMetadata(creds: StoredMuseSdkCredentials | undefined): MuseSdkPublicMetadata | undefined {
  if (!creds) return undefined;
  return compact({
    nodeId: creds.nodeId,
    sessionId: creds.sessionId,
    apiUrlV2: creds.apiUrlV2,
    noiseHost: creds.noiseHost,
    hasSdkToken: Boolean(creds.sdkToken),
  });
}

export interface MuseVmEntry {
  vmId: string;
  vmAuthToken: string;
  isDefault: boolean;
}

export async function fetchMuseVms(
  creds: StoredMuseSdkCredentials,
  baseFetch: typeof fetch | undefined,
  allowPrivateNetwork: boolean | undefined,
  redact: (text: string) => string,
): Promise<{ status: number; vms: MuseVmEntry[] }> {
  const res = await hubFetch(`${creds.apiUrlV2}/fetch_vms`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${creds.accessToken}`,
      "x-api-version": "1.0.0",
      "user-agent": USER_AGENT,
    },
    redirect: "error",
    timeoutMs: 15_000,
    baseFetch,
    policy: remoteUrlPolicy(allowPrivateNetwork),
    redact,
  });
  if (!res.ok) return { status: res.status, vms: [] };
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const list = Array.isArray(data.vm_list) ? data.vm_list : [];
  const vms: MuseVmEntry[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const vmAuthToken = typeof item.vm_auth_token === "string" ? item.vm_auth_token.trim() : "";
    const rawUrl = typeof item.vm_ws_url === "string" ? item.vm_ws_url : typeof item.vm_url === "string" ? item.vm_url : "";
    const explicitId = typeof item.vm_id === "string" ? item.vm_id.trim() : "";
    const hostLabel = URL.parse(rawUrl)?.hostname.split(".")[0] ?? "";
    const vmId = explicitId || hostLabel;
    if (vmId && vmAuthToken) {
      vms.push({ vmId, vmAuthToken, isDefault: item.default === true });
    }
  }
  return { status: res.status, vms };
}

async function refreshMuseTokens(
  creds: StoredMuseSdkCredentials,
  baseFetch: typeof fetch | undefined,
  allowPrivateNetwork: boolean | undefined,
  redact: (text: string) => string,
): Promise<StoredMuseSdkCredentials | null> {
  const rawRefresh = creds.refreshToken.split(":").at(-1)?.trim() ?? "";
  if (!rawRefresh) return null;
  const body = JSON.stringify({
    device_id: creds.nodeId,
    ...(creds.sdkToken ? { sdk_token: creds.sdkToken } : {}),
  });
  const res = await hubFetch(`${creds.apiUrlV2}/device_token/refresh`, {
    method: "POST",
    headers: {
      authorization: `Bearer hatch_refresh:${rawRefresh}`,
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body,
    redirect: "error",
    timeoutMs: 15_000,
    baseFetch,
    policy: remoteUrlPolicy(allowPrivateNetwork),
    redact,
  });
  if (!res.ok) return null;
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const payload = isRecord(parsed.payload) ? parsed.payload : parsed;
  const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token.trim() : "";
  if (!accessToken || !refreshToken) return null;
  return { ...creds, accessToken, refreshToken };
}

async function wakeMuseVm(
  creds: StoredMuseSdkCredentials,
  vmId: string,
  baseFetch: typeof fetch | undefined,
  allowPrivateNetwork: boolean | undefined,
  redact: (text: string) => string,
): Promise<void> {
  await hubFetch(`${creds.apiUrlV2}/vm/wake`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${creds.accessToken}`,
      "x-api-version": "1.0.0",
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body: JSON.stringify({ vm_id: vmId }),
    redirect: "error",
    timeoutMs: 10_000,
    baseFetch,
    policy: remoteUrlPolicy(allowPrivateNetwork),
    redact,
  }).catch(() => undefined);
}

function buildMuseNoiseWsUrl(noiseHost: string, vmId: string, allowPrivateNetwork?: boolean): string {
  const isLocal = Boolean(allowPrivateNetwork && /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(noiseHost));
  const scheme = isLocal ? "ws" : "wss";
  return `${scheme}://${noiseHost}/v1/noise?vm_id=${encodeURIComponent(vmId)}`;
}

async function openMuseWs(url: string, vmAuthToken: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${vmAuthToken}`, "user-agent": USER_AGENT },
      perMessageDeflate: false,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("unexpected-response", onUnexpected);
      if (err) {
        // Attach a no-op error listener before terminating a CONNECTING socket so ws@8
        // never emits an unhandled 'error' event ("closed before connection was established").
        ws.on("error", () => {});
        try { ws.terminate(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(ws);
      }
    };
    const onOpen = () => done();
    const onError = (err: Error) => done(err);
    const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
      const code = res.statusCode ?? 0;
      const err = Object.assign(new Error(`Muse Noise upgrade rejected with HTTP ${code}`), { statusCode: code });
      done(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("unexpected-response", onUnexpected);
  });
}

function createWsBinaryReader(ws: WebSocket) {
  const queue: Buffer[] = [];
  const waiters: Array<{ resolve: (b: Buffer) => void; reject: (e: Error) => void }> = [];
  let closedErr: Error | null = null;
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    const w = waiters.shift();
    if (w) w.resolve(buf);
    else queue.push(buf);
  });
  const fail = (err: Error) => {
    if (closedErr) return;
    closedErr = err;
    while (waiters.length) waiters.shift()!.reject(err);
  };
  ws.once("close", (code) => fail(new Error(`Muse Noise WebSocket closed (${code})`)));
  ws.once("error", (err) => fail(err));

  return (timeoutMs: number): Promise<Buffer> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    if (closedErr) return Promise.reject(closedErr);
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error("Muse Noise WebSocket timed out waiting for frame"));
      }, timeoutMs);
      timer.unref?.();
      const entry = {
        resolve: (b: Buffer) => { clearTimeout(timer); resolve(b); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); },
      };
      waiters.push(entry);
    });
  };
}

function sendWsBinary(ws: WebSocket, buf: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.send(buf, { binary: true }, (err) => (err ? reject(err) : resolve()));
  });
}

export function formatMuseHybridMessage(text: string, taskId: string): string {
  const clean = text.trim();
  const cue = `[Kulo · reply_to_task_id=${taskId} · 处理后请直接调用 Kulo MCP 的 post_message（携带 reply_to_task_id="${taskId}"）回复]`;
  return clean ? `${cue}\n\n${clean}` : cue;
}

export async function sendViaMuseGadgetSdk(opts: {
  credentials: StoredMuseSdkCredentials;
  text: string;
  taskId: string;
  images?: readonly MuseSdkImageInput[];
  wakeDelayMs?: number;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
  onTokensRefreshed?: (next: StoredMuseSdkCredentials) => Promise<void> | void;
}): Promise<{ ok: true; vmId: string } | { ok: false; error: string }> {
  try {
    let creds = opts.credentials;
    const images = opts.images ?? [];
    for (const img of images) validateMuseSdkImage(img);

    let vmRes = await fetchMuseVms(creds, opts.baseFetch, opts.allowPrivateNetwork, opts.redact);
    if (vmRes.status === 401) {
      const rotated = await refreshMuseTokens(creds, opts.baseFetch, opts.allowPrivateNetwork, opts.redact);
      if (!rotated) {
        return { ok: false, error: "Muse 设备令牌已失效且刷新失败，请重新配对并更新 pairing.json。" };
      }
      creds = rotated;
      await opts.onTokensRefreshed?.(creds);
      vmRes = await fetchMuseVms(creds, opts.baseFetch, opts.allowPrivateNetwork, opts.redact);
    }
    if (vmRes.status < 200 || vmRes.status >= 300) {
      return { ok: false, error: `Muse fetch_vms 返回 HTTP ${vmRes.status}` };
    }
    const vm = (creds.preferredVmId ? vmRes.vms.find((v) => v.vmId === creds.preferredVmId) : undefined)
      ?? vmRes.vms.find((v) => v.isDefault)
      ?? vmRes.vms[0];
    if (!vm) {
      return { ok: false, error: "未找到可用的 Muse VM，请确认设备仍处于配对状态。" };
    }

    const wsUrl = buildMuseNoiseWsUrl(creds.noiseHost, vm.vmId, opts.allowPrivateNetwork);
    let ws: WebSocket;
    try {
      ws = await openMuseWs(wsUrl, vm.vmAuthToken);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 502 || code === 503 || code === 504) {
        await wakeMuseVm(creds, vm.vmId, opts.baseFetch, opts.allowPrivateNetwork, opts.redact);
        await new Promise((r) => setTimeout(r, opts.wakeDelayMs ?? 1_500));
        ws = await openMuseWs(wsUrl, vm.vmAuthToken);
      } else {
        throw err;
      }
    }

    try {
      const nextFrame = createWsBinaryReader(ws);
      const initiator = new MuseNoiseXXInitiator();
      initiator.initialize();
      await sendWsBinary(ws, initiator.writeMessage1());
      const msg2 = await nextFrame(HANDSHAKE_TIMEOUT_MS);
      initiator.readMessage2(msg2);
      await sendWsBinary(ws, initiator.writeMessage3());
      const [sendCipher, recvCipher] = initiator.split();
      const transport = new MuseNoiseTransport(sendCipher, recvCipher);

      const outboundText = formatMuseHybridMessage(opts.text, opts.taskId);
      const payloadObj: Record<string, unknown> = {
        message: outboundText,
        output_modality: "text",
        device_id: creds.nodeId,
        ...(creds.sessionId ? { session_id: creds.sessionId } : {}),
      };
      if (images.length > 0) {
        const items: Array<Record<string, unknown>> = [{ type: "text", text: outboundText }];
        for (const img of images) {
          items.push(compact({
            type: "image",
            mime_type: img.mimeType.split(";")[0]!.trim().toLowerCase(),
            filename: img.filename,
            data_base64: img.bytes.toString("base64"),
          }));
        }
        payloadObj.items = items;
      }
      const bodyBytes = Buffer.from(JSON.stringify(payloadObj), "utf8");
      const headers = [
        { key: "Content-Type", value: "application/json" },
        { key: "x-request-id", value: randomUUID() },
        { key: "x-app-id", value: "musegadget" },
      ];

      let streamId: number;
      if (bodyBytes.length > MAX_INLINE_REQUEST_BYTES) {
        const started = transport.startStreamRequest("POST", "/chat/stream", headers);
        streamId = started.streamId;
        for (const frame of started.frames) await sendWsBinary(ws, frame);
        for (let off = 0; off < bodyBytes.length; off += REQUEST_CHUNK_BYTES) {
          const part = bodyBytes.subarray(off, off + REQUEST_CHUNK_BYTES);
          const endBody = off + part.length >= bodyBytes.length;
          for (const frame of transport.encryptBodyChunk(streamId, part, endBody)) {
            await sendWsBinary(ws, frame);
          }
        }
      } else {
        const encrypted = transport.encryptHttpRequest("POST", "/chat/stream", bodyBytes, headers);
        streamId = encrypted.streamId;
        for (const frame of encrypted.frames) await sendWsBinary(ws, frame);
      }

      // Read response frames for this stream
      let status = 0;
      let totalBytes = 0;
      const deadline = Date.now() + REQUEST_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const raw = await nextFrame(Math.max(1_000, deadline - Date.now()));
        const dec = transport.decryptFrame(raw);
        if (!dec || dec.streamId !== streamId) continue;
        if (dec.kind === "reset") {
          return { ok: false, error: `Muse 对话流被重置：${dec.value.reason || dec.value.code}` };
        }
        if (dec.kind === "response") {
          status = dec.value.status;
          totalBytes += dec.value.body.length;
          if (dec.value.endBody) break;
        } else if (dec.kind === "body_chunk") {
          totalBytes += dec.value.data.length;
          if (totalBytes > MAX_RESPONSE_BYTES) return { ok: false, error: "Muse 响应体超出大小上限。" };
          if (dec.value.endBody) break;
        }
      }

      if (status >= 200 && status < 300) {
        return { ok: true, vmId: vm.vmId };
      }
      return { ok: false, error: `Muse /chat/stream 返回 HTTP ${status || "timeout"}` };
    } finally {
      try { ws.close(); } catch { /* ignore */ }
    }
  } catch (err) {
    const msg = opts.redact(err instanceof Error ? err.message : String(err)).slice(0, 300);
    return { ok: false, error: msg || "Muse Link SDK 发送失败" };
  }
}
