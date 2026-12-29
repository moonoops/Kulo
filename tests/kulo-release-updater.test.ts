import * as hostUpdates from "../packages/env/src/release-updater.js";
import { prepareAndVerifyDownloadedArtifact } from "../packages/env/src/release-apply.js";
import { makeRuntimeTarball } from "./helpers/headless-runtime.js";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareReleaseSemver,
  parseReleaseSemver,
  validateReleaseFeed,
  type HeadlessReleaseReceipt,
} from "@kulo/protocol";
import {
  applyHeadlessRuntimeRemoteUpdate,
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  installHeadlessRuntimeRelease,
  readRunningHeadlessReceipt,
  loadReleaseUpdateTrust,
  parseCodesignInfo,
  verifyReleaseFeedSignature,
} from "@kulo/env";
import { acquireReleaseOperationLock } from "@kulo/recovery";
import { updateGitCheckout } from "../packages/cli/src/update-cli.js";
import { createDesktopMenuTemplate } from "../packages/desktop/src/desktop-menu.js";
import {
  createDesktopPreferencesStore,
  DEFAULT_DESKTOP_PREFERENCES,
  readDesktopPreferencesFile,
} from "../packages/desktop/src/desktop-preferences.js";
import { createDesktopUpdaterController } from "../packages/desktop/src/desktop-updater.js";
import { readUpdateTrustFile } from "../packages/desktop/scripts/payload.mjs";
import {
  buildDefaultUpdateTrustJson,
  buildReleaseFeed,
  selectR2ObjectsToPrune,
  signReleaseFeed,
} from "../packages/desktop/scripts/release-feed.mjs";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function mkTmp(prefix = "kulo-upd-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const sha256Hex = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const makeMacHealth = (version: string, archiveSha256: string, inventoryHash = "f".repeat(64)) => ({ formatVersion: 1 as const, version, archiveSha256, inventoryHash });

function makeEdKeyPair() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  servers.push(srv);
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Server address missing");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((res) => s.close(() => res()));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("release-updates protocol contracts", () => {
  it("parses and compares SemVer versions strictly with anti-downgrade ordering", () => {
    expect(parseReleaseSemver("v0.2.1")).toEqual({ major: 0, minor: 2, patch: 1, prerelease: [] });
    expect(parseReleaseSemver("0.2.1-beta.2")).toEqual({ major: 0, minor: 2, patch: 1, prerelease: ["beta", "2"] });
    expect(parseReleaseSemver("not-a-version")).toBeNull();
    expect(parseReleaseSemver("0.2.01")).toBeNull();

    expect(compareReleaseSemver("0.2.1", "0.2.0")).toBe(1);
    expect(compareReleaseSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareReleaseSemver("0.1.9", "0.2.0")).toBe(-1);
    expect(compareReleaseSemver("0.2.0", "0.2.0-rc.1")).toBe(1);
    expect(compareReleaseSemver("0.2.0-beta.2", "0.2.0-beta.10")).toBe(-1);
  });

  it("validates release feeds and rejects unsafe URLs or path traversal filenames", () => {
    const hash = "a".repeat(64);
    const valid = validateReleaseFeed({
      formatVersion: 1,
      version: "v0.2.1",
      tag: "v0.2.1",
      publishedAt: "2026-12-27T01:00:00.000Z",
      minDataVersion: 3,
      artifacts: [
        {
          target: "darwin-arm64-app-zip",
          platform: "darwin",
          arch: "arm64",
          kind: "app-zip",
          name: "Kulo-0.2.1-darwin-arm64.zip",
          size: 1024,
          sha256: hash,
          urls: ["https://releases.kulo.dev/releases/v0.2.1/Kulo-0.2.1-darwin-arm64.zip"],
        },
      ],
    });
    expect(valid.version).toBe("0.2.1");

    expect(() => validateReleaseFeed({
      ...valid,
      artifacts: [{ ...valid.artifacts[0]!, name: "../evil.zip" }],
    })).toThrow();
    expect(() => validateReleaseFeed({
      ...valid,
      artifacts: [{ ...valid.artifacts[0]!, urls: ["http://insecure.example.com/app.zip"] }],
    })).toThrow();
    expect(() => validateReleaseFeed({
      ...valid,
      artifacts: [valid.artifacts[0]!, valid.artifacts[0]!],
    })).toThrow();
  });

  it("validates macHealth on darwin-arm64-app-zip and rejects invalid, mismatched, or misplaced proof", () => {
    const hash = "a".repeat(64), proof = makeMacHealth("0.2.1", hash);
    const macZip = { target: "darwin-arm64-app-zip", platform: "darwin", arch: "arm64", kind: "app-zip", name: "Kulo-0.2.1-darwin-arm64.zip", size: 1024, sha256: hash, macHealth: proof };
    const base = { formatVersion: 1, version: "v0.2.1", tag: "v0.2.1", publishedAt: "2026-12-27T01:00:00.000Z", artifacts: [macZip] };
    expect(validateReleaseFeed(base).artifacts[0]!.macHealth).toEqual(proof);
    for (const bad of [
      null, { ...proof, formatVersion: 2 }, { ...proof, version: "v0.2.1" }, { ...proof, version: "0.2.0" },
      { ...proof, archiveSha256: "b".repeat(64) }, { ...proof, inventoryHash: "F".repeat(64) },
      { formatVersion: 1, version: "0.2.1", archiveSha256: hash }, { ...proof, extra: 1 },
    ]) expect(() => validateReleaseFeed({ ...base, artifacts: [{ ...macZip, macHealth: bad }] })).toThrow();
    expect(() => validateReleaseFeed({ ...base, artifacts: [{ ...macZip, target: "darwin-arm64-dmg", kind: "dmg", name: "Kulo-0.2.1-darwin-arm64.dmg" }] })).toThrow();
  });
});

describe("Ed25519 signature verification and trust loading", () => {
  it("verifies envelope and raw base64 signatures and rejects tampering", () => {
    const kp = makeEdKeyPair();
    const raw = Buffer.from('{"formatVersion":1,"version":"0.2.1"}\n');
    const signed = signReleaseFeed(raw.toString("utf8"), kp.privateKey, "k2026");

    expect(verifyReleaseFeedSignature(raw, JSON.stringify(signed.envelope), { k2026: kp.publicKey })).toEqual({ keyId: "k2026" });
    expect(verifyReleaseFeedSignature(raw, signed.rawBase64, { k2026: kp.publicKey })).toEqual({ keyId: "k2026" });
    expect(() => verifyReleaseFeedSignature(Buffer.from('{"formatVersion":1,"version":"9.9.9"}\n'), JSON.stringify(signed.envelope), { k2026: kp.publicKey })).toThrow();
    expect(() => verifyReleaseFeedSignature(raw, JSON.stringify(signed.envelope), { other: kp.publicKey })).toThrow();
  });

  it("loads kulo-update-trust.json with feedUrls and enforces manifest SHA-256", async () => {
    const dir = mkTmp();
    const kp = makeEdKeyPair();
    const trust = buildDefaultUpdateTrustJson({
      publicKeyPem: kp.publicKey,
      keyId: "prod-1",
      r2PublicUrl: "https://releases.kulo.dev",
      repo: "moonoops/Kulo",
    });
    const trustPath = path.join(dir, "kulo-update-trust.json");
    const trustBytes = Buffer.from(JSON.stringify(trust, null, 2) + "\n");
    fs.writeFileSync(trustPath, trustBytes);

    const parsedByPackager = await readUpdateTrustFile(trustPath);
    expect(parsedByPackager.feedUrls).toEqual([
      "https://releases.kulo.dev/latest.json",
      "https://github.com/moonoops/Kulo/releases/latest/download/latest.json",
    ]);
    expect(parsedByPackager.macTeamId).toBe("6R3VSV5MYW");

    const sha = createHash("sha256").update(trustBytes).digest("hex");
    fs.writeFileSync(path.join(dir, "kulo-release.json"), JSON.stringify({
      files: [{ path: "kulo-update-trust.json", kind: "file", sha256: sha }],
    }));
    const loaded = await loadReleaseUpdateTrust(dir);
    expect(loaded?.keys["prod-1"]).toBeTruthy();
    expect(loaded?.feedUrls).toHaveLength(2);

    fs.appendFileSync(trustPath, " ");
    await expect(loadReleaseUpdateTrust(dir)).rejects.toThrow(/不匹配/);
  });

  it("parses macOS codesign output accurately", () => {
    const sample = [
      "Executable=/Applications/Kulo.app/Contents/MacOS/Kulo",
      "Identifier=io.kulo.desktop",
      "Authority=Developer ID Application: Example Dev (6R3VSV5MYW)",
      "TeamIdentifier=6R3VSV5MYW",
    ].join("\n");
    expect(parseCodesignInfo(sample)).toEqual({
      isDeveloperId: true,
      teamId: "6R3VSV5MYW",
      identifier: "io.kulo.desktop",
    });
    expect(parseCodesignInfo("Signature=adhoc\nTeamIdentifier=not set\n")).toEqual({
      isDeveloperId: false,
    });
  });
});

describe("dual-source fallback, redirects, size guard, and cache reuse", () => {
  it("falls back from failing primary feed to secondary feed, follows 302 redirect, verifies SHA-256, and reuses cache", async () => {
    const kp = makeEdKeyPair();
    const payload = Buffer.from("fake-kulo-zip-payload-021");
    const sha256 = createHash("sha256").update(payload).digest("hex");

    const primaryOrigin = await startServer((_req, res) => {
      res.writeHead(502);
      res.end("Bad Gateway");
    });

    const cdnOrigin = await startServer((req, res) => {
      if (req.url === "/cdn/Kulo-0.2.1-darwin-arm64.zip") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let feedText = "";
    let sigText = "";
    const secondaryOrigin = await startServer((req, res) => {
      if (req.url === "/latest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(feedText);
        return;
      }
      if (req.url === "/latest.json.sig") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(sigText);
        return;
      }
      if (req.url === "/releases/v0.2.1/Kulo-0.2.1-darwin-arm64.zip") {
        res.writeHead(302, { Location: `${cdnOrigin}/cdn/Kulo-0.2.1-darwin-arm64.zip` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const feed = {
      formatVersion: 1,
      version: "0.2.1",
      tag: "v0.2.1",
      publishedAt: "2026-12-27T01:00:00.000Z",
      artifacts: [
        {
          target: "darwin-arm64-app-zip",
          platform: "darwin",
          arch: "arm64",
          kind: "app-zip",
          name: "Kulo-0.2.1-darwin-arm64.zip",
          size: payload.byteLength,
          sha256,
          macHealth: makeMacHealth("0.2.1", sha256),
          urls: [
            `${primaryOrigin}/releases/v0.2.1/Kulo-0.2.1-darwin-arm64.zip`,
            `${secondaryOrigin}/releases/v0.2.1/Kulo-0.2.1-darwin-arm64.zip`,
          ],
        },
      ],
    };
    feedText = JSON.stringify(feed, null, 2) + "\n";
    sigText = JSON.stringify(signReleaseFeed(feedText, kp.privateKey, "k1").envelope) + "\n";

    const checked = await checkForReleaseUpdate({
      currentVersion: "0.2.0",
      feedUrls: [`${primaryOrigin}/latest.json`, `${secondaryOrigin}/latest.json`],
      trustedKeys: { k1: kp.publicKey },
      target: "darwin-arm64-app-zip",
      installKind: "mac-bundle",
      allowLocalHttp: true,
    });
    expect(checked.upToDate).toBe(false);
    expect(checked.feedUrl).toBe(`${secondaryOrigin}/latest.json`);

    // Anti-downgrade: same or newer installed version reports up-to-date.
    const same = await checkForReleaseUpdate({
      currentVersion: "0.2.1",
      feedUrls: [`${secondaryOrigin}/latest.json`],
      trustedKeys: { k1: kp.publicKey },
      target: "darwin-arm64-app-zip",
      installKind: "mac-bundle",
      allowLocalHttp: true,
    });
    expect(same.upToDate).toBe(true);

    const stagingRoot = path.join(mkTmp(), "staging");
    const dl1 = await downloadAndVerifyReleaseArtifact({
      feedUrl: checked.feedUrl,
      version: checked.feed.version,
      tag: checked.feed.tag,
      artifact: checked.artifact!,
      stagingRoot,
      allowLocalHttp: true,
    });
    expect(dl1.reusedCache).toBe(false);
    expect(fs.readFileSync(dl1.archivePath)).toEqual(payload);

    const dl2 = await downloadAndVerifyReleaseArtifact({
      feedUrl: checked.feedUrl,
      version: checked.feed.version,
      tag: checked.feed.tag,
      artifact: checked.artifact!,
      stagingRoot,
      allowLocalHttp: true,
    });
    expect(dl2.reusedCache).toBe(true);
  });

  it("rejects downloads exceeding declared artifact size or failing SHA-256", async () => {
    const serverOrigin = await startServer((req, res) => {
      if (req.url === "/oversized.zip") {
        res.writeHead(200);
        res.end(Buffer.alloc(1024, 1));
        return;
      }
      res.writeHead(200);
      res.end(Buffer.from("wrong-bytes"));
    });

    const stagingRoot = path.join(mkTmp(), "staging");
    await expect(downloadAndVerifyReleaseArtifact({
      feedUrl: `${serverOrigin}/latest.json`,
      version: "0.2.1",
      tag: "v0.2.1",
      artifact: {
        target: "darwin-arm64-app-zip",
        platform: "darwin",
        arch: "arm64",
        kind: "app-zip",
        name: "Kulo-0.2.1-darwin-arm64.zip",
        size: 16,
        sha256: "b".repeat(64),
        urls: [`${serverOrigin}/oversized.zip`],
      },
      stagingRoot,
      allowLocalHttp: true,
    })).rejects.toThrow(/超过签名清单声明上限/);

    await expect(downloadAndVerifyReleaseArtifact({
      feedUrl: `${serverOrigin}/latest.json`,
      version: "0.2.1",
      tag: "v0.2.1",
      artifact: {
        target: "darwin-arm64-app-zip",
        platform: "darwin",
        arch: "arm64",
        kind: "app-zip",
        name: "Kulo-0.2.1-darwin-arm64.zip",
        size: Buffer.byteLength("wrong-bytes"),
        sha256: "c".repeat(64),
        urls: [`${serverOrigin}/bad.zip`],
      },
      stagingRoot,
      allowLocalHttp: true,
    })).rejects.toThrow(/SHA-256/);
  });

  it("checks signed local feed with valid and missing macHealth while keeping legacy equal version upToDate", async () => {
    const dir = mkTmp(), kp = makeEdKeyPair(), files = new Map<string, string>();
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.zip"), "zip-021");
    const macHealth = makeMacHealth("0.2.1", sha256Hex("zip-021"));
    const { feed } = buildReleaseFeed({ dir, tag: "v0.2.1", macHealth });
    for (const [p, doc] of [["/valid", feed], ["/legacy", { ...feed, artifacts: [{ ...feed.artifacts[0]!, macHealth: undefined }] }]] as const) {
      const txt = JSON.stringify(doc, null, 2) + "\n";
      files.set(`${p}/latest.json`, txt).set(`${p}/latest.json.sig`, JSON.stringify(signReleaseFeed(txt, kp.privateKey, "k1").envelope) + "\n");
    }
    const origin = await startServer((req, res) => {
      const body = req.url ? files.get(req.url) : undefined;
      res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
      res.end(body ?? "");
    });
    const check = (currentVersion: string, p: string) => checkForReleaseUpdate({
      currentVersion, feedUrls: [`${origin}${p}/latest.json`], trustedKeys: { k1: kp.publicKey },
      target: "darwin-arm64-app-zip", installKind: "mac-bundle", allowLocalHttp: true,
    });
    const [valid, missing, equal] = await Promise.all([check("0.2.0", "/valid"), check("0.2.0", "/legacy"), check("0.2.1", "/legacy")]);
    expect([valid.upToDate, valid.incompatibleReason, valid.artifact?.macHealth]).toEqual([false, undefined, macHealth]);
    expect(missing.upToDate).toBe(false);
    expect(missing.incompatibleReason).toBeTruthy();
    expect([equal.upToDate, equal.incompatibleReason]).toEqual([true, undefined]);
  });

  it("rejects mac-bundle missing or mismatched macHealth before extraction on any platform", async ({ onTestFinished }) => {
    const dir = mkTmp(), archivePath = path.join(dir, "Kulo-0.2.1-darwin-arm64.zip"), bytes = Buffer.from("not-a-zip");
    fs.writeFileSync(archivePath, bytes);
    const sha256 = sha256Hex(bytes), proof = makeMacHealth("0.2.1", sha256), mkdirSpy = vi.spyOn(fsp, "mkdir");
    onTestFinished(() => mkdirSpy.mockRestore());
    const base = { version: "0.2.1", tag: "v0.2.1", target: "darwin-arm64-app-zip" as const, installKind: "mac-bundle" as const, archivePath };
    for (const macHealth of [undefined, makeMacHealth("0.2.0", sha256), makeMacHealth("v0.2.1", sha256), makeMacHealth("0.2.1", "e".repeat(64)), { ...proof, extra: 1 }]) {
      await expect(prepareAndVerifyDownloadedArtifact({
        ...base, currentAppPath: path.join(dir, "Kulo.app"), expectedArchive: { size: bytes.byteLength, sha256, macHealth },
      })).rejects.toThrow(/对话验证/);
    }
    expect(mkdirSpy).not.toHaveBeenCalled();
    await expect(prepareAndVerifyDownloadedArtifact({
      version: "0.2.1", tag: "v0.2.1", target: "linux-x64-appimage", installKind: "linux-appimage", archivePath, expectedArchive: { size: bytes.byteLength, sha256 },
    })).resolves.toMatchObject({ target: "linux-x64-appimage", archiveSha256: sha256 });
  });
});

describe("release-feed.mjs and R2 10 GB rolling retention", () => {
  it("generates typed latest.json and prunes old versions + superseded DMGs", () => {
    const dir = mkTmp();
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.zip"), "zip-data");
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.dmg"), "dmg-data");
    fs.writeFileSync(path.join(dir, "Kulo-Runtime-0.2.1-linux-arm64.tar.gz"), "rt-data");

    const macHealth = makeMacHealth("0.2.1", sha256Hex("zip-data"));
    const { feed, catalog } = buildReleaseFeed({
      dir,
      tag: "v0.2.1",
      repo: "moonoops/Kulo",
      r2PublicUrl: "https://releases.kulo.dev",
      minDataVersion: 3,
      macHealth,
    });
    expect(feed.artifacts).toHaveLength(3);
    expect(catalog.artifacts).toHaveLength(3);
    expect(feed.artifacts.find((a) => a.target === "darwin-arm64-app-zip")?.macHealth).toEqual(macHealth);
    expect(feed.artifacts.filter((a) => a.target !== "darwin-arm64-app-zip").every((a) => a.macHealth === undefined)).toBe(true);
    expect(!("macHealth" in catalog) && catalog.artifacts.every((a) => Object.keys(a).sort().join(",") === "name,sha256,size")).toBe(true);
    expect(feed.artifacts[0]!.urls).toEqual([
      "https://releases.kulo.dev/releases/v0.2.1/Kulo-0.2.1-darwin-arm64.dmg",
      "https://github.com/moonoops/Kulo/releases/download/v0.2.1/Kulo-0.2.1-darwin-arm64.dmg",
    ]);

    const plan = selectR2ObjectsToPrune(["v0.2.0", "v0.2.1", "v0.2.2"], "v0.2.3", { keepReleases: 2 });
    expect(plan.newestTag).toBe("v0.2.3");
    expect(plan.keepTags).toEqual(["v0.2.3", "v0.2.2"]);
    expect(plan.deletePrefixes).toEqual(["releases/v0.2.1/", "releases/v0.2.0/"]);
    expect(plan.pruneDmgFromTags).toEqual(["v0.2.2"]);
  });

  it("rejects absent, stale, wrong-version, invalid, or orphan macHealth in buildReleaseFeed", () => {
    const dir = mkTmp(), noMacDir = mkTmp();
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.zip"), "zip-data");
    fs.writeFileSync(path.join(noMacDir, "Kulo-Runtime-0.2.1-linux-arm64.tar.gz"), "rt-data");
    const zipSha = sha256Hex("zip-data"), valid = makeMacHealth("0.2.1", zipSha);
    expect(() => buildReleaseFeed({ dir, tag: "v0.2.1" })).toThrow();
    for (const bad of [
      makeMacHealth("0.2.1", sha256Hex("stale-zip")), makeMacHealth("0.2.0", zipSha), makeMacHealth("v0.2.1", zipSha),
      { ...valid, formatVersion: 2 }, { ...valid, inventoryHash: "F".repeat(64) }, { ...valid, extra: 1 },
    ]) expect(() => buildReleaseFeed({ dir, tag: "v0.2.1", macHealth: bad })).toThrow();
    const preview = mkTmp();
    fs.writeFileSync(path.join(preview, "Kulo-0.2.1-rc.1-darwin-arm64.zip"), "zip-data");
    expect(() => buildReleaseFeed({ dir: preview, tag: "v0.2.1-rc.1" })).toThrow();
    const rc = makeMacHealth("0.2.1-rc.1", zipSha);
    expect(buildReleaseFeed({ dir: preview, tag: "v0.2.1-rc.1", macHealth: rc }).feed.artifacts[0]?.macHealth).toEqual(rc);
    expect(buildReleaseFeed({ dir: noMacDir, tag: "v0.2.1" }).feed.artifacts).toHaveLength(1);
    expect(() => buildReleaseFeed({ dir: noMacDir, tag: "v0.2.1", macHealth: valid })).toThrow();
  });
});

describe("headless runtime atomic install and CLI git updater", () => {
  it("flips current symlink atomically and retains active + previous version only", async () => {
    const tmp = mkTmp();
    const installRoot = path.join(tmp, "opt-kulo");

    const t1 = await makeRuntimeTarball("0.2.0");
    const t2 = await makeRuntimeTarball("0.2.1");
    const t3 = await makeRuntimeTarball("0.2.2");

    await installHeadlessRuntimeRelease({ ...t1, version: "0.2.0", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.0");

    await installHeadlessRuntimeRelease({ ...t2, version: "0.2.1", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.1");

    await installHeadlessRuntimeRelease({ ...t3, version: "0.2.2", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.2");
    expect((await fsp.readdir(path.join(installRoot, "releases"))).sort()).toEqual(["v0.2.1", "v0.2.2"]);
    const unrelated = path.join(installRoot, "releases", "videos");
    await fsp.mkdir(unrelated);
    await fsp.writeFile(path.join(unrelated, "keep"), "user-owned");
    const rebuilt = await makeRuntimeTarball("0.2.2", "rebuilt");
    const same = await installHeadlessRuntimeRelease({
      ...rebuilt, version: "0.2.2", installRoot,
    });
    const old = path.resolve(installRoot, same.previousTarget!);
    expect(old).not.toBe(same.versionDir);
    expect(await fsp.readFile(path.join(old, "app/dist/runtime.js"), "utf8")).toContain("0.2.2");
    expect(await fsp.readFile(path.join(same.currentLink, "app/dist/runtime.js"), "utf8")).toContain("rebuilt");
    expect(await fsp.readFile(path.join(unrelated, "keep"), "utf8")).toBe("user-owned");

    const swapped = await makeRuntimeTarball("0.2.2", "swapped-payload");
    await expect(installHeadlessRuntimeRelease({
      archivePath: swapped.archivePath, expectedArchive: rebuilt.expectedArchive, version: "0.2.2", installRoot,
    })).rejects.toThrow(/SHA-256|大小/);
    await expect(installHeadlessRuntimeRelease({
      archivePath: swapped.archivePath,
      expectedArchive: { size: swapped.expectedArchive.size, sha256: "0".repeat(64) },
      version: "0.2.2",
      installRoot,
    })).rejects.toThrow(/SHA-256|大小/);
    await expect(installHeadlessRuntimeRelease({
      archivePath: swapped.archivePath,
      expectedArchive: { size: 0, sha256: swapped.expectedArchive.sha256 },
      version: "0.2.2",
      installRoot,
    })).rejects.toThrow(/预期大小无效/);
    expect(await fsp.realpath(same.currentLink)).toBe(await fsp.realpath(same.versionDir));
    expect(await fsp.readFile(path.join(same.currentLink, "app/dist/runtime.js"), "utf8")).toContain("rebuilt");
    expect(await fsp.readFile(path.join(old, "app/dist/runtime.js"), "utf8")).toContain("0.2.2");
    expect((await fsp.readdir(path.join(installRoot, "releases"))).filter((n) => n.startsWith(".stage-"))).toEqual([]);

    const next = { ...t1, version: "0.2.0", installRoot };
    const release = acquireReleaseOperationLock(installRoot);
    try { await expect(installHeadlessRuntimeRelease(next)).rejects.toMatchObject({ code: "recovery_busy" }); }
    finally { release(); }
    const incompatible = await makeRuntimeTarball("0.2.3", "future", 4);
    await expect(installHeadlessRuntimeRelease({ ...incompatible, version: "0.2.3", installRoot })).rejects.toThrow(/数据/);
    await expect(installHeadlessRuntimeRelease({ ...next, version: "0.2.5" })).rejects.toThrow(/版本/);
    await fsp.appendFile(path.join(same.versionDir, "runtime/node"), "changed");
    await expect(installHeadlessRuntimeRelease(next)).rejects.toThrow(/启动文件/);
    expect(await fsp.realpath(same.currentLink)).toBe(await fsp.realpath(same.versionDir));
    expect(await fsp.readFile(path.join(old, "app/dist/runtime.js"), "utf8")).toContain("0.2.2");
  });

  it("restores the last working link on rejected handoff without replacing a newer selection", async () => {
    const installRoot = mkTmp();
    const old = await installHeadlessRuntimeRelease({ ...await makeRuntimeTarball("0.2.0"), version: "0.2.0", installRoot });
    const candidate = { ...await makeRuntimeTarball("0.2.1"), version: "0.2.1", installRoot };
    const oldTarget = await fsp.readlink(old.currentLink);
    const abort = async () => { throw new Error("handoff rejected"); };
    await expect(installHeadlessRuntimeRelease(candidate, abort)).rejects.toThrow("handoff rejected");
    expect(await fsp.readlink(old.currentLink)).toBe(oldTarget);

    // A replacement made by a different owner during handoff must survive even if we fail.
    const manual = "releases/manually-selected";
    await expect(installHeadlessRuntimeRelease(candidate, async () => {
      await fsp.unlink(old.currentLink);
      await fsp.symlink(manual, old.currentLink);
      await abort();
    })).rejects.toThrow(/已更改/);
    expect(await fsp.readlink(old.currentLink)).toBe(manual);
  });

  it("does not put an altered prior release back into service or keep a failed first link", async () => {
    const installRoot = mkTmp();
    const initial = { ...await makeRuntimeTarball("0.2.0"), version: "0.2.0", installRoot };
    await expect(installHeadlessRuntimeRelease(initial, async () => {
      throw new Error("no launcher");
    })).rejects.toThrow("no launcher");
    await expect(fsp.lstat(path.join(installRoot, "current"))).rejects.toMatchObject({ code: "ENOENT" });

    const old = await installHeadlessRuntimeRelease(initial);
    const candidate = { ...await makeRuntimeTarball("0.2.1"), version: "0.2.1", installRoot };
    await expect(installHeadlessRuntimeRelease(candidate, async () => {
      await fsp.appendFile(path.join(old.versionDir, "bin/kulo-host"), "changed");
      throw new Error("handoff rejected");
    })).rejects.toThrow(/无法恢复/);
    expect(await fsp.readlink(old.currentLink)).toBe("releases/v0.2.1");
    expect(await fsp.readFile(path.join(old.versionDir, "bin/kulo-host"), "utf8")).toContain("changed");
  });

  it("rejects invalid expectedVersion before touching trust or restarting headless runtime", async () => {
    const closeRuntime = vi.fn(async () => {});
    const restart = vi.fn();
    const exit = vi.fn();
    await expect(applyHeadlessRuntimeRemoteUpdate({
      appRoot: mkTmp(),
      installRoot: mkTmp(),
      dataDir: mkTmp(),
      currentVersion: "0.2.0",
      expectedVersion: "not-a-version",
      closeRuntime,
      restart,
      exit,
    })).rejects.toThrow(/版本号无效/);
    expect(closeRuntime).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  async function startRuntimeFeed(body?: string) {
    const kp = makeEdKeyPair();
    const appRoot = mkTmp();
    let downloaded = false;
    const pkg1 = await makeRuntimeTarball("0.2.2", body, 3);
    const pkg1Bytes = fs.readFileSync(pkg1.archivePath);
    const artifactName = "Kulo-Runtime-0.2.2-linux-x64.tar.gz";
    const artifactPath = `/releases/v0.2.2/${artifactName}`;
    let feedText = "";
    let sigText = "";
    const feedOrigin = await startServer((req, res) => {
      if (req.url === "/latest.json" || req.url === "/latest.json.sig") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(req.url === "/latest.json" ? feedText : sigText);
        return;
      }
      if (req.url === artifactPath) {
        downloaded = true;
        res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": String(pkg1Bytes.length) });
        res.end(pkg1Bytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    feedText = JSON.stringify({
      formatVersion: 1, version: "0.2.2", tag: "v0.2.2", publishedAt: "2026-12-27T01:00:00.000Z", minDataVersion: 3,
      artifacts: [{
        target: "linux-x64-runtime", platform: "linux", arch: "x64", kind: "headless-runtime",
        name: artifactName, size: pkg1.expectedArchive.size, sha256: pkg1.expectedArchive.sha256,
        urls: [`${feedOrigin}${artifactPath}`],
      }],
    }, null, 2) + "\n";
    sigText = JSON.stringify(signReleaseFeed(feedText, kp.privateKey, "k1").envelope) + "\n";
    fs.writeFileSync(path.join(appRoot, "kulo-update-trust.json"), JSON.stringify({
      formatVersion: 1, keys: { k1: kp.publicKey }, feedUrls: [`${feedOrigin}/latest.json`],
    }));

    return { appRoot, downloaded: () => downloaded, archiveSha256: pkg1.expectedArchive.sha256 };
  }

  it(
    "refuses headless remote update when live feed version differs from expectedVersion before download or restart",
    async ({ onTestFinished }) => {
      const selection = vi.spyOn(hostUpdates, "resolveHostUpdateTarget")
        .mockReturnValueOnce({ target: "linux-x64-runtime", installKind: "headless-runtime" });
      onTestFinished(() => selection.mockRestore());
      const { appRoot, downloaded } = await startRuntimeFeed();
      const closeRuntime = vi.fn(async () => {});
      const restart = vi.fn();
      const exit = vi.fn();
      await expect(applyHeadlessRuntimeRemoteUpdate({
        appRoot,
        installRoot: mkTmp(),
        dataDir: mkTmp(),
        currentVersion: "0.2.0",
        expectedVersion: "0.2.1",
        allowLocalHttp: true,
        closeRuntime,
        restart,
        exit,
      })).rejects.toThrow(/不一致/);
      expect(downloaded()).toBe(false);
      expect(closeRuntime).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it("rejects a republished archive even with the same signed version before download or restart", async ({ onTestFinished }) => {
    const selection = vi.spyOn(hostUpdates, "resolveHostUpdateTarget")
      .mockReturnValue({ target: "linux-x64-runtime", installKind: "headless-runtime" });
    onTestFinished(() => selection.mockRestore());
    const selected = await startRuntimeFeed("original");
    const changed = await startRuntimeFeed("rebuilt");
    const options = {
      appRoot: changed.appRoot, installRoot: mkTmp(), dataDir: mkTmp(), allowLocalHttp: true,
      currentVersion: "0.2.0", expectedVersion: "0.2.2", currentDataVersion: 3,
      expectedArchiveSha256: selected.archiveSha256, closeRuntime: vi.fn(async () => {}), restart: vi.fn(), exit: vi.fn(),
    };
    await expect(applyHeadlessRuntimeRemoteUpdate(options)).rejects.toThrow(/更新包已变化/);
    const same = { ...options, currentVersion: options.expectedVersion, expectedArchiveSha256: changed.archiveSha256 };
    await expect(applyHeadlessRuntimeRemoteUpdate(same)).rejects.toThrow(/无法确认/);
    await expect(applyHeadlessRuntimeRemoteUpdate({
      ...same, runningReceipt: { archiveSha256: selected.archiveSha256, runtimeSha256: "e".repeat(64) },
    })).rejects.toThrow(/无法确认/);
    expect(changed.downloaded()).toBe(false);
    expect(options.closeRuntime).not.toHaveBeenCalled();
    expect(options.restart).not.toHaveBeenCalled();
    expect(options.exit).not.toHaveBeenCalled();
  });

  it(
    "rolls back headless runtime symlink on async restart failure or cancellation and succeeds on retry",
    async ({ onTestFinished }) => {
      const selection = vi.spyOn(hostUpdates, "resolveHostUpdateTarget")
        .mockReturnValue({ target: "linux-x64-runtime", installKind: "headless-runtime" });
      onTestFinished(() => selection.mockRestore());

      const { appRoot, archiveSha256 } = await startRuntimeFeed();
      const installRoot = mkTmp();
      const old = await installHeadlessRuntimeRelease({ ...await makeRuntimeTarball("0.2.0"), version: "0.2.0", installRoot });
      const readCurrent = () => fs.realpathSync(old.currentLink);
      const initialTarget = readCurrent();
      const baseOpts = {
        appRoot, installRoot, dataDir: mkTmp(), currentVersion: "0.2.0", currentDataVersion: 3,
        expectedArchiveSha256: archiveSha256,
        expectedVersion: "0.2.2", allowLocalHttp: true, flushDelayMs: 0,
      };
      const closeRuntime = vi.fn(async () => {});
      const exit = vi.fn();
      await expect(applyHeadlessRuntimeRemoteUpdate({
        ...baseOpts, closeRuntime, exit,
        restart: async () => { await Promise.resolve(); throw new Error("handoff rejected"); },
      })).rejects.toThrow("handoff rejected");
      expect(closeRuntime).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      expect(readCurrent()).toBe(initialTarget);

      const abort = new AbortController();
      const restart = vi.fn();
      await expect(applyHeadlessRuntimeRemoteUpdate({
        ...baseOpts, closeRuntime, exit, restart, signal: abort.signal,
        onStatus: status => { if (status.state === "restarting") abort.abort(); },
      })).rejects.toMatchObject({ name: "AbortError" });
      expect(restart).not.toHaveBeenCalled();
      expect(closeRuntime).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      expect(readCurrent()).toBe(initialTarget);

      const order: string[] = [];
      let announced: HeadlessReleaseReceipt | undefined;
      const result = await applyHeadlessRuntimeRemoteUpdate({
        ...baseOpts,
        onStatus: report => { if (report.state === "restarting") announced = report.headlessReceipt; },
        restart: async () => { order.push("restart:start"); await Promise.resolve(); order.push("restart:accepted"); },
        closeRuntime: async () => { order.push("close:start"); await Promise.resolve(); order.push("close:done"); },
        exit: (code: number) => { order.push(`exit:${code}`); },
      });
      expect(result).toEqual({ status: "restarting", version: "0.2.2" });
      expect(order).toEqual(["restart:start", "restart:accepted", "close:start", "close:done", "exit:0"]);
      expect(readCurrent()).not.toBe(initialTarget);
      const root = readCurrent();
      const runningReceipt = await readRunningHeadlessReceipt({
        appRoot: path.join(root, "app"), nodePath: path.join(root, "runtime/node"),
        entryPath: path.join(root, "app/node_modules/@kulo/cli/dist/headless-host.js"), version: result.version,
      });
      expect(announced).toMatchObject({ archiveSha256, runtimeSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(runningReceipt).toEqual(announced);
      await expect(applyHeadlessRuntimeRemoteUpdate({
        ...baseOpts, runningReceipt, currentVersion: result.version, closeRuntime, restart, exit,
      })).resolves.toEqual({ status: "up-to-date", version: result.version });
      expect(restart).not.toHaveBeenCalled();
    },
    15_000,
  );

  it("refuses git auto-update when working tree is dirty", async () => {
    const logs: string[] = [];
    const res = await updateGitCheckout({
      repoRoot: "/tmp/fake-repo",
      currentVersion: "0.2.0",
      checkOnly: false,
      yes: true,
      log: (m) => logs.push(m),
      exec: async () => ({ stdout: " M packages/hub/src/hub.ts\n", stderr: "" }),
    });
    expect(res.status).toBe("dirty");
    expect(logs.join("\n")).toContain("未提交的修改");
  });
});

describe("desktop preferences, menu, and updater controller", () => {
  it("never terminates an attached external Hub to apply an update", async () => {
    const onBeforeApply = vi.fn(), onQuit = vi.fn();
    const ctrl = createDesktopUpdaterController({
      currentVersion: "0.2.0", currentDataVersion: 3, isPackaged: true, isDevMode: () => false, isAttached: () => true,
      getAutoUpdate: () => false, appRoot: mkTmp(), dataDir: mkTmp(), execPath: "Kulo", bundleId: "io.kulo.desktop",
      platform: "darwin", arch: "arm64", onStatusChange: vi.fn(), onBeforeApply, onQuit, onLog: vi.fn(),
    });
    await expect(ctrl.applyAndRestart()).rejects.toThrow(/外接/);
    expect(onBeforeApply).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
  });

  it("defaults autoUpdate to true for legacy preference files and persists updates", () => {
    const dir = mkTmp();
    const prefFile = path.join(dir, "desktop-preferences.json");
    fs.writeFileSync(prefFile, JSON.stringify({ formatVersion: 1, backgroundRunning: true }));
    expect(readDesktopPreferencesFile(prefFile)).toEqual({
      ...DEFAULT_DESKTOP_PREFERENCES,
      backgroundRunning: true,
      autoUpdate: true,
    });
    const store = createDesktopPreferencesStore({ dataDir: dir });
    expect(store.update({ autoUpdate: false }).autoUpdate).toBe(false);
    expect(readDesktopPreferencesFile(prefFile).autoUpdate).toBe(false);
  });

  it("includes Check for Updates menu entry on macOS and Linux/Windows", () => {
    const onCheckForUpdates = vi.fn();
    const base = {
      appName: "Kulo", showUseInstalled: false, onFocusWindow: vi.fn(), onOpenDataDir: vi.fn(),
      onOpenLog: vi.fn(), onRestartServices: vi.fn(), onUseInstalled: vi.fn(), onCopyRepair: vi.fn(),
      onCheckForUpdates, onReload: vi.fn(), onCommand: vi.fn(),
    };
    const macMenu = createDesktopMenuTemplate({ ...base, platform: "darwin" });
    expect(JSON.stringify(macMenu[0])).toContain("检查更新…");
    const winMenu = createDesktopMenuTemplate({ ...base, platform: "win32" });
    expect(JSON.stringify(winMenu.at(-1))).toContain("检查更新…");
  });

  it("reports unconfigured in unpackaged mode and stops at available when autoUpdate is false", async () => {
    const devCtrl = createDesktopUpdaterController({
      currentVersion: "0.2.0",
      currentDataVersion: 3,
      isPackaged: false,
      isDevMode: () => false,
      isAttached: () => false,
      getAutoUpdate: () => true,
      appRoot: mkTmp(),
      dataDir: mkTmp(),
      execPath: "/Applications/Kulo.app/Contents/MacOS/Kulo",
      bundleId: "io.kulo.desktop",
      platform: "darwin",
      arch: "arm64",
      onStatusChange: vi.fn(),
      onQuit: vi.fn(),
      onLog: vi.fn(),
    });
    expect(devCtrl.getStatus().state).toBe("unconfigured");

    const kp = makeEdKeyPair();
    const appRoot = mkTmp();
    const feedOrigin = await startServer((req, res) => {
      if (req.url === "/latest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(feedText);
        return;
      }
      if (req.url === "/latest.json.sig") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(sigText);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const feedText = JSON.stringify({
      formatVersion: 1,
      version: "0.2.1",
      tag: "v0.2.1",
      publishedAt: "2026-12-27T01:00:00.000Z",
      artifacts: [{
        target: "darwin-arm64-app-zip",
        platform: "darwin",
        arch: "arm64",
        kind: "app-zip",
        name: "Kulo-0.2.1-darwin-arm64.zip",
        size: 123,
        sha256: "d".repeat(64),
        macHealth: makeMacHealth("0.2.1", "d".repeat(64)),
      }],
    }, null, 2) + "\n";
    const sigText = JSON.stringify(signReleaseFeed(feedText, kp.privateKey, "k1").envelope) + "\n";
    fs.writeFileSync(path.join(appRoot, "kulo-update-trust.json"), JSON.stringify({
      formatVersion: 1,
      keys: { k1: kp.publicKey },
      feedUrls: [`${feedOrigin}/latest.json`],
    }));

    const statuses: string[] = [];
    const ctrl = createDesktopUpdaterController({
      currentVersion: "0.2.0",
      currentDataVersion: 3,
      isPackaged: true,
      isDevMode: () => false,
      isAttached: () => false,
      getAutoUpdate: () => false,
      appRoot,
      dataDir: mkTmp(),
      execPath: "/Applications/Kulo.app/Contents/MacOS/Kulo",
      bundleId: "io.kulo.desktop",
      platform: "darwin",
      arch: "arm64",
      allowLocalHttp: true,
      onStatusChange: (s) => statuses.push(s.state),
      onQuit: vi.fn(),
      onLog: vi.fn(),
    });
    const res = await ctrl.check({ silent: false });
    expect(res.state).toBe("available");
    expect(res.availableVersion).toBe("0.2.1");
    expect(statuses).toContain("checking");
    expect(statuses).toContain("available");
  });
});
