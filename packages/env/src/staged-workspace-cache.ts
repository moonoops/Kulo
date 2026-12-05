import fs from "node:fs";
import path from "node:path";
import type { WorkspaceManifest } from "./staged-workspace.js";

const MAX_STAGED_STAT_CACHES = 64;
const stagedStatCaches = new Map<string, WorkspaceManifest>();

function cacheKey(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function getStagedStatCache(stagedDir: string): WorkspaceManifest | undefined {
  const key = cacheKey(stagedDir);
  const cached = stagedStatCaches.get(key);
  if (!cached) return undefined;
  stagedStatCaches.delete(key);
  stagedStatCaches.set(key, cached);
  return cached;
}

export function setStagedStatCache(stagedDir: string, manifest: WorkspaceManifest): void {
  const key = cacheKey(stagedDir);
  stagedStatCaches.delete(key);
  stagedStatCaches.set(key, manifest);
  if (stagedStatCaches.size > MAX_STAGED_STAT_CACHES) {
    const oldest = stagedStatCaches.keys().next().value;
    if (oldest !== undefined) stagedStatCaches.delete(oldest);
  }
}

export function evictStagedStatCache(stagedDir: string): void {
  stagedStatCaches.delete(cacheKey(stagedDir));
  stagedStatCaches.delete(path.resolve(stagedDir));
}

export function buildParentDirSet(manifest: WorkspaceManifest): Set<string> {
  const parents = new Set<string>();
  for (const key in manifest) {
    if (!Object.hasOwn(manifest, key)) continue;
    let slash = key.indexOf("/");
    while (slash >= 0) {
      parents.add(key.slice(0, slash));
      slash = key.indexOf("/", slash + 1);
    }
  }
  return parents;
}
