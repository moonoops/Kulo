import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { KuloHttpError } from "../core/errors.js";

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export const safeEqualHex = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

export interface SignedArtifactTokenPayload {
  v: 1;
  a: string;
  t: string;
  r: string;
  acc: string;
  e: number;
  o: 0 | 1;
}

export function encodeSignedArtifactToken(key: Buffer, payload: SignedArtifactTokenPayload): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", key).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function decodeSignedArtifactToken(key: Buffer, token: string, now: number): SignedArtifactTokenPayload {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new KuloHttpError(401, "bridge_artifact_invalid", "附件签名令牌无效。");
  }
  const [payloadB64, sigB64] = parts as [string, string];
  const expected = createHmac("sha256", key).update(payloadB64).digest("base64url");
  if (!safeEqualHex(sigB64, expected)) {
    throw new KuloHttpError(401, "bridge_artifact_invalid", "附件签名校验失败。");
  }
  let parsed: Partial<SignedArtifactTokenPayload>;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new KuloHttpError(401, "bridge_artifact_invalid", "附件签名载荷无效。");
  }
  if (parsed.v !== 1 || !parsed.a || !parsed.r || !parsed.acc || !parsed.e || parsed.e <= now) {
    throw new KuloHttpError(410, "bridge_artifact_expired", "附件短时链接已过期。");
  }
  return parsed as SignedArtifactTokenPayload;
}

export function signStandardWebhook(secret: string, webhookId: string, timestampSec: number, body: string): string {
  const rawKey = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  const sig = createHmac("sha256", rawKey).update(`${webhookId}.${timestampSec}.${body}`).digest("base64");
  return `v1,${sig}`;
}

export function verifyHmacSha256Signature(secret: string, payload: string, providedHeader: string | undefined): boolean {
  if (!providedHeader) return false;
  const trimmed = providedHeader.trim();
  const candidates = trimmed.split(/\s+/).map((tok) => tok.trim()).filter(Boolean);
  const expectedHex = createHmac("sha256", secret).update(payload).digest("hex");
  const rawKey = secret.startsWith("whsec_") ? Buffer.from(secret.slice("whsec_".length), "base64") : Buffer.from(secret, "utf8");
  const expectedB64 = createHmac("sha256", rawKey).update(payload).digest("base64");
  for (const cand of candidates) {
    if (cand.startsWith("sha256=") && safeEqualHex(cand.slice(7).toLowerCase(), expectedHex)) return true;
    if (cand.startsWith("v1,") && safeEqualHex(cand.slice(3), expectedB64)) return true;
    if (safeEqualHex(cand.toLowerCase(), expectedHex) || safeEqualHex(cand, expectedB64)) return true;
  }
  return false;
}

export const PERSONAL_BRIDGE_CORE_MCP_TOOLS = [
  {
    name: "poll_my_tasks",
    description: "List queued or active Kulo tasks assigned to your Personal Bridge account.",
    inputSchema: { type: "object", properties: { include_claimed: { type: "boolean" } }, additionalProperties: false },
  },
  {
    name: "claim_task",
    description: "Claim a queued Kulo task and retrieve its full self-contained task envelope and short-lived artifact links.",
    inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"], additionalProperties: false },
  },
  {
    name: "update_progress",
    description: "Report intermediate progress for a claimed Kulo task.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, summary: { type: "string" } },
      required: ["task_id", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "request_attention",
    description: "Pause task and ask the user for approval, login, or input (triggers Kulo push notification).",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        reason: { type: "string", enum: ["waiting_approval", "needs_input", "needs_login", "blocked"] },
        detail: { type: "string" },
        action_url: { type: "string" },
        options: { type: "array", items: { type: "string" } },
      },
      required: ["task_id", "detail"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_result",
    description: "Submit the final task result and optional deliverable artifacts back to Kulo.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        state: { type: "string", enum: ["ready", "failed"] },
        summary: { type: "string" },
        deliverable: { type: "string" },
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              mimeType: { type: "string" },
              contentBase64: { type: "string" },
              text: { type: "string" },
              url: { type: "string" },
            },
            required: ["name"],
          },
        },
      },
      required: ["task_id", "summary"],
      additionalProperties: false,
    },
  },
] as const;
