import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";

const MH64 = 0xfeedfacf, FAT = 0xcafebabe, FAT64 = 0xcafebabf, LC_UUID = 0x1b, HDR = 32;
const check = (ok, msg) => { if (!ok) throw new Error(msg); };
const le32 = (b, o) => b.readUInt32LE(o), be32 = (b, o) => b.readUInt32BE(o);

export function formatMachOUuid(bytes) {
  const h = Buffer.from(bytes).toString("hex").toUpperCase();
  check(h.length === 32, "Mach-O UUID 长度无效。");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export function deriveDeterministicMachOUuid({ appId, role, cpuType, originalUuid }) {
  check(appId && role && originalUuid, "生成 Mach-O UUID 缺少必要标识。");
  const digest = createHash("sha256").update(`kulo-macho-uuid-v1:${appId}:${role}:${cpuType}:${String(originalUuid).toUpperCase()}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes;
}
function listSlices(buf) {
  check(buf.length >= HDR, "Mach-O 文件头长度不足。");
  const le = le32(buf, 0);
  if (le === MH64) return [{ offset: 0, size: buf.length }];
  const be = be32(buf, 0);
  check(be === FAT || be === FAT64, `不支持的 Mach-O 文件格式（magic=0x${le.toString(16)}）。`);
  const fat64 = be === FAT64, count = be32(buf, 4), step = fat64 ? 32 : 20;
  check(count > 0 && count <= 16 && 8 + count * step <= buf.length, "Universal Mach-O 切片表无效。");
  return Array.from({ length: count }, (_, i) => {
    const e = 8 + i * step;
    const offset = fat64 ? Number(buf.readBigUInt64BE(e + 8)) : be32(buf, e + 8);
    const size = fat64 ? Number(buf.readBigUInt64BE(e + 16)) : be32(buf, e + 12);
    check(Number.isSafeInteger(offset) && Number.isSafeInteger(size) && size >= HDR && offset + size <= buf.length, "Universal Mach-O 切片偏移越界。");
    return { offset, size };
  });
}
function locateUuid(buf, { offset, size }) {
  check(le32(buf, offset) === MH64, "仅支持 64-bit Little-Endian Mach-O 切片。");
  const cpuType = le32(buf, offset + 4), ncmds = le32(buf, offset + 16), end = offset + HDR + le32(buf, offset + 20);
  check(end <= offset + size, "Mach-O load commands 越界。");
  for (let i = 0, cur = offset + HDR; i < ncmds; i++) {
    check(cur + 8 <= end, "Mach-O load command 截断。");
    const cmd = le32(buf, cur), cmdsize = le32(buf, cur + 4);
    check(cmdsize >= 8 && cur + cmdsize <= end, "Mach-O load command 大小无效。");
    if (cmd === LC_UUID) { check(cmdsize === 24, "Mach-O LC_UUID 大小异常。"); return { cpuType, uuidOffset: cur + 8 }; }
    cur += cmdsize;
  }
  throw new Error("Mach-O 切片缺少 LC_UUID 命令。");
}
const mapSlices = (buf, fn) => listSlices(buf).map((s) => {
  const { cpuType, uuidOffset } = locateUuid(buf, s);
  return fn(cpuType, uuidOffset, formatMachOUuid(buf.subarray(uuidOffset, uuidOffset + 16)));
});
export const readMachOUuidsFromBuffer = (buf) => mapSlices(buf, (cpuType, _o, uuid) => ({ cpuType, uuid }));
export function patchMachOUuidBuffer(buffer, { appId, role }) {
  const copy = Buffer.from(buffer);
  const slices = mapSlices(copy, (cpuType, uuidOffset, originalUuid) => {
    const next = deriveDeterministicMachOUuid({ appId, role, cpuType, originalUuid }), patchedUuid = formatMachOUuid(next);
    check(patchedUuid !== originalUuid, "派生的 Mach-O UUID 与原值冲突。");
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
  const helper = (s) => join(bundlePath, "Contents/Frameworks", `${appName} Helper${s}.app/Contents/MacOS`, `${appName} Helper${s}`);
  const targets = [
    ["main", join(bundlePath, "Contents/MacOS", appName)],
    ...[["helper", ""], ["helper-gpu", " (GPU)"], ["helper-plugin", " (Plugin)"], ["helper-renderer", " (Renderer)"]].map(([r, s]) => [r, helper(s)]),
  ];
  const results = [];
  for (const [role, executablePath] of targets) {
    let stat;
    try { stat = await fs.lstat(executablePath); } catch (e) { throw new Error(`打包产物缺少预期可执行文件：${executablePath}`, { cause: e }); }
    check(stat.isFile() && !stat.isSymbolicLink(), `打包产物可执行文件类型无效：${executablePath}`);
    results.push(await patchMachOUuidFile(executablePath, { appId, role }));
  }
  return results;
}
