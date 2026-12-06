import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { equalSecret, isDeviceName, NODE_ID_RE, parseDeviceInfo, secret } from "./device-helpers.js";

export const MOBILE_INVITATION_TTL_MS = 10 * 60_000;
export const WATCH_INVITATION_TTL_MS = 5 * 60_000;
export const MOBILE_PAIRING_RECOVERY_TTL_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID = /^device-[0-9a-f]{16}$/;
const QR_BUDGET = 2100;
const SNAP = "hub-snapshot" as const;
const ID_CHANGED = "主脑身份已变化，请刷新二维码后重新配对。";
const BAD_SNAP = "主脑集群连接快照无效。";
const INV_BAD = "mobile_invitation_invalid";
const ID_CODE = "mobile_identity_changed";
const CONFLICT = "mobile_pairing_conflict";
const REVOKED = "mobile_device_revoked";

type Cand = P.MobileConnectionCandidate;
type InvData = P.MobileInvitationData;
type SnapSrc = typeof SNAP | undefined;
type SnapFields = Pick<P.MobilePublicProfile, "endpointRevision" | "cluster" | "clusterHubs">;
export type MobileProfileMetadata = P.MobileConnectionMetadata & SnapFields & { version?: 1 | 2 };
export interface StoredMobileIdentity extends Pick<P.MobileInvitationOptions, "targetPlatform" | "deviceNameHint"> {
  invitationId: string; installationHash: string; readonly platform?: P.MobileDevicePlatform;
}
export interface StoredMobileInvitation extends P.MobileInvitationOptions {
  id: string; deviceId: string; tokenHash: string; name: string; expiresAt: number;
  metadata: P.MobileConnectionMetadata; p2pPairing?: P.MobileP2pPairing;
  binding?: { installationHash: string; attemptHash: string; pairedAt: number; recoveryExpiresAt: number };
}

export class MobilePairingValidationError extends KuloHttpError {
  constructor(message: string, status = 400, code = "mobile_invalid_request") { super(status, code, message); this.name = "MobilePairingValidationError"; }
}
function fail(msg: string, status = 400, code = "mobile_invalid_request"): never { throw new MobilePairingValidationError(msg, status, code); }
function badMeta(msg: string): never { fail(msg, 400, "mobile_invalid_metadata"); }
const isPlatform = (v: unknown): v is P.MobileDevicePlatform => v === "watchos" || v === "ios" || v === "android";
const isNodeId = (v: unknown): v is string => typeof v === "string" && NODE_ID_RE.test(v);
const isNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const asObj = (v: unknown) => (isRecord(v) ? v : fail("手机连接请求格式无效。"));
const reqText = (v: unknown, max: number, label: string) =>
  typeof v === "string" && !!v.trim() && v.trim().length <= max && !/[\x00-\x1f\x7f]/.test(v) ? v.trim() : fail(`${label}无效。`);
const reqUuid = (v: unknown, label: string) => (typeof v === "string" && UUID.test(v) ? v.toLowerCase() : fail(`${label}须为随机 UUID。`));
const isLowerUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v) && v === v.toLowerCase();

export const mobileSecretHash = (kind: "invitation" | "installation" | "attempt", v: string) =>
  createHash("sha256").update(`kulo.mobile.${kind}\0`).update(v).digest("hex");
export const sameMobileHash = equalSecret;

function parseCandidates(val: unknown, source?: SnapSrc, allowEmpty = false): Cand[] {
  if (!Array.isArray(val) || (!allowEmpty && !val.length) || (source !== SNAP && val.length > 32)) badMeta("请提供有效的主脑连接入口。");
  const out: Cand[] = [], seen = new Set<string>();
  for (const raw of val) {
    const { route, origin, tlsPinned, relayNodeId, relayNodeName, priority } = asObj(raw);
    if (!P.isConnectionRoute(route)) badMeta("主脑连接类型无效。");
    if (tlsPinned !== undefined && typeof tlsPinned !== "boolean") badMeta("连接入口的证书固定配置无效。");
    if (relayNodeId !== undefined && !isNodeId(relayNodeId)) badMeta("中继节点标识无效。");
    if (relayNodeName !== undefined && (typeof relayNodeName !== "string" || !relayNodeName.trim() || relayNodeName.length > 100 || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(relayNodeName))) badMeta("中继节点名称无效。");
    if (priority !== undefined && !isNonNeg(priority)) badMeta("连接优先级无效。");
    let u: URL;
    try { u = new URL(reqText(origin, 2048, "主脑地址")); }
    catch (e) { if (e instanceof TypeError || e instanceof MobilePairingValidationError) badMeta("主脑地址无效。"); throw e; }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/" || u.port === "0") {
      badMeta("手机连接入口必须是没有凭证和路径的 HTTPS 地址。");
    }
    const key = `${route}\0${u.origin}\0${relayNodeId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(compact({
      route, origin: u.origin, tlsPinned: tlsPinned as boolean | undefined,
      relayNodeId: relayNodeId as string | undefined, relayNodeName: relayNodeName as string | undefined, priority: priority as number | undefined,
    }));
  }
  return out;
}

function parseSnap(i: Record<string, unknown>): SnapFields & { version?: 2 } {
  if (i.endpointRevision === undefined && i.cluster === undefined && i.clusterHubs === undefined) return {};
  const { endpointRevision, clusterHubs } = i, { epoch, primaryNodeId, preferredPrimaryNodeId } = asObj(i.cluster);
  if (i.version !== 2 || !isNonNeg(endpointRevision) || !isNonNeg(epoch) || epoch < 1 || !isNodeId(primaryNodeId) || !isNodeId(preferredPrimaryNodeId) || !Array.isArray(clusterHubs)) {
    badMeta(BAD_SNAP);
  }
  return {
    version: 2, endpointRevision, cluster: { epoch, primaryNodeId, preferredPrimaryNodeId },
    clusterHubs: clusterHubs.map((v) => {
      const h = asObj(v), { role, priority, spkiSHA256, candidates } = h;
      if (!isNodeId(h.nodeId) || (role !== "primary" && role !== "standby") || !isNonNeg(priority) ||
          !P.isValidSpkiSha256(spkiSHA256) || !Array.isArray(candidates) || !candidates.every(P.isPeerConnectionEndpoint)) badMeta(BAD_SNAP);
      return { nodeId: h.nodeId, name: reqText(h.name, 256, "节点名称"), role, priority, spkiSHA256, candidates: parseCandidates(candidates, SNAP, true) };
    }),
  };
}

export function parseMobileMetadata(v: unknown, source?: SnapSrc, allowEmpty = false): MobileProfileMetadata {
  const i = asObj(v), hubName = reqText(i.hubName, 256, "主脑名称");
  if (!P.isValidSpkiSha256(i.spkiSHA256)) badMeta("主脑身份指纹须为小写 SHA-256。");
  const snap = source === SNAP ? parseSnap(i) : {};
  const pol = i.cloudP2PPolicy === undefined ? undefined : P.CloudP2pPolicySchema.safeParse(i.cloudP2PPolicy);
  if (pol && !pol.success) badMeta("P2P 远程直连策略无效。");
  return compact({
    hubId: i.hubId !== undefined ? reqText(i.hubId, 256, "主脑标识") : undefined,
    hubName, spkiSHA256: i.spkiSHA256, candidates: parseCandidates(i.candidates, source, allowEmpty || !!snap.cluster),
    cloudP2PPolicy: pol?.success ? pol.data : undefined, ...snap,
  });
}

export function buildMobileProfile(
  hubId: string, d: { id: string; name: string; pairedAt?: number; mobile?: StoredMobileIdentity; companionDeviceId?: string }, m: MobileProfileMetadata,
): P.MobilePublicProfile {
  return compact({
    version: m.version ?? 1, hubId, hubName: m.hubName, spkiSHA256: m.spkiSHA256, deviceId: d.id, name: d.name,
    pairedAt: d.pairedAt!, candidates: m.candidates.map((c) => ({ ...c })), endpointRevision: m.endpointRevision,
    cluster: m.cluster && { ...m.cluster }, clusterHubs: m.clusterHubs && cloneJson(m.clusterHubs),
    cloudP2PPolicy: m.cloudP2PPolicy && { ...m.cloudP2PPolicy },
    targetPlatform: d.mobile?.targetPlatform, deviceNameHint: d.mobile?.deviceNameHint, companionDeviceId: d.companionDeviceId,
  });
}

function inviteOpts(i: Record<string, unknown>): P.MobileInvitationOptions {
  const { targetPlatform, companionDeviceId } = i;
  if (targetPlatform !== undefined && !isPlatform(targetPlatform)) fail("邀请的目标平台无效。");
  if (companionDeviceId !== undefined && (targetPlatform !== "watchos" || !isNodeId(companionDeviceId))) fail("邀请的伴侣设备无效。");
  return compact({ targetPlatform, companionDeviceId, deviceNameHint: i.deviceNameHint !== undefined ? reqText(i.deviceNameHint, 100, "设备名称") : undefined });
}

export function parseMobileInvitationInput(v: unknown, source?: SnapSrc) {
  const i = asObj(v), options = inviteOpts(i), { hubId, hubName, spkiSHA256, candidates, p2pPairing: rawP2p } = i;
  const p2pPairing = rawP2p !== undefined ? P.decodeMobileP2pPairing(rawP2p) : undefined;
  if (rawP2p !== undefined && !p2pPairing) badMeta("P2P 配对信息无效。");
  return compact({
    name: i.name === undefined ? "新手机" : reqText(i.name, 100, "设备名称"),
    options, metadata: parseMobileMetadata({ hubId, hubName, spkiSHA256, candidates }, source, !!p2pPairing), p2pPairing,
  });
}

export function parseMobilePairingRequest(v: unknown): P.MobilePairingRequest {
  const i = asObj(v);
  if (typeof i.invitationToken !== "string" || !TOKEN.test(i.invitationToken)) fail("手机配对凭证无效。", 401, INV_BAD);
  if (!P.isDeviceSystemInfo(i.info)) fail("手机设备信息无效。");
  if (i.companionDeviceId !== undefined && !isNodeId(i.companionDeviceId)) fail("配对的伴侣设备无效。");
  return compact({
    invitationId: reqUuid(i.invitationId, "邀请标识"), invitationToken: i.invitationToken,
    attemptId: reqUuid(i.attemptId, "配对尝试标识"), installationId: reqUuid(i.installationId, "安装身份"),
    deviceName: reqText(i.deviceName, 100, "设备名称"), companionDeviceId: i.companionDeviceId, info: parseDeviceInfo(i.info),
  });
}

const checkHub = (meta: P.MobileConnectionMetadata, hubId: string) => {
  if (meta.hubId !== undefined && meta.hubId !== hubId) fail("手机连接信息不属于当前主脑。", 400, "mobile_identity_mismatch");
};

export function createMobileInvitationRecord(
  hubId: string, i: { version?: 1 | 2; [k: string]: unknown }, source: SnapSrc, isIos: (id: string) => boolean, checkLimit: () => void,
): { stored: StoredMobileInvitation; invitation: P.MobileInvitation } {
  const version = i.version ?? 1;
  if (version !== 1 && version !== 2) badMeta("手机邀请版本无效。");
  const { name, metadata, options, p2pPairing } = parseMobileInvitationInput(i, source);
  checkHub(metadata, hubId);
  if (options.companionDeviceId && !isIos(options.companionDeviceId)) fail("伴侣设备必须是已配对的 iPhone。", 400, "mobile_companion_invalid");
  checkLimit();
  const id = randomUUID(), deviceId = `device-${randomBytes(8).toString("hex")}`, token = secret();
  const watch = options.targetPlatform === "watchos", expiresAt = Date.now() + (watch ? WATCH_INVITATION_TTL_MS : MOBILE_INVITATION_TTL_MS);
  const data: InvData = compact({
    kind: "kulo.mobile.invite" as const, version, hubId, hubName: metadata.hubName, invitationId: id, invitationToken: token,
    deviceId, expiresAt, spkiSHA256: metadata.spkiSHA256, candidates: metadata.candidates.map((c) => ({ ...c })), ...options, p2pPairing,
  });
  return {
    stored: compact({ id, deviceId, name, tokenHash: mobileSecretHash("invitation", token), metadata, expiresAt, ...options, p2pPairing }),
    invitation: compact({ id, deviceId, expiresAt, qrValue: encodeMobileInvitation(data), ...options, invitation: watch ? data : undefined }),
  };
}

export function resolveMobilePairing<T extends { id: string; pairedAt?: number; mobile?: StoredMobileIdentity }>(p: {
  hubId: string; input: unknown; expectedSpkiSHA256?: string; currentMetadata?: MobileProfileMetadata;
  invites: readonly StoredMobileInvitation[]; devices: readonly T[];
  isRevoked: (id: string) => boolean; isIosCompanion: (id: string) => boolean;
}) {
  const req = parseMobilePairingRequest(p.input), inv = p.invites.find((e) => e.id === req.invitationId);
  if (!inv || !equalSecret(mobileSecretHash("invitation", req.invitationToken), inv.tokenHash)) fail("手机配对凭证无效或已过期。", 401, INV_BAD);
  const invPin = inv.metadata.spkiSHA256, comp = inv.companionDeviceId;
  if (p.expectedSpkiSHA256 !== undefined && invPin !== p.expectedSpkiSHA256) fail(ID_CHANGED, 409, ID_CODE);
  const metadata = p.currentMetadata ? parseMobileMetadata(p.currentMetadata, SNAP, !!inv.p2pPairing) : inv.metadata;
  checkHub(metadata, p.hubId);
  if (metadata.spkiSHA256 !== invPin) fail(ID_CHANGED, 409, ID_CODE);
  if (p.isRevoked(inv.deviceId)) fail("手机设备已被移除。", 403, REVOKED);
  if (inv.targetPlatform && req.info.platform.trim().toLowerCase() !== inv.targetPlatform) fail("设备平台与邀请不匹配。", 409, "mobile_platform_mismatch");
  if (req.companionDeviceId !== undefined && req.companionDeviceId !== comp) fail("伴侣设备与邀请不匹配。", 409, "mobile_companion_mismatch");
  const now = Date.now(), inst = mobileSecretHash("installation", req.installationId), att = mobileSecretHash("attempt", req.attemptId), b = inv.binding;
  if (b) {
    if (now >= b.recoveryExpiresAt) fail("手机配对恢复期限已过，请重新添加设备。", 401, "mobile_recovery_expired");
    if (!equalSecret(inst, b.installationHash) || !equalSecret(att, b.attemptHash)) fail("此邀请已用于另一项手机配对。", 409, CONFLICT);
    const existing = p.devices.find((e) => e.id === inv.deviceId && e.pairedAt && e.mobile?.invitationId === inv.id && equalSecret(e.mobile.installationHash, inst));
    if (!existing) fail("手机配对记录已失效，请重新添加设备。", 403, REVOKED);
    return { metadata, existing };
  }
  if (now >= inv.expiresAt) fail("手机邀请已过期，请刷新二维码。", 401, "mobile_invitation_expired");
  if (comp && !p.isIosCompanion(comp)) fail("伴侣 iPhone 的配对已失效。", 403, "mobile_companion_revoked");
  if (p.devices.some((e) => e.id === inv.deviceId)) fail("手机配对记录发生冲突。", 409, CONFLICT);
  return {
    metadata,
    created: compact({
      id: inv.deviceId, name: inv.name === "新手机" ? req.deviceName : inv.name, kind: "reverse-ws" as const,
      rootDir: "", envToken: secret(), clientToken: secret(), pairedAt: now, info: req.info, companionDeviceId: comp,
      mobile: compact({ invitationId: inv.id, installationHash: inst, platform: P.resolveMobileDeviceKind(req.info.platform), targetPlatform: inv.targetPlatform, deviceNameHint: inv.deviceNameHint }),
    }),
    completedInvite: { ...inv, binding: { installationHash: inst, attemptHash: att, pairedAt: now, recoveryExpiresAt: now + MOBILE_PAIRING_RECOVERY_TTL_MS } },
  };
}

const invUri = (v: InvData) => `kulo://pair?data=${Buffer.from(JSON.stringify(v)).toString("base64url")}`;
const byteLen = (s: string) => Buffer.byteLength(s);
function truncName(name: string) { let out = "", b = 0; for (const ch of name) { if ((b += byteLen(ch)) > 64) break; out += ch; } return out; }

export function buildInvitationPayloadWithQrBudget(value: InvData): InvData {
  const norm = value.p2pPairing ? P.decodeMobileP2pPairing(value.p2pPairing, value.expiresAt) : undefined;
  const base: InvData = norm ? { ...value, p2pPairing: P.encodeCompactMobileP2pPairing(norm) } : value;
  if (byteLen(invUri(base)) <= QR_BUDGET) return base;
  const payload = { ...base, candidates: base.candidates.map(({ relayNodeName: _, ...r }) => r) };
  const fits = (items: Cand[]) => byteLen(invUri({ ...payload, candidates: items })) <= QR_BUDGET;
  if (fits(payload.candidates)) return payload;
  payload.hubName = truncName(payload.hubName);
  if (fits(payload.candidates)) return payload;

  const seen = new Set<string>(), cands: Cand[] = [];
  for (const { route, origin, tlsPinned, relayNodeId, priority } of payload.candidates) {
    const k = `${route}\0${origin}`;
    if (seen.has(k)) continue;
    seen.add(k);
    cands.push(compact({ route, origin, tlsPinned, relayNodeId: relayNodeId || undefined, priority: priority !== undefined && priority !== 100 ? priority : undefined }));
  }
  const cmp = (a: Cand, b: Cand) =>
    P.CONNECTION_ROUTE_PRIORITY[a.route] - P.CONNECTION_ROUTE_PRIORITY[b.route] || (a.priority ?? 0) - (b.priority ?? 0) || Number(a.origin.includes("[")) - Number(b.origin.includes("["));
  cands.sort(cmp);
  if (fits(cands)) return { ...payload, candidates: cands };

  const ext = cands.find((c) => (c.route === "public" || c.route === "relay") && fits([c]))?.route;
  const groups = [...new Set([...(ext ? [ext] : []), "lan", "public", "p2p", "relay", "tailscale"])].map((r) => cands.filter((c) => c.route === r)).filter((g) => g.length);
  let kept = groups.map((g) => g[0]!);
  if (!fits(kept)) {
    kept = [];
    for (const g of groups) {
      const s = g.reduce((a, b) => (byteLen(JSON.stringify(a)) <= byteLen(JSON.stringify(b)) ? a : b));
      if (fits([...kept, s])) kept.push(s);
    }
  }
  const relays = new Set(kept.map((c) => c.relayNodeId).filter(Boolean)), sec: Cand[] = [];
  const first = cands.filter((c) => !kept.includes(c)).filter((c) => !c.relayNodeId || (!relays.has(c.relayNodeId) ? (relays.add(c.relayNodeId), true) : (sec.push(c), false)));
  for (const c of [...first, ...sec]) if (fits([...kept, c])) kept.push(c);
  if (!kept.length && (!payload.p2pPairing || !fits([]))) fail("连接入口过多，无法生成可扫描的手机邀请。", 400, "mobile_invitation_too_large");
  return { ...payload, candidates: kept.sort(cmp) };
}

export const encodeMobileInvitation = (v: InvData) => invUri(buildInvitationPayloadWithQrBudget(v));

export function isStoredMobileInvitation(v: unknown): v is StoredMobileInvitation {
  if (!isRecord(v)) return false;
  const r = v as unknown as StoredMobileInvitation;
  if (!isLowerUuid(r.id) || typeof r.deviceId !== "string" || !DEVICE_ID.test(r.deviceId) || typeof r.tokenHash !== "string" || !SHA256.test(r.tokenHash) || !isNonNeg(r.expiresAt)) return false;
  try {
    reqText(r.name, 100, "设备名称"); inviteOpts(v);
    const hasP2p = r.p2pPairing !== undefined;
    if (hasP2p && !P.decodeMobileP2pPairing(r.p2pPairing, r.expiresAt)) return false;
    parseMobileMetadata(r.metadata, SNAP, hasP2p);
  } catch (e) { if (e instanceof MobilePairingValidationError) return false; throw e; }
  const b = r.binding;
  return b === undefined || (isRecord(b) && SHA256.test(b.installationHash) && SHA256.test(b.attemptHash) && isNonNeg(b.pairedAt) && isNonNeg(b.recoveryExpiresAt) && b.recoveryExpiresAt > b.pairedAt);
}

export function isStoredMobileIdentity(v: unknown): v is StoredMobileIdentity {
  if (!isRecord(v)) return false;
  const r = v as unknown as StoredMobileIdentity;
  return isLowerUuid(r.invitationId) && typeof r.installationHash === "string" && SHA256.test(r.installationHash) &&
    (r.platform === undefined || isPlatform(r.platform)) && (r.targetPlatform === undefined || r.targetPlatform === r.platform) &&
    (r.deviceNameHint === undefined || isDeviceName(r.deviceNameHint));
}
