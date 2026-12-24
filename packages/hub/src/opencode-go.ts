import { randomUUID } from "node:crypto";
import { getOpenCodeSessionHeaders, type Api, type Provider, type StreamOptions } from "@earendil-works/pi-ai";

function isGoEndpoint(baseUrl?: string): boolean {
  if (!baseUrl || !URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  return url.origin === "https://opencode.ai" && /^\/inference\/go(?:\/|$)/.test(url.pathname);
}

// Pi already routes conversational requests by sessionId. A probe or standalone
// background step has no conversation, so give just that request its own route.
// Keep it out of the prompt cache and stable across transport retries.
export function goSessionHeaders(baseUrl: string, sessionId?: string) {
  if (!isGoEndpoint(baseUrl)) return undefined;
  return getOpenCodeSessionHeaders({ provider: "opencode-go", baseUrl }, sessionId || randomUUID());
}

function withSession<T extends StreamOptions>(baseUrl: string, options?: T) {
  if (Object.keys(options?.headers ?? {}).some(k => k.toLowerCase() === "x-opencode-session")) return options;
  const headers = goSessionHeaders(baseUrl, options?.sessionId);
  return headers ? { ...options, headers: { ...options?.headers, ...headers } } : options;
}

export function withGoSessions(provider: Provider<Api>): Provider<Api> {
  if (provider.id !== "opencode-go" && !isGoEndpoint(provider.baseUrl)) return provider;
  return {
    ...provider,
    stream: (model, context, options) => provider.stream<Api>(model, context, withSession(model.baseUrl, options)),
    streamSimple: (model, context, options) => provider.streamSimple(model, context, withSession(model.baseUrl, options)),
  };
}
