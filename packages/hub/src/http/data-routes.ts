import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { ARCHIVE_LIMIT } from "../data-archive.js";
import { KEY_SIZE } from "../data-key.js";
import type { DataRestart } from "../data-protection.js";
import { KuloHttpError } from "../core/errors.js";
import { noStore, type HubHttpRouteContext } from "./context.js";

const prefix = "/api/data/";
const invalid = () => new KuloHttpError(400, "invalid_transfer", "文件格式或大小不正确，请重新选择。");
const busy = () => new KuloHttpError(409, "data_in_use", "正在处理任务或切换主机，请稍后再试。");
const binary = (ctx: HubHttpRouteContext, size: number, filename: string) => {
  ctx.res.writeHead(200, {
    "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
    "content-length": size, "content-disposition": 'attachment; filename="' + filename + '"',
  });
};

// The key occupies a bounded prefix; only encrypted archive bytes reach disk.
async function receive(c: HubHttpRouteContext, filename?: string) {
  const size = Number(c.req.headers["content-length"]);
  if (c.req.headers["content-type"] !== "application/octet-stream" || !Number.isSafeInteger(size) ||
    (filename ? size <= KEY_SIZE || size > ARCHIVE_LIMIT + KEY_SIZE : size !== KEY_SIZE)) throw invalid();
  const key = Buffer.alloc(KEY_SIZE);
  let offset = 0;
  const out = filename && await fs.promises.open(filename, "wx", 0o600);
  try {
    for await (const chunk of c.req) {
      if (!Buffer.isBuffer(chunk) || offset + chunk.length > size) throw invalid();
      const n = Math.min(chunk.length, Math.max(0, KEY_SIZE - offset));
      if (n) {
        chunk.copy(key, offset, 0, n);
        chunk.fill(0, 0, n);
      }
      offset += chunk.length;
      if (n < chunk.length && out) await out.writeFile(chunk.subarray(n));
    }
    if (offset !== size) throw invalid();
    return key;
  } catch (err) { key.fill(0); throw err; }
  finally { if (out) await out.close(); }
}

async function quiesce({ hub }: HubHttpRouteContext) {
  if (hub.isHandoverBarrierActive) throw busy();
  hub.beginHandoverBarrier(null);
  try {
    if ((await hub.inspectActiveWorkForHandover()).busy) throw busy();
  } catch (error) { hub.releaseHandoverBarrier(); throw error; }
}

export async function handleDataRoutes(c: HubHttpRouteContext, restart?: DataRestart) {
  if (!c.pathname.startsWith(prefix)) return false;
  noStore(c.res);
  const { hub, authority, req, res } = c;
  const principal = authority.principalId;
  // Hub 负责执行；本机或已安全配对的 PC/Mac 均可发起。手机、手表、SSH 节点无权操作。
  if (!principal || !authority.hasSecureOwnerTransport || authority.isMobilePrincipal || authority.isSshPrincipal || c.parsedUrl.search) {
    throw new KuloHttpError(403, "data_forbidden", "请在主机或已安全连接的授权电脑上操作。");
  }
  const data = hub.dataProtection;
  const action = c.pathname.slice(prefix.length);
  if (!data) throw new KuloHttpError(409, "data_unavailable", "当前主机未启用加密存储。");
  const send = (value: unknown, code = 200) => { c.sendJson(res, code, value); return true; };
  if (data.awaitingCommit) return send({ error: "正在完成数据恢复，请稍候。" }, 503);
  if (req.method === "GET" && action === "status") {
    if (hub.isHandoverBarrierActive) return send({ error: "主机正在切换，请稍候。" }, 503);
    return send({ ...data.status(), canRestore: !!restart });
  }
  if (req.method !== "POST") return false;
  const input = () => c.readJsonObject(req, 1024);
  try {
    if (action === "backup") {
      const { version } = await input();
      if (typeof version !== "string") throw invalid();
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      // The file is immutable once sealed. The client may start another request
      // as soon as the last bytes arrive, before pipeline has finished cleanup.
      const snapshot = await data.exclusive(async () => {
        await quiesce(c);
        try { return await data.backup(version, controller.signal); }
        finally { hub.releaseHandoverBarrier(); }
      });
      try {
        binary(c, fs.statSync(snapshot.file).size, "Kulo.kulobackup");
        await pipeline(fs.createReadStream(snapshot.file), res);
        return true;
      } finally { snapshot.dispose(); }
    }
    return await data.exclusive(async () => {
      if (action === "key/start") {
        const { rotate, version } = await input();
        if (typeof rotate !== "boolean" || typeof version !== "string") throw invalid();
        const bytes = data.beginKey(principal, rotate, version);
        binary(c, bytes.length, "Kulo.kulokey");
        res.once("close", () => {
          bytes.fill(0);
          if (!res.writableFinished) data.cancelKey(principal);
        });
        res.end(bytes);
        return true;
      }
      if (action === "key/confirm") {
        const file = await receive(c);
        try { return send(await data.confirmKey(principal, file)); }
        finally { file.fill(0); }
      }
      if (action === "key/cancel") {
        await input();
        data.cancelKey(principal);
        return send({ ok: true });
      }
      if (action.startsWith("restore/") && !restart) throw new KuloHttpError(409, "restore_unavailable", "此主机当前无法重启以恢复数据。");
      if (action === "restore/verify") {
        const result = await data.verify(principal, file => receive(c, file));
        if (res.destroyed) data.cancelRestore(principal, result.ticket);
        else send(result);
        return true;
      }
      if (action === "restore/cancel") {
        const { ticket } = await input();
        if (typeof ticket !== "string" || !ticket) throw invalid();
        data.cancelRestore(principal, ticket);
        return send({ ok: true });
      }
      if (action === "restore/commit" && restart) {
        const { ticket, overwrite } = await input();
        if (typeof ticket !== "string" || overwrite !== true) throw invalid();
        await quiesce(c);
        try {
          if (res.destroyed) throw invalid();
          const target = data.takeRestore(principal, ticket);
          res.once("finish", () => { setImmediate(() => void data.restart(target, restart)); });
          res.once("close", () => {
            if (!res.writableFinished) {
              hub.releaseHandoverBarrier();
              fs.rmSync(target.stage, { recursive: true, force: true });
            }
          });
          return send({ ticket }, 202);
        } catch (error) { hub.releaseHandoverBarrier(); throw error; }
      }
      return false;
    });
  } catch (error) {
    if (res.headersSent || res.destroyed) { res.destroy(); return true; }
    if (error instanceof KuloHttpError) return send({ code: error.code, error: error.message }, error.status);
    throw new KuloHttpError(500, "data_failed", "无法完成操作，请检查系统密钥服务和磁盘空间后重试。");
  }
}
