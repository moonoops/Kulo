import fs from "node:fs/promises";
import path from "node:path";
import { KULO_VERSION } from "@kulo/protocol";
import { installHeadlessRuntimeRelease, readHeadlessLaunch } from "./release-apply.js";
import {
  downloadAndVerifyReleaseArtifact, fetchVerifiedReleaseFeed, resolveHostUpdateTarget,
} from "./release-updater.js";

// A lexical constant in both shipped bundles. Neither the Hub nor the invocation
// can supply a new publisher key, artifact URL or executable path.
declare const KULO_STANDBY_TRUST: { keys: Record<string, string>; feedUrls: string[] } | null;

export async function installStandbyRuntime(opts: {
  version: string; installRoot: string; signal: AbortSignal; expectedArchiveSha256: string;
  onPhase: (phase: "downloading" | "verifying") => void;
}): Promise<{ artifactSha256: string; executable: string }> {
  const { signal, version, installRoot } = opts;
  signal.throwIfAborted();
  const { target } = resolveHostUpdateTarget({ mode: "headless-runtime" });
  if (!target) throw new Error("备用主机升级仅支持 Linux x64 或 arm64。");
  if (version !== KULO_VERSION) throw new Error("升级程序与主机版本不一致，请重新发起升级。");
  const trust = typeof KULO_STANDBY_TRUST === "undefined" ? null : KULO_STANDBY_TRUST;
  if (!trust?.feedUrls.length || !Object.keys(trust.keys).length) {
    throw new Error("当前主机未配置可信发布源，请使用正式签名版本后重试。");
  }

  if (!path.isAbsolute(installRoot) || path.resolve(installRoot) !== installRoot) throw new Error("备用主机安装路径无效。");
  const current = await fs.lstat(installRoot).catch((err) => { if (err.code !== "ENOENT") throw err; });
  if (current && (!current.isDirectory() || current.uid !== process.getuid?.() || (current.mode & 0o077) ||
      (await fs.readdir(installRoot)).length)) throw new Error("备用主机安装目录已被占用，已保留原有配置。");

  opts.onPhase("downloading");
  const { feed, feedUrl } = await fetchVerifiedReleaseFeed({
    feedUrls: trust.feedUrls, trustedKeys: trust.keys, requireStable: true, signal,
  });
  if (feed.version !== version) throw new Error("暂未找到与主机版本一致的正式运行包，请先检查主机更新。");
  const artifact = feed.artifacts.find((item) => item.target === target);
  if (!artifact || artifact.kind !== "headless-runtime" || artifact.platform !== "linux" ||
      artifact.arch !== process.arch || artifact.name !== `Kulo-Runtime-${version}-linux-${process.arch}.tar.gz`) {
    throw new Error("正式发布源未提供与此设备匹配的备用主机运行包。");
  }
  if (artifact.sha256 !== opts.expectedArchiveSha256) throw new Error("主机选择的运行包与正式发布源不一致，请重新发起升级。");
  signal.throwIfAborted();
  const parent = path.dirname(installRoot);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const work = await fs.mkdtemp(path.join(parent, ".standby-install-"));
  try {
    const { archivePath } = await downloadAndVerifyReleaseArtifact({
      feedUrl, version, tag: feed.tag, artifact, stagingRoot: work, signal,
    });
    signal.throwIfAborted();
    opts.onPhase("verifying");
    // Keep the old peer and all existing desktop installs outside the staging tree.
    // Publish a complete install atomically, including the relative current link.
    const candidate = path.join(work, "host");
    await fs.mkdir(candidate, { mode: 0o700 });
    await installHeadlessRuntimeRelease({
      archivePath, expectedArchive: artifact, version, installRoot: candidate, signal,
    }, async (selected) => {
      signal.throwIfAborted();
      await readHeadlessLaunch(candidate, selected);
      const meta = JSON.parse(await fs.readFile(path.join(selected.versionDir, "runtime/bundle.json"), "utf8"));
      if (meta.kind !== "headless-runtime" || meta.platform !== "linux" ||
          meta.arch !== process.arch || meta.appVersion !== version || meta.appId !== "io.kulo.desktop") {
        throw new Error("备用主机运行包标识与发布信息不一致。");
      }
    });
    signal.throwIfAborted();
    await fs.rename(candidate, installRoot);
    return { artifactSha256: artifact.sha256, executable: path.join(installRoot, "current/bin/kulo-host") };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
