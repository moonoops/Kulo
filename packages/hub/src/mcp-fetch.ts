import type { McpFetch } from "@earendil-works/pi-mcp";
import { hubFetch } from "./core/http-client.js";
import { validateTargetUrl, type HttpUrlPolicy } from "./net-policy.js";

export interface McpFetchOptions {
  allowPrivateNetwork: boolean; allowPrivateHttp?: boolean; allowSafeRedirects?: boolean;
  authHeaderName?: string; timeoutMs?: number; baseFetch?: typeof fetch;
}
const mcpPolicy = (o: { allowPrivateNetwork: boolean; allowPrivateHttp?: boolean }, dnsCheck?: boolean): HttpUrlPolicy => ({
  allowHttp: false, allowPrivateNetwork: o.allowPrivateNetwork, allowPrivateHttp: o.allowPrivateHttp,
  blockCloudMetadata: true, codePrefix: "connection_mcp", ...(dnsCheck ? { dnsCheck: true } : {}),
});

export const validateMcpTargetUrl = (
  rawUrl: string | URL, options: { allowPrivateNetwork: boolean; allowPrivateHttp?: boolean },
): URL => validateTargetUrl(rawUrl, mcpPolicy(options));

/** Per-hop SSRF-hardened, DNS-rebinding-checked, proxy-aware fetch for MCP & OAuth 2.1. */
export function createMcpFetch(options: McpFetchOptions): McpFetch {
  const policy = mcpPolicy(options, true);
  return async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    return hubFetch(req ? req.url : input, {
      method: init?.method ?? req?.method, headers: init?.headers ?? req?.headers,
      body: init?.body !== undefined ? init.body : req?.body, signal: init?.signal ?? req?.signal,
      timeoutMs: options.timeoutMs ?? 0, redirect: options.allowSafeRedirects ? "safe" : "error",
      authHeaderName: options.authHeaderName, baseFetch: options.baseFetch, policy,
    });
  };
}
export async function closeMcpHttpAgents(): Promise<void> {}
