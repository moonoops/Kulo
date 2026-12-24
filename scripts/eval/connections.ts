import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LocalConnectionVault, type ConnectionVaultKeyStore } from "../../packages/hub/src/connection-vault.js";
import { KuloConnections } from "../../packages/hub/src/connections.js";
import type { KuloHub } from "../../packages/hub/src/hub.js";
import { digest } from "./contracts.js";
import type { Recorder } from "./recordings.js";

/** All connections end here. The local document is append-only so duplicate writes are visible after restart. */
export function replayConnections(root: string, keyStore: ConnectionVaultKeyStore, rec: Recorder) {
  const deny = async (): Promise<never> => { throw new Error("Disallowed connector operation"); };
  const stateDir = path.join(root, "state");
  const target = rec.evidence.target ??= { actions: [] };
  const document = path.join(root, "document.jsonl");
  const recorded = path.join(root, "actions.jsonl");
  return new KuloConnections({
    stateDir, vault: new LocalConnectionVault({ stateDir, keyStore }),
    executor: {
      scan: deny, trust: deny,
      async execute(_connection, _secrets, op) {
        if (op.kind !== "http") return deny();
        if (op.method === "GET") return { kind: "http", status: 200, output: "ready" };
        if (op.method !== "POST" || op.path !== "/action" || !op.body) return deny();
        const call = JSON.parse(op.body);
        const plan = rec.task.input;
        if (plan.kind !== "actions" || target.actions.length >= plan.calls.length ||
          JSON.stringify(plan.calls[target.actions.length]) !== op.body) return deny();
        target.actions.push(call.fn);
        if (rec.task.source === "appworld") {
          fs.appendFileSync(recorded, op.body + "\n", { mode: 0o600 });
          return { kind: "http", status: 202, output: "queued" };
        }
        if (call.fn === "documents.read") {
          target.read = true;
          return { kind: "http", status: 200, output: fs.readFileSync(document, "utf8") };
        }
        const args = JSON.parse(call.args);
        if (call.fn !== "documents.append" || typeof args.text !== "string") return deny();
        fs.appendFileSync(document, JSON.stringify(args.text) + "\n", { mode: 0o600 });
        if (rec.task.fault === "lost-receipt") throw new Error("Disconnected after commit");
        return { kind: "http", status: 200, output: "committed" };
      },
    },
  });
}

export async function runActions(hub: KuloHub, recorder: Recorder) {
  const input = recorder.task.input;
  if (input.kind !== "actions") throw new Error("Expected actions");
  const connection = await hub.connectionManager.save({
    name: "Simulation", kind: "api-key", url: "https://simulation.invalid", secrets: { apiKey: randomUUID() },
  });
  await hub.connectionManager.test(connection.id);
  recorder.connection = connection.id;
  const result = await (await hub.sendUserMessage(input.prompt, { topicId: "root", requestId: "simulation" }, BG)).wait(BG);
  recorder.evidence.origin = { topic: "root", entry: result.entry && Number(result.entry) };
}

export async function inspectActions(hub: KuloHub, root: string, rec: Recorder) {
  rec.evidence.answer = (await hub.getTopicView("root", BG)).messages.findLast(m => m.role === "assistant")?.text;
  if (rec.task.source === "appworld") return;
  const file = path.join(root, "document.jsonl");
  const writes = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  rec.evidence.target!.writes = writes.length;
  rec.evidence.target!.textHash = digest(writes.join("\n"));
}
