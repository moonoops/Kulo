import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { KULO_AVATAR_SCOPE } from "../packages/hub/src/presentation-avatar.js";
import { uploadReadChecker } from "../packages/hub/src/upload-access.js";
import { syncPresentationAvatar } from "../packages/web/src/components/avatar-sync.ts";
import { ANIMAL_AVATARS, PICKER_CAT_APPEARANCES } from "../packages/web/src/components/cat-catalog.ts";
import { KuloApiError } from "../packages/web/src/kulo-api-rest.ts";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

// Valid 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function webpSize(buf: Buffer): { width: number; height: number } {
  expect(buf.toString("ascii", 0, 4)).toBe("RIFF");
  expect(buf.toString("ascii", 8, 12)).toBe("WEBP");
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8X") {
    return {
      width: buf.readUIntLE(24, 3) + 1,
      height: buf.readUIntLE(27, 3) + 1,
    };
  }
  if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

describe("Kulo server-driven avatar catalog, manifest verification & Hub custom avatar persistence", () => {
  const catIds = ["sunglasses", "programmer", "headphones", "hat-scarf", "beanie"];

  it("ships a distinct square portrait for each of the five picker cats", () => {
    const dir = fileURLToPath(new URL("../packages/web/public/mascots/cat/", import.meta.url));
    expect(PICKER_CAT_APPEARANCES.map((c) => c.id)).toEqual(catIds);
    const portraits = catIds.map((id) => {
      const bytes = fs.readFileSync(path.join(dir, `${id}.webp`));
      expect(webpSize(bytes)).toEqual({ width: 320, height: 320 });
      return createHash("sha256").update(bytes).digest("hex");
    });
    expect(new Set(portraits).size).toBe(catIds.length);
  });

  it("ships 44 verified high-DPI WebP avatars (24 animals + 20 characters) with matching v2 manifest", () => {
    const dir = fileURLToPath(new URL("../packages/web/public/mascots/animals/", import.meta.url));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
      formatVersion: number;
      displaySize: number;
      pixelRatio: number;
      defaultUserAvatar: string;
      pickerCatIds: string[];
      legacyAliases: Record<string, string>;
      count: number;
      runtimeImageBytes: number;
      avatars: Array<{
        id: string; style: string; labelZh: string; labelEn: string;
        file: string; width: number; height: number; bytes: number; sha256: string;
      }>;
    };

    expect(manifest.formatVersion).toBe(2);
    expect(manifest.defaultUserAvatar).toBe("marmot");
    expect(manifest.pickerCatIds).toEqual(catIds);
    expect(ANIMAL_AVATARS).toHaveLength(44);
    expect(ANIMAL_AVATARS.filter((a) => a.style === "animal")).toHaveLength(24);
    expect(ANIMAL_AVATARS.filter((a) => a.style === "character")).toHaveLength(20);
    expect(ANIMAL_AVATARS.slice(-4).map((a) => a.id)).toEqual(["agent-dots", "agent-muse", "agent-grok", "agent-gemini"]);
    expect(new Set(ANIMAL_AVATARS.map((a) => a.id)).size).toBe(44);
    expect(manifest.count).toBe(44);
    expect(manifest.displaySize).toBe(64);
    expect(manifest.pixelRatio).toBeGreaterThanOrEqual(4);
    expect(manifest.legacyAliases["paper-shiba"]).toBe("shiba");

    let totalBytes = 0;
    ANIMAL_AVATARS.forEach((spec, idx) => {
      const entry = manifest.avatars[idx]!;
      expect(entry.id).toBe(spec.id);
      expect(entry.style).toBe(spec.style);
      expect(entry.labelZh).toBe(spec.labelZh);
      expect(entry.labelEn).toBe(spec.labelEn);
      expect(spec.src).toBe(`/mascots/animals/${entry.file}`);
      const bytes = fs.readFileSync(path.join(dir, entry.file));
      expect(webpSize(bytes)).toEqual({ width: entry.width, height: entry.height });
      expect(entry.width).toBeGreaterThanOrEqual(256);
      expect(bytes.length).toBe(entry.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry.sha256);
      totalBytes += bytes.length;
    });
    expect(totalBytes).toBe(manifest.runtimeImageBytes);
    expect(totalBytes).toBeLessThan(1 << 20);
  });

  it("serves GET /api/avatars/catalog (with ETag 304, asset streaming & live stateDir hot-add override)", async () => {
    const fixture = await createHubFixture({ enableLocalEnv: false, http: true });
    const { hub } = fixture;
    const base = fixture.server!.localUrl;
    const headers = {
      authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      origin: base,
    };

    // Unauthorized request to catalog is rejected
    const unauth = await fetch(`${base}/api/avatars/catalog`);
    expect(unauth.status).toBe(401);

    // Authenticated catalog fetch returns 44 built-in avatars + ETag
    const res1 = await fetch(`${base}/api/avatars/catalog`, { headers });
    expect(res1.status).toBe(200);
    const etag1 = res1.headers.get("etag");
    expect(etag1).toBeTruthy();
    const cat1 = (await res1.json()) as P.KuloAvatarCatalogResponse;
    expect(cat1.defaultUserAvatar).toBe("marmot");
    expect(cat1.pickerCatIds).toEqual(catIds);
    expect(cat1.avatars).toHaveLength(44);
    const marmot = cat1.avatars.find((a) => a.id === "marmot")!;
    expect(marmot.url).toMatch(/^\/api\/avatars\/assets\/marmot\/[a-f0-9]{12}$/);

    // Conditional ETag returns 304 Not Modified
    const res304 = await fetch(`${base}/api/avatars/catalog`, { headers: { ...headers, "if-none-match": etag1! } });
    expect(res304.status).toBe(304);

    // Content-addressed avatar asset streams with immutable cache header and valid WebP bytes
    const assetRes = await fetch(`${base}${marmot.url}`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toBe("image/webp");
    expect(assetRes.headers.get("cache-control")).toContain("immutable");
    const assetBytes = Buffer.from(await assetRes.arrayBuffer());
    expect(assetBytes.length).toBe(marmot.bytes);
    expect(createHash("sha256").update(assetBytes).digest("hex")).toBe(marmot.sha256);

    // Dropping a new PNG directly into <stateDir>/avatars/ exposes it immediately without restart
    const overrideDir = path.join(hub.config.stateDir, "avatars");
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(overrideDir, "server-dragon.png"), PNG_1X1);

    const res2 = await fetch(`${base}/api/avatars/catalog`, { headers: { ...headers, "if-none-match": etag1! } });
    expect(res2.status).toBe(200);
    const cat2 = (await res2.json()) as P.KuloAvatarCatalogResponse;
    expect(cat2.version).not.toBe(cat1.version);
    expect(cat2.avatars).toHaveLength(45);
    const dragon = cat2.avatars.find((a) => a.id === "server-dragon")!;
    expect(dragon.labelEn).toBe("Server Dragon");
    const dragonRes = await fetch(`${base}${dragon.url}`);
    expect(dragonRes.status).toBe(200);
    expect(dragonRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await dragonRes.arrayBuffer())).toEqual(PNG_1X1);
  });

  it("syncs presentation avatar updates with 409 conflict retry, dedupe, max cap, and active removal fallback", async () => {
    const mkSettings = (rev: number, pres: P.PresentationConfig): P.KuloSettingsView => ({
      globalRevision: rev,
      blocks: {
        presentation: { revision: rev, value: pres },
        executor: { revision: 1, value: {} as never },
        roles: { revision: 1, value: {} },
        model: { revision: 1, value: {} as never, hasApiKey: false },
        identity: { revision: 1, value: { directory: "" }, effectiveDirectory: "", directoryRevision: 1 },
      },
      history: [],
    });

    const initial = mkSettings(1, { agentName: "Kulo", workbenchName: "Kulo's table", language: "zh-CN" });
    const latest = mkSettings(2, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      language: "zh-CN",
      customAvatars: Array.from({ length: P.MAX_KULO_CUSTOM_AVATARS }, (_, i) => `/api/uploads/att_old_000${i}`),
    });
    const onUpdated = vi.fn();
    let calls = 0;
    const api = {
      getSettings: vi.fn(async () => latest),
      saveSettingsBlock: vi.fn(async (_b: "presentation", rev: number, v: P.PresentationConfig) => {
        calls++;
        if (calls === 1) throw new KuloApiError(409, "conflict");
        return { settings: mkSettings(rev + 1, v) };
      }),
    };

    const added = await syncPresentationAvatar(
      initial,
      { avatar: "/api/uploads/att_new_0001", addCustomAvatar: "/api/uploads/att_new_0001" },
      onUpdated,
      api,
    );
    expect(api.getSettings).toHaveBeenCalledTimes(1);
    expect(added?.blocks.presentation.value.avatar).toBe("/api/uploads/att_new_0001");
    expect(added?.blocks.presentation.value.customAvatars).toHaveLength(P.MAX_KULO_CUSTOM_AVATARS);
    expect(added?.blocks.presentation.value.customAvatars?.[0]).toBe("/api/uploads/att_new_0001");
    expect(added?.blocks.presentation.value.language).toBe("zh-CN");
    expect(onUpdated).toHaveBeenCalledTimes(1);

    const removed = await syncPresentationAvatar(
      added,
      { removeCustomAvatar: "/api/uploads/att_new_0001" },
      onUpdated,
      api,
    );
    expect(removed?.blocks.presentation.value.avatar).toBe("auto");
    expect(removed?.blocks.presentation.value.customAvatars).not.toContain("/api/uploads/att_new_0001");
  });

  it("persists uploaded avatars in Hub presentation settings, binds kulo:avatar scope against draft GC, and blocks invalid uploads", async () => {
    const fixture = await createHubFixture({ enableLocalEnv: false, http: true });
    const { hub } = fixture;
    const base = fixture.server!.localUrl;
    const headers = {
      authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
      origin: base,
      "content-type": "application/json",
    };

    // 1. Save a cute animal preset via HTTP
    const cur0 = hub.getSettingsView().blocks.presentation;
    const presetRes = await fetch(`${base}/api/settings/presentation`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedRevision: cur0.revision,
        value: { ...cur0.value, avatar: "capybara" },
      }),
    });
    expect(presetRes.status).toBe(200);
    const presetBody = (await presetRes.json()) as { settings: P.KuloSettingsView; summary: string };
    expect(presetBody.settings.blocks.presentation.value.avatar).toBe("capybara");
    expect(presetBody.summary).toBe("更新 Kulo 形象");

    // 2. Upload a real PNG image via HTTP /api/uploads and save it as custom avatar
    const uploadRes = await fetch(`${base}/api/uploads?name=my-cat.png`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}`,
        origin: base,
        "content-type": "image/png",
      },
      body: PNG_1X1,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment: uploaded } = (await uploadRes.json()) as { attachment: P.ChatAttachment };
    const cur1 = hub.getSettingsView().blocks.presentation;
    const customRes = await fetch(`${base}/api/settings/presentation`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedRevision: cur1.revision,
        value: { ...cur1.value, avatar: uploaded.url, customAvatars: [uploaded.url] },
      }),
    });
    expect(customRes.status).toBe(200);
    const customBody = (await customRes.json()) as { settings: P.KuloSettingsView };
    expect(customBody.settings.blocks.presentation.value.avatar).toBe(uploaded.url);
    expect(customBody.settings.blocks.presentation.value.customAvatars).toEqual([uploaded.url]);

    // Verify kulo:avatar scope binding protects upload from draft GC and allows cross-client read
    const loaded = hub.uploads.getUpload(uploaded.id);
    expect(loaded?.record.referenceScopes).toContain(KULO_AVATAR_SCOPE);
    expect(hub.uploads.cleanupDrafts(Date.now() + 30 * 86_400_000)).toBe(0);
    expect(hub.uploads.getUpload(uploaded.id)).not.toBeNull();
    const canOtherClientRead = await uploadReadChecker(hub.harness, hub.uploads, "mobile-device-2", BACKGROUND_CONTEXT);
    expect(canOtherClientRead(loaded!.record)).toBe(true);

    // Verify serving the uploaded avatar over HTTP succeeds
    const imgRes = await fetch(`${base}${uploaded.url}`, {
      headers: { authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` },
    });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toContain("image/png");

    // 3. Updating language or agentName preserves existing avatar & customAvatars
    const cur2 = hub.getSettingsView().blocks.presentation;
    const langRes = await fetch(`${base}/api/settings/presentation`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedRevision: cur2.revision,
        value: { agentName: cur2.value.agentName, workbenchName: cur2.value.workbenchName, language: "en" },
      }),
    });
    expect(langRes.status).toBe(200);
    const langBody = (await langRes.json()) as { settings: P.KuloSettingsView };
    expect(langBody.settings.blocks.presentation.value.avatar).toBe(uploaded.url);
    expect(langBody.settings.blocks.presentation.value.customAvatars).toEqual([uploaded.url]);

    // 4. Reject non-image uploads, project-scoped uploads, missing uploads, external URLs, and >8 customAvatars
    const textUp = hub.uploads.saveUpload({
      name: "notes.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("hello"),
    });
    const projectUp = hub.uploads.saveUpload({
      name: "secret.png",
      mimeType: "image/png",
      bytes: PNG_1X1,
      sourceProjectId: "proj_private",
    });
    const cur3 = hub.getSettingsView().blocks.presentation;
    for (const badPatch of [
      { avatar: textUp.url },
      { avatar: projectUp.url },
      { avatar: "/api/uploads/att_nonexistent01" },
      { avatar: "https://evil.example/a.png" },
      { avatar: "../escape" },
      { customAvatars: Array.from({ length: P.MAX_KULO_CUSTOM_AVATARS + 1 }, (_, i) => `/api/uploads/att_extra_000${i}`) },
    ]) {
      const badRes = await fetch(`${base}/api/settings/presentation`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: cur3.revision,
          value: { ...cur3.value, ...badPatch },
        }),
      });
      expect(badRes.status, JSON.stringify(badPatch)).toBe(400);
    }
  });
});
