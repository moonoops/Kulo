import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const MH_MAGIC_64 = 0xfeedfacf, FAT_MAGIC = 0xcafebabe, FAT_MAGIC_64 = 0xcafebabf;
const LC_UUID = 0x1b, LC_UUID_SIZE = 24, HDR_SIZE = 32;

export function formatMachOUuid(bytes) {
  const h = Buffer.from(bytes).toString("hex").toUpperCase();
  if (h.length !== 32) throw new Error("Mach-O UUID 长度无效。");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function deriveDeterministicMachOUuid({ appId, role, cpuType, originalUuid }) {
  if (!appId || !role || !originalUuid) throw new Error("生成 Mach-O UUID 缺少必要标识。");
  const bytes = Buffer.from(createHash("sha256")
    .update(`kulo-macho-uuid-v1:${appId}:${role}:${cpuType}:${String(originalUuid).toUpperCase()}`)
    .digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes;
}

function listMachOSlices(buf) {
  if (buf.length < HDR_SIZE) throw new Error("Mach-O 文件头长度不足。");
  const le = buf.readUInt32LE(0);
  if (le === MH_MAGIC_64) return [{ offset: 0, size: buf.length }];
  const be = buf.readUInt32BE(0);
  if (be !== FAT_MAGIC && be !== FAT_MAGIC_64) throw new Error(`不支持的 Mach-O 文件格式（magic=0x${le.toString(16)}）。`);
  const fat64 = be === FAT_MAGIC_64, count = buf.readUInt32BE(4), entrySize = fat64 ? 32 : 20;
  if (count === 0 || count > 16 || 8 + count * entrySize > buf.length) throw new Error("Universal Mach-O 切片表无效。");
  const slices = [];
  for (let i = 0; i < count; i++) {
    const e = 8 + i * entrySize;
    const offset = fat64 ? Number(buf.readBigUInt64BE(e + 8)) : buf.readUInt32BE(e + 8);
    const size = fat64 ? Number(buf.readBigUInt64BE(e + 16)) : buf.readUInt32BE(e + 12);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || size < HDR_SIZE || offset + size > buf.length) {
      throw new Error("Universal Mach-O 切片偏移越界。");
    }
    slices.push({ offset, size });
  }
  return slices;
}

function locateUuid(buf, { offset, size }) {
  if (buf.readUInt32LE(offset) !== MH_MAGIC_64) throw new Error("仅支持 64-bit Little-Endian Mach-O 切片。");
  const cpuType = buf.readUInt32LE(offset + 4), ncmds = buf.readUInt32LE(offset + 16);
  const end = offset + HDR_SIZE + buf.readUInt32LE(offset + 20);
  if (end > offset + size) throw new Error("Mach-O load commands 越界。");
  let cur = offset + HDR_SIZE;
  for (let i = 0; i < ncmds; i++) {
    if (cur + 8 > end) throw new Error("Mach-O load command 截断。");
    const cmd = buf.readUInt32LE(cur), cmdsize = buf.readUInt32LE(cur + 4);
    if (cmdsize < 8 || cur + cmdsize > end) throw new Error("Mach-O load command 大小无效。");
    if (cmd === LC_UUID) {
      if (cmdsize !== LC_UUID_SIZE) throw new Error("Mach-O LC_UUID 大小异常。");
      return { cpuType, uuidOffset: cur + 8 };
    }
    cur += cmdsize;
  }
  throw new Error("Mach-O 切片缺少 LC_UUID 命令。");
}

export function readMachOUuidsFromBuffer(buf) {
  return listMachOSlices(buf).map((s) => {
    const { cpuType, uuidOffset } = locateUuid(buf, s);
    return { cpuType, uuid: formatMachOUuid(buf.subarray(uuidOffset, uuidOffset + 16)) };
  });
}

export function patchMachOUuidBuffer(buffer, { appId, role }) {
  const copy = Buffer.from(buffer);
  const slices = listMachOSlices(copy).map((s) => {
    const { cpuType, uuidOffset } = locateUuid(copy, s);
    const originalUuid = formatMachOUuid(copy.subarray(uuidOffset, uuidOffset + 16));
    const next = deriveDeterministicMachOUuid({ appId, role, cpuType, originalUuid });
    const patchedUuid = formatMachOUuid(next);
    if (patchedUuid === originalUuid) throw new Error("派生的 Mach-O UUID 与原值冲突。");
    next.copy(copy, uuidOffset);
    return { cpuType, originalUuid, patchedUuid };
  });
  return { buffer: copy, slices };
}

export async function patchMachOUuidFile(executablePath, { appId, role }) {
  const { buffer, slices } = patchMachOUuidBuffer(await fs.readFile(executablePath), { appId, role });
  await fs.writeFile(executablePath, buffer);
  return { role, executablePath, slices };
}

export async function patchMacAppBundleUuids(bundlePath, { appId, appName }) {
  const helper = (suf) =>
    path.join(bundlePath, "Contents/Frameworks", `${appName} Helper${suf}.app/Contents/MacOS`, `${appName} Helper${suf}`);
  const targets = [
    ["main", path.join(bundlePath, "Contents/MacOS", appName)],
    ...[["helper", ""], ["helper-gpu", " (GPU)"], ["helper-plugin", " (Plugin)"], ["helper-renderer", " (Renderer)"]]
      .map(([role, suf]) => [role, helper(suf)]),
  ];
  const results = [];
  for (const [role, executablePath] of targets) {
    let stat;
    try { stat = await fs.lstat(executablePath); }
    catch (error) { throw new Error(`打包产物缺少预期可执行文件：${executablePath}`, { cause: error }); }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`打包产物可执行文件类型无效：${executablePath}`);
    results.push(await patchMachOUuidFile(executablePath, { appId, role }));
  }
  return results;
}
