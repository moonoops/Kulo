import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "@kulo/protocol";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { createHubFixture, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
const store = () => new KuloUploadStore(useTempDir("kulo-asset-vis-"));
const source = '🦜 海边 "quote" e\u0301\n\\end\t⛰'.repeat(400);
type Page = { text: string; offset: number; nextOffset: number | null; totalLength: number; truncated: boolean };

describe("managed asset pages", () => {
  it("fills an authorized MCP page beyond the local character and byte limits while respecting explicit ranges", async () => {
    const { hub } = await createHubFixture({ orchestrator: "好。" });
    await sendAndWait(hub, "读取授权附件");
    const { conversationId, messages } = await waitForTopicSettled(hub);
    const body = '海风🌊 "ok"\n'.repeat(6000);
    const asset = hub.uploads.saveUpload({ name: "long.txt", mimeType: "text/plain", ownerId: "agent:" + conversationId, bytes: Buffer.from(body) });
    const read = (inlineTextBytes: number, offset = 0, limit?: number) => hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "page-" + offset, inputEntryIds: [messages.find(m => m.role === "user")!.id], inlineTextBytes,
      conversationId, topicId: "root", envId: "local", markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: asset.id, offset, limit }) as Promise<Page>;
    const max = 128 * 1024;
    const all = await read(max);
    expect(all.nextOffset).toBeNull();
    expect(all.text).toBe(body);
    expect(bytes(all)).toBeLessThanOrEqual(max);
    const first = await read(48 * 1024, 0, max);
    expect(bytes(first)).toBeGreaterThan(48 * 1024 - 10);
    expect(bytes(first)).toBeLessThanOrEqual(48 * 1024);
    expect(first.nextOffset).toBe(first.text.length);
    expect(first.text + (await read(max, first.nextOffset!)).text).toBe(body);
    expect(await read(max, 2, 2)).toMatchObject({ text: "🌊", nextOffset: 4 });
    await expect(read(max, 0, max + 1)).rejects.toThrow();
    expect(inspectAssetContent({ assetId: asset.id }, hub.uploads).details).toMatchObject({ nextOffset: 12_000 });
    expect(() => inspectAssetContent({ assetId: asset.id, limit: 24_001 }, hub.uploads)).toThrow();
  });

  it.each([600, 993, 4096])("counts JSON, escaping and captions in the %i byte text budget", inlineTextBytes => {
    const up = store();
    const a = up.saveUpload({ name: "source.txt", mimeType: "text/plain", bytes: Buffer.from(source) });
    let offset = 0, joined = "";
    do {
      const res = inspectAssetContent({ assetId: a.id, offset }, up, { inlineTextBytes });
      const page = res.details as unknown as Page;
      expect(bytes(page)).toBeLessThanOrEqual(inlineTextBytes);
      expect(res.output![0]).toEqual({ type: "text", text: JSON.stringify(page) });
      expect(page).toMatchObject({ offset, totalLength: source.length, warning: expect.any(String) });
      expect(page.text).toEqual(source.slice(offset, page.nextOffset ?? source.length));
      expect(page.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
      joined += page.text;
      if (page.nextOffset === null) {
        expect(page.truncated).toBe(false);
        break;
      }
      expect(page.nextOffset).toBeGreaterThan(offset);
      expect(page.truncated).toBe(true);
      offset = page.nextOffset;
    } while (offset < source.length);
    expect(joined).toBe(source);
    const end = inspectAssetContent({ assetId: a.id, offset: source.length }, up, { inlineTextBytes });
    expect(end.details).toMatchObject({ text: "", nextOffset: null, truncated: false, offset: source.length });
    expect(() => inspectAssetContent({ assetId: a.id, offset: source.length + 1 }, up, { inlineTextBytes })).toThrow();
  });

  it("keeps internal Pi and short results unchanged, reports an envelope too small to advance", () => {
    const up = store();
    const a = up.saveUpload({ name: "mine.txt", bytes: Buffer.from(source), mimeType: "text/plain" });
    const input = { assetId: a.id };
    expect(inspectAssetContent(input, up).details).toMatchObject({ text: source, nextOffset: null });
    const short = { ...input, limit: 5 };
    const original = inspectAssetContent(short, up);
    expect(inspectAssetContent(short, up, { inlineTextBytes: bytes(original.details) })).toEqual(original);
    expect(() => inspectAssetContent(input, up, { inlineTextBytes: 1 })).toThrow(/返回|空间|容量/);
  });

  it("makes progress with long optional diagram details and reports what was omitted", () => {
    const up = store();
    const html = "<!doctype html><body>" + '<svg viewBox="0 0 10 10"><text>unsafe</text></svg>'.repeat(12) + source + "</body>";
    const a = up.saveUpload({ name: "画".repeat(95) + ".html", mimeType: "text/html", bytes: Buffer.from(html) });
    const info = inspectAssetContent({ assetId: a.id }, up, { inlineTextBytes: 580 }).details as unknown as Page;
    expect(bytes(info)).toBeLessThanOrEqual(580);
    expect(info).toMatchObject({ asset: { id: a.id }, metadataOmitted: true, warning: expect.any(String) });
    expect(info.nextOffset).toBeGreaterThan(0);
    expect(info.text).toBe(html.slice(0, info.nextOffset!));
  });

  it("rejects an empty upload and never transfers the old cursor to a same-name replacement", () => {
    const up = store();
    const save = (text: string) => up.saveUpload({ name: "same.txt", mimeType: "text/plain", bytes: Buffer.from(text) });
    expect(() => save("")).toThrow(/不能为空/);
    const a = save("x".repeat(36000)), b = save("y".repeat(36000));
    expect(a.id).not.toBe(b.id);
    for (const assetId of [a.id, b.id]) {
      const page = inspectAssetContent({ assetId, offset: 1000 }, up, { inlineTextBytes: 600 }).details as unknown as Page;
      expect(page).toMatchObject({ offset: 1000, totalLength: 36000, truncated: true, asset: { id: assetId } });
      expect(page.text).toBe((assetId === a.id ? "x" : "y").repeat(page.nextOffset! - 1000));
    }
  });

  it("masks a split credential in source coordinates before hub and receiver JSON redaction", async () => {
    const up = store();
    const sample = "fixture-quoted-value";
    const text = '🦜 "ok" \\\npassword="' + sample + '"\nconst tokenCount = 4;\n尾部';
    const a = up.saveUpload({ name: "note.txt", mimeType: "text/plain", bytes: Buffer.from(text) });
    const start = text.indexOf(sample);
    const svc = await startMainBrainMcp({
      cwd: useTempDir(), runId: "run", taskId: "task", runEpoch: 1, conversationId: 1, turnToken: "test",
      enabledTools: ["kulo_present"],
      handler: async ({ args, inlineTextBytes }) => {
        const res = inspectAssetContent({ assetId: a.id, offset: args.offset as number, limit: args.limit as number },
          up, { inlineTextBytes });
        return JSON.parse(redactSensitiveText(JSON.stringify(res.details)));
      },
    });
    registerCleanup(() => svc.close());
    const read = async (offset: number, limit: number) => {
      const { body } = await callMcpJsonRpc(svc.server.url, svc.server.headers[0]!.value, {
        jsonrpc: "2.0", id: offset, method: "tools/call",
        params: { name: "kulo_present", arguments: { action: "inspect_asset", asset_id: a.id, offset, limit } },
      });
      const result = body.result as { isError?: boolean; content: {text: string}[] };
      expect(result.isError).not.toBe(true);
      return JSON.parse(result.content[0]!.text) as Page;
    };
    const middle = await read(start + 3, 4);
    expect(middle).toMatchObject({ offset: start + 3, nextOffset: start + 7, redacted: true, totalLength: text.length });
    expect(middle.text).not.toContain(sample.slice(3, 7));
    const left = await read(0, start + 3), right = await read(start + 7, text.length);
    expect(left).toMatchObject({ offset: 0, nextOffset: start + 3, redacted: true });
    expect(left.text).toContain('🦜 "ok" \\\n');
    expect(left.text).not.toContain(sample.slice(0, 3));
    expect(right).toMatchObject({ offset: start + 7, nextOffset: null, redacted: true });
    expect(right.text).not.toContain(sample.slice(7));
    expect(right.text).toContain('"\nconst tokenCount = 4;\n尾部');
    expect(up.readUploadBytes(up.getUpload(a.id)!).toString()).toBe(text);
  });

  it("explains when a source cannot be safely mapped without mutating the original", () => {
    const up = store();
    const body = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
    const a = up.saveUpload({ name: "large.txt", mimeType: "text/plain", bytes: body });
    expect(() => inspectAssetContent({ assetId: a.id, limit: 12 }, up, { inlineTextBytes: 1024 })).toThrow(/脱敏.*原件/);
    expect(up.readUploadBytes(up.getUpload(a.id)!).equals(body)).toBe(true);
  });

  it("protects unlabelled known values and invitations on random access, preserving neighboring code", () => {
    const up = store();
    const known = "fixture_value_A", invite = "n".repeat(32);
    const text = 'const tokenCount = 4;\n' + known + '\nKULO-JOIN/1 https://hub.invalid ' + invite + '\n// e\u0301 🐟';
    const a = up.saveUpload({ name: "snippet.js", mimeType: "application/javascript", bytes: Buffer.from(text) });
    const read = (offset: number, limit: number) =>
      inspectAssetContent({ assetId: a.id, offset, limit }, up, { inlineTextBytes: 1024, knownSecrets: [known] }).details;
    for (const hidden of [known, invite]) {
      const offset = text.indexOf(hidden) + 2;
      expect(read(offset, 3)).toMatchObject({ redacted: true, offset, nextOffset: offset + 3, text: "•••" });
    }
    const limit = text.indexOf(known);
    const first = read(0, limit);
    expect(first).toMatchObject({ text: text.slice(0, limit), nextOffset: limit });
    expect(first).not.toHaveProperty("redacted");
    const last = text.lastIndexOf("//");
    expect(read(last, 60)).toMatchObject({ text: text.slice(last), nextOffset: null });
  });

  it("preserves transcript limitations and pagination without presenting audio as inspected", () => {
    const up = store();
    const b = Buffer.alloc(16044);
    b.write("RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data", "binary");
    b.writeUInt32LE(b.length - 8, 4);
    b.writeUInt32LE(16000, 40);
    const a = up.saveUpload({ name: "sound.wav", bytes: b, mimeType: "audio/wav" });
    up.saveTranscript(a.id, { text: source, status: "ready" });
    const page = inspectAssetContent({ assetId: a.id }, up, { inlineTextBytes: 1024 }).details as unknown as Page;
    expect(bytes(page)).toBeLessThanOrEqual(1024);
    expect(page).toMatchObject({ inspection: "transcript", transcriptProvided: true, contentProvided: false, note: expect.stringContaining("未解码") });
    expect(page.nextOffset).toBeGreaterThan(0);
    expect(page.text).toBe(source.slice(0, page.nextOffset!));
  });

  it("uses the caller budget in the authorized chat, even without an archive, with out-of-order reads", async () => {
    const { hub } = await createHubFixture({ orchestrator: "好。" });
    await sendAndWait(hub, "查阅授权文件");
    const { conversationId, messages } = await waitForTopicSettled(hub);
    const asset = hub.uploads.saveUpload({ name: "note.txt", mimeType: "text/plain", ownerId: "agent:" + conversationId, bytes: Buffer.from(source) });
    const read = (offset: number, id = asset.id) => hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "read-" + offset, inputEntryIds: [messages.find(m => m.role === "user")!.id], inlineTextBytes: 960,
      conversationId, topicId: "root", envId: "local", markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: id, offset }) as Promise<Page>;
    const starts = [source.length - 5, 3, 0];
    const pages = await Promise.all(starts.map(offset => read(offset)));
    for (const [i, p] of pages.entries()) {
      expect(bytes(p)).toBeLessThanOrEqual(960);
      expect(p.offset).toBe(starts[i]);
      expect(p.text).toEqual(source.slice(p.offset, p.nextOffset ?? source.length));
    }
    expect(pages[0]!.nextOffset).toBeNull();
    const other = hub.uploads.saveUpload({ name: asset.name, mimeType: "text/plain", ownerId: "agent:9999", bytes: Buffer.from("other") });
    await expect(read(0, other.id)).rejects.toThrow();
  });
});
