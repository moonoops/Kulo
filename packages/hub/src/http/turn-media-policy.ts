import { OFFICIAL_TURN_MAX_ATTACHMENT_BYTES, type DeviceTransport } from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";

export type TurnRestrictedKind = "screen_stream" | "video_call" | "voice_call" | "attachment";

export function isOfficialTurnTransport(transport?: DeviceTransport): boolean {
  return transport?.transportRoute === "p2p" && transport.p2pPath === "turn";
}

export function isOfficialTurnTextOnly(transport?: DeviceTransport): boolean {
  return isOfficialTurnTransport(transport) && transport?.turnPolicyMode === "text_only";
}

/**
 * Returns the maximum single-attachment size allowed over the current transport,
 * or `undefined` when unrestricted (LAN / public / direct P2P / self-hosted relay / Tailscale).
 * Returns `0` when the official TURN monthly budget guard is in `text_only` mode.
 */
export function turnAttachmentMaxBytes(transport?: DeviceTransport): number | undefined {
  if (!isOfficialTurnTransport(transport)) return undefined;
  return transport?.turnPolicyMode === "text_only" ? 0 : OFFICIAL_TURN_MAX_ATTACHMENT_BYTES;
}

export function turnMediaRestrictionError(kind: TurnRestrictedKind, transport?: DeviceTransport): KuloHttpError {
  if (isOfficialTurnTextOnly(transport)) {
    const msg = kind === "voice_call" || kind === "video_call"
      ? "当前官方中转处于月度流量保护（仅文字）模式，暂不支持语音或视频通话，请切换直连或自建中继后重试。"
      : kind === "screen_stream"
        ? "当前官方中转处于月度流量保护（仅文字）模式，暂不支持实时桌面画面，请切换直连或自建中继后重试。"
        : "当前官方中转处于月度流量保护（仅文字）模式，暂不支持附件传输，请切换直连或自建中继后重试。";
    return new KuloHttpError(403, "turn_text_only_mode", msg);
  }
  const msg = kind === "screen_stream"
    ? "当前通过官方中转连接，暂不支持实时桌面画面流，请切换直连、自建中继或 Tailscale 后重试。"
    : kind === "video_call"
      ? "当前通过官方中转连接，暂不支持高清视频通话或画面共享，仅支持低码率语音通话。"
      : "当前通过官方中转连接，暂不支持传输超过 20 MiB 的大文件或视频，请切换直连、自建中继或 Tailscale 后重试。";
  return new KuloHttpError(403, "turn_media_restricted", msg);
}

export function assertTurnUploadAllowed(transport: DeviceTransport | undefined, sizeBytes?: number): number | undefined {
  const maxBytes = turnAttachmentMaxBytes(transport);
  if (maxBytes === undefined) return undefined;
  if (maxBytes === 0 || (sizeBytes !== undefined && Number.isFinite(sizeBytes) && sizeBytes > maxBytes)) {
    throw turnMediaRestrictionError("attachment", transport);
  }
  return maxBytes;
}

export function assertTurnDownloadAllowed(transport: DeviceTransport | undefined, sizeBytes: number, isThumbnail: boolean): void {
  const maxBytes = turnAttachmentMaxBytes(transport);
  if (maxBytes === undefined) return;
  if (maxBytes === 0) throw turnMediaRestrictionError("attachment", transport);
  if (!isThumbnail && sizeBytes > maxBytes) throw turnMediaRestrictionError("attachment", transport);
}

export function assertTurnVoiceCallCreateAllowed(transport: DeviceTransport | undefined): { disallowVideo: boolean } {
  if (!isOfficialTurnTransport(transport)) return { disallowVideo: false };
  if (isOfficialTurnTextOnly(transport)) throw turnMediaRestrictionError("voice_call", transport);
  return { disallowVideo: true };
}

export async function* limitAsyncByteStream(
  source: AsyncIterable<Buffer>,
  maxBytes: number,
  onExceeded: () => Error,
): AsyncGenerator<Buffer> {
  let seen = 0;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    seen += buf.byteLength;
    if (seen > maxBytes) throw onExceeded();
    yield buf;
  }
}
