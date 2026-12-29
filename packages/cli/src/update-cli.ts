import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compareReleaseSemver, KULO_VERSION } from "@kulo/protocol";
import {
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  installHeadlessRuntimeRelease,
  loadReleaseUpdateTrust,
  prepareAndVerifyDownloadedArtifact,
  resolveHostUpdateTarget,
  spawnDetachedDesktopUpdater,
} from "@kulo/env";
import { parseCliArgs } from "./headless-host.js";

const execFileAsync = promisify(execFile);

export type CliInstallMode =
  | { kind: "headless-runtime"; appRoot: string; installRoot: string; versionDir: string }
  | { kind: "desktop-installed"; appRoot: string; bundlePath: string }
  | { kind: "git-checkout"; repoRoot: string };

export function detectCliInstallMode(fromMetaUrl = import.meta.url): CliInstallMode | null {
  const here = path.dirname(fileURLToPath(fromMetaUrl));
  let cur = here;
  for (let i = 0; i < 8; i += 1) {
    const bundleMeta = path.join(cur, "runtime", "bundle.json");
    const appDir = path.join(cur, "app");
    if (existsSync(bundleMeta) && existsSync(appDir)) {
      const parent = path.dirname(cur);
      const isReleasesLayout = path.basename(parent) === "releases";
      const installRoot = isReleasesLayout ? path.dirname(parent) : cur;
      return { kind: "headless-runtime", appRoot: appDir, installRoot, versionDir: cur };
    }
    const macAppIdx = cur.indexOf(".app/Contents/Resources/app");
    if (macAppIdx > 0) {
      const bundlePath = cur.slice(0, macAppIdx + 4);
      const appRoot = path.join(bundlePath, "Contents/Resources/app");
      return { kind: "desktop-installed", appRoot, bundlePath };
    }
    const optApp = path.join(cur, "resources/app");
    if (cur === "/opt/Kulo" && existsSync(optApp)) {
      return { kind: "desktop-installed", appRoot: optApp, bundlePath: "/opt/Kulo/Kulo" };
    }
    const pkgPath = path.join(cur, "package.json");
    if (existsSync(pkgPath) && existsSync(path.join(cur, ".git"))) {
      try {
        // Defer full parse checks to git caller; check marker files only.
        if (existsSync(path.join(cur, "pnpm-workspace.yaml"))) {
          return { kind: "git-checkout", repoRoot: cur };
        }
      } catch {
        // ignore
      }
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return null;
}

async function confirm(question: string, autoYes: boolean): Promise<boolean> {
  if (autoYes) return true;
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes|是)$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

export async function findLatestSemverTag(tagsOutput: string): Promise<string | null> {
  const tags = tagsOutput
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(t));
  if (tags.length === 0) return null;
  tags.sort((a, b) => compareReleaseSemver(a, b));
  return tags.at(-1) ?? null;
}

export async function updateGitCheckout(opts: {
  repoRoot: string;
  currentVersion: string;
  checkOnly: boolean;
  yes: boolean;
  log?: (msg: string) => void;
  exec?: (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
}): Promise<{ status: "up-to-date" | "available" | "updated" | "dirty" | "no-tags"; targetTag?: string }> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const exec = opts.exec ?? ((cmd: string, args: string[], cwd: string) =>
    execFileAsync(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024 }));

  const dirty = (await exec("git", ["status", "--porcelain", "--untracked-files=no"], opts.repoRoot)).stdout.trim();
  if (dirty) {
    log("检测到工作区有未提交的修改，已停止自动更新。请先提交或暂存修改后重试。");
    return { status: "dirty" };
  }

  await exec("git", ["fetch", "--tags", "origin"], opts.repoRoot);
  const tagList = (await exec("git", ["tag", "--list", "v*"], opts.repoRoot)).stdout;
  const latestTag = await findLatestSemverTag(tagList);
  if (!latestTag) {
    log("未在远程仓库找到正式版本标签。");
    return { status: "no-tags" };
  }
  const latestVer = latestTag.replace(/^v/, "");
  if (compareReleaseSemver(latestVer, opts.currentVersion) <= 0) {
    log(`当前已是最新版本（v${opts.currentVersion}）。`);
    return { status: "up-to-date", targetTag: latestTag };
  }
  if (opts.checkOnly) {
    log(`发现新版本：${latestTag}（当前 v${opts.currentVersion}）。运行 \`kulo update\` 进行更新。`);
    return { status: "available", targetTag: latestTag };
  }
  if (!await confirm(`将切换源码至 ${latestTag} 并执行 pnpm install && pnpm build？`, opts.yes)) {
    log("已取消更新。");
    return { status: "available", targetTag: latestTag };
  }
  await exec("git", ["checkout", latestTag], opts.repoRoot);
  await exec("pnpm", ["install", "--frozen-lockfile"], opts.repoRoot);
  await exec("pnpm", ["build"], opts.repoRoot);
  log(`已更新至 ${latestTag} 并完成构建。`);
  return { status: "updated", targetTag: latestTag };
}

export async function runUpdateCli(args: readonly string[]): Promise<number> {
  const flags = parseCliArgs(args, ["feed", "data-dir"], ["check", "yes", "y"]);
  const checkOnly = flags.has("check");
  const yes = flags.has("yes") || flags.has("y");
  const feedOverride = flags.str("feed");
  const mode = detectCliInstallMode();
  if (!mode) {
    throw new Error("未能识别当前 Kulo 安装方式，请前往 GitHub Releases 手动下载更新。");
  }

  if (mode.kind === "git-checkout") {
    const res = await updateGitCheckout({ repoRoot: mode.repoRoot, currentVersion: KULO_VERSION, checkOnly, yes });
    return res.status === "dirty" ? 1 : 0;
  }

  const trust = await loadReleaseUpdateTrust(mode.appRoot);
  const feedUrls = feedOverride ? [feedOverride] : trust?.feedUrls ?? [];
  if (!trust || feedUrls.length === 0) {
    throw new Error("当前安装包未配置可信的在线更新源（缺少 kulo-update-trust.json）。");
  }

  const isHeadless = mode.kind === "headless-runtime";
  const resolved = resolveHostUpdateTarget({
    platform: process.platform,
    arch: process.arch,
    mode: isHeadless ? "headless-runtime" : "desktop",
    appImagePath: process.env.APPIMAGE,
    debRoot: process.platform === "linux" && mode.kind === "desktop-installed" && mode.bundlePath.startsWith("/opt/"),
  });
  if (!resolved.target) throw new Error(`当前平台（${process.platform}-${process.arch}）暂不支持命令行在线更新。`);

  console.log(`正在检查更新（当前 v${KULO_VERSION}）…`);
  const checkRes = await checkForReleaseUpdate({
    currentVersion: KULO_VERSION,
    feedUrls,
    trustedKeys: trust.keys,
    target: resolved.target,
    installKind: resolved.installKind,
  });
  if (checkRes.upToDate) {
    console.log(`当前已是最新版本（v${KULO_VERSION}）。`);
    return 0;
  }
  if (checkRes.incompatibleReason || !checkRes.artifact) {
    console.error(checkRes.incompatibleReason ?? "未找到适用于当前平台的安装包。");
    return 1;
  }
  if (checkOnly) {
    console.log(`发现新版本：v${checkRes.feed.version}（${checkRes.artifact.name}，${Math.round(checkRes.artifact.size / (1024 * 1024))} MB）。`);
    return 0;
  }

  const stagingRoot = path.join(os.homedir(), ".kulo", "updates", "staging");
  console.log(`正在下载 v${checkRes.feed.version}…`);
  const dl = await downloadAndVerifyReleaseArtifact({
    feedUrl: checkRes.feedUrl,
    version: checkRes.feed.version,
    tag: checkRes.feed.tag,
    artifact: checkRes.artifact,
    stagingRoot,
    onProgress: ({ downloadedBytes, totalBytes }) => {
      if (process.stdout.isTTY) {
        const pct = Math.min(100, Math.round((downloadedBytes / totalBytes) * 100));
        process.stdout.write(`\r下载进度：${pct}%`);
      }
    },
  });
  if (process.stdout.isTTY) process.stdout.write("\n");

  const prepared = await prepareAndVerifyDownloadedArtifact({
    version: dl.version,
    tag: dl.tag,
    target: dl.target,
    installKind: resolved.installKind,
    archivePath: dl.archivePath,
    expectedArchive: dl.artifact,
    currentAppPath: mode.kind === "desktop-installed" ? mode.bundlePath : undefined,
    expectedTeamId: trust.macTeamId,
  });

  if (mode.kind === "headless-runtime") {
    const installed = await installHeadlessRuntimeRelease({
      archivePath: prepared.archivePath,
      version: prepared.version,
      installRoot: mode.installRoot,
      expectedArchive: { sha256: prepared.archiveSha256, size: prepared.archiveSize },
    });
    console.log(`已安装新版本至 ${installed.versionDir}，已切换 current 软链。`);
    let serviceActive = false;
    if (process.platform === "linux") {
      try {
        await execFileAsync("systemctl", ["--user", "is-active", "--quiet", "kulo-host.service"]);
        serviceActive = true;
      } catch {
        serviceActive = false;
      }
    }
    if (serviceActive && await confirm("检测到 kulo-host.service 正在运行，是否立即重启服务？", yes)) {
      await execFileAsync("systemctl", ["--user", "restart", "kulo-host.service"]);
      console.log("已重启 kulo-host.service。");
    } else if (serviceActive) {
      console.log("请运行 `systemctl --user restart kulo-host.service` 使新版本生效。");
    }
    return 0;
  }

  const dataDir = flags.str("data-dir") ?? (await import("@kulo/env")).resolveDefaultHostDataDir();
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (!await confirm(`已下载并校验 v${prepared.version}，是否立即替换并重启 Kulo？`, yes)) {
    console.log("已取消应用更新。");
    return 0;
  }
  await spawnDetachedDesktopUpdater({
    installKind: prepared.installKind,
    version: prepared.version,
    archivePath: prepared.archivePath,
    archiveSha256: prepared.archiveSha256,
    archiveSize: prepared.archiveSize,
    extractedAppPath: prepared.extractedAppPath,
    targetPath: mode.bundlePath,
    dataDir,
    nodePath: process.execPath,
    parentPid: process.pid,
    expectedTeamId: trust.macTeamId,
    macReplacementPin: prepared.macReplacementPin,
    runnerRoot: path.join(dataDir, "updates", "runner"),
  });
  console.log(`已启动更新器，正在升级至 v${prepared.version}…`);
  return 0;
}
