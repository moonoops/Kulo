import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import { measureExecution } from "./execution-measurement.js";
import { emptyEvidence, type Replay } from "./contracts.js";
import { Recorder } from "./recordings.js";
import { inspectActions, runActions } from "./connections.js";
import { collectDelivery, isolatedHub, runDelivery, runRecall, startup } from "./hub.js";

const root = process.cwd();
if (fs.realpathSync(process.env.HOME ?? "") !== root || !path.basename(root).startsWith("kulo-replay-")) throw new Error("Expected an isolated working directory");
const replay: Replay = JSON.parse(fs.readFileSync(0, "utf8"));
// The disposable child has a virtual wall clock. Budget enforcement uses monotonic time in the parent.
const started = performance.now();
const now = () => Date.parse(replay.task.time) + Math.trunc(performance.now() - started);
globalThis.Date = new Proxy(Date, {
  get(target, key) { return key === "now" ? now : Reflect.get(target, key); },
  construct(target, args) { return Reflect.construct(target, args.length ? args : [now()]); },
});
const ev = emptyEvidence();
net.Socket.prototype.connect = () => { ev.failure = "network-attempt"; throw new Error("Network disabled"); };
const rec = new Recorder(replay.task, replay.budget.maxCalls, ev);
const open = isolatedHub(root, replay, rec);
let hub = await open();
try {
  if (replay.task.input.kind === "delivery") {
    await runDelivery(hub, root, replay, rec);
    await collectDelivery(hub, root, rec);
    if (ev.origin?.entry) {
      const { conversationId, messages } = await hub.getTopicView(ev.origin.topic, BG);
      const input = messages.find(m => m.role === "user" && m.id === ev.origin?.entry);
      ev.measurement = measureExecution({
        origin: { conversationId, sourceEntryId: ev.origin.entry, receivedAt: input?.createdAt },
        tickets: Object.values((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {}),
        calls: ev.calls, tools: ev.tools, runs: [...rec.runs.values()],
      });
    }
  } else if (replay.task.input.kind === "actions") {
    ev.startup = await startup(hub, "kulo");
    await runActions(hub, rec);
    if (replay.task.fault === "lost-receipt") {
      await hub.close();
      hub = await open();
    }
    await inspectActions(hub, root, rec);
  } else if (replay.task.input.kind === "recall") {
    await runRecall(hub, rec);
  } else {
    const { runSorter } = await import("./sorter.js");
    await runSorter(hub, replay, rec);
  }
} finally {
  await hub.close();
}
ev.elapsedMs = Math.round(performance.now() - started);
fs.writeFileSync("evidence.json", JSON.stringify(ev), { mode: 0o600, flag: "wx" });
