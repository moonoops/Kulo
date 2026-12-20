import type { VoiceLiveProvider } from "@kulo/protocol";

export class VoiceLiveError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus?: number) { super(message); this.name = "VoiceLiveError"; }
}

const FAIL_RULES: ReadonlyArray<readonly [(p: VoiceLiveProvider, s?: number, r?: string) => boolean, string, string]> = [
  [(p, _s, r = "") => p === "vertex" && /(?:project|location).*(?:required|missing|must|invalid)|(?:required|missing).*(?:project|location)/i.test(r), "voice_vertex_resource_required", "Vertex Live 要求额外的资源参数，当前仅 API Key 的连接未通过。"],
  [(p, _s, r = "") => p === "vertex" && /express|api.?key.{0,40}(?:not supported|unsupported)|(?:not supported|unsupported).{0,40}api.?key/i.test(r), "voice_vertex_key_unsupported", "该 Vertex API Key 渠道不支持当前 Live 会话。"],
  [(_p, s, r = "") => s === 401 || s === 403 || /unauthenticated|permission.?denied|invalid.{0,20}(?:key|credential)|api.?key.{0,20}(?:invalid|expired|not valid)/i.test(r), "voice_live_auth_failed", "语音服务拒绝了 API Key 或当前模型权限。"],
  [(_p, s, r = "") => s === 429 || /resource.?exhausted|quota exceeded|rate limit/i.test(r), "voice_live_rate_limited", "实时语音服务额度不足或请求过多，请稍后重试。"],
  [(_p, s) => s !== undefined && s >= 500, "voice_live_service_error", "实时语音服务暂时不可用，请稍后重试。"],
  [(_p, s, r = "") => s === 404 || /model.{0,80}(?:not found|not supported|unsupported|unavailable)|(?:not found|unsupported).{0,80}model/i.test(r), "voice_live_model_unavailable", "所选 Live 模型在当前渠道不可用。"],
  [(_p, _s, r = "") => /(?:exceed|exceeds|limit|too long|max(?:imum)?).{0,60}(?:token|context|input|instruction|length)|(?:token|context|input|instruction).{0,60}(?:exceed|exceeds|limit|too long|maximum)/i.test(r), "voice_live_context_too_large", "通话上下文超出实时语音模型上限，请重试或开启新对话。"],
  [(p) => p === "vertex", "voice_vertex_live_unavailable", "Vertex API Key 未能建立 Live 会话，请检查模型与渠道支持。"],
];

export const safeFail = (p: VoiceLiveProvider, s?: number, r = "") => {
  const hit = FAIL_RULES.find(([m]) => m(p, s, r));
  return hit ? new VoiceLiveError(hit[1], hit[2], s) : new VoiceLiveError("voice_live_unavailable", "实时语音连接失败，请检查模型、音色与服务权限。", s);
};
