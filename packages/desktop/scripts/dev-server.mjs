import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import { createServer } from "vite";

const root = process.env.KULO_DESKTOP_DEV_ROOT;
const hub = new URL(process.env.KULO_DESKTOP_HUB_URL);
if (!root || !path.isAbsolute(root) || hub.protocol !== "http:" || hub.hostname !== "127.0.0.1" || !hub.port ||
    hub.username || hub.password || hub.pathname !== "/" || hub.search || hub.hash || !process.send) {
  throw new Error("开发服务器需要桌面客户端提供本机 Hub 地址。");
}

const proxy = () => ({
  target: hub.origin, changeOrigin: true, ws: true,
  configure(instance) {
    const fix = (out, inc) => { if (inc.headers.origin === `http://${inc.headers.host}`) out.setHeader("origin", hub.origin); };
    instance.on("proxyReq", fix);
    instance.on("proxyReqWs", fix);
  },
});

const portFile = path.join(process.env.KULO_DESKTOP_DATA_DIR, "vite-port");
let port = 0;
try {
  const fd = fs.openSync(portFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const saved = fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, "utf8") : "";
    if (!/^[0-9]{1,5}$/.test(saved) || Number(saved) < 1 || Number(saved) > 65535) throw new Error("开发服务器端口文件无效。");
    port = Number(saved);
  } finally { fs.closeSync(fd); }
} catch (e) { if (e.code !== "ENOENT") throw e; }

if (!port) {
  const probe = net.createServer();
  await new Promise((res, rej) => { probe.once("error", rej); probe.listen(0, "127.0.0.1", res); });
  const addr = probe.address();
  await new Promise((res, rej) => probe.close((e) => (e ? rej(e) : res())));
  if (!addr || typeof addr === "string") throw new Error("无法分配开发服务器端口。");
  port = addr.port;
}

const existing = fs.existsSync(portFile);
const server = await createServer({
  root: path.join(root, "packages/web"), configFile: path.join(root, "packages/web/vite.config.ts"), clearScreen: false,
  server: { host: "127.0.0.1", port, strictPort: true, proxy: { "/api": proxy(), "/ws": proxy() }, fs: { strict: true } },
});

let stopping;
const stop = (code = 0) => (stopping ??= server.close().then(() => process.exit(code)).catch(() => process.exit(1)));
process.on("message", (msg) => { if (msg?.type === "shutdown") void stop(); });
for (const ev of ["disconnect", "SIGINT", "SIGTERM"]) process.once(ev, () => { void stop(); });

await server.listen();
const addr = server.httpServer.address();
if (!addr || typeof addr === "string") throw new Error("开发服务器未能监听本机端口。");
if (!existing) {
  const tmp = `${portFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, String(addr.port), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, portFile);
}
process.send({ type: "ready", url: `http://127.0.0.1:${addr.port}` });
