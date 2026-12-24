import fs, { constants as flags } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { aesGcmOpen, aesGcmSeal, isVaultRecord, sha256Hex } from "./connection-vault-errors.js";
import { backupDatabase, verifyDatabase, HUB_DATABASES } from "./core/protected-sqlite.js";
import { KuloHttpError } from "./core/errors.js";
import { type OpenKeys, parseDataKey, KEY_SIZE } from "./data-key.js";

export const DBS = HUB_DATABASES;
export const TREES = ["identity", "uploads", "avatars", "skills"];
const MAGIC = Buffer.from("KULO-ARCHIVE-1\n");
const CHUNK = 1024 * 1024, MAX_FILES = 200_000;
export const ARCHIVE_LIMIT = 64 * 1024 ** 3;
const invalid = () => new KuloHttpError(400, "invalid_backup", "备份文件不完整或无法验证，请重新选择。");
const mismatch = () => new KuloHttpError(400, "key_mismatch", "备份和密钥不匹配，请重新选择。");
const limit = () => new KuloHttpError(413, "backup_too_large", "备份超出可处理的大小。");
const id = (key: Buffer) => Buffer.from(sha256Hex(key), "hex");
const assertPath = (name: string) => {
  const parts = name.split("/");
  if (name.length > 1024 || !(DBS.includes(name) || parts.length > 1 && TREES.includes(parts[0]!)) ||
    parts.length > 32 || parts.some(part => !part || /[\\:\x00-\x1f]/.test(part) ||
      part === "." || part === ".." || /[. ]$/.test(part))) throw invalid();
};

// Authenticate the archive id and frame position, including the final record. No
// decoded file is published until every frame, path and database has been checked.
function header(key: Buffer) { return Buffer.concat([MAGIC, id(key), randomBytes(24)]); }
const aad = (prefix: Buffer, index: number) => Buffer.concat([prefix, Buffer.from(String(index))]);
type FileRef = { file: string; name: string };
function* walk(src: string, name: string): Generator<FileRef> {
  const stat = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) {
    assertPath(name);
    yield { file: src, name };
  } else if (stat.isDirectory()) {
    if (name.split("/").length > 32) throw limit();
    for (const item of fs.readdirSync(src)) {
      if (item.endsWith(".tmp") || item === ".DS_Store") continue;
      yield* walk(path.join(src, item), name + "/" + item);
    }
  } else throw new KuloHttpError(409, "unsafe_backup_entry", "备份中包含无法读取的链接或特殊文件。");
}
export async function createArchive(dir: string, stage: string, keys: OpenKeys, signal: AbortSignal) {
  const files: FileRef[] = [];
  for (const name of DBS) {
    signal.throwIfAborted();
    const source = path.join(dir, name);
    const st = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!st && name !== "kulo.sqlite") continue;
    if (!st?.isFile()) throw invalid();
    const file = path.join(stage, name);
    await backupDatabase(source, file);
    files.push({ file, name });
  }
  for (const tree of TREES) {
    for (const entry of walk(path.join(dir, tree), tree)) {
      files.push(entry);
      if (files.length > MAX_FILES) throw limit();
    }
  }
  const filename = path.join(stage, "snapshot.kulobackup");
  const dest = await fs.promises.open(filename, "wx", 0o600);
  const prefix = header(keys.recovery);
  let offset = 0, index = 0;
  async function write(block: Buffer) {
    if ((offset += block.length) > ARCHIVE_LIMIT) throw limit();
    await dest.writeFile(block);
  }
  async function frame(input: Buffer) {
    signal.throwIfAborted();
    const { iv, tag, data } = aesGcmSeal(keys.recovery, aad(prefix, index++), input);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    await write(Buffer.concat([size, iv, tag, data]));
  }
  const buf = Buffer.alloc(CHUNK);
  try {
    await write(prefix);
    await frame(keys.data);
    for (const { file, name } of files) {
      const src = await fs.promises.open(file, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0));
      try {
        const st = await src.stat();
        if (!st.isFile() || !Number.isSafeInteger(st.size)) throw invalid();
        await frame(Buffer.from(JSON.stringify({ name, size: st.size })));
        for (let left = st.size; left > 0;) {
          const size = Math.min(CHUNK, left);
          const { bytesRead } = await src.read(buf, 0, size, null);
          if (bytesRead !== size) throw invalid();
          await frame(buf.subarray(0, size));
          left -= size;
        }
        const end = await src.stat();
        if (st.size !== end.size || st.mtimeMs !== end.mtimeMs) throw invalid();
      } finally { await src.close(); }
    }
    await frame(Buffer.from("END"));
    await dest.sync();
    return filename;
  } finally { buf.fill(0); await dest.close(); }
}

export async function unpackArchive(filename: string, root: string, fileKey: Buffer): Promise<OpenKeys> {
  if (fileKey.length !== KEY_SIZE) throw mismatch();
  const recovery = parseDataKey(fileKey);
  const src = await fs.promises.open(filename, "r");
  let offset = 0, index = 0, data: Buffer | undefined;
  const seen = new Set<string>();
  async function read(n: number) {
    const buf = Buffer.alloc(n);
    if ((await src.read(buf, 0, n, offset)).bytesRead !== n) throw invalid();
    offset += n;
    return buf;
  }
  try {
    const total = (await src.stat()).size;
    if (total > ARCHIVE_LIMIT) throw limit();
    const prefix = await read(MAGIC.length + 32 + 24);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) throw invalid();
    if (!prefix.subarray(MAGIC.length, MAGIC.length + 32).equals(id(recovery))) throw mismatch();
    async function frame(max: number) {
      const size = (await read(4)).readUInt32BE();
      if (size < 1 || size > max) throw invalid();
      const cipher = await read(size + 28);
      return aesGcmOpen(recovery, aad(prefix, index++), cipher.subarray(0, 12), cipher.subarray(12, 28), cipher.subarray(28));
    }
    data = await frame(32);
    if (data.length !== 32) throw invalid();
    for (;;) {
      const meta = (await frame(8192)).toString("utf8");
      if (meta === "END") break;
      const entry: unknown = JSON.parse(meta);
      if (!isVaultRecord(entry) || typeof entry.name !== "string" || typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > total - offset ||
        seen.has(entry.name) || seen.size >= MAX_FILES) throw invalid();
      const { name, size } = entry;
      assertPath(name);
      seen.add(name);
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const dst = await fs.promises.open(file, "wx", 0o600);
      try {
        for (let left = size; left > 0;) {
          const n = Math.min(CHUNK, left), block = await frame(n);
          try {
            if (block.length !== n) throw invalid();
            await dst.writeFile(block);
          } finally { block.fill(0); }
          left -= n;
        }
        await dst.sync();
      } finally { await dst.close(); }
    }
    if (!seen.has("kulo.sqlite") || offset !== total) throw invalid();
    for (const name of DBS) if (seen.has(name)) verifyDatabase(path.join(root, name), data);
    return { data, recovery, saved: true };
  } catch (e) {
    data?.fill(0); recovery.fill(0);
    throw e instanceof KuloHttpError ? e : invalid();
  } finally { await src.close(); }
}
