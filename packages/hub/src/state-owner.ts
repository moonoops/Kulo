import { discoverLocalInstance, LocalInstanceInUseError, LocalInstanceOwner } from "@kulo/env";

export class HubStateInUseError extends Error {
  constructor(readonly stateDir: string) { super("这份 Kulo 数据已在运行。使用 open 可以打开已有的 Kulo。"); }
}
export const HubStateOwner = {
  acquire(directory: string): LocalInstanceOwner {
    try { return LocalInstanceOwner.acquire({ directory, name: "hub" }, "Kulo Hub 已在运行。"); } catch (e) {
      if (e instanceof LocalInstanceInUseError) throw new HubStateInUseError(e.directory);
      throw e;
    }
  },
};
export type HubStateOwner = LocalInstanceOwner;
export const findRunningHub = async (stateDir: string, token?: string, timeoutMs?: number) =>
  (await discoverLocalInstance({ directory: stateDir, name: "hub" }, "/api/health", token, timeoutMs))?.url;
