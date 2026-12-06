import fs from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const TRAY_ICONS = ["light", "dark"].flatMap((t) => ["", "@2x"].map((s) => `kulo-tray-${t}${s}.png`));

export function encodeIcoFromPngFrames(frames) {
  const hdr = Buffer.alloc(6), dir = Buffer.alloc(frames.length * 16);
  hdr.writeUInt16LE(1, 2); hdr.writeUInt16LE(frames.length, 4);
  for (let i = 0, off = 6 + dir.length; i < frames.length; i++) {
    const { size, png } = frames[i], b = i * 16;
    dir[b] = dir[b + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, b + 4); dir.writeUInt16LE(32, b + 6);
    dir.writeUInt32LE(png.length, b + 8); dir.writeUInt32LE(off, b + 12);
    off += png.length;
  }
  return Buffer.concat([hdr, dir, ...frames.map((f) => f.png)]);
}
function resizeWithSips(src, sizes) {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sips")) throw new Error("Generating kulo.ico requires macOS /usr/bin/sips.");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "kulo-ico-"));
  try {
    return sizes.map((size) => {
      const out = join(tmp, `icon-${size}.png`), s = String(size);
      execFileSync("/usr/bin/sips", ["-z", s, s, src, "--out", out], { stdio: "ignore" });
      return { size, png: fs.readFileSync(out) };
    });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
export function generateCrossPlatformIcons(assetsDir) {
  const icoPath = join(assetsDir, "kulo.ico");
  fs.writeFileSync(icoPath, encodeIcoFromPngFrames(resizeWithSips(join(assetsDir, "kulo-icon.png"), ICO_SIZES)));
  const trayIcons = TRAY_ICONS.map((n) => join(assetsDir, n));
  for (const f of trayIcons) if (!fs.existsSync(f)) throw new Error(`Missing tray icon asset: ${f}`);
  return { icoPath, trayIcons };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const r = generateCrossPlatformIcons(fileURLToPath(new URL("../assets", import.meta.url)));
  console.log(`Generated ${r.icoPath} and verified ${r.trayIcons.length} cross-platform tray icons.`);
}
