import fs from "node:fs";
import os from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DESKTOP_ICONS, WINDOWS_ICONS } from "./icon-assets.mjs";

// Native 16 and 32 px slots at 100, 125, 150, 175 and 200%, plus Explorer sizes.
const ICO_SIZES = [16, 20, 24, 28, 32, 40, 48, 56, 64, 128, 256];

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

export function generateCrossPlatformIcons() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "kulo-ico-"));
  try {
    execFileSync("swift", [join(root, "scripts/generate-icons.swift"), tmp, ...ICO_SIZES.map(String)], { stdio: "inherit" });
    for (const file of WINDOWS_ICONS) {
      const base = basename(file, ".ico");
      const frames = ICO_SIZES.map(size => ({ size, png: fs.readFileSync(join(tmp, `${base}-${size}.png`)) }));
      fs.writeFileSync(join(root, file), encodeIcoFromPngFrames(frames));
    }
    for (const file of DESKTOP_ICONS) {
      if (!fs.existsSync(join(root, file))) throw new Error(`Missing desktop icon: ${file}`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  generateCrossPlatformIcons();
  console.log(`Generated ${WINDOWS_ICONS.length} Windows icons with ${ICO_SIZES.length} sizes each.`);
}
