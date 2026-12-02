import { utf8Decode } from "./base64.js";
import { RelayError } from "./errors.js";

export const PUSH_RELAY_BODY_LIMIT = 6144;
export const PUSH_RELAY_ATTEST_BODY_LIMIT = 96 * 1024;

export async function readBoundedBody(message: Request | Response, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("invalid_body_limit");
  const stream = message.body;
  const oversized = () => new RelayError(413, "payload_too_large");
  if (Number(message.headers.get("content-length")) > limit) {
    void stream?.cancel().catch(() => undefined);
    throw oversized();
  }
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        // Cancellation of a tee can wait on its other branch. Return the rejection immediately.
        void reader.cancel().catch(() => undefined);
        throw oversized();
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

export async function readRelayJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBoundedBody(request, limit);
  try { return JSON.parse(utf8Decode(bytes)); }
  catch { throw new RelayError(400, "invalid_request"); }
}
