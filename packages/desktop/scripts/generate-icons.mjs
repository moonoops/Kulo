import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const TRAY_ICONS = ["kulo-tray-light.png", "kulo-tray-light@2x.png", "kulo-tray-dark.png", "kulo-tray-dark@2x.png"];

export function encodeIcoFromPngFrames(frames) {
  const header = Buffer.alloc(6), dir = Buffer.alloc(frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = 6 + dir.length;
  for (let i = 0; i < frames.length; i++) {
    const { size, png } = frames[i], base = i * 16;
    dir[base] = dir[base + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, dir, ...frames.map((f) => f.png)]);
}

function resizeWithSips(sourcePngPath, sizes) {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sips")) {
    throw new Error("Generating kulo.ico requires macOS /usr/bin/sips.");
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-ico-"));
  try {
    return sizes.map((size) => {
      const out = path.join(tmp, `icon-${size}.png`);
      execFileSync("/usr/bin/sips", ["-z", String(size), String(size), sourcePngPath, "--out", out], { stdio: "ignore" });
      return { size, png: fs.readFileSync(out) };
    });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function generateCrossPlatformIcons(assetsDir) {
  const icoPath = path.join(assetsDir, "kulo.ico");
  fs.writeFileSync(icoPath, encodeIcoFromPngFrames(resizeWithSips(path.join(assetsDir, "kulo-icon.png"), ICO_SIZES)));
  const trayIcons = TRAY_ICONS.map((name) => path.join(assetsDir, name));
  for (const f of trayIcons) if (!fs.existsSync(f)) throw new Error(`Missing tray icon asset: ${f}`);
  return { icoPath, trayIcons };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = generateCrossPlatformIcons(fileURLToPath(new URL("../assets", import.meta.url)));
  console.log(`Generated ${result.icoPath} and verified ${result.trayIcons.length} cross-platform tray icons.`);
}
