import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeviceName, DevicePresence, DeviceTypeIcon, WatchConnectionBadge, deviceDisplayKind, formatDeviceLabel, orderDevices } from "./device-identity";
import { KULO_ICONS } from "../kulo-icons";

describe("device identity helpers", () => {
  it("uses a watch glyph for authenticated and older watchOS records", () => {
    const info = { hostname: "watch", platform: "watchOS", arch: "", release: "", cpu: "", memoryBytes: 0, ips: [] };
    expect(deviceDisplayKind({ deviceKind: "watchos" })).toBe("watchos");
    expect(deviceDisplayKind({ deviceKind: "android", info })).toBe("watchos");
    expect(deviceDisplayKind({ info: { ...info, platform: "iOS" } })).toBe("ios");
    expect(renderToStaticMarkup(<DeviceTypeIcon kind="watchos" size={22} />)).toContain(KULO_ICONS.watch);
    expect(renderToStaticMarkup(<DeviceTypeIcon kind="ios" size={22} />)).toContain(KULO_ICONS.smartphone);
  });

  it("labels the reported Watch connection without inventing a path when it is missing", () => {
    for (const mode of ["direct-lan", "direct-public", "direct-relay"] as const) {
      expect(renderToStaticMarkup(<WatchConnectionBadge mode={mode} />)).toContain("直连");
    }
    expect(renderToStaticMarkup(<WatchConnectionBadge mode="companion-relay" />)).toContain("经 iPhone 中继");
    expect(renderToStaticMarkup(<WatchConnectionBadge />)).toBe("");
  });

  it("orders the current device first, then online devices, then offline devices", () => {
    const list = [
      { id: "local", name: "Macmini.local", online: true },
      { id: "studio", name: "Office-Studio.local", online: false },
      { id: "macbook", name: "Dev-Laptop.local", online: true },
      { id: "mini-2", name: "Lab-Mini.local", online: true },
    ];
    expect(orderDevices(list, { currentDeviceId: "macbook" }).map((d) => d.id)).toEqual([
      "macbook",
      "local",
      "mini-2",
      "studio",
    ]);
    expect(orderDevices(list).map((d) => d.id)).toEqual([
      "local",
      "macbook",
      "mini-2",
      "studio",
    ]);
    expect(orderDevices(list, { currentDeviceId: "studio" }).map((d) => d.id)).toEqual([
      "studio",
      "local",
      "macbook",
      "mini-2",
    ]);
  });

  it("places the local tag before the device name and formats plain-text labels with a leading marker", () => {
    expect(formatDeviceLabel("Dev-Laptop.local", true)).toBe("本机 · Dev-Laptop.local");
    expect(formatDeviceLabel("Macmini.local", false)).toBe("Macmini.local");

    const currentHtml = renderToStaticMarkup(<DeviceName name="Dev-Laptop.local" isCurrent singleLine />);
    expect(currentHtml).toContain("kulo-device-local-tag");
    expect(currentHtml.indexOf("本机")).toBeLessThan(currentHtml.indexOf("Dev-Laptop.local"));
    expect(currentHtml).not.toContain("（本机）");

    const remoteHtml = renderToStaticMarkup(<DeviceName name="Macmini.local" isCurrent={false} />);
    expect(remoteHtml).not.toContain("kulo-device-local-tag");
    expect(remoteHtml).toContain("Macmini.local");
  });

  it("renders green online and muted offline presence dots with accessible text", () => {
    const onlineMenu = renderToStaticMarkup(<DevicePresence online />);
    expect(onlineMenu).toContain('data-online="true"');
    expect(onlineMenu).toContain("<span>在线</span>");

    const offlineMenu = renderToStaticMarkup(<DevicePresence online={false} />);
    expect(offlineMenu).toContain('data-online="false"');
    expect(offlineMenu).toContain("<span>离线</span>");

    const onlineTrigger = renderToStaticMarkup(<DevicePresence online showOnlineText={false} />);
    expect(onlineTrigger).toContain('data-online="true"');
    expect(onlineTrigger).toContain('<span class="sr-only">在线</span>');

    const offlineTrigger = renderToStaticMarkup(<DevicePresence online={false} showOnlineText={false} />);
    expect(offlineTrigger).toContain('data-online="false"');
    expect(offlineTrigger).toContain("<span>离线</span>");
  });
});
