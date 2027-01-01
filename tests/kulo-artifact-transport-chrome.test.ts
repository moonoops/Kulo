import { describe, expect, it } from "vitest";
import { EnvManager } from "@kulo/env";
import { ARTIFACT_PREVIEW_CAPABILITY, isKuloMcpImageBlock } from "@kulo/protocol";
import { artifactPreviewAvailable } from "../packages/env/src/artifact-preview.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

describe.runIf(artifactPreviewAvailable())("isolated Chrome transport", () => {
  it("returns the requested observations and JPEG locally and over an Env WebSocket", async () => {
    stubEnv({ KULO_COMPUTER_USE: "browser" });
    const local = new EnvManager({ localRootDir: useTempDir("artifact-local-chrome") });
    registerCleanup(() => local.close());
    await local.start();
    const host = await createEnvWsHost({ peer: "fixture" }, { workerEnvIds: ["peer"] });
    const peer = await startEnvAgent({
      rootDir: useTempDir("artifact-chrome"), envId: "peer", authToken: "fixture", hubUrl: host.url, reconnect: false,
    });
    for (const [manager, id] of [[local, "local"], [host.manager, "peer"]] as const) {
      expect(manager.getEnvDescriptor(id)?.capabilities).toContain(ARTIFACT_PREVIEW_CAPABILITY);
      const result = await manager.requestArtifactPreview(id, {
        html: '<style>body{margin:0}</style><div style="width:640px">Draft</div><script>throw Error("page-only data")</script>',
        widths: [360], motion: false, images: true,
      });
      expect(result.views).toHaveLength(1);
      expect(result.views[0]).toMatchObject({ width: 360, contentWidth: 640, pageErrors: 1, blocked: 0 });
      expect(isKuloMcpImageBlock(result.views[0]!.image)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("page-only data");
    }
    expect(peer.hasActiveExecution).toBe(false);
  });
});
