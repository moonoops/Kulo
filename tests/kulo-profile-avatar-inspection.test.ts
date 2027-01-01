import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { isKuloMcpMultimodalResult } from "@kulo/protocol";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { KULO_AVATAR_SCOPE } from "../packages/hub/src/presentation-avatar.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { createHubFixture, extractSystemText, sendAndWait, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

// Valid minimal 1x1 PNG bytes for custom avatar uploads
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const lastToolResult = (messages: readonly unknown[], toolName: string): ToolResultMessage | undefined =>
  [...messages].reverse().find(
    (m): m is ToolResultMessage => Boolean(m && typeof m === "object" && (m as { role?: string }).role === "toolResult" && (m as { toolName?: string }).toolName === toolName),
  );

describe("on-demand profile avatar inspection (user_avatar & agent_avatar)", () => {
  it("keeps ordinary turns free of avatar bloat while letting built-in Kulo inspect custom and preset avatars on demand", async () => {
    let seenSystem = "";
    const toolResults: Array<{ target: string; msg: ToolResultMessage }> = [];
    let inactiveUploadId = "";
    const { hub } = await createHubFixture({
      scripted: {
        models: [{ id: "vision-model", input: ["text", "image"] }],
        modelId: "vision-model",
        orchestrator: [
          (ctx) => {
            seenSystem = extractSystemText(ctx);
            return toolTurn("kulo_inspect_asset", { asset_id: "user_avatar" });
          },
          (ctx) => {
            toolResults.push({ target: "user_avatar", msg: lastToolResult(ctx.messages, "kulo_inspect_asset")! });
            return toolTurn("kulo_inspect_asset", { asset_id: "agent_avatar" });
          },
          (ctx) => {
            toolResults.push({ target: "agent_avatar", msg: lastToolResult(ctx.messages, "kulo_inspect_asset")! });
            return toolTurn("kulo_inspect_asset", { asset_id: inactiveUploadId });
          },
          (ctx) => {
            toolResults.push({ target: "inactive_upload", msg: lastToolResult(ctx.messages, "kulo_inspect_asset")! });
            return fauxAssistantMessage([fauxText("我都看到了。")]);
          },
          () => toolTurn("kulo_inspect_asset", { asset_id: "user_avatar" }),
          (ctx) => {
            toolResults.push({ target: "user_avatar_preset", msg: lastToolResult(ctx.messages, "kulo_inspect_asset")! });
            return toolTurn("kulo_inspect_asset", { asset_id: "agent_avatar" });
          },
          (ctx) => {
            toolResults.push({ target: "agent_avatar_custom", msg: lastToolResult(ctx.messages, "kulo_inspect_asset")! });
            return fauxAssistantMessage([fauxText("预设和自定义头像都确认了。")]);
          },
        ],
      },
    });

    // Save two custom avatar uploads: one active user avatar, one inactive old avatar
    const activeUserImg = hub.uploads.saveUpload({
      name: "kaka-avatar.png", mimeType: "image/png", ownerId: "local", bytes: TINY_PNG,
    });
    const inactiveOldImg = hub.uploads.saveUpload({
      name: "old-avatar.png", mimeType: "image/png", ownerId: "local", bytes: TINY_PNG,
    });
    inactiveUploadId = inactiveOldImg.id;
    const presRev = hub.getSettingsView().blocks.presentation.revision;
    await hub.updateSettingsBlock("presentation", presRev, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "咔咔",
      userAvatar: activeUserImg.url,
      userCustomAvatars: [activeUserImg.url, inactiveOldImg.url],
      avatar: "auto",
    }, { ownerId: "local" });

    await sendAndWait(hub, "你看我的头像和你的头像是什么");
    await waitForTopicSettled(hub);

    // Ordinary system prompt must NOT embed avatar URLs or image data
    expect(seenSystem).not.toContain(activeUserImg.id);
    expect(seenSystem).not.toContain("user_avatar");

    // 1. Custom uploaded user_avatar returns image block + metadata
    const userRes = toolResults.find(r => r.target === "user_avatar")!.msg;
    expect(userRes.isError).toBe(false);
    const userText = userRes.content.find(c => c.type === "text");
    const userImg = userRes.content.find(c => c.type === "image");
    expect(userText && userText.type === "text" ? JSON.parse(userText.text) : null).toMatchObject({
      target: "user_avatar",
      owner: { role: "user", name: "咔咔" },
      avatar: { source: "upload", assetId: activeUserImg.id, mimeType: "image/png" },
      inspection: "image",
      contentProvided: true,
    });
    expect(userImg).toEqual({ type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") });
    expect(userText && userText.type === "text" ? userText.text : "").not.toContain(hub.config.stateDir);

    // 2. Default Kulo agent_avatar ("auto") resolves to sunglasses cat portrait webp
    const agentRes = toolResults.find(r => r.target === "agent_avatar")!.msg;
    expect(agentRes.isError).toBe(false);
    const agentText = agentRes.content.find(c => c.type === "text");
    const agentImg = agentRes.content.find(c => c.type === "image");
    expect(agentText && agentText.type === "text" ? JSON.parse(agentText.text) : null).toMatchObject({
      target: "agent_avatar",
      owner: { role: "agent", id: "kulo", name: "Kulo" },
      avatar: { source: "cat_preset", presetId: "sunglasses", mode: "auto", labelZh: "墨镜黑猫" },
      inspection: "image",
      contentProvided: true,
    });
    expect(agentImg).toMatchObject({ type: "image", mimeType: "image/webp" });
    expect(agentImg && agentImg.type === "image" ? agentImg.data.length : 0).toBeGreaterThan(100);
    expect(agentText && agentText.type === "text" ? agentText.text : "").not.toContain("/mascots/");

    // 3. Inactive kulo:avatar upload CANNOT be inspected directly via raw upload ID
    const inactiveRes = toolResults.find(r => r.target === "inactive_upload")!.msg;
    expect(inactiveRes.isError).toBe(true);

    // Switch user avatar to a legacy preset alias ("paper-shiba" -> "shiba") and Kulo avatar to custom upload
    const customKuloImg = hub.uploads.saveUpload({
      name: "kulo-custom.png", mimeType: "image/png", ownerId: "local", bytes: TINY_PNG,
    });
    const rev2 = hub.getSettingsView().blocks.presentation.revision;
    await hub.updateSettingsBlock("presentation", rev2, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "咔咔",
      userAvatar: "paper-shiba",
      userCustomAvatars: [activeUserImg.url, inactiveOldImg.url],
      avatar: customKuloImg.url,
    }, { ownerId: "local" });

    await sendAndWait(hub, "现在再看看");
    await waitForTopicSettled(hub);

    const presetRes = toolResults.find(r => r.target === "user_avatar_preset")!.msg;
    expect(presetRes.isError).toBe(false);
    const presetText = presetRes.content.find(c => c.type === "text");
    const presetImg = presetRes.content.find(c => c.type === "image");
    expect(presetText && presetText.type === "text" ? JSON.parse(presetText.text) : null).toMatchObject({
      target: "user_avatar",
      owner: { role: "user", name: "咔咔" },
      avatar: { source: "preset", presetId: "shiba", labelZh: "柴犬", labelEn: "Shiba Inu" },
      inspection: "image",
      contentProvided: true,
    });
    expect(presetImg).toMatchObject({ type: "image", mimeType: "image/webp" });

    const kuloCustomRes = toolResults.find(r => r.target === "agent_avatar_custom")!.msg;
    expect(kuloCustomRes.isError).toBe(false);
    const kuloCustomText = kuloCustomRes.content.find(c => c.type === "text");
    const kuloCustomImgBlock = kuloCustomRes.content.find(c => c.type === "image");
    expect(kuloCustomText && kuloCustomText.type === "text" ? JSON.parse(kuloCustomText.text) : null).toMatchObject({
      target: "agent_avatar",
      owner: { role: "agent", id: "kulo", name: "Kulo" },
      avatar: { source: "upload", assetId: customKuloImg.id, mimeType: "image/png" },
      inspection: "image",
      contentProvided: true,
    });
    expect(kuloCustomImgBlock).toEqual({ type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") });
  });

  it("degrades gracefully on text-only models and enforces security boundaries on built-in tools", async () => {
    const results: ToolResultMessage[] = [];
    const { hub } = await createHubFixture({
      scripted: {
        models: [{ id: "text-only-model", input: ["text"] }],
        modelId: "text-only-model",
        orchestrator: [
          () => toolTurn("kulo_inspect_asset", { asset_id: "user_avatar" }),
          (ctx) => {
            results.push(lastToolResult(ctx.messages, "kulo_inspect_asset")!);
            return toolTurn("kulo_inspect_asset", { asset_id: "user_avatar", offset: 1 });
          },
          (ctx) => {
            results.push(lastToolResult(ctx.messages, "kulo_inspect_asset")!);
            return toolTurn("tool_search", { query: "发送文件 kulo_publish_asset" });
          },
          () => toolTurn("kulo_publish_asset", { asset_id: "user_avatar" }),
          (ctx) => {
            results.push(lastToolResult(ctx.messages, "kulo_publish_asset")!);
            return fauxAssistantMessage([fauxText("知道了。")]);
          },
        ],
      },
    });

    // Leave userAvatar unset -> defaults to catalog defaultUserAvatar ("marmot")
    await sendAndWait(hub, "看看我头像");
    const settled = await waitForTopicSettled(hub);

    // Text-only model gets preset metadata cleanly without crashing
    expect(results[0]!.isError).toBe(false);
    const textPart = results[0]!.content.find(c => c.type === "text");
    expect(results[0]!.content.find(c => c.type === "image")).toBeUndefined();
    expect(textPart && textPart.type === "text" ? JSON.parse(textPart.text) : null).toMatchObject({
      target: "user_avatar",
      avatar: { source: "preset", presetId: "marmot", labelZh: "土拨鼠", labelEn: "Marmot" },
      inspection: "image",
      contentProvided: false,
    });

    // Pagination on profile avatar is rejected
    expect(results[1]!.isError).toBe(true);

    // Publishing virtual profile avatar ref is rejected without posting a failure card into chat
    expect(results[2]!.isError).toBe(true);
    expect(settled.messages.some(m => m.text.includes("文件发送失败"))).toBe(false);
  });

  it("supports External ACP MCP inspect_asset for user_avatar, agent_avatar, and workspace member chats while blocking workers and inactive avatar uploads", async () => {
    const { hub } = await createHubFixture({ orchestrator: "好。" });
    const activeUserImg = hub.uploads.saveUpload({
      name: "cat-scarf.png", mimeType: "image/png", ownerId: "local", bytes: TINY_PNG,
    });
    const inactiveImg = hub.uploads.saveUpload({
      name: "retired.png", mimeType: "image/png", ownerId: "local", bytes: TINY_PNG,
    });
    const presRev = hub.getSettingsView().blocks.presentation.revision;
    await hub.updateSettingsBlock("presentation", presRev, {
      agentName: "Kulo",
      workbenchName: "Kulo's table",
      userName: "咔咔",
      userAvatar: activeUserImg.url,
      userCustomAvatars: [activeUserImg.url, inactiveImg.url],
      avatar: "headphones",
    }, { ownerId: "local" });
    expect(hub.uploads.getUpload(inactiveImg.id)?.record.referenceScopes).toContain(KULO_AVATAR_SCOPE);

    await sendAndWait(hub, "测试主会话 MCP");
    const rootSettled = await waitForTopicSettled(hub);
    const rootInputId = rootSettled.messages.find(m => m.role === "user")!.id;

    // 1. End-to-end loopback MCP server exposes user_avatar/agent_avatar in callGuide and tools/list and returns multimodal image content
    const mcp = await startMainBrainMcp({
      cwd: useTempDir("kulo-avatar-mcp-"), runId: "run-1", taskId: "main-brain-conv-" + rootSettled.conversationId,
      runEpoch: 1, conversationId: rootSettled.conversationId, turnToken: "tok",
      enabledTools: ["kulo_present"],
      handler: ({ args, inlineTextBytes }) => hub._rt.capAssembly!.mainBrainCapabilities.present!({
        callId: "mcp-avatar", inputEntryIds: [rootInputId], inlineTextBytes,
        conversationId: rootSettled.conversationId, topicId: "root", envId: "local",
        supportsImages: true, markPrivateHealth: () => {},
      }, args),
    });
    registerCleanup(() => mcp.close());

    expect(mcp.callGuide()).toContain("user_avatar");
    expect(mcp.callGuide()).toContain("agent_avatar");
    const authHeader = mcp.server.headers[0]!.value;
    const listed = (await callMcpJsonRpc(mcp.server.url, authHeader, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    })).body as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const presentTool = listed.result.tools.find(t => t.name === "kulo_present")!;
    expect(presentTool.description).toContain("user_avatar|agent_avatar");

    const mcpUser = (await callMcpJsonRpc(mcp.server.url, authHeader, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "kulo_present", arguments: { action: "inspect_asset", asset_id: "user_avatar" } },
    })).body as { result: { isError?: boolean; content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> } };
    expect(mcpUser.result.isError).toBeUndefined();
    expect(JSON.parse(mcpUser.result.content[0]!.text!)).toMatchObject({
      target: "user_avatar",
      owner: { role: "user", name: "咔咔" },
      avatar: { source: "upload", assetId: activeUserImg.id, mimeType: "image/png" },
      contentProvided: true,
    });
    expect(mcpUser.result.content[1]).toEqual({
      type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64"),
    });

    const mcpAgent = (await callMcpJsonRpc(mcp.server.url, authHeader, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "kulo_present", arguments: { action: "inspect_asset", asset_id: "agent_avatar" } },
    })).body as { result: { isError?: boolean; content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> } };
    expect(mcpAgent.result.isError).toBeUndefined();
    expect(JSON.parse(mcpAgent.result.content[0]!.text!)).toMatchObject({
      target: "agent_avatar",
      owner: { role: "agent", id: "kulo", name: "Kulo" },
      avatar: { source: "cat_preset", presetId: "headphones", labelZh: "耳机黑猫" },
      contentProvided: true,
    });
    expect(mcpAgent.result.content[1]).toMatchObject({ type: "image", mimeType: "image/webp" });

    // Inactive kulo:avatar upload CANNOT be inspected directly by raw upload ID
    const directInactive = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "inactive-id", inputEntryIds: [rootInputId],
      conversationId: rootSettled.conversationId, topicId: "root", envId: "local",
      supportsImages: true, markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: inactiveImg.id }).catch(e => e);
    expect(directInactive).toBeInstanceOf(Error);

    // publish_asset rejects user_avatar / agent_avatar
    await expect(hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "pub-avatar", inputEntryIds: [rootInputId],
      conversationId: rootSettled.conversationId, topicId: "root", envId: "local",
      markPrivateHealth: () => {},
    }, { action: "publish_asset", asset_id: "user_avatar" })).rejects.toThrow();

    // Non-vision MCP main brain degrades gracefully to metadata without image block
    const nonVision = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "no-vis", inputEntryIds: [rootInputId],
      conversationId: rootSettled.conversationId, topicId: "root", envId: "local",
      supportsImages: false, markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: "user_avatar" });
    expect(isKuloMcpMultimodalResult(nonVision)).toBe(false);
    expect(nonVision).toMatchObject({
      target: "user_avatar",
      avatar: { source: "upload", assetId: activeUserImg.id },
      contentProvided: false,
    });

    // Worker scope cannot inspect profile avatars
    await expect(hub._rt.capAssembly!.capabilityKernel.present({
      scope: "worker", conversationId: rootSettled.conversationId, ticketId: "tk-1",
      supportsImages: true,
    }, { action: "inspect_asset", asset_id: "user_avatar" })).rejects.toThrow();

    // 2. Scoped workspace member direct chat: sees user_avatar AND its own agent_avatar (not Kulo's!)
    const member = await hub._rt.topics.collaboration.saveAgent({
      name: "Neon", avatar: "dino", instructions: "helper", memory: "",
    }, "local");
    const memberTopic = (await hub.listTopics()).find(t => t.id === member.topicId)!;

    const memberUserAvatar = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "mem-user", inputEntryIds: [1], scopedTools: ["kulo_present"],
      conversationId: memberTopic.conversationId, topicId: memberTopic.id, envId: "local",
      supportsImages: true, markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: "user_avatar" });
    expect(isKuloMcpMultimodalResult(memberUserAvatar)).toBe(true);
    if (isKuloMcpMultimodalResult(memberUserAvatar)) {
      expect(memberUserAvatar.data).toMatchObject({
        target: "user_avatar",
        owner: { role: "user", name: "咔咔" },
        avatar: { source: "upload", assetId: activeUserImg.id },
        contentProvided: true,
      });
    }

    const memberSelfAvatar = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "mem-self", inputEntryIds: [1], scopedTools: ["kulo_present"],
      conversationId: memberTopic.conversationId, topicId: memberTopic.id, envId: "local",
      supportsImages: true, markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: "agent_avatar" });
    expect(isKuloMcpMultimodalResult(memberSelfAvatar)).toBe(true);
    if (isKuloMcpMultimodalResult(memberSelfAvatar)) {
      expect(memberSelfAvatar.data).toMatchObject({
        target: "agent_avatar",
        owner: { role: "agent", id: member.id, name: "Neon" },
        avatar: { source: "preset", presetId: "dino", labelZh: "小恐龙", labelEn: "Tiny Dino" },
        contentProvided: true,
      });
      expect(memberSelfAvatar.images[0]).toMatchObject({ type: "image", mimeType: "image/webp" });
    }

    // Member without an avatar returns graceful "none" metadata
    const plainMember = await hub._rt.topics.collaboration.saveAgent({
      name: "PlainBot", instructions: "helper", memory: "",
    }, "local");
    const plainTopic = (await hub.listTopics()).find(t => t.id === plainMember.topicId)!;
    const plainSelfAvatar = await hub._rt.capAssembly!.mainBrainCapabilities.present!({
      callId: "plain-self", inputEntryIds: [1], scopedTools: ["kulo_present"],
      conversationId: plainTopic.conversationId, topicId: plainTopic.id, envId: "local",
      supportsImages: true, markPrivateHealth: () => {},
    }, { action: "inspect_asset", asset_id: "agent_avatar" });
    expect(isKuloMcpMultimodalResult(plainSelfAvatar)).toBe(false);
    expect(plainSelfAvatar).toMatchObject({
      target: "agent_avatar",
      owner: { role: "agent", id: plainMember.id, name: "PlainBot" },
      avatar: { source: "none" },
      inspection: "metadata",
      contentProvided: false,
    });
  });
});
