import { join } from "node:path";
import type { Socket } from "node:net";

// One short-lived local conversation per proposal. Dropping either endpoint
// cancels the pending review or the active lab, never reconnects or replays.
export const trialSocketPath = (dataDir: string) => join(dataDir, "staging", "evolver.sock");

export function trialChannel(socket: Socket): {
  signal: AbortSignal;
  close(): void;
  read(): Promise<unknown>;
  send(message: unknown): void;
} {
  const abort = new AbortController();
  const close = () => { abort.abort(); socket.destroy(); };
  socket.on("error", close).once("end", close).once("close", close);
  socket.setTimeout(20 * 60_000, close);
  const messages = (async function* () {
    let rest = "";
    socket.setEncoding("utf8");
    for await (const chunk of socket) {
      rest += chunk;
      if (rest.length > 5 * 1024 * 1024) throw new Error("试验请求过大。");
      let pos;
      while ((pos = rest.indexOf("\n")) !== -1) {
        const line = rest.slice(0, pos);
        rest = rest.slice(pos + 1);
        yield JSON.parse(line) as unknown;
      }
    }
  })();
  return {
    signal: abort.signal,
    close,
    async read() {
      const row = await messages.next();
      if (row.done) throw new Error("试验控制端已断开。");
      return row.value;
    },
    send(message: unknown) {
      abort.signal.throwIfAborted();
      socket.write(JSON.stringify(message) + "\n");
    },
  };
}
