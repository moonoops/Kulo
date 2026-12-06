import http from "node:http";

export const MCP_APP_SANDBOX_PATH = "/mcp-app-sandbox";

const MAX_ALLOWED_HOST_ORIGINS = 16;
const BASE_SANDBOX_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data:", "font-src data:", "connect-src 'none'",
  "form-action 'none'", "object-src 'none'", "base-uri 'none'",
];
export const MCP_APP_INNER_SANDBOX_CSP = [...BASE_SANDBOX_CSP, "frame-src 'none'"].join("; ");

export function normalizeAllowedHostOrigin(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return undefined;
  const parsed = URL.parse(trimmed);
  return parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password
    ? parsed.origin : undefined;
}

export const buildMcpAppSandboxProxyCsp = (allowedHostOrigins: readonly string[]): string =>
  [...BASE_SANDBOX_CSP, `frame-ancestors ${allowedHostOrigins.length ? allowedHostOrigins.join(" ") : "'none'"}`].join("; ");

/** Static zero-credential cross-origin outer sandbox proxy HTML aligned with MCP Apps 2026-01-26. */
export function buildMcpAppSandboxProxyHtml(allowedHostOrigins: readonly string[]): string {
  const hosts = JSON.stringify([...allowedHostOrigins]).replace(/</g, "\\u003c");
  const innerCsp = JSON.stringify(MCP_APP_INNER_SANDBOX_CSP).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="referrer" content="no-referrer" /><title>Kulo MCP App Sandbox</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}#kulo-mcp-app-inner{display:block;width:100%;height:100%;border:0;background:transparent}</style>
</head><body><script>(()=>{
"use strict";
const H=new Set(${hosts}),C=${innerCsp},M=new Set(["ui/initialize","ui/notifications/initialized","ui/notifications/size-changed","tools/call"]);
let ho=null,f=null;
const esc=v=>String(v).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;");
const addCsp=h=>{const m='<meta http-equiv="Content-Security-Policy" content="'+esc(C)+'">';return /<head\\b[^>]*>/i.test(h)?h.replace(/<head\\b[^>]*>/i,x=>x+m):"<!doctype html><html><head>"+m+"</head><body>"+h+"</body></html>";};
const mount=h=>{if(f){f.remove();f=null;}const frame=document.createElement("iframe");frame.id="kulo-mcp-app-inner";frame.setAttribute("sandbox", "allow-scripts");frame.setAttribute("referrerpolicy", "no-referrer");frame.srcdoc=addCsp(h);document.body.appendChild(frame);f=frame;};
window.addEventListener("message",ev=>{
  const d=ev.data;if(!d||typeof d!=="object"||d.jsonrpc!=="2.0")return;
  if(ev.source===window.parent&&H.has(ev.origin)){ho=ev.origin;if(d.method==="ui/notifications/sandbox-resource-ready")return mount(d.params&&typeof d.params.html==="string"?d.params.html:"");if(f&&f.contentWindow)f.contentWindow.postMessage(d,"*");return;}
  if(f&&ev.source===f.contentWindow&&ho){if(typeof d.method==="string"&&!M.has(d.method)){if(d.id!==undefined)f.contentWindow.postMessage({jsonrpc:"2.0",id:d.id,error:{code:-32601,message:"Method not supported in read-only inline MCP App sandbox"}},"*");return;}window.parent.postMessage(d,ho);}
});
if(window.parent&&window.parent!==window){for(const o of H){try{window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/sandbox-proxy-ready",params:{}},o);}catch{}}}
})();</script></body></html>`;
}

export interface McpAppSandboxProxyServer {
  readonly origin: string; readonly url: string; readonly port: number;
  allowHostOrigin(origin: string): boolean; getAllowedHostOrigins(): string[]; close(): Promise<void>;
}
export interface McpAppSandboxProxyOptions { host?: string; port?: number; allowedHostOrigins?: readonly string[] }

const BASE_HEADERS: http.OutgoingHttpHeaders = {
  "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
};
const sendPlain = (res: http.ServerResponse, status: number, body: string) => {
  res.writeHead(status, { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" });
  res.end(body);
};

export async function startMcpAppSandboxProxyServer(options: McpAppSandboxProxyOptions = {}): Promise<McpAppSandboxProxyServer> {
  const bindHost = options.host ?? "127.0.0.1";
  const allowedHosts = new Set<string>();
  let proxyOrigin = "";
  const addOrigin = (raw: string): boolean => {
    const normalized = normalizeAllowedHostOrigin(raw);
    if (!normalized || (proxyOrigin && normalized === proxyOrigin)) return false;
    if (allowedHosts.has(normalized)) return true;
    if (allowedHosts.size >= MAX_ALLOWED_HOST_ORIGINS) return false;
    allowedHosts.add(normalized);
    return true;
  };
  for (const c of options.allowedHostOrigins ?? []) addOrigin(c);

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return sendPlain(res, 405, "Method Not Allowed");
    const parsed = URL.parse(req.url ?? "/", proxyOrigin || "http://127.0.0.1");
    if (!parsed) return sendPlain(res, 400, "Bad Request");
    if (parsed.search) return sendPlain(res, 400, "Query parameters are forbidden on MCP App sandbox proxy");
    if (parsed.pathname !== MCP_APP_SANDBOX_PATH) return sendPlain(res, 404, "Not Found");
    const hostList = [...allowedHosts].sort();
    res.writeHead(200, {
      ...BASE_HEADERS, "content-type": "text/html; charset=utf-8", "cross-origin-resource-policy": "cross-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      "content-security-policy": buildMcpAppSandboxProxyCsp(hostList),
    });
    res.end(method === "HEAD" ? undefined : buildMcpAppSandboxProxyHtml(hostList));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to resolve MCP App sandbox proxy port");
  }
  proxyOrigin = `http://${bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost}:${addr.port}`;
  allowedHosts.delete(proxyOrigin);

  return {
    origin: proxyOrigin, url: `${proxyOrigin}${MCP_APP_SANDBOX_PATH}`, port: addr.port,
    allowHostOrigin: addOrigin, getAllowedHostOrigins: () => [...allowedHosts].sort(),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
