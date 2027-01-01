import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { TicketRecord } from "@kulo/protocol";
import { preparedInputDigest } from "./execution-inputs.js";
import { previewTaskArtifact } from "./artifact-preview.js";
import { externalWorkerHints } from "./execution-capabilities.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import type { TicketCoreDeps } from "./ticket-dispatch.js";

type Ticket = Readonly<TicketRecord>;
type Deps = Pick<TicketCoreDeps, "harness" | "uploads" | "liveSettings" | "envManager"> & { stateDir: string };

/** A worker can stop while its task MCP call is still in flight. Keep cancellation
 * local to that run, independent of whether it has an output archive. */
export class ExternalArtifactPreviews {
  readonly #runs = new Map<string, Set<AbortController>>();

  stop(id: string) {
    const running = this.#runs.get(id);
    this.#runs.delete(id);
    for (const ac of running ?? []) ac.abort();
  }

  async preview(d: Deps, runId: string, args: unknown, authorize: () => Promise<Ticket>) {
    const ac = new AbortController(), ctx = withAbortSignal(ac.signal, BACKGROUND_CONTEXT);
    const running = this.#runs.get(runId) ?? new Set<AbortController>();
    running.add(ac);
    this.#runs.set(runId, running);
    try {
      const ticket = await authorize();
      const images = () => externalWorkerHints(ticket.externalExecution?.binding, d.liveSettings.getExternalClients(), ticket.externalExecution?.clientId)?.imageInput !== false;
      const allowImages = images();
      const current = async () => {
        const live = await authorize();
        const valid = await d.harness.commit(async tx => {
          const state = await tx.doc(KuloStateDoc), mode = state.ticketExecutionModes?.[ticket.id];
          return mode?.runEpoch === live.runEpoch && state.slots.holders.includes(live.id) &&
            live.externalExecution?.runId === runId && await isWorkerRelayOriginCurrent(tx, live);
        }, ctx);
        if (!valid || (allowImages && !images())) throw new Error("当前执行授权已变更，未提供预览。");
        return live;
      };
      return await previewTaskArtifact({
        ticket, ctx, current, manager: d.envManager, uploads: d.uploads, images: allowImages,
        inputDigest: (t, name) => preparedInputDigest(d, t, name, ctx),
        protectedPaths: [d.stateDir, d.liveSettings.getIdentityDir()],
        env: root => d.envManager.createExecutionEnv(ticket.envId, root, { sandboxed: true, readOnly: true, offline: true }),
      }, args);
    } finally {
      running.delete(ac);
      if (!running.size && this.#runs.get(runId) === running) this.#runs.delete(runId);
    }
  }
}
