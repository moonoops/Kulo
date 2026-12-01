import { renderToStaticMarkup } from "react-dom/server";
import { Dropdown } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvNodeDescriptor } from "@kulo/protocol";
import {
  ChatTargetDeviceMenu,
  normalizeTargetDeviceId,
  resolveTargetDeviceFallbackName,
  sortTargetDevices,
} from "./target-device-menu";

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

afterEach(() => { vi.restoreAllMocks(); });

function makeEnv(overrides: Partial<EnvNodeDescriptor> & { id: string; name: string }): EnvNodeDescriptor {
  return {
    kind: "reverse-ws",
    online: true,
    platform: "darwin",
    arch: "arm64",
    rootDir: "/workspace",
    capabilities: ["fs", "bash", "worker-isolation"],
    connectedAt: 1,
    lastSeenAt: 1,
    ...overrides,
  };
}

describe("ChatTargetDeviceMenu", () => {
  const local = makeEnv({ id: "local", name: "Macmini.local", kind: "local", online: true });
  const macbookOffline = makeEnv({ id: "device-macbook", name: "Dev-Laptop.local", online: false });
  const studioOnline = makeEnv({ id: "device-studio", name: "Alpha Studio", online: true });

  it("hides itself when there is only one device and no target is selected", () => {
    const html = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local]} selectedDeviceId="" onSelect={vi.fn()} />,
    );
    expect(html).toBe("");
  });

  it("sorts current device first when known, otherwise Hub local first, then online peers, then offline peers", () => {
    expect(sortTargetDevices([macbookOffline, studioOnline, local]).map((d) => d.id)).toEqual([
      "local",
      "device-studio",
      "device-macbook",
    ]);
    expect(sortTargetDevices([macbookOffline, studioOnline, local], "device-studio").map((d) => d.id)).toEqual([
      "device-studio",
      "local",
      "device-macbook",
    ]);
  });

  it("renders concise Auto label by default when multiple devices exist", () => {
    const html = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, macbookOffline]} selectedDeviceId="" onSelect={vi.fn()} />,
    );
    expect(html).toContain("自动");
    expect(html).toContain('aria-label="执行设备"');
    expect(html).not.toContain("kulo-device-presence-dot");
  });

  it("shows status dots, leading local tag, and current-first ordering in trigger and dropdown", () => {
    vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
    const selectedOnline = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, macbookOffline, studioOnline]} currentDeviceId="device-studio" selectedDeviceId="device-studio" onSelect={vi.fn()} />,
    );
    expect(selectedOnline).toContain('title="本机 · Alpha Studio · 在线"');
    expect(selectedOnline).toContain('<span class="kulo-device-local-tag">本机</span>');
    expect(selectedOnline.indexOf('<span class="kulo-device-local-tag">本机</span>')).toBeLessThan(selectedOnline.indexOf(">Alpha Studio</span>"));
    expect(selectedOnline).toContain('data-online="true"');
    expect(selectedOnline).toContain('data-online="false"');

    const menuSlice = selectedOnline.slice(selectedOnline.indexOf('role="menu"'));
    expect(menuSlice.indexOf("Alpha Studio")).toBeLessThan(menuSlice.indexOf("Macmini.local"));
    expect(menuSlice.indexOf("Macmini.local")).toBeLessThan(menuSlice.indexOf("Dev-Laptop.local"));
    expect(menuSlice.indexOf('<span class="kulo-device-local-tag">本机</span>')).toBeLessThan(menuSlice.indexOf(">Alpha Studio</span>"));
  });

  it("shows the selected device name and offline badge when a bound device is offline", () => {
    const selectedOnline = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, macbookOffline]} selectedDeviceId="local" onSelect={vi.fn()} />,
    );
    expect(selectedOnline).toContain("Macmini.local");
    expect(selectedOnline).toContain('data-online="true"');
    expect(selectedOnline).not.toContain("离线");

    const selectedOffline = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, macbookOffline]} selectedDeviceId="device-macbook" onSelect={vi.fn()} />,
    );
    expect(selectedOffline).toContain("Dev-Laptop.local");
    expect(selectedOffline).toContain('data-online="false"');
    expect(selectedOffline).toContain("离线");
  });

  it("compacts the trigger label and chevron below sm while keeping the visible tooltip wrapper and coarse-target hook", () => {
    const html = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, studioOnline]} currentDeviceId="device-studio" selectedDeviceId="device-studio" onSelect={vi.fn()} />,
    );
    expect(html).toContain("kulo-target-device-trigger");
    expect(html).toContain('<span class="flex min-w-0 items-center gap-1.5" title="本机 · Alpha Studio · 在线">');
    expect(html).toContain('class="hidden min-w-0 items-center sm:flex"');
    expect(html).toContain('class="mc-icon hidden shrink-0 text-muted sm:inline"');
  });

  it("marks the trigger button as a non-draggable window control in both auto and selected states", () => {
    const autoButtons = extractButtonOpeningTags(
      renderToStaticMarkup(<ChatTargetDeviceMenu envs={[local, studioOnline]} selectedDeviceId="" onSelect={vi.fn()} />),
    );
    expect(autoButtons).toHaveLength(1);
    expect(autoButtons[0]).toMatch(/\bkulo-window-control\b/);
    expect(autoButtons[0]).toMatch(/\bbutton--ghost\b/);

    const selectedButtons = extractButtonOpeningTags(
      renderToStaticMarkup(
        <ChatTargetDeviceMenu envs={[local, studioOnline]} currentDeviceId="device-studio" selectedDeviceId="device-studio" onSelect={vi.fn()} />,
      ),
    );
    expect(selectedButtons).toHaveLength(1);
    expect(selectedButtons[0]).toMatch(/\bkulo-window-control\b/);
    expect(selectedButtons[0]).toMatch(/\bbutton--secondary\b/);
  });

  it("normalizes legacy auto key to empty auto mode and resolves known fallback names for offline paired devices", () => {
    expect(normalizeTargetDeviceId("auto")).toBe("");
    expect(normalizeTargetDeviceId("device-macbook")).toBe("device-macbook");
    expect(
      renderToStaticMarkup(<ChatTargetDeviceMenu envs={[local]} selectedDeviceId="auto" onSelect={vi.fn()} />),
    ).toBe("");
    const multiAutoHtml = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, studioOnline]} selectedDeviceId="auto" onSelect={vi.fn()} />,
    );
    expect(multiAutoHtml).toContain("自动");
    expect(multiAutoHtml).not.toContain('data-online="false"');

    const knownNames = new Map([["device-missing", "MacBook Pro"]]);
    expect(resolveTargetDeviceFallbackName("device-missing", knownNames)).toBe("MacBook Pro");
    expect(resolveTargetDeviceFallbackName("device-unknown", knownNames)).toBe("device-unknown");
  });

  it("hides capability-less iOS native devices while retaining Android devices with control capabilities", () => {
    vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
    const iphone = makeEnv({
      id: "device-iphone",
      name: "iPhone 16 Pro",
      platform: "ios",
      executionKind: "native-device",
      capabilities: [],
    });
    const androidPhone = makeEnv({
      id: "device-android",
      name: "Pixel 9",
      platform: "android",
      executionKind: "native-device",
      capabilities: ["android-device"],
    });

    // Only local Mac + iPhone -> single executable device -> menu hides itself
    expect(
      renderToStaticMarkup(<ChatTargetDeviceMenu envs={[local, iphone]} selectedDeviceId="" onSelect={vi.fn()} />),
    ).toBe("");

    // Local Mac + Android + iPhone -> menu shows Mac and Android, hides iPhone
    const html = renderToStaticMarkup(
      <ChatTargetDeviceMenu envs={[local, androidPhone, iphone]} selectedDeviceId="" onSelect={vi.fn()} />,
    );
    expect(html).toContain("Macmini.local");
    expect(html).toContain("Pixel 9");
    expect(html).not.toContain("iPhone 16 Pro");
  });

  it("keeps the Watch out of execution choices and allows correcting an old binding", () => {
    vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
    const watch = makeEnv({ id: "watch", name: "QA Watch", platform: "watchos" });
    expect(renderToStaticMarkup(<ChatTargetDeviceMenu envs={[local, watch]} selectedDeviceId="" onSelect={vi.fn()} />)).toBe("");
    const html = renderToStaticMarkup(<ChatTargetDeviceMenu envs={[local, watch]} selectedDeviceId={watch.id} onSelect={vi.fn()} />);
    expect(html).toContain("请重新选择设备");
    expect(html).toContain("Macmini.local");
    expect(html).not.toContain(watch.name);
    expect(html).not.toContain("device:watch");
  });
});
