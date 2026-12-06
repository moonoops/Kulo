import readline from "node:readline";
import WebSocket from "ws";
import { createPinnedWebSocket } from "@kulo/env";
import type { ChatDisplayItem, ClientToHubMessage, EnvNodeDescriptor, HubToClientMessage, SlotSummary, TicketCardView } from "@kulo/protocol";

export interface TuiChatOptions { wsUrl: string; authToken?: string; spkiSHA256?: string; onExit?: () => Promise<void> | void }

export async function runTuiChatClient(opts: TuiChatOptions): Promise<void> {
  const headers = opts.authToken ? { Authorization: `Bearer ${opts.authToken}` } : undefined;
  const ws = opts.spkiSHA256 !== undefined && new URL(opts.wsUrl).protocol === "wss:"
    ? createPinnedWebSocket(opts.wsUrl, { expectedSpkiSHA256: opts.spkiSHA256, headers })
    : new WebSocket(opts.wsUrl, { headers, followRedirects: false });
  let lastId = 0, rootId: number | undefined, slots: SlotSummary | null = null;
  let tickets: TicketCardView[] = [], envs: EnvNodeDescriptor[] = [];

  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "\x1b[36mkulo>\x1b[0m " });
  const print = (line: string) => {
    readline.clearLine(process.stdout, 0); readline.cursorTo(process.stdout, 0);
    process.stdout.write(`${line}\n`); rl.prompt(true);
  };
  const syncRoot = (next: number | undefined, announce: boolean): boolean => {
    if (next === undefined) return true;
    if (rootId !== undefined && next !== rootId) {
      if (!announce && next < rootId) return false;
      lastId = 0;
      if (announce) print("\x1b[36m[系统] 主对话已归档并开启新对话。\x1b[0m");
    }
    rootId = next;
    return true;
  };
  const render = (items: ChatDisplayItem[], init = false) => {
    for (const m of items) {
      if (m.id <= lastId) continue;
      lastId = m.id;
      if (init && m.role === "user") print(`\x1b[90m[你] ${m.text}\x1b[0m`);
      else if (m.role === "assistant") {
        if (m.toolCalls?.length) print(`\x1b[90m  ↳ 调用工具: ${m.toolCalls.map((t) => t.name).join(", ")}\x1b[0m`);
        if (m.text) print(`\x1b[32mKulo:\x1b[0m ${m.text}`);
      } else if (m.role === "relay") print(`\x1b[33m⚡ 后台回执: ${m.text}\x1b[0m`);
    }
  };
  const rootOf = (ts: ReadonlyArray<{ id: string; conversationId?: number }>) => ts.find((t) => t.id === "root")?.conversationId;

  ws.on("message", (raw) => {
    let msg: HubToClientMessage;
    try { msg = JSON.parse(raw.toString("utf8")) as HubToClientMessage; } catch { return; }
    if (msg.type === "hub.snapshot") {
      syncRoot(msg.activeConversationId ?? rootOf(msg.topics), true);
      ({ tickets, slots, envs } = msg); render(msg.messages, true);
    } else if (msg.type === "hub.topics") syncRoot(rootOf(msg.topics), true);
    else if (msg.type === "hub.messages") { if (syncRoot(msg.conversationId, false)) render(msg.messages); }
    else if (msg.type === "hub.tickets") ({ tickets, slots } = msg);
    else if (msg.type === "hub.envs") envs = msg.envs;
    else if (msg.type === "hub.error") print(`\x1b[31m[错误] ${msg.message}\x1b[0m`);
  });

  const send = (p: ClientToHubMessage) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(p)); };
  const ref = () => (rootId !== undefined ? { expectedConversationId: rootId } : {});
  process.stdout.write("\n\x1b[1m已连接 Kulo 准全双工终端\x1b[0m（命令: /tickets, /envs, /steer <ID> <内容>, /stop <ID>, /quit）\n\n");
  rl.prompt();

  rl.on("line", async (raw) => {
    const line = raw.trim();
    if (!line) return rl.prompt();
    if (line === "/quit" || line === "/exit") { rl.close(); ws.close(); await opts.onExit?.(); process.exit(0); }
    if (line === "/tickets") {
      if (slots) console.log(`\nWorker 并发: ${slots.used}/${slots.max} | 排队 ${slots.queuedCount}`);
      console.log(!tickets.length ? "暂无工单。\n" : tickets.map((t) => {
        const note = t.latestReport?.question ? `⚠️ 待确认: ${t.latestReport.question}` : t.latestReport?.summary ?? t.userSummary ?? "";
        return `  • [${t.id}] (${t.status}) ${t.title} — ${t.roleLabel} @ ${t.envId}${note ? ` | ${note}` : ""}`;
      }).join("\n") + "\n");
    } else if (line === "/envs") {
      console.log("\n已注册节点:\n" + envs.map((e) => `  • ${e.id} (${e.online ? "online" : "offline"}) — ${e.name} [${e.platform}/${e.arch}] root=${e.rootDir}`).join("\n") + "\n");
    } else if (line.startsWith("/steer ")) {
      const rest = line.slice(7).trim(), sp = rest.indexOf(" ");
      if (sp <= 0) console.log("用法: /steer <ticketId> <补充引导内容>");
      else {
        const ticketId = rest.slice(0, sp).trim();
        send({ type: "ticket.steer", ticketId, text: rest.slice(sp + 1).trim(), commandId: `cli-steer-${Date.now()}` });
        console.log(`已向 ${ticketId} 发送步间引导。`);
      }
    } else if (line.startsWith("/stop ")) {
      const ticketId = line.slice(6).trim();
      if (ticketId) { send({ type: "ticket.stop", ticketId, reason: "Stopped from CLI" }); console.log(`已发送急停指令: ${ticketId}`); }
    } else if (line === "/abort") send({ type: "chat.abort", topicId: "root", ...ref() });
    else send({ type: "chat.send", topicId: "root", content: line, requestId: `cli-${Date.now()}`, ...ref() });
    rl.prompt();
  });
}
