import { renderToStaticMarkup as ssr } from "react-dom/server";
import { Dropdown } from "@heroui/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EnvNodeDescriptor } from "@kulo/protocol";
import {
  ChatTargetDeviceMenu, normalizeTargetDeviceId as norm,
  resolveTargetDeviceFallbackName as fbName, sortTargetDevices as sortDev,
} from "./target-device-menu";

afterEach(() => vi.restoreAllMocks());
const [ON, OFF] = ['data-online="true"', 'data-online="false"'];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const env = (over: Partial<EnvNodeDescriptor> & { id: string; name: string }): EnvNodeDescriptor => ({
  kind: "reverse-ws", online: true, platform: "darwin", arch: "arm64", rootDir: "/w",
  capabilities: ["fs", "bash", "worker-isolation"], connectedAt: 1, lastSeenAt: 1, ...over,
});
const menu = (envs: EnvNodeDescriptor[], selectedDeviceId = "", currentDeviceId?: string) =>
  ssr(<ChatTargetDeviceMenu envs={envs} selectedDeviceId={selectedDeviceId} currentDeviceId={currentDeviceId} onSelect={vi.fn()} />);
const btn0 = (h: string) => (h.match(/<button\b[^>]*>/g) ?? [])[0] ?? "";
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
const ord = (s: string, a: string, b: string) => expect(s.indexOf(a)).toBeLessThan(s.indexOf(b));
const pop = () => vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
const [local, off, studio] = [
  env({ id: "local", name: "Macmini.local", kind: "local" }),
  env({ id: "dev-mb", name: "Laptop.local", online: false }),
  env({ id: "dev-st", name: "Alpha Studio" }),
];

it("sorts, renders Auto/badges/dots/local-tag/compaction, and marks controls", () => {
  expect(menu([local])).toBe("");
  eq(sortDev([off, studio, local]).map((d) => d.id), ["local", "dev-st", "dev-mb"]);
  eq(sortDev([off, studio, local], "dev-st").map((d) => d.id), ["dev-st", "local", "dev-mb"]);
  has(menu([local, off]), ["自动", 'aria-label="执行设备"'], ["kulo-device-presence-dot"]);
  has(menu([local, off], "local"), [local.name, ON], ["离线"]);
  has(menu([local, off], "dev-mb"), [off.name, OFF, "离线"]);
  for (const [b, v] of [[btn0(menu([local, studio])), "ghost"], [btn0(menu([local, studio], "dev-st", "dev-st")), "secondary"]]) {
    has(b, ["kulo-window-control", `button--${v}`]);
  }
  pop();
  const html = menu([local, off, studio], "dev-st", "dev-st");
  const tag = '<span class="kulo-device-local-tag">本机</span>';
  const title = `title="本机 · ${studio.name} · 在线"`;
  has(html, [title, tag, ON, OFF, "kulo-target-device-trigger",
    `<span class="flex min-w-0 items-center gap-1.5" ${title}>`,
    'class="hidden min-w-0 items-center sm:flex"', 'class="mc-icon hidden shrink-0 text-muted sm:inline"']);
  ord(html, tag, `>${studio.name}</span>`);
  const m = html.slice(html.indexOf('role="menu"'));
  ord(m, studio.name, local.name);
  ord(m, local.name, off.name);
  ord(m, tag, `>${studio.name}</span>`);
});

it("normalizes legacy auto, resolves fallbacks, and filters iOS/Watch", () => {
  pop();
  eq([norm("auto"), norm("dev-mb"), menu([local], "auto")], ["", "dev-mb", ""]);
  has(menu([local, studio], "auto"), ["自动"], [OFF]);
  const known = new Map([["missing", "MacBook Pro"]]);
  eq([fbName("missing", known), fbName("unk", known)], ["MacBook Pro", "unk"]);
  const ios = env({ id: "ios", name: "iPhone 16", platform: "ios", executionKind: "native-device", capabilities: [] });
  const droid = env({ id: "and", name: "Pixel 9", platform: "android", executionKind: "native-device", capabilities: ["android-device"] });
  expect(menu([local, ios])).toBe("");
  has(menu([local, droid, ios]), [local.name, droid.name], [ios.name]);
  const watch = env({ id: "watch", name: "QA Watch", platform: "watchos" });
  expect(menu([local, watch])).toBe("");
  has(menu([local, watch], watch.id), ["请重新选择设备", local.name], [watch.name, "device:watch"]);
});
