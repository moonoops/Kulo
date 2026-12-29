import fs from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fail, isPlainDir, isPlainFile } from "./manifest.js";

// Match LocalInstanceOwner without loading the Hub or reading its endpoint credentials.
// Keep the same SQLite reservations until the version change has finished.
export async function withRuntimeStopped<T>(dataDir: string, action: () => Promise<T>): Promise<T> {
  const hub = join(dataDir, "hub");
  const state = fs.lstatSync(hub, { throwIfNoEntry: false });
  if (!state) return action();
  if (!isPlainDir(state)) fail("invalid_runtime_status", "无法确认主机运行目录。");
  const { DatabaseSync } = await import("node:sqlite");
  const locks: DatabaseSync[] = [];
  try {
    for (const name of ["kulo-runtime", "hub"]) {
      const file = join(hub, name + "-owner.sqlite");
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st && (!isPlainFile(st) || st.nlink !== 1)) fail("invalid_runtime_status", "主机运行锁无效。");
      const lock = new DatabaseSync(file);
      locks.push(lock);
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch (e) {
        if ((e as { errcode?: number }).errcode === 5) fail("runtime_active", "Kulo 主机服务仍在运行，请先正常退出。");
        throw e;
      }
    }
    return await action();
  } finally {
    for (const lock of locks.reverse()) lock.close();
  }
}
