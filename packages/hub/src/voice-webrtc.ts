import type { WebSocket } from "ws";
import { isKuloHttpError } from "./core/errors.js";
import { hubFetch, readBoundedResponseText } from "./core/http-client.js";
import { compact, isRecord } from "./core/validation.js";
import { safeFail, VoiceLiveError } from "./voice-live-errors.js";

export { supportsLiveVideo, supportsWebRtcLiveVideo, supportsWsLiveVideo } from "@kulo/protocol";

export interface LiveWebRtcSession { answer: string; sideband: string }
export type LiveWebRtcLogger = (phase: string, details: Record<string, unknown>, raw?: string) => void;

const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

// Media bypasses both control sockets. Fail closed even if a lost TCP route
// never delivers a close frame. A browser also needs an application heartbeat.
export function monitorLiveSocket(socket: WebSocket, lost: () => void, heartbeat?: () => void) {
  let missed = 0;
  const pong = () => { missed = 0; };
  socket.on("pong", pong);
  const timer = setInterval(() => {
    if (socket.readyState !== 1 || missed >= 3) return lost();
    missed++;
    try { socket.ping(); } catch { return lost(); }
    heartbeat?.();
  }, 5000);
  timer.unref?.();
  return () => { clearInterval(timer); socket.off("pong", pong); };
}

// SDP is exchanged once, only on the already authenticated call socket. Neither
// the browser nor the upstream JSON can supply the destination for the API key.
function validSdp(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= 64 * 1024 && !value.includes("\0") &&
    /^v=0\r?\n/.test(value) && /^m=audio [1-9]\d* /m.test(value) && /^m=application [1-9]\d* /m.test(value);
}

export function validVideoOffer(value: unknown): value is string {
  return validSdp(value) && /^m=video [1-9]\d* /m.test(value) && /^a=rtpmap:\d+ H264\/90000\r?$/im.test(value);
}

function parseHttpErrorBody(raw: string): { reason: string; errorType?: string; errorCode?: string; param?: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const err = isRecord(parsed.error) ? parsed.error : parsed;
      return {
        reason: optStr(err.message) ?? "",
        errorType: optStr(err.type),
        errorCode: optStr(err.code),
        param: optStr(err.param),
      };
    }
  } catch { /* non-JSON error body */ }
  return { reason: "" };
}

export async function exchangeLiveOffer(input: {
  endpoint: string; apiKey: string; session: Record<string, unknown>; sdp: string;
  signal?: AbortSignal; timeoutMs: number; onLog?: LiveWebRtcLogger;
}): Promise<LiveWebRtcSession> {
  const { endpoint, apiKey, session, sdp, signal, timeoutMs, onLog } = input;
  if (!validVideoOffer(sdp)) {
    onLog?.("webrtc_invalid_offer", { sdpBytes: typeof sdp === "string" ? Buffer.byteLength(sdp) : -1 });
    throw new VoiceLiveError("invalid_voice_offer", "通话需要支持 H.264 的 WebRTC 连接。");
  }
  let response: Response;
  try {
    response = await hubFetch(endpoint, {
      signal, timeoutMs, method: "POST", redirect: "error", headers: { Authorization: `Bearer ${apiKey}` },
      json: { session, transport: { type: "webrtc", sdp } },
    });
  } catch (err) {
    if (signal?.aborted) throw new VoiceLiveError("voice_live_cancelled", "通话连接已取消。");
    if (isKuloHttpError(err) && err.code === "upstream_timeout") {
      onLog?.("webrtc_offer_timeout", { timeoutMs });
      throw new VoiceLiveError("voice_live_timeout", "实时语音连接超时，请重试。", 504);
    }
    onLog?.("webrtc_offer_network", compact({ code: isKuloHttpError(err) ? err.code : undefined }), err instanceof Error ? err.message : String(err));
    throw new VoiceLiveError("voice_live_network_error", "无法建立实时通话，请检查网络与代理配置。");
  }
  if (!response.ok) {
    const rawBody = await readBoundedResponseText(response, 16 * 1024).catch(() => "");
    const { reason, errorType, errorCode, param } = parseHttpErrorBody(rawBody);
    onLog?.("webrtc_offer_http", compact({ status: response.status, errorType, errorCode, param }), reason || rawBody);
    throw safeFail("openai", response.status, reason);
  }
  const invalid = (cause: string) => {
    onLog?.("webrtc_offer_invalid_response", { status: response.status, cause });
    return new VoiceLiveError("voice_live_invalid_response", "语音服务未返回有效的 WebRTC 连接。");
  };
  let data: unknown;
  try { data = JSON.parse(await readBoundedResponseText(response, 128 * 1024)); }
  catch { throw invalid("json"); }
  if (!isRecord(data) || !isRecord(data.session) || !isRecord(data.transport)) throw invalid("shape");
  const { id } = data.session, { sdp: answer, type } = data.transport;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,255}$/.test(id)) throw invalid("session_id");
  if (type !== "webrtc") throw invalid("transport_type");
  if (!validSdp(answer)) throw invalid("answer_sdp");
  if (apiKey.length >= 8 && answer.includes(apiKey)) throw invalid("secret_leak");
  return { answer, sideband: `${endpoint.replace(/^http/, "ws")}/${id}/attach` };
}
