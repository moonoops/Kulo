import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** Hub-only tools remain usable while the project's device or directory is unavailable. */
export function lazyProjectEnvironment(id: string, cwd: string, resolve: () => Promise<ExecutionEnv>): ExecutionEnv {
  return new Proxy({ id, cwd } as ExecutionEnv, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || prop === "then") return undefined;
      return async (...args: unknown[]) => {
        const env = await resolve();
        const fn = Reflect.get(env, prop);
        if (typeof fn !== "function") throw new Error(`Unknown project environment operation: ${prop}`);
        return Reflect.apply(fn, env, args);
      };
    },
  });
}
