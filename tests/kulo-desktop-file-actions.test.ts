import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDesktopFileActions } from "../packages/desktop/src/file-actions.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const id = "att_test_012345";
function fixture(name: string, mimeType: string, text: string) {
  const dataDir = useTempDir("kulo-file-open");
  let conn = { url: "http://127.0.0.1:45123", token: HUB_TEST_ADMIN_TOKEN };
  const state = { denied: false, transfers: 0, text, conditional: true };
  const openPath = vi.fn(async (_path: string) => "");
  const openExternal = vi.fn(async (_url: string) => {});
  const showItemInFolder = vi.fn<(path: string) => void>();
  const chooseSavePath = vi.fn<(name: string) => Promise<string | undefined>>();
  const service = createDesktopFileActions({
    dataDir, openPath, openExternal, showItemInFolder, chooseSavePath, connection: () => conn,
    fetch: async (url, opts) => {
      const headers = new Headers(opts?.headers);
      expect(headers.get("authorization") === "Bearer " + conn.token).toBe(true);
      expect(opts?.redirect).toBe("error");
      const size = Buffer.byteLength(state.text);
      if (String(url).endsWith("/meta")) {
        return Response.json({ attachment: { id, name, mimeType, size, kind: "file" } });
      }
      if (state.denied) return new Response(null, { status: 403 });
      const etag = '"' + createHash("sha256").update(state.text).digest("hex") + '"';
      if (state.conditional && headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
      state.transfers++;
      return new Response(state.text, { headers: { etag, "content-length": String(size) } });
    },
  });
  registerCleanup(() => service.close());
  return {
    state, openPath, openExternal, showItemInFolder, chooseSavePath, saved: join(dataDir, "saved"),
    reveal: (value: unknown = id) => service.revealFile(value),
    open: async () => {
      await service.openFile(id, "default");
      return openPath.mock.calls.at(-1)![0];
    },
    save: () => service.saveFile(id), swap: () => { conn = { ...conn }; },
  };
}

describe("desktop attachment actions", () => {
  it.each([
    ["报告.html", "text/html", '<button onclick="this.textContent=2">1</button>'],
    ["图形.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle r="3"/></svg>'],
  ])("opens %s as an isolated copy in the default app and saves the original", async (name, mime, source) => {
    const f = fixture(name, mime, source);
    const path = await f.open();
    expect(basename(path)).toBe(name);
    expect(f.openExternal).not.toHaveBeenCalled();
    const contents = await fs.readFile(path, "utf8");
    expect(contents).not.toContain(source);
    if (name.endsWith(".html")) {
      expect(contents).toContain('sandbox="allow-scripts allow-forms"');
      expect(contents).toContain('http-equiv="Content-Security-Policy"');
      expect(contents).toContain("connect-src 'none'");
    } else {
      expect(contents).toContain("<image ");
      expect(contents).toContain("data:image/svg+xml;base64," + Buffer.from(source).toString("base64"));
    }
    expect(await f.open()).toBe(path);
    await f.reveal();
    expect(f.showItemInFolder).toHaveBeenCalledWith(path);
    f.chooseSavePath.mockResolvedValue(f.saved);
    expect(await f.save()).toBe("saved");
    expect(await fs.readFile(f.saved, "utf8")).toBe(source);
  });

  it("reveals the same working copy before or after Open without returning a path", async () => {
    const f = fixture("归档.zip", "application/zip", "opaque");
    expect(await f.reveal()).toBeUndefined();
    expect(f.openPath).not.toHaveBeenCalled();
    const file = f.showItemInFolder.mock.calls[0]![0];
    expect(basename(file)).toBe("归档.zip");
    expect(await f.open()).toBe(file);
    await f.reveal();
    expect(f.showItemInFolder.mock.calls).toEqual([[file], [file]]);
    expect(f.state.transfers).toBe(1);
    f.state.denied = true;
    await expect(f.reveal()).rejects.toThrow();
    await expect(f.reveal("../file")).rejects.toThrow("文件标识");
    expect(f.showItemInFolder).toHaveBeenCalledTimes(2);
  });

  it.each(["图层.psd", "脚本.command"])("can locate %s without launching it", async (name) => {
    const f = fixture(name, "application/octet-stream", "opaque");
    await f.reveal();
    const file = f.showItemInFolder.mock.calls[0]![0];
    expect(basename(file)).toBe(name.endsWith(".command") ? name + ".file" : name);
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o111).toBe(0);
    await expect(f.open()).rejects.toThrow("另存为");
    expect(f.openPath).not.toHaveBeenCalled();
    expect(f.openExternal).not.toHaveBeenCalled();
    f.showItemInFolder.mockImplementation(() => { throw new Error(file); });
    await expect(f.reveal()).rejects.toThrow(/^无法打开所在文件夹，请重试。$/);
  });

  it("revalidates private copies without duplicating bytes or losing edits", async () => {
    const f = fixture("计划.txt", "text/plain", "first");
    const path = await f.open();
    expect(await f.open()).toBe(path);
    expect(f.state.transfers).toBe(1);
    f.state.conditional = false;
    expect(await f.open()).toBe(path);
    f.state.conditional = true;
    await fs.writeFile(path, "edits");
    const path2 = await f.open();
    expect(path2).not.toBe(path);
    expect(await fs.readFile(path, "utf8")).toBe("edits");
    expect(await fs.readFile(path2, "utf8")).toBe("first");
    f.state.text = "other";
    const path3 = await f.open();
    expect(await fs.readFile(path3, "utf8")).toBe("other");
    f.state.denied = true;
    await expect(f.open()).rejects.toThrow();
    expect(f.openPath).toHaveBeenCalledTimes(5);
    f.state.denied = false;
    f.swap();
    expect(await f.open()).not.toBe(path3);
  });

  it("does not follow a replaced cached copy and keeps long names within filesystem limits", async () => {
    const f = fixture("报告".repeat(70) + ".pdf", "application/pdf", "data");
    const path = await f.open();
    expect(basename(path)).toMatch(/^报告.*\.pdf$/);
    expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
    await fs.unlink(path);
    await fs.writeFile(f.saved, "data", { mode: 0o600 });
    await fs.symlink(f.saved, path);
    expect(await f.open()).not.toBe(path);
  });

  it("cancels before copying the payload and rechecks the connection after the save panel", async () => {
    const f = fixture("归档.zip", "application/zip", "opaque");
    expect(await f.save()).toBe("canceled");
    expect(f.state.transfers).toBe(0);
    f.chooseSavePath.mockImplementation(async () => { f.swap(); return f.saved; });
    await expect(f.save()).rejects.toThrow("连接已变化");
    expect(f.state.transfers).toBe(0);
    await expect(fs.stat(f.saved)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
