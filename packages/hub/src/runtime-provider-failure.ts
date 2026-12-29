import type { AssistantMessage } from "@earendil-works/pi-ai";
import { asRecord } from "./core/validation.js";

type Receipt = { status?: number; rejected?: true; network?: true };
const network = (code: unknown) => code === "ECONNRESET" || code === "ECONNREFUSED"
  || code === "EAI_AGAIN" || code === "ENOTFOUND" || code === "ETIMEDOUT";

// Some adapters reduce a structured rejection to prose. Observe a small copy
// concurrently, never waiting on it to deliver an error or to stop the stream.
async function rejection(response: Response, receipt: Receipt) {
  try {
    const max = 16 * 1024;
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      || Number(response.headers.get("content-length")) > max || !response.body) return;
    const reader = response.clone().body?.getReader();
    if (!reader) return;
    let expired = false;
    // Cancelling a tee branch may wait for the adapter's reader. Do not await
    // that promise. Limit both bytes and reads, including zero-length chunks.
    const stop = () => { expired = true; void reader.cancel().catch(() => undefined); };
    const deadline = setTimeout(stop, 750);
    deadline.unref?.();
    try {
      const bytes = Buffer.alloc(max);
      let size = 0;
      for (let n = 0; n < 64; n++) {
        const part = await reader.read();
        if (expired) return;
        if (part.done) {
          const data = asRecord(JSON.parse(bytes.toString("utf8", 0, size)));
          if (asRecord(data?.error)?.code === "invalid_encrypted_content") receipt.rejected = true;
          return;
        }
        if (size + part.value.byteLength > max) break;
        bytes.set(part.value, size);
        size += part.value.byteLength;
      }
      stop();
    } finally { clearTimeout(deadline); reader.releaseLock(); }
  } catch {
    // Missing, malformed or unreadable copies never replace the original error.
    return;
  }
}

export function providerFailureProbe(transport: typeof fetch) {
  let last: Receipt = {};
  const observe: typeof fetch = async (input, init) => {
    // A late result from an earlier transport attempt cannot annotate a retry.
    const current: Receipt = {};
    last = current;
    try {
      const response = await transport(input, init);
      current.status = response.status;
      if (response.status === 400 || response.status === 422) void rejection(response, current);
      return response;
    } catch (error) {
      const detail = asRecord(error);
      if (network(detail?.code) || network(asRecord(detail?.cause)?.code)) current.network = true;
      throw error;
    }
  };
  return {
    fetch: observe,
    response(status: number) {
      if (last.status !== status) last = { status };
    },
    signal(message: AssistantMessage) {
      if (last.status === 401 || last.status === 403 || last.status === 429) return `upstream_http_${last.status}` as const;
      if (last.status !== undefined && Number.isInteger(last.status) && last.status >= 500 && last.status < 600) return "upstream_http_5xx";
      const diag = message.diagnostics?.at(-1);
      if (last.rejected || (diag?.type === "provider_error" && diag.error?.code === "invalid_encrypted_content")) return "reasoning_state_rejected";
      if (last.network || (diag?.type === "transport_error" && network(diag.error?.code))) return "connection_error";
    },
  };
}
