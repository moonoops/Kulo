import type { ServerResponse } from "node:http";
import type { HubHttpRouteContext } from "./context.js";

export function createAssistantStream() {
  const clients = new Map<ServerResponse, NodeJS.Timeout>();
  let closed = false;

  function disconnect(res: ServerResponse): void {
    clearInterval(clients.get(res));
    clients.delete(res);
  }

  function write(res: ServerResponse, frame: string): void {
    if (!res.writableEnded && !res.destroyed) {
      try { res.write(frame); return; }
      catch { res.destroy(); }
    }
    disconnect(res);
  }

  return {
    broadcast(event: string, data: unknown): void {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const res of clients.keys()) write(res, frame);
    },
    async handleAssistantStreamRoute({ pathname, req, res, hub }: HubHttpRouteContext): Promise<boolean> {
      if (pathname !== "/api/assistant/stream" || req.method !== "GET") return false;
      res.setHeader("cache-control", "no-store");
      const initial = await hub.getAssistantItemsSnapshot();
      if (res.writableEnded || res.destroyed) return true;
      if (closed) { res.end(); return true; }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store, must-revalidate",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const heartbeat = setInterval(() => write(res, ": keepalive\n\n"), 20_000);
      clients.set(res, heartbeat.unref());
      res.once("close", () => disconnect(res));
      write(res, `event: assistant_items\ndata: ${JSON.stringify(initial)}\n\n`);
      return true;
    },
    close(): void {
      closed = true;
      for (const res of clients.keys()) {
        disconnect(res);
        res.end();
      }
    },
  };
}
