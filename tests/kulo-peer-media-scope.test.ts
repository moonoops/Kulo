import http from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest } from "../packages/env/src/peer-media-session.js";

const relay = "https://relay.example.test";
const lan = "http://primary.example.test";
const upstreamCookie = `kulo_media=${"ab".repeat(24)}`;
const now = 10_000;
const upload = "/api/uploads/asset/preview";

function mintInput(store: PeerMediaSessionStore, hubOrigin: string, hubScope?: string) {
  return {
    setCookieHeader: upstreamCookie,
    bodyJson: { expiresAt: now + 60_000 },
    hubOrigin,
    hubScope,
    expectedGeneration: store.generation,
  };
}

function read(store: PeerMediaSessionStore, setCookie: string | undefined, origin: string, scope?: string, method = "GET") {
  expect(setCookie).toBeTypeOf("string");
  const cookie = setCookie!.split(";")[0];
  return store.resolveForRead({ method, headers: { cookie } }, upload, origin, scope);
}

afterEach(() => { vi.restoreAllMocks(); });

describe("peer media session primary scope", () => {
  it.each([undefined, "node-a"])("retains the issued browser cookie across a relay to LAN switch (node %s)", (nodeId) => {
    const store = new PeerMediaSessionStore(() => now);
    const scope = getHubScope(relay, "hub-a", nodeId);
    expect(scope).toBe(`hub-a:${nodeId ?? "single"}`);
    const cookie = store.mintFromUpstream(mintInput(store, relay, scope));
    const initial = read(store, cookie, relay, scope);
    expect(initial?.upstreamCookie).toBe(upstreamCookie);
    expect(cookie).not.toContain(upstreamCookie);
    expect(read(store, cookie, lan, getHubScope(lan, "hub-a", nodeId), "HEAD")).toEqual(initial);
  });

  it.each([
    ["hub-b", "node-a"],
    ["hub-a", "node-b"],
  ])("rejects a different primary identity at the same origin (%s/%s)", (hubId, nodeId) => {
    const store = new PeerMediaSessionStore(() => now);
    const cookie = store.mintFromUpstream(mintInput(store, relay, getHubScope(relay, "hub-a", "node-a")));
    expect(read(store, cookie, relay, getHubScope(relay, hubId, nodeId))).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("uses only the original route before a legacy peer learns its Hub identity", () => {
    const store = new PeerMediaSessionStore(() => now);
    expect(getHubScope(relay, undefined, "node-a")).toBe(relay);
    const cookie = store.mintFromUpstream(mintInput(store, relay));
    expect(read(store, cookie, relay)?.upstreamCookie).toBe(upstreamCookie);
    expect(read(store, cookie, lan)).toBeUndefined();
  });

  it("carries issued and in-flight mints through verified identity discovery", () => {
    const store = new PeerMediaSessionStore(() => now);
    const single = getHubScope(lan, "hub-a");
    const primary = getHubScope(lan, "hub-a", "node-a");
    const pendingRelay = mintInput(store, relay);
    const issuedRelay = store.mintFromUpstream(pendingRelay);
    store.bindHubScope(relay, lan);
    store.bindHubScope(lan, single);
    const pendingSingle = mintInput(store, lan, single);
    store.bindHubScope(single, primary);
    for (const cookie of [issuedRelay, store.mintFromUpstream(pendingRelay), store.mintFromUpstream(pendingSingle)]) {
      expect(read(store, cookie, lan, primary)?.upstreamCookie).toBe(upstreamCookie);
    }
  });

  it("revokes issued and in-flight mints and discards the previous primary's scope bindings", () => {
    const store = new PeerMediaSessionStore(() => now);
    const previous = getHubScope(relay, "hub-a", "node-a");
    const next = getHubScope(lan, "hub-a", "node-b");
    const pending = mintInput(store, relay);
    const oldCookie = store.mintFromUpstream(pending);
    store.bindHubScope(relay, previous);
    store.invalidateAll();
    expect(read(store, oldCookie, lan, next)).toBeUndefined();
    expect(store.mintFromUpstream(pending)).toBeUndefined();
    const fallback = store.mintFromUpstream(mintInput(store, relay));
    expect(read(store, fallback, relay, previous)).toBeUndefined();
    const fresh = store.mintFromUpstream(mintInput(store, lan, next));
    expect(read(store, fresh, lan, next)?.upstreamCookie).toBe(upstreamCookie);
  });

  it("uses the proxy request's primary scope when the upstream mint completes after switching routes", () => {
    const store = new PeerMediaSessionStore(() => now);
    const scope = getHubScope(relay, "hub-a", "node-a");
    const incoming = new http.IncomingMessage(new Socket());
    incoming.method = "POST";
    const response = new http.ServerResponse(incoming);
    const writeHead = vi.spyOn(response, "writeHead");
    const upstream = new PassThrough();
    const request = vi.spyOn(https, "request").mockReturnValue(upstream as unknown as http.ClientRequest);
    proxyPeerHttpRequest({
      request: incoming,
      response,
      target: new URL("/api/media/session", relay),
      activeHub: new URL(relay),
      hubScope: scope,
      clientToken: "test-peer",
      httpAgent: http.globalAgent,
      httpsAgent: https.globalAgent,
      activeUpstreams: new Set(),
      proxyConnectTimeoutMs: 0,
      mediaSessions: store,
    });
    const onResponse = request.mock.calls[0]?.at(-1);
    if (typeof onResponse !== "function") throw new Error("Missing upstream response callback");
    const minted = new http.IncomingMessage(new Socket());
    minted.headers["set-cookie"] = [upstreamCookie];
    minted.statusCode = 200;
    onResponse(minted);
    minted.emit("data", JSON.stringify({ expiresAt: now + 60_000 }));
    minted.emit("end");
    const headers = writeHead.mock.calls[0]?.[1] as http.OutgoingHttpHeaders;
    const cookie = headers["set-cookie"] as string;
    expect(read(store, cookie, lan, getHubScope(lan, "hub-a", "node-a"))?.upstreamCookie).toBe(upstreamCookie);
    upstream.destroy();
  });
});
