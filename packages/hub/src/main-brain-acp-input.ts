import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { classifyExplicitWorkTransferText, extractUserEntryPlainText } from "./work-handoff-parse.js";
import { prepareMainBrainNaturalTurnInTx, tryApplyExplicitWorkTransferFromTurnInTx } from "./work-handoff.js";

/** An ownership transfer must commit before the mailbox is selected. An
 * ordinary turn needs only one transaction. Neither path trusts prompt text. */
export async function prepareAcpNaturalTurn(opts: Parameters<typeof prepareMainBrainNaturalTurnInTx>[1] & { harness: Harness }) {
  const { harness, cid, inputEntryIds } = opts;
  const result = await harness.commit(async tx => {
    const entries: EntryRecord[] = [];
    for (const id of inputEntryIds) {
      const entry = await tx.entry(id as EntryId);
      if (!entry || Number(entry.conversationId) !== cid) return;
      entries.push(entry);
    }
    if (!entries.some(e => classifyExplicitWorkTransferText(extractUserEntryPlainText(e)))) {
      return prepareMainBrainNaturalTurnInTx(tx, opts);
    }
    await tryApplyExplicitWorkTransferFromTurnInTx(tx, cid, entries);
    return "revalidate" as const;
  }, BG);
  return result === "revalidate"
    ? harness.commit(tx => prepareMainBrainNaturalTurnInTx(tx, { ...opts, revalidate: true }), BG)
    : result;
}
