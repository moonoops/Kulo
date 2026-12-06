import fs from "node:fs";
import path from "node:path";
import { createPublicKey } from "node:crypto";
import { RecoveryManager, readReleaseManifest, type RecoveryReleaseManifest } from "@kulo/recovery";
import { compact, isRecord } from "./core/validation.js";
import { isErrCode, parseUrlNoAuth, sha256 } from "./capability-helpers.js";
import type { KuloHubConfig } from "./config.js";
import { KuloCustomizationService } from "./customization.js";
import { createLocalCustomizationRunner, validateSourceArchiveMeta } from "./customization-source.js";
import { proxyFetch } from "./http-transport.js";

interface HostMetadata {
  source?: { repositoryUrl: string; commit: string; version: string };
  keys: Record<string, string>;
  feedUrl?: string;
}

function readHostFile(root: string, filename: string, manifest: RecoveryReleaseManifest): unknown | undefined {
  let fd: number;
  try { fd = fs.openSync(path.join(root, filename), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (e) { if (isErrCode(e, "ENOENT")) return undefined; throw e; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) throw new Error("受信桌面元信息不可用。");
    const bytes = fs.readFileSync(fd), exp = manifest.files.find((e) => e.path === filename && e.kind === "file");
    if (!exp || exp.sha256 !== sha256(bytes)) throw new Error("桌面元信息与已验证制品不匹配。");
    return JSON.parse(bytes.toString("utf8"));
  } finally { fs.closeSync(fd); }
}

function readHostMetadata(root: string, manifest: RecoveryReleaseManifest): HostMetadata {
  const input = readHostFile(root, "kulo-update-trust.json", manifest);
  if (input === undefined) return { keys: {} };
  if (!isRecord(input) || input.formatVersion !== 1) throw new Error("更新信任配置格式或版本无效。");
  const rawKeys = input.keys ?? {};
  if (!isRecord(rawKeys) || Object.keys(rawKeys).length > 16) throw new Error("更新信任公钥配置无效。");
  const keys: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [id, pem] of Object.entries(rawKeys)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) || typeof pem !== "string" || pem.length > 8192
      || createPublicKey(pem).asymmetricKeyType !== "ed25519") throw new Error("更新信任公钥无效。");
    keys[id] = pem;
  }
  let feedUrl: string | undefined, source: HostMetadata["source"];
  if (input.feedUrl !== undefined) {
    if (typeof input.feedUrl !== "string" || input.feedUrl.length > 2048) throw new Error("官方更新地址无效。");
    feedUrl = parseUrlNoAuth(
      input.feedUrl, () => { throw new Error("官方更新必须使用不含凭据的固定 HTTPS 地址。"); }, { httpsOnly: true },
    ).href;
  }
  if (input.source !== undefined) {
    if (!isRecord(input.source) || typeof input.source.repositoryUrl !== "string"
      || typeof input.source.commit !== "string" || !/^[a-f0-9]{40,64}$/.test(input.source.commit)
      || typeof input.source.version !== "string" || !input.source.version.trim()
      || input.source.version.length > 80) throw new Error("官方源码配置不完整。");
    const badRepo = (): never => { throw new Error("官方源码必须使用固定的公开 GitHub 仓库地址。"); };
    const url = parseUrlNoAuth(input.source.repositoryUrl, badRepo, { httpsOnly: true, allowPort: false });
    if (url.hostname !== "github.com" || !/^\/[\w.-]+\/[\w.-]+(?:\.git)?\/?$/.test(url.pathname)) badRepo();
    source = { repositoryUrl: url.href, commit: input.source.commit, version: input.source.version };
  }
  return compact({ keys, source, feedUrl });
}

/** Reads host-owned trust data only when a customization tool is actually used. */
export async function createDesktopCustomizationService(
  config: KuloHubConfig, redact: (text: string) => string,
): Promise<KuloCustomizationService> {
  const host = config.customization;
  if (!host) throw new Error("当前实例没有受管桌面运行环境。");
  const dirs = [host.dataDir, host.appRoot, host.nodePath, host.trustedRoot ?? host.appRoot, ...(host.sourceRoot ? [host.sourceRoot] : [])];
  for (const v of dirs) if (!path.isAbsolute(v) || path.parse(v).root === path.resolve(v)) throw new Error("桌面定制路径无效。");
  if (path.resolve(config.stateDir) !== path.join(path.resolve(host.dataDir), "hub")) {
    throw new Error("定制环境与当前数据目录不匹配。");
  }
  const trustedRoot = fs.realpathSync(host.trustedRoot ?? host.appRoot);
  const trustedManifest = await readReleaseManifest(trustedRoot), meta = readHostMetadata(trustedRoot, trustedManifest);
  const recovery = new RecoveryManager(host.dataDir, { shellVersion: host.shellVersion });
  const state = await recovery.inspect(), eff = state.pending ?? state.current;
  const basis = eff?.manifest.baseReleaseId ? state.releases.find((r) => r.id === eff.manifest.baseReleaseId) : eff;
  if (eff?.manifest.baseReleaseId && !basis) {
    throw new Error("此定制的源码基线缺失，已保留当前运行版本，请先检查恢复资料。");
  }
  const basisRoot = basis?.root ?? trustedRoot;
  const manifest = basisRoot === trustedRoot ? trustedManifest : await readReleaseManifest(basisRoot);
  const repo = meta.source?.repositoryUrl;
  const selected = host.sourceRoot
    ? compact({ directory: fs.realpathSync(host.sourceRoot), version: manifest.version, commit: manifest.sourceCommit, treeHash: manifest.sourceTreeHash, repositoryUrl: repo })
    : validateSourceArchiveMeta(readHostFile(basisRoot, "kulo-source.json", manifest), basisRoot, manifest, true)
      ?? (meta.source && (manifest.sourceCommit || meta.source.version === manifest.version)
        ? compact({ ...meta.source, version: manifest.version, commit: manifest.sourceCommit ?? meta.source.commit, treeHash: manifest.sourceTreeHash }) : undefined);
  return new KuloCustomizationService({
    dataDir: host.dataDir, stateDir: config.stateDir, recovery, shellVersion: host.shellVersion,
    source: selected && repo ? { ...selected, repositoryUrl: repo } : selected,
    runner: createLocalCustomizationRunner({ nodePath: host.nodePath, dataDir: host.dataDir, trustedRoot }),
    trustedUpdateKeys: meta.keys, updateFeedUrl: meta.feedUrl, fetch: proxyFetch,
    updateInboxRoot: path.join(host.dataDir, "updates", "inbox"), redact,
  });
}
