import type http from "node:http";
import type {
  MuseBleAdvertisementMode,
  MuseBlePairingStatus,
  PersonalBotsWorkspaceSnapshot,
} from "@kulo/protocol";
import { errorReplyFields, httpErr, isLocalCtrl, jsonReply, readBody } from "./peer-http-helpers.js";

const MUSE_BLE_ROUTE_RE = /^\/api\/remote-agents\/bots\/([^/]+)\/muse-ble-pair$/;
const ALLOWED_START_KEYS = new Set(["sdkToken", "advertisementMode"]);

export interface PeerMuseBleHubApi {
  getPersonalBots: () => Promise<PersonalBotsWorkspaceSnapshot>;
  commitMusePairing: (accountId: string, patch: { musePairingJson: string; museSdkToken?: string }) => Promise<void>;
}

export interface PeerMuseBlePairingBridge {
  getStatus(accountId: string): MuseBlePairingStatus;
  startPairing(
    accountId: string,
    opts: { sdkToken?: string; advertisementMode?: MuseBleAdvertisementMode },
    hubApi: PeerMuseBleHubApi,
  ): Promise<MuseBlePairingStatus>;
  stopPairing(accountId: string): MuseBlePairingStatus;
  close(): void;
}

function parseStartBody(raw: Buffer): { sdkToken?: string; advertisementMode?: MuseBleAdvertisementMode } {
  if (!raw.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw httpErr("启动 Muse 蓝牙配对参数无效。", 400, "invalid_remote_agent_request");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw httpErr("启动 Muse 蓝牙配对参数无效。", 400, "invalid_remote_agent_request");
  }
  const body = parsed as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!ALLOWED_START_KEYS.has(key)) {
      throw httpErr("启动 Muse 蓝牙配对参数无效。", 400, "invalid_remote_agent_request");
    }
  }
  let sdkToken: string | undefined;
  if (body.sdkToken !== undefined) {
    if (typeof body.sdkToken !== "string") throw httpErr("Muse SDK Token 无效。", 400, "invalid_remote_agent_request");
    if (body.sdkToken.length > 256) throw httpErr("Muse SDK Token 长度超出上限。", 400, "invalid_remote_agent_request");
    sdkToken = body.sdkToken;
  }
  let advertisementMode: MuseBleAdvertisementMode | undefined;
  if (body.advertisementMode !== undefined) {
    if (body.advertisementMode !== "name-only" && body.advertisementMode !== "name-and-service") {
      throw httpErr("蓝牙广播模式无效。", 400, "invalid_remote_agent_request");
    }
    advertisementMode = body.advertisementMode;
  }
  return {
    ...(sdkToken !== undefined ? { sdkToken } : {}),
    ...(advertisementMode !== undefined ? { advertisementMode } : {}),
  };
}

export function tryHandlePeerMuseBleRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  bridge: PeerMuseBlePairingBridge,
  hubApi: PeerMuseBleHubApi,
): boolean {
  const match = MUSE_BLE_ROUTE_RE.exec(pathname);
  if (!match) return false;
  if (!isLocalCtrl(req)) {
    jsonReply(res, 403, { error: "请在本机操作。" });
    return true;
  }
  let accountId: string;
  try {
    accountId = decodeURIComponent(match[1]!);
  } catch {
    jsonReply(res, 400, { error: "账号标识无效。", code: "invalid_remote_agent_request" });
    return true;
  }
  if (!accountId || accountId.length > 128) {
    jsonReply(res, 400, { error: "账号标识无效。", code: "invalid_remote_agent_request" });
    return true;
  }
  const method = (req.method ?? "").toUpperCase();
  if (method === "GET") {
    jsonReply(res, 200, bridge.getStatus(accountId));
    return true;
  }
  if (method === "DELETE") {
    jsonReply(res, 200, bridge.stopPairing(accountId));
    return true;
  }
  if (method === "POST") {
    void (async () => {
      const opts = parseStartBody(await readBody(req, 16 * 1024));
      const status = await bridge.startPairing(accountId, opts, hubApi);
      jsonReply(res, 200, status);
    })().catch((err: unknown) => {
      const r = errorReplyFields(err, "无法启动本机蓝牙配对。");
      jsonReply(res, r.status, r.body);
    });
    return true;
  }
  jsonReply(res, 405, { error: "Method Not Allowed" });
  return true;
}
