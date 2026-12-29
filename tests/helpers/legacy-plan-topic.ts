import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { KuloHub } from "@kulo/hub";
import { KuloStateDoc } from "../../packages/hub/src/state.js";

/** Restore the pre-merge membership on a real topic, bypassing only new-invitation policy. */
export async function legacyPlanTopic(hub: KuloHub, title: string, members: string[], adminId?: string, parentId?: string) {
  const topic = await hub.collaboration.saveTopic({ title, parentId });
  await hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    const scope = state.topics![topic.id]!.collaboration!;
    scope.members = [...members];
    if (adminId) scope.adminId = adminId;
    else delete scope.adminId;
  }, BG);
  return (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![topic.id]!;
}
