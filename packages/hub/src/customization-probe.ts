import path from "node:path";
import fs from "node:fs";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { redactDiagnosticText } from "@kulo/recovery";

const ENV_KEYS = [
  "PATH", "HOME", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
];
function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function probeCustomizationPayload(
  opts: { payloadRoot: string; runtimeEntry: string; webDir: string; dataDir: string; timeoutMs?: number },
): Promise<void> {
  const payloadRoot = fs.realpathSync(opts.payloadRoot);
  const dataDir = fs.realpathSync(opts.dataDir);
  if (
    !inside(payloadRoot, path.resolve(payloadRoot, opts.runtimeEntry))
    || !inside(payloadRoot, path.resolve(payloadRoot, opts.webDir))
    || inside(payloadRoot, dataDir) || inside(dataDir, payloadRoot)
  ) throw new Error("候选运行验证路径无效。");
  const scratch = fs.mkdtempSync(path.join(dataDir, "desktop-"));
  try {
    await checkDesktop(payloadRoot, scratch, opts);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function checkDesktop(payloadRoot: string, dataDir: string, opts: { runtimeEntry: string; webDir: string; timeoutMs?: number }) {
  const entry = pathToFileURL(path.join(payloadRoot, opts.runtimeEntry)).href;
  const child = fork(fileURLToPath(import.meta.url), ["--probe-runtime", entry], {
    cwd: dataDir, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      ...Object.fromEntries(ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      KULO_DESKTOP_DATA_DIR: dataDir, KULO_DESKTOP_WEB_DIR: path.join(payloadRoot, opts.webDir),
    },
  });
  child.stderr?.resume();
  let settled = false;
  const exited = new Promise<void>((res) => child.once("exit", () => res()));
  const ready = await new Promise<{ url: string; token: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error("候选运行验证启动超时。"));
    }, opts.timeoutMs ?? 90_000);
    const done = () => {
      settled = true;
      clearTimeout(timer);
    };
    const failEvent = (msg: string) => () => {
      if (settled) return;
      done();
      reject(new Error(msg));
    };
    child.once("error", failEvent("候选运行验证无法启动。"));
    child.once("exit", failEvent("候选后台在就绪前退出。"));
    child.on("message", (raw: unknown) => {
      if (settled || !raw || typeof raw !== "object") return;
      const m = raw as { type?: unknown; url?: unknown; token?: unknown; message?: unknown };
      if (m.type === "data-unlock") return failEvent("候选后台请求解锁，已停止空目录验证。")();
      if (m.type === "error") {
        const detail = typeof m.message === "string" ? redactDiagnosticText(m.message.slice(0, 16 * 1024)).slice(0, 2000) : "";
        done();
        reject(new Error(`候选后台报告启动失败。${detail ? ` ${detail}` : ""}`));
        return;
      }
      if (m.type !== "ready" || typeof m.url !== "string" || typeof m.token !== "string" || !/^[a-f0-9]{64}$/.test(m.token)) return;
      let url: URL;
      try {
        url = new URL(m.url);
      } catch {
        return;
      }
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return;
      done();
      resolve({ url: url.origin, token: m.token });
    });
  }).catch(async (e) => {
    child.kill("SIGKILL");
    await exited;
    throw e;
  });
  try {
    const req = async (target: string) => {
      const res = await fetch(new URL(target, ready.url), {
        headers: { Authorization: `Bearer ${ready.token}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error("候选必要接口验证失败。");
      }
      return res;
    };
    const settings = await (await req("/api/settings")).json() as { blocks?: unknown };
    if (!settings || typeof settings !== "object" || !settings.blocks) throw new Error("候选配置接口格式无效。");
    const res = await req("/");
    if (!res.headers.get("content-type")?.includes("text/html")) throw new Error("候选页面类型无效。");
    const html = await res.text();
    if (html.length > 2 * 1024 * 1024 || !/<[^>]+\bid=["']root["']/.test(html)) throw new Error("候选页面缺少应用挂载入口。");
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]!);
    if (!scripts.length) throw new Error("候选页面缺少构建脚本。");
    for (const s of scripts.slice(0, 20)) {
      const asset = new URL(s, ready.url);
      if (asset.origin !== ready.url) throw new Error("候选脚本不属于本机应用。");
      if (!(await (await req(asset.pathname + asset.search)).text()).trim()) throw new Error("候选脚本为空。");
    }
  } finally {
    if (child.connected) child.send({ type: "shutdown" }, () => {});
    else child.kill("SIGTERM");
    const shutdown = setTimeout(() => child.kill("SIGKILL"), 15_000);
    try {
      await exited;
    } finally {
      clearTimeout(shutdown);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , payloadRoot, runtimeEntry, webDir, dataDir] = process.argv;
  if (process.send && payloadRoot === "--probe-runtime" && runtimeEntry) {
    // Only this disposable child supplies a store. Normal desktop startup
    // still uses the system key store and its interactive unlock flow.
    const { runDesktopRuntime } = await import(runtimeEntry);
    const keys = new Map<string, Buffer>();
    await runDesktopRuntime({ keyStore: {
      async getOrCreateKey(namespace: string, create = true) {
        if (create && !keys.has(namespace)) keys.set(namespace, randomBytes(32));
        const key = keys.get(namespace);
        if (!key) throw new Error("临时验证密钥不存在。");
        return Buffer.from(key);
      },
    } });
  } else {
    if (!payloadRoot || !runtimeEntry || !webDir || !dataDir) throw new Error("缺少候选验证参数。");
    await probeCustomizationPayload({ payloadRoot, runtimeEntry, webDir, dataDir });
  }
}
