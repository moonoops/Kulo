import http from "node:http";
import { createModelDeadline, MODEL_TIMEOUTS } from "@kulo/protocol";

type Options = {
  bearerToken?: string; signal?: AbortSignal; timeoutMs?: number; onFirstResponse?: () => void;
};

function loopbackRequest(
  port: number, reqPath: string, method: "GET" | "POST", opts: Options & { body?: unknown },
): Promise<{ status: number; body: string }> {
  // This endpoint buffers the entire answer. Socket silence while the model
  // loads or thinks is expected, so only limit setup and the overall request.
  const timer = createModelDeadline(opts.signal);
  const { signal } = timer;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    signal.throwIfAborted();
    const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : undefined;
    const headers: Record<string, string> = {
      ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
      ...(opts.bearerToken ? { authorization: `Bearer ${opts.bearerToken}` } : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      if (method === "GET") { res.resume(); return resolve({ status: res.statusCode ?? 0, body: "" }); }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => {
        if (!total && c.length) opts.onFirstResponse?.();
        if ((total += c.length) > 256 * 1024) req.destroy(new Error("local_model_response_too_large"));
        else chunks.push(c);
      });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    const expire = (code: string) => req.destroy(Object.assign(new Error(code), { code, name: "TimeoutError" }));
    const connect = setTimeout(() => expire("connect_timeout"), MODEL_TIMEOUTS.connectMs).unref();
    const cap = opts.timeoutMs ? setTimeout(() => expire("total_timeout"), opts.timeoutMs).unref() : undefined;
    const onAbort = () => { reject(signal.reason); req.destroy(); };
    signal.addEventListener("abort", onAbort, { once: true });
    req.once("socket", socket => {
      if (socket.connecting) socket.once("connect", () => clearTimeout(connect));
      else clearTimeout(connect);
    });
    req.once("error", reject);
    req.once("close", () => {
      clearTimeout(cap);
      clearTimeout(connect);
      signal.removeEventListener("abort", onAbort);
    });
    req.end(payload);
  }).finally(() => timer.dispose());
}

export const loopbackJsonPost = (port: number, reqPath: string, body: unknown, opts: Options = {}) =>
  loopbackRequest(port, reqPath, "POST", { ...opts, body });

export const loopbackHealthCheck = (port: number, bearerToken?: string, remainingMs = 1_500) =>
  loopbackRequest(port, "/v1/models", "GET", { bearerToken, timeoutMs: Math.max(1, Math.min(1_500, remainingMs)) })
    .then((r) => r.status >= 200 && r.status < 400).catch(() => false);
