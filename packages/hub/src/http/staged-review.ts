import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { KuloHttpError } from "../core/errors.js";
import { KuloStateDoc } from "../state.js";
import { assertTicketOperationInTx } from "../ticket-review.js";
import { hasPersonalAccess } from "./authority.js";
import { noStore, queryContextFromSignal, reqInt, reqStr, type HubHttpRouteContext, type HubRouteCtx, type RouteRow } from "./context.js";

type Ctx = HubRouteCtx<HubHttpRouteContext>;
const bad = () => new KuloHttpError(400, "invalid_staged_review", "请先查看当前差异，再确认应用。");
const stale = () => new KuloHttpError(409, "staged_review_changed", "任务或文件已变化，请重新查看差异。");
const sameOrigin = { code: "staged_origin_required", message: "请在 Kulo 内查看及应用改动。" };

async function verify(c: Ctx, epoch: number, apply: boolean) {
  noStore(c.res);
  if (!hasPersonalAccess(c.authority) || !hasPersonalAccess(c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority)) {
    throw new KuloHttpError(403, "staged_owner_required", "需要本人权限。");
  }
  if (c.signal.aborted || c.hub.isHandoverBarrierActive) throw stale();
  const id = c.params.id!;
  await c.hub.harness.commit(async tx => {
    await assertTicketOperationInTx(tx, id);
    const ticket = (await tx.doc(KuloStateDoc)).tickets[id];
    if (!ticket || ticket.runEpoch !== epoch || ticket.status !== "ready" || ticket.cleanupPending || !ticket.projectId) throw stale();
    if (apply && ticket.readOnly) throw new KuloHttpError(403, "staged_read_only", "只读任务不能应用改动。");
  }, BG);
  return id;
}

export const stagedReviewRoutes: RouteRow<HubHttpRouteContext>[] = [
  ["POST", "/api/tickets/:id/staged-diff", async c => {
    const epoch = reqInt(c.body.expectedRunEpoch, bad);
    const ticketId = await verify(c, epoch, false);
    const diff = await c.hub.inspectStagedDiff(ticketId, undefined, queryContextFromSignal(c.signal));
    await verify(c, epoch, false);
    return diff;
  }, { keys: ["expectedRunEpoch"], maxBytes: 1024, sameOrigin, err: bad }],
  ["POST", "/api/tickets/:id/staged-apply", async c => {
    const expectedRunEpoch = reqInt(c.body.expectedRunEpoch, bad);
    const expectedDigest = reqStr(c.body.expectedDigest, bad, 64);
    if (c.body.confirm !== true || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw bad();
    const ticketId = await verify(c, expectedRunEpoch, true);
    // Only an Env which produced a versioned diff can accept an approval for that version.
    // The Env checks the full digest again at the point of writing, even for truncated previews.
    const diff = await c.hub.inspectStagedDiff(ticketId, undefined, queryContextFromSignal(c.signal));
    if (diff.digest !== expectedDigest || !diff.hasChanges || diff.conflictFiles.length) throw stale();
    await verify(c, expectedRunEpoch, true);
    return c.hub.applyStagedChanges({
      ticketId, expectedRunEpoch, expectedDigest, commandId: "review:" + ticketId + ":" + expectedRunEpoch + ":" + expectedDigest,
    }, BG);
  }, { keys: ["expectedRunEpoch", "expectedDigest", "confirm"], maxBytes: 1024, sameOrigin, err: bad }],
];
