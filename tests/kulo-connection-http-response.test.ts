import { describe, expect, it, vi } from "vitest";
import type { ConnectionRecordView } from "@kulo/protocol";
import { LocalConnectionExecutor, runSshOrHttpTest } from "../packages/hub/src/connection-execution.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { useTempDir } from "./helpers/temp-env.js";

const card: ConnectionRecordView = {
  id: "connection-1000000000000001", name: "API", kind: "api-key", url: "https://api.example.test/v1",
  revision: 1, status: "saved", hasCredential: true, secretFields: ["apiKey"], createdAt: 1, updatedAt: 1,
};
const secrets = { apiKey: "synthetic-connection-fixture" };
const limit = 128_000;
const tooLarge = { code: "connection_http_response_too_large", status: 413 };
const executor = (response: Response) => new LocalConnectionExecutor({
  stateDir: useTempDir("http-size-"), fetch: async () => response,
});

describe("HTTP connection response limits", () => {
  it.each([limit - 1, limit])("returns the complete UTF-8 body at %i bytes", async (bytes) => {
    const body = "a".repeat(bytes - 3) + "好";
    const result = await executor(new Response(body)).execute(card, secrets, { kind: "http", path: "/" });
    expect(result).toEqual({ kind: "http", status: 200, output: body });
  });

  it("checks the next chunk at the exact limit and cancels an oversized stream", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    }));
    const result = executor(response).execute(card, secrets, { kind: "http", path: "/" });
    await expect(result).rejects.toMatchObject({ ...tooLarge, message: expect.stringContaining("分页") });
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it("ignores the resource's advertised size for a bodyless HEAD response", async () => {
    const res = new Response(null, { headers: { "content-length": String(limit + 1) } });
    await expect(executor(res).execute(card, secrets, { kind: "http", method: "HEAD", path: "/" }))
      .resolves.toEqual({ kind: "http", status: 200, output: "" });
  });

  it.each([200, 401])("keeps HTTP %i as the connectivity probe result without exposing the body", async (status) => {
    const response = new Response(secrets.apiKey.repeat(6000), { status });
    const result = await runSshOrHttpTest({
      record: card, view: card, executor: executor(response), platform: process.platform, rescan: false,
      signal: new AbortController().signal, getSecrets: async () => secrets, assertSameRevision: () => {},
    });
    expect(result.kind).toBe(status === 200 ? "probe-ok" : "probe-err");
    expect(JSON.stringify(result)).not.toContain(secrets.apiKey);
  });

  it("does not repeat a write or expose a partial response after a same-origin 303", async () => {
    const { stateDir, vault } = createTestVault();
    const methods: string[] = [];
    const cancel = vi.fn();
    const http = new LocalConnectionExecutor({
      stateDir, getExecutionTrustMode: () => "trusted",
      fetch: async (_url, options) => {
        methods.push(options?.method ?? "GET");
        if (methods.length === 1) return new Response(null, { status: 303, headers: { location: "/receipt" } });
        return new Response(new ReadableStream({
          start(controller) {
            const bytes = new Uint8Array(limit + 1);
            bytes.set(new TextEncoder().encode(secrets.apiKey));
            controller.enqueue(bytes);
          },
          cancel,
        }), { headers: { "content-length": String(limit + 1) } });
      },
    });
    const manager = new KuloConnections({ stateDir, vault, executor: http });
    try {
      await manager.initialize();
      const saved = await manager.save({ name: card.name, kind: "api-key", url: card.url, secrets });
      const operation = { kind: "http", method: "POST", path: "/payments", body: "{}" } as const;
      await expect(manager.use("task", 1, saved.id, operation)).rejects.toMatchObject({ code: "connection_access_denied" });
      expect(methods).toEqual([]);
      manager.grant("task", 1, [saved.id]);
      const onOutwardAction = vi.fn();
      const result = manager.use("task", 1, saved.id, operation, { onOutwardAction });
      await expect(result).rejects.toMatchObject({ ...tooLarge, message: expect.stringMatching(/HTTP 200.*可能已生效.*勿重复提交/) });
      await expect(result).rejects.not.toThrow(secrets.apiKey);
      expect(onOutwardAction).toHaveBeenCalledExactlyOnceWith("http:POST API/payments");
      expect(methods).toEqual(["POST", "GET"]);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      await manager.closeAsync();
    }
  });
});
