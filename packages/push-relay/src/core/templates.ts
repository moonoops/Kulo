import { RelayError } from "./errors.js";
import { fitsApnsPayloadBudget, validatePushRelaySendRequest, type PushRelaySendRequest } from "./schema.js";
import type { SealedRelayTokenPayload } from "./sealed-token.js";

/** Keep the wire order stable for clients that measure the serialized template. */
export function buildApnsPushPayload(input: PushRelaySendRequest) {
  const checked = validatePushRelaySendRequest(input);
  if (!checked.ok) throw new RelayError(400, "invalid_request");
  const request = checked.value;
  const enc = request.enc;
  const aps = request.pushType === "e2ee_background" ? { "content-available": 1 } : {
    alert: { title: "Kulo", body: request.locale === "zh" ? "你有一条新通知。" : "You have a new notification." },
    category: request.category,
    ...(request.badge === undefined ? {} : { badge: request.badge }),
    sound: "default",
    "interruption-level": request.urgent ? "time-sensitive" : "active",
    "mutable-content": enc ? 1 : 0,
  };
  const payload = {
    aps,
    kulo: {
      v: 2, id: request.notificationId, cid: request.collapseIdHash,
      ...(enc ? { enc: { v: 1, alg: enc.alg, kid: enc.kid, kv: enc.kv, iv: enc.iv, ct: enc.ct } } : {}),
    },
  };
  if (!fitsApnsPayloadBudget(payload)) throw new RelayError(413, "payload_too_large");
  return payload;
}

export function buildApnsPushHeaders(request: PushRelaySendRequest, sealed: SealedRelayTokenPayload): Record<string, string> {
  const alert = request.pushType === "e2ee_alert";
  return {
    "apns-topic": sealed.bundleId,
    "apns-push-type": alert ? "alert" : "background",
    "apns-priority": alert ? "10" : "5",
    "apns-collapse-id": request.collapseIdHash,
    "apns-id": request.notificationId,
    ...(request.expiration === undefined ? {} : { "apns-expiration": String(request.expiration) }),
  };
}
