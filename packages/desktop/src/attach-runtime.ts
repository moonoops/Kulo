import fs from "node:fs";
import { resolveDesktopRuntimePaths } from "./runtime-config.js";

export interface AttachedHostRuntime {
  url: string;
  token: string;
}

export interface AttachExternalHostDeps {
  readToken?: (tokenPath: string) => string | undefined;
  discover?: (stateDir: string, token: string) => Promise<{ url: URL } | undefined>;
}

function readExistingToken(tokenPath: string): string | undefined {
  let descriptor: number;
  try {
    descriptor = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    const ownerMismatch = process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid();
    if (!stat.isFile() || stat.size !== 64 || ownerMismatch) return undefined;
    const token = fs.readFileSync(descriptor, "utf8");
    return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Checks whether an external Kulo host runtime (e.g., `kulo host` / `kulo-host.service`)
 * is already serving this canonical data directory using the shared `runtime-token`.
 *
 * When present, the Electron GUI can attach directly to it without forking a duplicate
 * runtime, registering a Recovery process lease, or tearing down the external service on quit.
 */
export async function tryAttachExternalHostRuntime(
  dataDir: string,
  deps: AttachExternalHostDeps = {},
): Promise<AttachedHostRuntime | undefined> {
  const paths = resolveDesktopRuntimePaths(dataDir);
  const readToken = deps.readToken ?? readExistingToken;
  let token: string | undefined;
  try {
    token = readToken(paths.tokenPath);
  } catch {
    return undefined;
  }
  if (!token) return undefined;
  try {
    const discover = deps.discover ?? (await import("@kulo/env/local-instance")).discoverKuloRuntime;
    const running = await discover(paths.stateDir, token);
    if (!running) return undefined;
    return { url: running.url.origin, token };
  } catch {
    return undefined;
  }
}
