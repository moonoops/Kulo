import type { KuloHub } from "@kulo/hub";
import { ARTIFACT_PREVIEW_CAPABILITY } from "@kulo/protocol";
import { vi } from "vitest";
import { registerCleanup } from "./temp-env.js";

export const previewJpeg = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYwLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgACAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsAUX9//9k=";

/** Keep real tool discovery, checks, workspace reads and staging. Only fake
 * the Env's browser and its capability bit, regardless of the local machine. */
export function mockArtifactDevice(hub: KuloHub, enabled = true) {
  hub._rt.computer.setInitialSettings({ browserEnabled: true, desktopEnabled: false });
  const describe = hub.envManager.getEnvDescriptor.bind(hub.envManager);
  const device = vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => {
    const d = describe(id);
    if (!d || id !== "local") return d;
    const capabilities = d.capabilities.filter(c => c !== ARTIFACT_PREVIEW_CAPABILITY);
    if (enabled) capabilities.push(ARTIFACT_PREVIEW_CAPABILITY);
    return { ...d, capabilities };
  });
  const render = vi.spyOn(hub.envManager, "requestArtifactPreview").mockImplementation(async (_id, req) => ({
    version: 1, views: req.widths.map(width => ({
      width, height: 640, contentWidth: 391, pageErrors: 1, blocked: 3,
      ...(req.images ? { image: { type: "image" as const, mimeType: "image/jpeg", data: previewJpeg } } : {}),
    })),
  }));
  registerCleanup(() => { render.mockRestore(); device.mockRestore(); });
  return render;
}
