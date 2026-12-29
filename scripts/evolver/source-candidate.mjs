import { createHash } from "node:crypto";

const SHA256_RE = /^[0-9a-f]{64}$/;
const BAD_PATH_CHAR_RE = /[\\:\u0000-\u001f\u007f-\u009f]/;
const MAX_CHANGE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPath(value) {
  if (typeof value !== "string" || value.length === 0 || !value.isWellFormed() || value.normalize("NFC") !== value || BAD_PATH_CHAR_RE.test(value)) {
    throw new Error("文件路径不合法。");
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") throw new Error("文件路径不合法。");
  }
}

const bindSnapshot = (allowed, snapshotHash) => digest(JSON.stringify({ allowed, inventory: snapshotHash }));

export function digest(value) {
  if (typeof value !== "string" && !Buffer.isBuffer(value)) throw new Error("摘要输入必须是字符串或字节缓冲区。");
  return createHash("sha256").update(value).digest("hex");
}

export function inventory(files) {
  if (!files || typeof files === "string" || typeof files[Symbol.iterator] !== "function") throw new Error("文件清单必须是可迭代对象。");
  const rows = [];
  for (const entry of files) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !Buffer.isBuffer(entry[1])) {
      throw new Error("文件清单项必须为路径和字节缓冲区。");
    }
    rows.push([entry[0], digest(entry[1])]);
  }
  return digest(JSON.stringify(rows.sort()));
}

export function planSourceCandidate(input) {
  if (!isPlainObject(input) || Reflect.ownKeys(input).some(k => !["files", "allowed", "changes"].includes(k))) {
    throw new Error("候选计划仅接受基准文件、允许路径和变更列表。");
  }
  const { files, allowed, changes } = input;
  if (!(files instanceof Map) || files.size === 0) throw new Error("基准文件集合必须是非空映射。");

  const original = new Map();
  const candidate = new Map();
  const seenCase = new Set();
  for (const [path, bytes] of files) {
    assertPath(path);
    if (!Buffer.isBuffer(bytes)) throw new Error("基准文件内容必须是字节缓冲区。");
    const folded = path.toLowerCase();
    if (seenCase.has(folded)) throw new Error("基准文件存在大小写冲突路径。");
    seenCase.add(folded);
    original.set(path, Buffer.from(bytes));
    candidate.set(path, Buffer.from(bytes));
  }

  if (!Array.isArray(allowed) || allowed.length === 0) throw new Error("允许路径列表必须是非空数组。");
  const allowedSet = new Set();
  for (const path of allowed) {
    assertPath(path);
    if (allowedSet.has(path)) throw new Error("允许路径列表包含重复路径。");
    if (!original.has(path)) throw new Error("允许路径不在基准文件集合中。");
    allowedSet.add(path);
  }

  if (!Array.isArray(changes) || changes.length === 0) throw new Error("变更列表必须是非空数组。");
  const seenChanges = new Set();
  const review = [];
  let totalBytes = 0;
  for (const item of changes) {
    if (!isPlainObject(item)) throw new Error("变更项必须是普通对象。");
    const keys = Reflect.ownKeys(item);
    if (keys.length !== 3 || !Object.hasOwn(item, "path") || !Object.hasOwn(item, "before") || !Object.hasOwn(item, "text")) {
      throw new Error("变更项仅允许包含规定字段。");
    }
    const { path, before, text } = item;
    assertPath(path);
    if (seenChanges.has(path)) throw new Error("变更列表包含重复路径。");
    if (!allowedSet.has(path)) throw new Error("变更路径不在允许修改范围内。");
    if (typeof before !== "string" || !SHA256_RE.test(before)) throw new Error("变更前摘要格式不合法。");
    if (typeof text !== "string" || text.includes("\0") || !text.isWellFormed()) throw new Error("变更内容不合法。");
    const byteLength = Buffer.byteLength(text, "utf8");
    totalBytes += byteLength;
    if (byteLength > MAX_CHANGE_BYTES || totalBytes > MAX_TOTAL_BYTES) throw new Error("变更内容超出大小限制。");
    const nextBytes = Buffer.from(text, "utf8");
    const originalBytes = original.get(path);
    const actualBefore = digest(originalBytes);
    if (before !== actualBefore) throw new Error("变更前摘要与基准文件不匹配。");
    const after = digest(nextBytes);
    if (after === actualBefore) throw new Error("变更内容与基准文件未发生变化。");
    seenChanges.add(path);
    candidate.set(path, nextBytes);
    review.push(Object.freeze({ path, before: actualBefore, after }));
  }

  const sortedAllowed = [...allowedSet].sort();
  const sourceHash = inventory(original);
  const bindings = Object.freeze({
    sourceHash,
    parentHash: bindSnapshot(sortedAllowed, sourceHash),
    candidateHash: bindSnapshot(sortedAllowed, inventory(candidate)),
  });
  review.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { original, candidate, bindings, review: Object.freeze(review) };
}
