import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { isDeviceSystemInfo } from "@kulo/protocol";
import { collectDesktopIdentity, collectDeviceSystemInfo, parseMacHardwareModelOutput } from "../packages/env/src/device-info.js";

const linux = (files: Record<string, string>) => collectDesktopIdentity("linux", undefined, (path) => files[path]);
const dmi = "/sys/devices/virtual/dmi/id/";

describe("desktop device identity", () => {
  it("uses the macOS product version and hardware model without reading the next attribute", () => {
    const run = vi.fn((cmd: string) => cmd === "/usr/bin/sw_vers" ? "15.6.1\n"
      : cmd === "/usr/sbin/ioreg" ? '"product-name" = <"MacBook Pro (14-inch, M3 Pro)">' : undefined);
    expect(collectDesktopIdentity("darwin", run)).toEqual({
      model: "MacBook Pro (14-inch, M3 Pro)", osVersion: "macOS 15.6.1", formFactor: "laptop",
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(parseMacHardwareModelOutput({ systemProfiler: "Model Name:  \n  Other Attribute: example" })).toBeUndefined();
    expect(collectDesktopIdentity("darwin", (cmd) => cmd.endsWith("sysctl") ? "Macmini9,1\n" : undefined))
      .toEqual({ model: "Macmini9,1", formFactor: "mini" });
    expect(collectDesktopIdentity("darwin", (cmd) => cmd.endsWith("sysctl") ? "Mac17,6\n" : ""))
      .toEqual({ model: "Mac17,6" });
  });

  it("uses only the authoritative os-release file and chassis type, not a name hint", () => {
    expect(linux({
      "/etc/os-release": 'PRETTY_NAME="Ubuntu 24.04.2 LTS"\nVERSION_ID="24.04"\n',
      "/usr/lib/os-release": 'PRETTY_NAME="Ignored distribution"',
      [dmi + "product_name"]: "Sample Notebook\n", [dmi + "chassis_type"]: "23\n",
    })).toEqual({ model: "Sample Notebook", formFactor: "server", osVersion: "Ubuntu 24.04.2 LTS" });
    expect(linux({
      "/usr/lib/os-release": "NAME='Debian GNU/Linux'\nVERSION_ID=13", [dmi + "product_name"]: "To Be Filled By O.E.M.\n",
      "/sys/firmware/devicetree/base/model": "Raspberry Pi 5 Model B\0",
    })).toEqual({ osVersion: "Debian GNU/Linux 13", model: "Raspberry Pi 5 Model B" });
    expect(linux({ "/etc/os-release": 'PRETTY_NAME="bad\nOTHER=example', "/usr/lib/os-release": 'PRETTY_NAME="Ignored"',
      [dmi + "product_name"]: "Unknown", [dmi + "chassis_type"]: "2" })).toEqual({});
  });

  it("uses one Windows probe and displays the OS caption with the product release", () => {
    const run = vi.fn(() => '\uFEFF' + JSON.stringify({
      caption: "Microsoft Windows 11 Pro", displayVersion: "24H2", model: "Example 7000", chassis: [2, 35],
      unrelated: "not part of the model",
    }));
    expect(collectDesktopIdentity("win32", run)).toEqual({ model: "Example 7000", formFactor: "mini", osVersion: "Windows 11 Pro 24H2" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(collectDesktopIdentity("win32", () => JSON.stringify({ caption: "Microsoft Windows Server 2022", chassis: [3] })))
      .toEqual({ osVersion: "Windows Server 2022", formFactor: "desktop" });
  });

  it("omits missing, malformed and untrusted optional fields without inventing a device type", () => {
    expect(collectDesktopIdentity("win32", () => "bad JSON")).toEqual({});
    expect(collectDesktopIdentity("win32", () => '{"model":42,"caption":{},"chassis":"9"}')).toEqual({});
    expect(collectDesktopIdentity("darwin", () => undefined)).toEqual({});
    expect(linux({ [dmi + "product_name"]: "x".repeat(257), "/etc/os-release": "PRETTY_NAME=bad\u202eversion" })).toEqual({});
    expect(linux({ [dmi + "product_name"]: "generic server", [dmi + "chassis_type"]: "9x" })).toEqual({ model: "generic server" });
  });

  it("retains the kernel release and emits a protocol-compatible snapshot on the current host", () => {
    const info = collectDeviceSystemInfo();
    expect(info.release).toBe(os.release());
    expect(isDeviceSystemInfo(info)).toBe(true);
    if (process.platform === "darwin" && info.osVersion) expect(info.osVersion).toMatch(/^macOS \d/);
  });
});
