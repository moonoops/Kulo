import type { McpFetch } from "@earendil-works/pi-mcp";
import { hubFetch } from "./core/http-client.js";
import { validateTargetUrl } from "./net-policy.js";

export interface McpFetchOptions {
  allowPrivateNetwork: boolean;
  allowPrivateHttp?: boolean;
  allowSafeRedirects?: boolean;
  authHeaderName?: string;
  timeoutMs?: number;
  baseFetch?: typeof fetch;
}

export function validateMcpTargetUrl(
  rawUrl: string | URL,
  options: { allowPrivateNetwork: boolean; allowPrivateHttp?: boolean },
): URL {
  return validateTargetUrl(rawUrl, {
    allowHttp: false,
    allowPrivateNetwork: options.allowPrivateNetwork,
    allowPrivateHttp: options.allowPrivateHttp,
    blockCloudMetadata: true,
    codePrefix: "connection_mcp",
  });
}

/** Per-hop SSRF-hardened, DNS-rebinding-checked, proxy-aware fetch for MCP & OAuth 2.1. */
export function createMcpFetch(options: McpFetchOptions): McpFetch {
  return async (input, init) => {
    const isReq = input instanceof Request;
    const target = isReq ? input.url : input;
    return hubFetch(target, {
      method: init?.method ?? (isReq ? input.method : undefined),
      headers: init?.headers ?? (isReq ? input.headers : undefined),
      body: init?.body !== undefined ? init.body : isReq ? input.body : undefined,
      signal: init?.signal ?? (isReq ? input.signal : undefined),
      timeoutMs: options.timeoutMs ?? 0,
      redirect: options.allowSafeRedirects ? "safe" : "error",
      authHeaderName: options.authHeaderName,
      baseFetch: options.baseFetch,
      policy: {
        allowHttp: false,
        allowPrivateNetwork: options.allowPrivateNetwork,
        allowPrivateHttp: options.allowPrivateHttp,
        blockCloudMetadata: true,
        dnsCheck: true,
        codePrefix: "connection_mcp",
      },
    });
  };
}

export async function closeMcpHttpAgents(): Promise<void> {}
