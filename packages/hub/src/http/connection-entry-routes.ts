import fs from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { renderPeerInstaller } from "@kulo/env";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";

function notFound(res: ServerResponse): true {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end("Not Found");
  return true;
}

export function handleConnectionEntryRoutes(
  req: IncomingMessage, res: ServerResponse, pathname: string,
  options: {
    viaMobileConnector: boolean;
    devices: Pick<DeviceInterconnectionManager, "hubId" | "enabled" | "hasPendingComputerInvitations">;
    streamStaticFile: (file: string, res: ServerResponse, headers: OutgoingHttpHeaders) => void;
  },
): boolean {
  const { devices, viaMobileConnector } = options;
  const requestedHub = req.headers["x-kulo-hub-id"];
  if (req.method === "GET" && pathname === "/api/mobile/info" && requestedHub !== undefined && requestedHub !== devices.hubId) {
    return notFound(res);
  }
  if (viaMobileConnector && ((req.method === "GET" && pathname === "/api/health") ||
    pathname === "/api/internal/memory-llm" || pathname.startsWith("/api/internal/memory-llm/"))) {
    return notFound(res);
  }
  const asset = req.method === "GET" && /^\/(?:api\/)?connect\/(install\.sh|install\.ps1|peer\.mjs)$/.exec(pathname)?.[1];
  if (!asset) return false;
  if (viaMobileConnector && !devices.hasPendingComputerInvitations()) return notFound(res);
  if (!devices.enabled) throw new DeviceConnectionError("设备互联已关闭。", 403);
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (asset === "peer.mjs") {
    const bundle = fileURLToPath(new URL("../../../env/dist/peer.mjs", import.meta.url));
    if (!fs.existsSync(bundle)) throw new DeviceConnectionError("设备接入程序尚未构建，请先运行 pnpm build。", 503);
    options.streamStaticFile(bundle, res, { ...headers, "content-type": "application/javascript; charset=utf-8", "referrer-policy": "no-referrer" });
  } else {
    const script = renderPeerInstaller(asset === "install.sh" ? "posix" : "powershell");
    res.writeHead(200, { ...headers, "content-type": "text/plain; charset=utf-8" });
    // The connector only forwards /api/ paths, including the installer's subsequent download.
    res.end(pathname.startsWith("/api/") ? script.replaceAll("/connect/peer.mjs", "/api/connect/peer.mjs") : script);
  }
  return true;
}
