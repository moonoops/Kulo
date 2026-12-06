import { isAbsolute, join } from "node:path";
import fs from "node:fs";
import net from "node:net";
import { createServer } from "vite";

const check = (ok, msg) => { if (!ok) throw new Error(msg); };
const root = process.env.KULO_DESKTOP_DEV_ROOT, hub = new URL(process.env.KULO_DESKTOP_HUB_URL);
check(root && isAbsolute(root) && hub.protocol === "http:" && hub.hostname === "127.0.0.1" && hub.port &&
  !hub.username && !hub.password && hub.pathname === "/" && !hub.search && !hub.hash && process.send,
"开发服务器需要桌面客户端提供本机 Hub 地址。");

const proxy = () => ({
  target: hub.origin, changeOrigin: true, ws: true,
  configure(inst) {
    const fix = (out, inc) => { if (inc.headers.origin === `http://${inc.headers.host}`) out.setHeader("origin", hub.origin); };
    inst.on("proxyReq", fix); inst.on("proxyReqWs", fix);
  },
});
const portFile = join(process.env.KULO_DESKTOP_DATA_DIR, "vite-port");
function readPort() {
  try {
    const fd = fs.openSync(portFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const raw = fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, "utf8") : "";
      check(/^[0-9]{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535, "开发服务器端口文件无效。");
      return Number(raw);
    } finally { fs.closeSync(fd); }
  } catch (e) { if (e.code !== "ENOENT") throw e; return 0; }
}
const port = readPort() || await new Promise((res, rej) => {
  const probe = net.createServer().once("error", rej).listen(0, "127.0.0.1", () => {
    const addr = probe.address();
    probe.close((e) => (e ? rej(e) : !addr || typeof addr === "string" ? rej(new Error("无法分配开发服务器端口。")) : res(addr.port)));
  });
});
const hadPort = fs.existsSync(portFile);
const server = await createServer({
  root: join(root, "packages/web"), configFile: join(root, "packages/web/vite.config.ts"), clearScreen: false,
  server: { host: "127.0.0.1", port, strictPort: true, proxy: { "/api": proxy(), "/ws": proxy() }, fs: { strict: true } },
});
let stopping;
const stop = (code = 0) => (stopping ??= server.close().then(() => process.exit(code)).catch(() => process.exit(1)));
process.on("message", (m) => { if (m?.type === "shutdown") void stop(); });
for (const ev of ["disconnect", "SIGINT", "SIGTERM"]) process.once(ev, () => { void stop(); });
await server.listen();
const addr = server.httpServer.address();
check(addr && typeof addr !== "string", "开发服务器未能监听本机端口。");
if (!hadPort) { const tmp = `${portFile}.${process.pid}.tmp`; fs.writeFileSync(tmp, String(addr.port), { mode: 0o600, flag: "wx" }); fs.renameSync(tmp, portFile); }
process.send({ type: "ready", url: `http://127.0.0.1:${addr.port}` });
