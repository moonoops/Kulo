import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareReleaseSemver,
  parseReleaseSemver,
  validateReleaseFeed,
} from "@kulo/protocol";
import {
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  installHeadlessRuntimeRelease,
  loadReleaseUpdateTrust,
  parseCodesignInfo,
  verifyReleaseFeedSignature,
} from "@kulo/env";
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

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function mkTmp(prefix = "kulo-upd-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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
});

describe("release-feed.mjs and R2 10 GB rolling retention", () => {
  it("generates typed latest.json and prunes old versions + superseded DMGs", () => {
    const dir = mkTmp();
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.zip"), "zip-data");
    fs.writeFileSync(path.join(dir, "Kulo-0.2.1-darwin-arm64.dmg"), "dmg-data");
    fs.writeFileSync(path.join(dir, "Kulo-Runtime-0.2.1-linux-arm64.tar.gz"), "rt-data");

    const { feed, catalog } = buildReleaseFeed({
      dir,
      tag: "v0.2.1",
      repo: "moonoops/Kulo",
      r2PublicUrl: "https://releases.kulo.dev",
      minDataVersion: 3,
    });
    expect(feed.artifacts).toHaveLength(3);
    expect(catalog.artifacts).toHaveLength(3);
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
});

describe("headless runtime atomic install and CLI git updater", () => {
  it("flips current symlink atomically and retains active + previous version only", async () => {
    const tmp = mkTmp();
    const installRoot = path.join(tmp, "opt-kulo");

    async function makeRuntimeTarball(version: string): Promise<string> {
      const stage = path.join(tmp, `build-${version}`);
      const rootName = `Kulo-Runtime-${version}-linux-arm64`;
      const appDir = path.join(stage, rootName, "app");
      await fsp.mkdir(path.join(appDir, "dist"), { recursive: true });
      await fsp.mkdir(path.join(appDir, "web/dist"), { recursive: true });
      const runtimeBytes = Buffer.from(`// runtime ${version}\n`);
      const webBytes = Buffer.from(`<html>${version}</html>`);
      await fsp.writeFile(path.join(appDir, "dist/runtime.js"), runtimeBytes);
      await fsp.writeFile(path.join(appDir, "web/dist/index.html"), webBytes);
      await fsp.writeFile(path.join(appDir, "kulo-release.identity.json"), JSON.stringify({
        entryFiles: [
          { path: "dist/runtime.js", kind: "file", size: runtimeBytes.byteLength, sha256: createHash("sha256").update(runtimeBytes).digest("hex") },
          { path: "web/dist/index.html", kind: "file", size: webBytes.byteLength, sha256: createHash("sha256").update(webBytes).digest("hex") },
        ],
      }));
      const tarPath = path.join(tmp, `${rootName}.tar.gz`);
      await execFileAsync("tar", ["-czf", tarPath, "-C", stage, rootName]);
      return tarPath;
    }

    const t1 = await makeRuntimeTarball("0.2.0");
    const t2 = await makeRuntimeTarball("0.2.1");
    const t3 = await makeRuntimeTarball("0.2.2");

    await installHeadlessRuntimeRelease({ archivePath: t1, version: "0.2.0", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.0");

    await installHeadlessRuntimeRelease({ archivePath: t2, version: "0.2.1", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.1");

    await installHeadlessRuntimeRelease({ archivePath: t3, version: "0.2.2", installRoot });
    expect(await fsp.readlink(path.join(installRoot, "current"))).toBe("releases/v0.2.2");
    expect((await fsp.readdir(path.join(installRoot, "releases"))).sort()).toEqual(["v0.2.1", "v0.2.2"]);
  });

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
