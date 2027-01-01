import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DESKTOP_ICONS, LINUX_TRAY_ICONS, MAC_TRAY_ICONS, WINDOWS_ICONS } from "../packages/desktop/scripts/icon-assets.mjs";
import { resolveDesktopTrayIconChoice } from "../packages/desktop/src/desktop-config.js";

const root = resolve(import.meta.dirname, "../packages/desktop");
const assets = join(root, "assets");
const shipped: string[] = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).files;
const pixels = [16, 20, 24, 28, 32, 40, 48, 56, 64, 128, 256];

function checkPng(data: Buffer, size: number) {
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect([data.readUInt32BE(16), data.readUInt32BE(20)]).toEqual([size, size]);
}

function readIco(name: string) {
  const ico = readFileSync(join(assets, name));
  expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, pixels.length]);
  let offset = 6 + pixels.length * 16;
  const frames = pixels.map((size, i) => {
    const pos = 6 + i * 16;
    expect([ico[pos] || 256, ico[pos + 1] || 256, ico.readUInt16LE(pos + 6)]).toEqual([size, size, 32]);
    expect(ico.readUInt32LE(pos + 12)).toBe(offset);
    const length = ico.readUInt32LE(pos + 8);
    const png = ico.subarray(offset, offset + length);
    offset += length;
    checkPng(png, size);
    return png;
  });
  expect(offset).toBe(ico.length);
  return frames;
}

// Only the square, non-interlaced RGBA8 frames emitted by the desktop renderer.
function rgba(png: Buffer) {
  const size = png.readUInt32BE(16), stride = 4 * size;
  expect([...png.subarray(24, 29)]).toEqual([8, 6, 0, 0, 0]);
  const chunks: Buffer[] = [];
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") chunks.push(png.subarray(i + 8, end));
    i = end + 4;
  }
  const rows = inflateSync(Buffer.concat(chunks), { maxOutputLength: (stride + 1) * size });
  const data = Buffer.alloc(size * stride);
  for (let i = 0; i < data.length; i++) {
    const row = Math.floor(i / stride), filter = rows[row * (stride + 1)]!;
    const a = i % stride >= 4 ? data[i - 4]! : 0, b = data[i - stride] ?? 0;
    const c = i % stride >= 4 ? data[i - stride - 4] ?? 0 : 0;
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    data[i] = rows[i + row + 1]! + [0, a, b, (a + b) >> 1, paeth][filter]!;
  }
  return (x: number, y: number) => {
    const i = (Math.floor(y * size) * size + Math.floor(x * size)) * 4;
    return [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!] as const;
  };
}

function checkMark(png: Buffer, ink: "black" | "white" | "amber", unread: boolean) {
  const at = rgba(png);
  // Open forehead and chest, filled lens, and a separate red dot above the right ear.
  expect([at(0.5, 0.34)[3], at(0.47, 0.83)[3]]).toEqual([0, 0]);
  const [r, g, b, a] = at(0.25, 0.51);
  expect(a).toBeGreaterThan(225);
  if (ink === "amber") {
    expect(r).toBeGreaterThan(220);
    expect(g).toBeGreaterThan(b + 45);
  } else expect([r, g, b]).toEqual(Array(3).fill(ink === "black" ? 0 : 255));
  const [red, green, blue, alpha] = at(0.86, 0.145);
  expect(alpha > 225 && red > 224 && green < 100 && blue < 100).toBe(unread);
}

describe("Kulo desktop icon family", () => {
  it("ships every runtime asset required by the packagers", () => {
    expect(shipped.filter(name => name.startsWith("assets/kulo")).sort()).toEqual([...DESKTOP_ICONS].sort());
    expect(WINDOWS_ICONS).toContain("assets/kulo.ico");
  });

  it("retains the complete app in the Dock, Linux launchers and Windows DPI frames", () => {
    checkPng(readFileSync(join(assets, "kulo-icon.png")), 1024);
    checkPng(readFileSync(join(assets, "kulo-icon-512.png")), 512);
    const icns = readFileSync(join(assets, "kulo.icns"));
    expect(icns.toString("ascii", 0, 4)).toBe("icns");
    expect(icns.readUInt32BE(4)).toBe(icns.length);
    for (const frame of readIco("kulo.ico")) {
      const at = rgba(frame);
      expect(at(0, 0)[3]).toBe(0);
      expect(at(0.5, 0.4)[3]).toBe(255);
    }
  });

  for (const [platform, files] of [["darwin", MAC_TRAY_ICONS], ["linux", LINUX_TRAY_ICONS], ["win32", WINDOWS_ICONS]] as const) {
    it("ships the expected shape, ink and badge at every scale on " + platform, () => {
      for (const dark of [false, true]) for (const badge of [false, true]) {
        const { iconPath, template } = resolveDesktopTrayIconChoice(assets, platform, badge, dark);
        const name = basename(iconPath), mac = platform === "darwin";
        expect(template).toBe(mac && !badge);
        if (template) expect(name).toBe("kulo-trayTemplate.png");
        const ink = template ? "black" : dark ? "white" : mac ? "black" : "amber";
        if (platform === "win32") {
          expect(name).toMatch(/\.ico$/);
          expect(files).toContain("assets/" + name);
          for (const frame of readIco(name)) checkMark(frame, ink, badge);
        } else {
          for (const scale of [1, 2]) {
            const file = scale === 1 ? name : name.replace(/\.png$/, "@2x.png");
            expect(files).toContain("assets/" + file);
            const png = readFileSync(join(assets, file));
            checkPng(png, scale * 22);
            if (scale === 2) {
              const density = png.indexOf("pHYs");
              expect(density).toBeGreaterThan(0);
              expect(Math.round(png.readUInt32BE(density + 4) * 0.0254)).toBe(144);
            }
            checkMark(png, ink, badge);
          }
        }
      }
    });
  }
});
