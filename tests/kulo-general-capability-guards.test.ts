import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { createMainBrainMcpDispatcher, type MainBrainAuthorizedTurn } from "../packages/hub/src/main-brain-wiring.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { classifyToolAction } from "../packages/hub/src/tool-surface.js";
import { workspaceDispatchOptions } from "../packages/hub/src/tools-router.js";
import { memberExecutionProfile } from "../packages/hub/src/workspace-executor.js";
import { isKuloMcpMultimodalResult, MCP_MAX_IMAGE_RAW_BYTES } from "@kulo/protocol";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { allToolResults, allToolResultsText, createHubFixture, extractSystemText, sendAndWait, setExecutionTrustMode, toolTurn, textTurn } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

// Minimal valid 1x1 transparent PNG (67 bytes, passes PNG_HEAD + PNG_IEND structural verification).
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const VALID_PNG_BYTES = Buffer.from(VALID_PNG_BASE64, "base64");

describe("general capability surface, discovery, MCP image inspect, and dispatch guards", () => {
  it("gates built-in chat skills strictly against its real tool surface (no android skill, no desktop skill when sandboxed)", async () => {
    const dir = useTempDir("kulo-skill-align-");
    const reqs: Array<{ messages: readonly unknown[] }> = [];
    let step = 0;
    const ops = [
      () => toolTurn("kulo_skill_read", { id: "android-automation" }),
      () => toolTurn("kulo_skill_read", { id: "desktop-automation" }),
      () => textTurn("done"),
    ];
    const { hub } = await createHubFixture({
      dir,
      enableLocalEnv: true,
      respond: (ctx) => {
        reqs.push(ctx);
        return (ops[step++] ?? (() => textTurn("done")))();
      },
    });
    const local = makeEnvDescriptor({ id: "local", name: "HubMac", platform: "darwin", rootDir: dir, capabilities: ["agent-browser", "agent-desktop", "trusted-host-v1"] });
    const phone = makeEnvDescriptor({
      id: "phone-1", name: "TestPhone", platform: "android", executionKind: "native-device", rootDir: "",
      capabilities: ["android-device", "android-native-v1"],
      android: { enabled: true, paused: false, grants: ["observe", "screenshot"], capabilities: [{ action: "screen", available: true }] } as never,
    });
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([local, phone]);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => [local, phone].find((e) => e.id === id));
    hub._rt.computer.setInitialSettings({ browserEnabled: true, desktopEnabled: true });
    await setExecutionTrustMode(hub, "sandboxed");

    await sendAndWait(hub, "check skills", { requestId: "req-skill-align" });
    const sys = extractSystemText(reqs[0]! as never);
    const userText = (reqs[0]!.messages as Array<{ role?: string; content?: unknown }>)
      .filter((m) => m.role === "user" && typeof m.content === "string")
      .map((m) => m.content as string)
      .join("\n");
    expect(sys).not.toContain("android-automation");
    expect(sys).not.toContain("desktop-automation");
    expect(sys).toContain("browser-automation");
    expect(userText).toContain("execution_domain=android");
    expect(userText).not.toContain('kulo_status(action="members")');
    expect(userText).not.toContain("inline_wait_ms up to 30000");

    const results = allToolResults(await hub.rootConversation.context(BG), "kulo_skill_read");
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.isError)).toBe(true);

    // Switching back to trusted mode restores desktop-automation on built-in chat while still keeping android-automation hidden.
    await setExecutionTrustMode(hub, "trusted");
    reqs.length = 0;
    step = 0;
    ops[0] = () => toolTurn("kulo_skill_read", { id: "desktop-automation" });
    ops[1] = () => textTurn("done-trusted");
    await sendAndWait(hub, "check desktop in trusted", { requestId: "req-skill-trusted" });
    const trustedSys = extractSystemText(reqs[0]! as never);
    expect(trustedSys).toContain("desktop-automation");
    expect(trustedSys).not.toContain("android-automation");
    const afterTrusted = allToolResults(await hub.rootConversation.context(BG), "kulo_skill_read").at(-1);
    expect(afterTrusted?.isError).toBe(false);
    await hub.close();
  });

  it("exposes sanitized execution capabilities in workspaceDispatchOptions without leaking models or bindings", async () => {
    const { hub } = await createHubFixture();
    await hub.harness.commit(async (tx) => {
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.externalClients = {
        "codex:local": {
          id: "codex:local", kind: "codex", envId: "local", label: "SecretCodexLabel",
          accountRef: "a".repeat(64), version: "1.0.0", verifiedAt: 1, updatedAt: 1,
          capabilities: { mainBrain: true },
          models: [{ id: "secret-model-id", name: "SecretModel" }],
        },
      };
      const st = await tx.doc(KuloStateDoc);
      st.topics = {
        ...st.topics,
        "direct-builtin": { id: "direct-builtin", title: "BuiltIn", conversationId: 901, createdAt: 1, updatedAt: 1, collaboration: { kind: "direct", members: ["builtinMember"] } },
        "direct-ext": { id: "direct-ext", title: "External", conversationId: 902, createdAt: 1, updatedAt: 1, collaboration: { kind: "direct", members: ["externalMember"] } },
        "direct-broken": { id: "direct-broken", title: "Broken", conversationId: 903, createdAt: 1, updatedAt: 1, collaboration: { kind: "direct", members: ["brokenMember"] } },
      };
      st.workspaceAgents = {
        ...st.workspaceAgents,
        builtinMember: {
          id: "builtinMember", name: "BuiltIn", avatar: "cat", enabled: true, revision: 1,
          instructions: "Handles preview tasks\nprivate second line",
          assistant: { defaultProvider: cfg.model.defaultProvider, defaultModel: cfg.model.defaultModel, thinkingLevel: "low" },
          topicId: "direct-builtin", createdAt: 1, updatedAt: 1,
        },
        externalMember: {
          id: "externalMember", name: "External", avatar: "cat", enabled: true, revision: 1,
          instructions: "Handles phone and external tools\nprivate notes",
          assistant: {
            defaultModel: "", thinkingLevel: "medium",
            mainBrain: { provider: "acp:codex", clientId: "codex:local", modelId: "secret-model-id" },
          },
          topicId: "direct-ext", createdAt: 1, updatedAt: 1,
        },
        brokenMember: {
          id: "brokenMember", name: "Broken", avatar: "cat", enabled: true, revision: 1,
          instructions: "Offline client",
          assistant: {
            defaultModel: "", thinkingLevel: "medium",
            mainBrain: { provider: "acp:codex", clientId: "missing:local", modelId: "missing-model" },
          },
          topicId: "direct-broken", createdAt: 1, updatedAt: 1,
        },
      };
    }, BG);

    const st = await hub.harness.snapshot(KuloStateDoc, BG);
    const cfg = await hub.harness.snapshot(KuloSettingsDoc, BG);
    const options = workspaceDispatchOptions(st, st!.topics!.root!.conversationId, cfg!)!;
    expect(options.self).toEqual({ available: true, execution: "builtin", capabilities: ["preview_only"] });
    expect(options.members).toEqual(expect.arrayContaining([
      { id: "builtinMember", name: "BuiltIn", duty: "Handles preview tasks", available: true, execution: "builtin", capabilities: ["preview_only"] },
      { id: "externalMember", name: "External", duty: "Handles phone and external tools", available: true, execution: "external", capabilities: ["external_tools", "android"] },
      { id: "brokenMember", name: "Broken", duty: "Offline client", available: false },
    ]));
    expect(memberExecutionProfile(undefined, cfg!)).toEqual({ available: false });
    const serialized = JSON.stringify(options);
    expect(serialized).not.toMatch(/SecretCodexLabel|aaaaaaaaaaaaaaaa|secret-model-id|codex:local|private second line|private notes/);
    await hub.close();
  });

  it("delivers validated MCP image blocks from kulo_present(inspect_asset) and degrades honestly when unsupported or oversized", async () => {
    const dir = useTempDir("kulo-mcp-img-");
    const { hub } = await createHubFixture({ dir });
    const pngUp = hub.uploads.saveUpload({ name: "screen.png", mimeType: "image/png", bytes: VALID_PNG_BYTES, ownerId: "agent:1" });
    const oversizedPng = Buffer.alloc(MCP_MAX_IMAGE_RAW_BYTES + 1024, 0);
    VALID_PNG_BYTES.copy(oversizedPng, 0);
    const bigUp = hub.uploads.saveUpload({ name: "huge.png", mimeType: "image/png", bytes: oversizedPng, ownerId: "agent:1" });
    const cap = hub._rt.capAssembly!;
    let supportsImages: boolean | undefined = true;
    const turn = (): MainBrainAuthorizedTurn => ({
      conversationId: 1, topicId: "root", inputEntryIds: [1], envId: "local",
      supportsImages, markPrivateHealth: () => {},
    });
    const handler = createMainBrainMcpDispatcher({
      authorizeToolCall: () => turn(),
      capabilities: cap.mainBrainCapabilities,
      redact: (s: string) => s,
    } as never);
    const mcp = await startMainBrainMcp({
      runId: "mb-img", taskId: "mb-img", runEpoch: 1, cwd: dir, conversationId: 1, turnToken: "tok-img",
      enabledTools: ["kulo_present"],
      handler: (inv) => handler({ ...inv, envId: "local" }),
    });
    try {
      const rpc = (id: number, assetId: string) => callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
        jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "kulo_present", arguments: { action: "inspect_asset", asset_id: assetId } },
      });

      // 1. Vision-capable MCP client receives both metadata text block and standard MCP image block.
      const okRes = (await rpc(1, pngUp.id)).body.result as { isError?: boolean; content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> };
      expect(okRes.isError).toBeUndefined();
      expect(okRes.content).toHaveLength(2);
      expect(okRes.content[0]!.type).toBe("text");
      expect(JSON.parse(okRes.content[0]!.text!)).toMatchObject({ inspection: "image", contentProvided: true, asset: { id: pngUp.id } });
      expect(okRes.content[1]).toEqual({ type: "image", mimeType: "image/png", data: VALID_PNG_BASE64 });

      // 2. Non-vision MCP client receives honest contentProvided=false and no image block.
      supportsImages = false;
      const noVis = (await rpc(2, pngUp.id)).body.result as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      expect(noVis.isError).toBeUndefined();
      expect(noVis.content).toHaveLength(1);
      expect(JSON.parse(noVis.content[0]!.text!)).toMatchObject({ inspection: "image", contentProvided: false });

      // 3. Oversized image degrades cleanly instead of failing with result_too_large.
      supportsImages = true;
      const bigRes = (await rpc(3, bigUp.id)).body.result as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      expect(bigRes.isError).toBeUndefined();
      expect(bigRes.content).toHaveLength(1);
      expect(JSON.parse(bigRes.content[0]!.text!)).toMatchObject({ inspection: "image", contentProvided: false, imageTooLargeForInline: true });

      // 4. Forged non-image base64 cannot smuggle arbitrary data through the multimodal envelope.
      expect(isKuloMcpMultimodalResult({
        __kuloMcpContent: "multimodal-v1",
        data: { ok: true },
        images: [{ type: "image", mimeType: "image/png", data: Buffer.from("SECRET_TOKEN_NOT_A_PNG").toString("base64") }],
      })).toBe(false);
    } finally {
      await mcp.close();
      await hub.close();
    }
  });

  it("clarifies source_request_id omission in dispatch error when an unknown requestId is passed", async () => {
    let step = 0;
    const { hub } = await createHubFixture({
      respond: () => (step++ === 0
        ? toolTurn("kulo_dispatch", {
            command_id: "cmd-bad-src", title: "Bad source", goal: "Check", scope: "ro",
            source_request_id: "req-stale-999",
          })
        : textTurn("ack")),
    });
    await sendAndWait(hub, "hello", { requestId: "req-actual-1" });
    const ctx = await hub.rootConversation.context(BG);
    const res = allToolResults(ctx, "kulo_dispatch");
    expect(res).toHaveLength(1);
    expect(res[0]!.isError).toBe(true);
    expect(allToolResultsText(ctx, "kulo_dispatch")).toMatch(/单设备常规消息请省略 source_request_id/);
    await hub.close();
  });

  it("accurately classifies read/write/confirm categories for all MCP tool actions", () => {
    const check = (name: string, args: Record<string, unknown>, category: "read" | "write" | "confirm") => {
      expect(classifyToolAction({ name, args }).category, `${name}(${JSON.stringify(args)})`).toBe(category);
    };

    // kulo_life
    for (const action of ["health_status", "health_digest", "health_sleep", "health_workouts", "ha_status", "ha_entities", "ha_list_automations", "ha_get_history"]) {
      check("kulo_life", { action }, "read");
    }
    for (const action of ["ha_propose_action", "ha_propose_automation", "ha_propose_delete_automation"]) {
      check("kulo_life", { action }, "confirm");
    }
    for (const action of ["ha_call_service", "ha_announce", "expression_set", "health_log_training"]) {
      check("kulo_life", { action }, "write");
    }

    // kulo_android (protocol-driven, including partial/streaming args without throwing)
    for (const action of ["list_devices", "capabilities", "screen", "notifications"]) {
      check("kulo_android", { action }, "read");
    }
    check("kulo_android", { action: "open", args_json: JSON.stringify({ listApps: true }) }, "read");
    check("kulo_android", { action: "files", args_json: JSON.stringify({ operation: "grants" }) }, "read");
    check("kulo_android", { action: "files", args_json: JSON.stringify({ operation: "list", grantId: "g1" }) }, "read");
    check("kulo_android", { action: "files", args_json: JSON.stringify({ operation: "read", fileId: "f1" }) }, "read");
    check("kulo_android", { action: "files", args_json: JSON.stringify({ operation: "export", grantId: "g1", name: "a.txt", text: "hi" }) }, "write");
    check("kulo_android", { action: "virtual_screen", args_json: JSON.stringify({ operation: "status" }) }, "read");
    check("kulo_android", { action: "virtual_screen", args_json: JSON.stringify({ operation: "present" }) }, "write");
    check("kulo_android", { action: "tap", ref: "s1:2" }, "write");
    check("kulo_android", { action: "shell", command: "getprop ro.product.model" }, "write");
    for (const action of ["tap", "type", "scroll", "open", "key", "handoff", "shell"]) {
      check("kulo_android", { action }, "write");
    }

    // kulo_skill
    for (const action of ["list", "read", "inspect", "list_bundles"]) check("kulo_skill", { action }, "read");
    for (const action of ["materialize", "enable", "disable", "remove"]) check("kulo_skill", { action }, "write");

    // kulo_tasks
    for (const action of ["status", "conversation", "members", "environment", "inspect", "diff"]) check("kulo_tasks", { action }, "read");
    for (const action of ["apply", "approve_permission", "decide_host_action"]) check("kulo_tasks", { action }, "confirm");
    for (const action of ["stop", "steer", "transfer"]) check("kulo_tasks", { action }, "write");

    // kulo_messages
    for (const action of ["digests", "event_read", "lark_status", "lark_chats", "lark_read", "spark_status"]) check("kulo_messages", { action }, "read");
    check("kulo_messages", { action: "lark_sync" }, "write");
    for (const action of ["lark_propose_reply", "spark_propose_draft"]) check("kulo_messages", { action }, "confirm");

    // kulo_present & kulo_living_summary
    for (const action of ["inspect_asset", "media_status"]) check("kulo_present", { action }, "read");
    for (const action of ["ui_show", "publish_asset", "report_progress"]) check("kulo_present", { action }, "write");
    check("kulo_living_summary", { action: "read" }, "read");
    check("kulo_living_summary", { action: "update" }, "write");
    check("kulo_living_summary", { action: "append" }, "write");
  });

  it("keeps @kulo/protocol side-effect free so the Android tool catalog does not leak into the web bundle", () => {
    const protoPkg = JSON.parse(readFileSync(path.resolve("packages/protocol/package.json"), "utf8")) as { sideEffects?: boolean };
    expect(protoPkg.sideEffects).toBe(false);
    const webAssetsDir = path.resolve("packages/web/dist/assets");
    if (existsSync(webAssetsDir)) {
      const jsFiles = readdirSync(webAssetsDir).filter((f) => f.endsWith(".js"));
      for (const file of jsFiles) {
        const content = readFileSync(path.join(webAssetsDir, file), "utf8");
        expect(content, `Android catalog leaked into web asset ${file}`).not.toContain("android_process_memory");
        expect(content, `Android catalog leaked into web asset ${file}`).not.toContain("ANDROID_TOOL_CATALOG");
      }
    }
  });
});
