import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDesktopFileActions } from "../packages/desktop/src/file-actions.js";
import { unpackArchive } from "../packages/hub/src/data-archive.js";
import { discardKeys, KEY_SIZE, keyLabel } from "../packages/hub/src/data-key.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const version = "ABCDEF1234";
function actions(req: typeof fetch, url = "http://127.0.0.1:3789", dataDir = useTempDir("kulo-desktop-state")) {
  let conn = { url, token: HUB_TEST_ADMIN_TOKEN };
  const chooseSavePath = vi.fn<(name: string) => Promise<string | undefined>>();
  const svc = createDesktopFileActions({
    dataDir, connection: () => conn, fetch: req, chooseSavePath,
    openPath: async () => "", openExternal: async () => {}, showItemInFolder: vi.fn(),
  });
  registerCleanup(() => svc.close());
  return { chooseSavePath, save: svc.saveProtectedData, swap: () => { conn = { ...conn }; }, dataDir };
}

const binary = (data: Uint8Array, size = data.byteLength) => new Response(new Uint8Array(data), {
  headers: { "content-type": "application/octet-stream", "content-length": String(size) },
});

describe("desktop protected file save", () => {
  it("streams real Hub exports, confirms only the bytes read back locally and restores the matching pair", async () => {
    const host = await createHubFixture({ hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } } });
    const { server } = await host.startHttpServer();
    const files = useTempDir("kulo-desktop-exports");
    const key = path.join(files, "my.kulokey"), archive = path.join(files, "my.kulobackup");
    const routes: string[] = [];
    const { save, chooseSavePath } = actions(async (req, options) => {
      const route = new URL(String(req)).pathname;
      routes.push(route);
      expect(options?.redirect).toBe("error");
      if (route.endsWith("/confirm")) {
        expect(fs.existsSync(key)).toBe(true);
        expect(fs.readFileSync(key).equals(options!.body as Buffer)).toBe(true);
      }
      return fetch(req, options);
    }, server.url, host.dir);
    const initial = host.hub.dataProtection!.status();
    chooseSavePath.mockResolvedValueOnce(key).mockResolvedValueOnce(archive);
    expect(await save("key", initial.version, false)).toBe("saved");
    const saved = host.hub.dataProtection!.status();
    expect(saved.saved).toBe(true);
    expect(saved.version).not.toBe(initial.version);
    expect(await save("backup", saved.version, false)).toBe("saved");
    expect(routes).toEqual(["/api/data/key/start", "/api/data/key/confirm", "/api/data/backup"]);
    expect(fs.readdirSync(files).sort()).toEqual(["my.kulobackup", "my.kulokey"]);
    if (process.platform !== "win32") {
      for (const file of [key, archive]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    const raw = fs.readFileSync(key);
    try {
      const restored = await unpackArchive(archive, path.join(files, "check"), raw);
      try { expect(keyLabel(restored.recovery) === saved.version).toBe(true); }
      finally { discardKeys(restored); }
    } finally { raw.fill(0); }
  });

  it("persists and verifies a multi-chunk backup larger than the readback buffer", async () => {
    const target = path.join(useTempDir("kulo-multi-chunk"), "large.kulobackup");
    const data = Buffer.concat([Buffer.alloc(920_000, 1), Buffer.alloc(530_000, 2), Buffer.alloc(37, 3)]);
    const { save, chooseSavePath } = actions(async () => new Response(new ReadableStream({
      start(c) {
        for (let i = 0; i < data.length; i += 65000) c.enqueue(data.subarray(i, i + 65000));
        c.close();
      },
    }), { headers: { "content-type": "application/octet-stream", "content-length": String(data.length) } }));
    chooseSavePath.mockResolvedValue(target);
    expect(await save("backup", version, false)).toBe("saved");
    expect(fs.readFileSync(target).equals(data)).toBe(true);
  });

  it("does not request a key on cancel, invalid input, protected paths or a changed connection", async () => {
    const req = vi.fn<typeof fetch>();
    const { save, swap, dataDir, chooseSavePath } = actions(req);
    const files = useTempDir("kulo-desktop-cancel");
    const key = path.join(files, "my.kulokey");
    fs.writeFileSync(key, "keep");
    await expect(save("key", "bad", false)).rejects.toThrow();
    await expect(save("backup", version, true)).rejects.toThrow();
    expect(await save("key", version, true)).toBe("canceled");
    chooseSavePath.mockResolvedValueOnce(key).mockResolvedValueOnce(path.join(dataDir, ".hidden.kulokey"));
    await expect(save("key", version, true)).rejects.toThrow(/新文件/);
    await expect(save("key", version, true)).rejects.toThrow(/数据目录/);
    chooseSavePath.mockImplementationOnce(async () => { swap(); return path.join(files, "other.kulokey"); });
    await expect(save("key", version, true)).rejects.toThrow();
    expect(req).not.toHaveBeenCalled();
    expect(fs.readFileSync(key, "utf8")).toBe("keep");
    await expect(actions(req, "https://example.invalid").save("key", version, false)).rejects.toThrow();
    expect(req).not.toHaveBeenCalled();
  });

  it("cancels only an accepted key export on short download and a late destination collision", async () => {
    const files = useTempDir("kulo-desktop-save-failed");
    const key = path.join(files, "new.kulokey");
    const routes: string[] = [];
    let attempt = 0;
    const { save, chooseSavePath } = actions(async (req) => {
      const route = new URL(String(req)).pathname;
      routes.push(route);
      if (route.endsWith("/cancel")) return Response.json({ ok: true });
      if (++attempt === 1) return new Response("", { status: 409 });
      if (attempt === 2) return binary(new Uint8Array(3), KEY_SIZE);
      fs.writeFileSync(key, "do not replace");
      return binary(new Uint8Array(KEY_SIZE));
    });
    chooseSavePath.mockResolvedValue(key);
    await expect(save("key", version, true)).rejects.toThrow();
    await expect(save("key", version, true)).rejects.toThrow();
    expect(fs.readdirSync(files)).toEqual([]);
    await expect(save("key", version, true)).rejects.toThrow(/新文件/);
    expect(fs.readdirSync(files)).toEqual(["new.kulokey"]);
    expect(fs.readFileSync(key, "utf8")).toBe("do not replace");
    expect(routes).toEqual(["/api/data/key/start", "/api/data/key/start", "/api/data/key/cancel", "/api/data/key/start", "/api/data/key/cancel"]);
  });

  it("keeps a published key when the confirmation reply is lost and reports uncertainty", async () => {
    const files = useTempDir("kulo-desktop-confirm-failed");
    const key = path.join(files, "new.kulokey");
    const { save, chooseSavePath } = actions(async req => {
      if (String(req).endsWith("/start")) return binary(new Uint8Array(KEY_SIZE));
      if (String(req).endsWith("/confirm")) throw new Error("disconnected");
      return Response.json({ ok: true });
    });
    chooseSavePath.mockResolvedValue(key);
    await expect(save("key", version, false)).rejects.toThrow(/保留文件/);
    expect(fs.statSync(key).size).toBe(KEY_SIZE);
  });
});
