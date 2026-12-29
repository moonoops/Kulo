import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeviceInvitation, DevicePeerConfig } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { contentText, createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { connectHubWs, startEnvAgent } from "./helpers/net-ws-harness.js";
import { waitFor, writeFile } from "./helpers/temp-env.js";

type Computer = "hub" | "laptop";

// Separate the chat connection from the execution connection, just like a
// paired desktop. The model is scripted, while both files and commands run.
async function pairedChat() {
  const fx = await createHubFixture({
    http: true, enableLocalEnv: true, config: { localEnvName: "Mac mini" },
  });
  const { hub, localEnvRoot } = fx, api = fx.api!, server = fx.server!;
  const rootDir = join(fx.dir, "laptop");
  const roots = { hub: localEnvRoot, laptop: rootDir };
  for (const [computer, root] of Object.entries(roots)) writeFile(join(root, "origin.txt"), `marker-${computer}\n`);
  expect((await api.patch("/api/devices", { enabled: true })).status).toBe(200);
  const invitation = await api.post<DeviceInvitation>("/api/devices/invitations", { name: "MacBook", hubUrl: "https://hub.test" });
  expect(invitation.status).toBe(201);
  const reply = await api.post<DevicePeerConfig>("/api/devices/pair", {
    inviteToken: /'([A-Za-z0-9_-]+)'$/.exec(invitation.data.command)![1]!,
    rootDir,
    info: { hostname: "laptop.test", platform: process.platform, arch: process.arch, release: "1", cpu: "test", memoryBytes: 1, ips: [] },
  }, { token: null });
  expect(reply.status).toBe(200);
  const peer = reply.data;
  const agent = await startEnvAgent({
    hubUrl: server.envWsUrl, envId: peer.deviceId, authToken: peer.envToken,
    rootDir, name: peer.name, pairedDevice: true, reconnect: false,
  });
  const ids = { hub: hub.envManager.localEnvId, laptop: peer.deviceId };
  const selectLaptop = async () => {
    expect((await api.patch("/api/topics/root", { targetDeviceId: peer.deviceId })).status).toBe(200);
  };
  const disconnectLaptop = async () => {
    await agent.stop();
    await waitFor(() => !hub.envManager.getEnvDescriptor(peer.deviceId)?.online);
  };
  let routeLine: string | undefined;
  let nextRequest = 0;
  const run = async (from: Computer, content: string, sequence: ReturnType<typeof toolTurn>[]) => {
    routeLine = undefined;
    const requestId = "check-" + ++nextRequest;
    const client = await connectHubWs(server.clientWsUrl, from === "laptop" ? peer.clientToken : undefined);
    await client.waitType("hub.snapshot");
    let receipts: ReturnType<typeof toolResults> = [];
    fx.scripted!.setHandlers({ orchestrator: ctx => {
      routeLine ??= ctx.messages.filter(m => m.role === "user").flatMap(m => contentText(m.content).split("\n"))
        .findLast(line => line.startsWith("Hub="));
      receipts = toolResults(ctx);
      return sequence[receipts.length] ?? `检查完毕。${requestId}`;
    } });
    client.send({ type: "chat.send", requestId, topicId: "root", content });
    await client.waitType("hub.ack", m => m.requestId === requestId);
    await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "assistant" && m.text.includes(requestId)));
    expect(receipts.length).toBe(sequence.length);
    return receipts;
  };
  const attachment = async () => {
    const messages = (await hub.getTopicView("root")).messages;
    const file = messages.flatMap(m => m.parts ?? []).find(p => p.type === "file");
    if (file?.type !== "file" || !file.asset) throw new Error("no file in conversation");
    return (await api.get(file.asset.url)).text;
  };
  return { run, roots, ids, selectLaptop, disconnectLaptop, env: hub.envManager, attachment, routeLine: () => routeLine };
}

describe("Main chat coding tools on paired computers", () => {
  it("keeps chat and status available without any command backend", async () => {
    let receipts: ReturnType<typeof toolResults> = [];
    const { hub } = await createHubFixture({ enableLocalEnv: false, orchestrator: [
      toolTurn("kulo_status", { action: "environment" }), toolTurn("bash", { command: "pwd" }),
      ctx => { receipts = toolResults(ctx); return "当前没有可用的电脑。"; },
    ] });
    const create = vi.spyOn(hub.envManager, "createExecutionEnv");
    await sendAndWait(hub, "查看当前运行环境和工作目录");
    expect(JSON.parse(toolResultText(receipts[0])).runtime.routing.command).toEqual({ blockedBy: "target_device_unavailable" });
    expect(JSON.parse(toolResultText(receipts[1])).code).toBe("target_device_unavailable");
    expect(create).not.toHaveBeenCalled();
  });

  it("does not give a scoped chat access to a machine's root by specifying its env_id", async () => {
    let result: ReturnType<typeof toolResults>[number] | undefined;
    const { hub } = await createHubFixture({ enableLocalEnv: true, respond: ctx => {
      result = toolResults(ctx, "kulo_inspect_asset").at(-1);
      return result ? "已检查目录授权。" : toolTurn("kulo_inspect_asset", { env_id: "local", path: "origin.txt" });
    } });
    const reader = vi.spyOn(hub.envManager, "createWorkerExecutionEnv");
    const member = await hub.collaboration.saveAgent({ name: "Analyst", instructions: "", memory: "" });
    await hub.sendUserMessage("检查附件的授权范围", { topicId: member.topicId, requestId: "scope" });
    await waitForTopicSettled(hub, member.topicId);
    expect(result?.isError).toBe(true);
    expect(toolResultText(result)).toContain("关联目录");
    expect(reader).not.toHaveBeenCalled();
  });

  it("applies the peer's sandbox constraints when the Hub is trusted but the peer lacks trusted execution", async () => {
    const f = await pairedChat();
    const descriptors = f.env.listEnvs().map(d => d.id === f.ids.laptop
      ? { ...d, capabilities: ["fs", "bash", "worker-isolation"] } : d);
    vi.spyOn(f.env, "listEnvs").mockReturnValue(descriptors);
    vi.spyOn(f.env, "getExecutionTrustMode").mockReturnValue("trusted");
    const env = f.env.createExecutionEnv(f.ids.laptop, f.roots.laptop, { sandboxed: true });
    vi.spyOn(f.env, "createExecutionEnv").mockReturnValue(env);
    const exec = vi.spyOn(env, "exec").mockRejectedValue(new Error("unexpected execution"));
    const [result] = await f.run("hub", "检查 MacBook 的目录", [toolTurn("bash", { command: "ls ./fake/.env" })]);
    expect(result?.isError).toBe(true);
    expect(toolResultText(result)).toContain("沙箱");
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    { from: "hub", expected: "hub", message: "检查这台电脑的工作目录" },
    { from: "laptop", expected: "laptop", message: "检查这台电脑的工作目录" },
    { from: "laptop", expected: "laptop", message: "看一下工作目录里的文件" },
    { from: "laptop", expected: "hub", message: "检查 Mac mini 上的工作目录" },
    { from: "hub", expected: "laptop", message: "检查 MacBook 上的工作目录" },
    { from: "hub", expected: "laptop", message: "检查选定设备的工作目录", selected: true },
  ] as const)("uses $expected for all four tools from $from, $message", async scenario => {
    const f = await pairedChat();
    if ("selected" in scenario) await f.selectLaptop();
    const { from, expected, message } = scenario;
    const create = vi.spyOn(f.env, "createExecutionEnv");
    const path = "result.txt";
    const results = await f.run(from, message, [
      toolTurn("bash", { command: "cat origin.txt" }),
      toolTurn("read", { path: "origin.txt" }),
      toolTurn("write", { path, content: "draft" }),
      toolTurn("edit", { path, edits: [{ oldText: "draft", newText: "final" }] }),
    ]);
    expect(results.filter(r => r.isError).map(toolResultText)).toEqual([]);
    for (const r of results.slice(0, 2)) expect(toolResultText(r)).toContain(`marker-${expected}`);
    expect(new Set(create.mock.calls.map(([id]) => id))).toEqual(new Set([f.ids[expected]]));
    expect(readFileSync(join(f.roots[expected], path), "utf8")).toBe("final");
    expect(existsSync(join(f.roots[expected === "hub" ? "laptop" : "hub"], path))).toBe(false);
  });

  it("publishes the requested computer's file, even when the Hub has the same relative path", async () => {
    const f = await pairedChat();
    const results = await f.run("hub", "请把 MacBook 上的 origin.txt 作为附件发送到这条对话里", [
      toolTurn("tool_search", { query: "kulo_publish_asset", limit: 1 }),
      toolTurn("kulo_publish_asset", { path: "origin.txt" }),
    ]);
    expect(results.some(r => r.isError)).toBe(false);
    expect(await f.attachment()).toBe("marker-laptop\n");
  });

  it("lets the model identify the file's computer on a follow-up without reusing an ambiguous path", async () => {
    const f = await pairedChat();
    const [read] = await f.run("laptop", "查一下 Mac mini 上的 origin.txt", [toolTurn("read", { path: "origin.txt" })]);
    expect(toolResultText(read)).toContain("marker-hub");
    const results = await f.run("laptop", "把刚才那份文件发给我", [
      toolTurn("tool_search", { query: "kulo_publish_asset", limit: 1 }),
      toolTurn("kulo_publish_asset", { path: "origin.txt" }),
      toolTurn("kulo_publish_asset", { path: "origin.txt", env_id: f.ids.hub }),
    ]);
    expect(results.map(r => !!r.isError)).toEqual([false, true, false]);
    expect(toolResultText(results[1])).toContain("env_id");
    expect(f.routeLine()).toContain(`Previous reference=${f.ids.hub}`);
    expect(await f.attachment()).toBe("marker-hub\n");
  });

  it("blocks a mismatched attachment reader before looking at the file", async () => {
    const f = await pairedChat();
    const env = f.env.createWorkerExecutionEnv(f.ids.hub, f.roots.hub, { readOnly: true });
    const read = vi.spyOn(env, "openBinaryReader");
    vi.spyOn(f.env, "createWorkerExecutionEnv").mockReturnValue(env);
    const results = await f.run("hub", "请发 MacBook 上的 origin.txt", [
      toolTurn("tool_search", { query: "kulo_publish_asset", limit: 1 }),
      toolTurn("kulo_publish_asset", { path: "origin.txt" }),
    ]);
    expect(results[1]?.isError).toBe(true);
    expect(toolResultText(results[1])).toContain("设备不一致");
    expect(read).not.toHaveBeenCalled();
  });

  it("shows the sender, Hub, selection and planned command device without opening a backend", async () => {
    const f = await pairedChat();
    const create = vi.spyOn(f.env, "createExecutionEnv");
    const [result] = await f.run("laptop", "检查 Mac mini 的运行环境", [toolTurn("kulo_status", { action: "environment" })]);
    expect(create).not.toHaveBeenCalled();
    expect(f.routeLine()).toContain(`Hub=${f.ids.hub}. Sender=${f.ids.laptop}. Selected=auto. read/write/edit/bash route=${f.ids.hub} (named)`);
    const { runtime } = JSON.parse(toolResultText(result));
    expect(runtime.target).toBe("auto");
    expect(runtime.routing).toEqual({ hub: f.ids.hub, sender: f.ids.laptop, selected: "auto",
      command: { envId: f.ids.hub, via: "named" } });
  });

  it("keeps a named offline computer unavailable for both the route preview and the tool", async () => {
    const f = await pairedChat();
    await f.disconnectLaptop();
    const create = vi.spyOn(f.env, "createExecutionEnv");
    const [status, cmd] = await f.run("hub", "检查 MacBook 上的工作区", [
      toolTurn("kulo_status", { action: "environment" }), toolTurn("bash", { command: "cat origin.txt" }),
    ]);
    expect(JSON.parse(toolResultText(status)).runtime.routing.command).toEqual({ blockedBy: "target_device_unavailable" });
    expect(f.routeLine()).toContain("read/write/edit/bash route=target_device_unavailable");
    expect(cmd?.isError).toBe(true);
    expect(toolResultText(cmd)).toContain(f.ids.laptop);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["offline sender", "offline target", "conflicting target", "wrong backend"])(
    "never runs commands or writes on another computer (%s)", async scenario => {
      const f = await pairedChat();
      if (scenario !== "offline sender") await f.selectLaptop();
      if (scenario.startsWith("offline")) await f.disconnectLaptop();
      const local = scenario === "wrong backend" ? f.env.createExecutionEnv(f.ids.hub, f.roots.hub) : undefined;
      const exec = local && vi.spyOn(local, "exec");
      const write = local && vi.spyOn(local, "writeFile");
      if (local) vi.spyOn(f.env, "createExecutionEnv").mockReturnValue(local);
      const sender = scenario === "offline sender" ? "laptop" : "hub";
      const message = scenario === "conflicting target" ? "检查 Mac mini 上的文件" :
        sender === "laptop" ? "检查这台电脑的文件" : "检查选定设备的文件";
      const receipts = await f.run(sender, message, [
        toolTurn("bash", { command: "echo test > command.txt" }),
        toolTurn("write", { path: "direct.txt", content: "test" }),
      ]);
      expect(receipts.map(r => r.isError)).toEqual([true, true]);
      if (local) {
        expect(exec).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        const errors = receipts.map(toolResultText);
        expect(errors.map(text => JSON.parse(text).code)).toEqual(["command_device_mismatch", "read_device_mismatch"]);
        for (const text of errors) {
          expect(text).toContain(f.ids.laptop);
          expect(text).toContain(f.ids.hub);
        }
      }
      for (const root of Object.values(f.roots)) {
        expect(existsSync(join(root, "command.txt"))).toBe(false);
        expect(existsSync(join(root, "direct.txt"))).toBe(false);
      }
    },
  );
});

const discoverHostAction = () => toolTurn("tool_search", { query: "kulo_host_action", limit: 1 });
const inspectComputer = (env_id: string) => toolTurn("kulo_host_action", {
  action: "inspect", env_id, scope: "ports", filter: "kulo-no-matching-test-port", limit: 1,
});

describe("Model-selected host diagnostics on paired computers", () => {
  it.each(["检查 Mac mini 和 MacBook 上的监听端口", "检查这台电脑和 Mac mini 上的监听端口", "两台电脑的监听端口都检查一下"])(
    "lets the model select each computer and gives separate receipts for %s", async message => {
    const f = await pairedChat();
    const rpc = vi.spyOn(f.env, "requestHostAction");
    const results = await f.run("laptop", message, [
      discoverHostAction(), inspectComputer(f.ids.hub), inspectComputer(f.ids.laptop),
    ]);
    expect(results.map(r => r.toolName)).toEqual(["tool_search", "kulo_host_action", "kulo_host_action"]);
    expect(results.some(r => r.isError)).toBe(false);
    expect(rpc.mock.calls.map(([id]) => id)).toEqual([f.ids.hub, f.ids.laptop]);
    // Keep host metadata and diagnostic rows out of assertion output.
    const receipts = results.slice(1).map(r => {
      const { envId, result } = JSON.parse(toolResultText(r));
      return [envId, result?.kind, result?.ok];
    });
    expect(receipts).toEqual([[f.ids.hub, "inspect", true], [f.ids.laptop, "inspect", true]]);
  });

  it("does not choose a single shell for a request about both computers", async () => {
    const f = await pairedChat();
    const create = vi.spyOn(f.env, "createExecutionEnv");
    const [result] = await f.run("laptop", "检查这台电脑和 Mac mini 的工作目录", [toolTurn("bash", { command: "pwd" })]);
    expect(result?.isError).toBe(true);
    expect(toolResultText(result)).toContain("env_id");
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a model's Hub override before either inspect or run reaches a laptop-bound chat's backend", async () => {
    const f = await pairedChat();
    await f.selectLaptop();
    const rpc = vi.spyOn(f.env, "requestHostAction").mockRejectedValue(new Error("Unexpected host action"));
    const results = await f.run("hub", "检查选定设备的状态", [
      discoverHostAction(), inspectComputer(f.ids.hub),
      toolTurn("kulo_host_action", { action: "run", env_id: f.ids.hub, summary: "检查工具状态", commands: ["echo check"] }),
    ]);
    expect(results.map(r => r.toolName)).toEqual(["tool_search", "kulo_host_action", "kulo_host_action"]);
    expect(results.map(r => !!r.isError)).toEqual([false, true, true]);
    expect(rpc).not.toHaveBeenCalled();
  });
});
