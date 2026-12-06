import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { validateReleaseManifest, verifyRelease, type RecoveryReleaseManifest } from "@kulo/recovery";
import { isKuloHttpError } from "./core/errors.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { isRecord } from "./core/validation.js";
import {
  assertRegularDir, canonicalJson, isErrCode, isOwnedByCurrentUser, isPidAlive,
  isRegularFile, mkdirPrivate, own, parseUrlNoAuth, rmSafe, safeInt, writePrivateFile,
} from "./capability-helpers.js";
import {
  CustomizationError, customizationCommand, customizationIdentifier,
  customizationSourceFile, type CustomizationFileChange,
} from "./customization-source.js";

export interface SignedCustomizationUpdate { formatVersion: 1; keyId: string; manifest: RecoveryReleaseManifest; signature: string }
const MAX_DESC = 32 * 1024 * 1024;
type WebStream = import("node:stream/web").ReadableStream<Uint8Array>;
function err(code: string, msg: string, status = 409): never { throw new CustomizationError(code, msg, status); }
const regDir = (dir: string, code: string, msg: string) => assertRegularDir(dir, () => err(code, msg));
export const customizationSignatureData = (value: unknown): Buffer => Buffer.from(canonicalJson(value, false));

function signedEnvelope(raw: unknown, trustedKeys: Readonly<Record<string, string>>): SignedCustomizationUpdate {
  if (!isRecord(raw)) err("update_package_invalid", "更新签名清单无效。");
  const env = raw as unknown as SignedCustomizationUpdate;
  if (env.formatVersion !== 1 || typeof env.keyId !== "string" || !own(trustedKeys, env.keyId)
    || typeof env.signature !== "string" || !/^[a-zA-Z0-9+/]{86}==$/.test(env.signature)
    || env.manifest?.kind !== "official") err("update_signature_invalid", "更新来源或签名无效。");
  let ok = false;
  try {
    const key = createPublicKey(trustedKeys[env.keyId]!);
    ok = key.asymmetricKeyType === "ed25519"
      && verify(null, customizationSignatureData(env.manifest), key, Buffer.from(env.signature, "base64"));
  } catch { err("update_signature_invalid", "官方更新验证密钥无效。"); }
  if (!ok) err("update_signature_invalid", "官方更新签名校验失败。");
  validateReleaseManifest(env.manifest);
  return env;
}

export async function readSignedCustomizationUpdate(opts: {
  inboxRoot: string; packageName: string; trustedKeys: Readonly<Record<string, string>>;
}): Promise<{ root: string; envelope: SignedCustomizationUpdate }> {
  customizationIdentifier(opts.packageName);
  if (!Object.keys(opts.trustedKeys).length) err("official_updates_unconfigured", "当前安装包尚未配置可信官方更新来源。");
  await regDir(opts.inboxRoot, "update_inbox_invalid", "更新目录不可用。");
  const dir = path.join(await fs.realpath(opts.inboxRoot), opts.packageName);
  await regDir(dir, "update_package_invalid", "更新包不是受管目录。");
  const desc = path.join(dir, "kulo-update.json"), st = await fs.lstat(desc);
  if (!isRegularFile(st)) err("update_package_invalid", "更新签名清单无效。");
  if (st.size > MAX_DESC) err("update_manifest_limit", "更新清单过大。");
  const envelope = signedEnvelope(JSON.parse(await fs.readFile(desc, "utf8")), opts.trustedKeys);
  const root = path.join(dir, "payload");
  await regDir(root, "update_package_invalid", "更新运行目录无效。");
  await verifyRelease(root, envelope.manifest, { full: true });
  return { root: await fs.realpath(root), envelope };
}

export async function fetchSignedCustomizationUpdate(opts: {
  feedUrl: string; inboxRoot: string; trustedKeys: Readonly<Record<string, string>>; fetch: typeof fetch;
  signal?: AbortSignal; allowLocalFeed?: boolean; maxBytes?: number; ownerId?: string;
}): Promise<string> {
  if (!Object.keys(opts.trustedKeys).length) err("official_updates_unconfigured", "当前安装包尚未配置可信官方更新来源。");
  const feed = parseUrlNoAuth(
    opts.feedUrl, () => err("update_feed_invalid", "官方更新地址无效。"),
    { httpsOnly: true, allowLocalHttp: opts.allowLocalFeed },
  );
  const dlCtrl = new AbortController();
  const signal = AbortSignal.any([dlCtrl.signal, AbortSignal.timeout(15 * 60_000), ...(opts.signal ? [opts.signal] : [])]);
  const request = async (url: URL) => {
    if (url.origin !== feed.origin) err("update_origin_changed", "更新资源与可信来源不一致。");
    const res = await opts.fetch(url, {
      method: "GET", redirect: "error", credentials: "omit", signal,
      headers: { Accept: "application/octet-stream, application/json" },
    });
    if (!res.ok || res.redirected || !res.body) { await res.body?.cancel(); err("update_download_failed", "官方更新下载未完成。", 502); }
    return res;
  };
  let descText: string;
  try { descText = await readBoundedResponseText(await request(feed), MAX_DESC); } catch (e) {
    if (isKuloHttpError(e) && e.code === "upstream_response_too_large") err("update_manifest_limit", "更新清单过大。");
    throw e;
  }
  const envelope = signedEnvelope(JSON.parse(descText), opts.trustedKeys);
  const totalBytes = envelope.manifest.files.reduce((s, f) => s + (f.kind === "file" ? f.size : 0), 0);
  if (totalBytes > (opts.maxBytes ?? 2 * 1024 ** 3)) err("update_download_limit", "更新包超过本机下载限制。");
  await mkdirPrivate(opts.inboxRoot);
  await regDir(opts.inboxRoot, "update_inbox_invalid", "更新目录不可用。");
  const pkgName = `update-${envelope.manifest.id}`, dest = path.join(opts.inboxRoot, pkgName);
  try { await fs.lstat(dest); await readSignedCustomizationUpdate({ inboxRoot: opts.inboxRoot, packageName: pkgName, trustedKeys: opts.trustedKeys }); return pkgName; }
  catch (e) { if (!isErrCode(e, "ENOENT")) throw e; }
  const tmp = path.join(opts.inboxRoot, `.download-${randomUUID()}`), payload = path.join(tmp, "payload");
  await fs.mkdir(tmp, { mode: 0o700 });
  try {
    await writePrivateFile(path.join(tmp, ".kulo-owned-download.json"), JSON.stringify({
      formatVersion: 1, ownerId: opts.ownerId ?? "standalone", ownerPid: process.pid, createdAt: Date.now(),
    }), true);
    await fs.mkdir(payload, { mode: 0o700 });
    const files = envelope.manifest.files.filter((f) => f.kind === "file");
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const file = files[next++]!, target = path.join(payload, file.path);
        await mkdirPrivate(path.dirname(target));
        const url = new URL(`payloads/${envelope.manifest.id}/${file.path.split("/").map(encodeURIComponent).join("/")}`, feed);
        const res = await request(url), hash = createHash("sha256");
        let written = 0;
        await pipeline(Readable.fromWeb(res.body as WebStream), new Transform({
          transform(chunk: Buffer, _enc, cb) {
            if ((written += chunk.length) > file.size) return cb(new CustomizationError("update_download_limit", "更新文件超过签名清单大小。"));
            hash.update(chunk); cb(null, chunk);
          },
        }), createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
        if (written !== file.size || hash.digest("hex") !== file.sha256) err("update_integrity_mismatch", "更新文件摘要校验失败。");
        await fs.chmod(target, file.executable ? 0o700 : 0o600);
      }
    };
    const failed = (await Promise.allSettled([worker, worker].map((fn) => fn().catch((e) => { dlCtrl.abort(); throw e; }))))
      .find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    for (const f of envelope.manifest.files.filter((e) => e.kind === "symlink")) {
      const target = path.join(payload, f.path);
      await mkdirPrivate(path.dirname(target));
      await fs.symlink(f.target!, target);
    }
    await verifyRelease(payload, envelope.manifest, { full: true });
    await writePrivateFile(path.join(tmp, "kulo-update.json"), JSON.stringify(envelope), true);
    await fs.rename(tmp, dest);
    return pkgName;
  } finally { await rmSafe(tmp); }
}

/** Called only while the customization operation lock is held and old sandboxes are stopped. */
export async function cleanupManagedCustomizationUpdates(
  opts: { inboxRoot: string; ownerId: string; packageName?: string },
): Promise<number> {
  let entries;
  try { await regDir(opts.inboxRoot, "update_inbox_invalid", "更新目录不可用。"); entries = await fs.readdir(opts.inboxRoot, { withFileTypes: true }); }
  catch (e) { if (isErrCode(e, "ENOENT")) return 0; throw e; }
  let removed = 0;
  for (const e of entries) {
    if ((opts.packageName && e.name !== opts.packageName) || !e.isDirectory() || e.isSymbolicLink()
      || !/^(?:\.download-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|update-release_[a-f0-9]{24})$/.test(e.name)) continue;
    const root = path.join(opts.inboxRoot, e.name);
    let fd: Awaited<ReturnType<typeof fs.open>> | undefined, raw: unknown;
    try {
      fd = await fs.open(path.join(root, ".kulo-owned-download.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = await fd.stat();
      if (!st.isFile() || st.size > 2000 || !isOwnedByCurrentUser(st)) continue;
      raw = JSON.parse(await fd.readFile("utf8"));
    } catch (e2) { if (isErrCode(e2, "ENOENT", "ELOOP") || e2 instanceof SyntaxError) continue; throw e2; }
    finally { await fd?.close(); }
    if (!isRecord(raw) || raw.formatVersion !== 1 || raw.ownerId !== opts.ownerId || !safeInt(raw.ownerPid, 1)) continue;
    if (raw.ownerPid !== process.pid && isPidAlive(raw.ownerPid)) continue;
    await fs.rm(root, { recursive: true }); removed++;
  }
  return removed;
}

/** The merge inputs are recorded source bytes, never instructions obtained from an update package. */
export async function mergeCustomizationChanges(opts: {
  sourceRoot: string; workRoot: string; changes: readonly CustomizationFileChange[]; signal?: AbortSignal;
}): Promise<{ conflicts: string[] }> {
  const conflicts: string[] = [];
  for (let i = 0; i < opts.changes.length; i++) {
    const ch = opts.changes[i]!;
    let target: string, upstream: string | null = null;
    try { target = await customizationSourceFile(opts.sourceRoot, ch.path); upstream = await fs.readFile(target, "utf8"); }
    catch (e) {
      if (!(e instanceof CustomizationError && e.code === "customization_file_missing")) throw e;
      target = await customizationSourceFile(opts.sourceRoot, ch.path, true);
    }
    if (upstream === ch.after || ch.before === ch.after) continue;
    if (upstream === ch.before) {
      if (ch.after === null) await fs.rm(target, { force: true }); else await writePrivateFile(target, ch.after);
      continue;
    }
    if (upstream === null || ch.before === null || ch.after === null) { conflicts.push(ch.path); continue; }
    const mDir = path.join(opts.workRoot, ".merge", String(i));
    await mkdirPrivate(mDir);
    const ours = path.join(mDir, "custom"), base = path.join(mDir, "base"), theirs = path.join(mDir, "official");
    await Promise.all([fs.writeFile(ours, ch.after), fs.writeFile(base, ch.before), fs.writeFile(theirs, upstream)]);
    const res = await customizationCommand("git", ["merge-file", "-p", "--", ours, base, theirs], {
      cwd: opts.workRoot, workRoot: opts.workRoot, signal: opts.signal, allowedExitCodes: [1],
      timeoutMs: 10_000, captureLimitBytes: 2 * 1024 * 1024, failOnOutputLimit: true,
    });
    if (res.code === 1) conflicts.push(ch.path); else await writePrivateFile(target, res.output);
  }
  return { conflicts };
}
