import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { AssistantDoc, hasMutedAssistantApp, isAssistantAppActive, plainJson, type AssistantDurableState } from "./assistant-state.js";

const LARK_ALL_OBS_KEY = "__lark_all__";
type AssistantWithObservedEpochs = AssistantDurableState & { connectorObservedEpochs?: Record<string, number> };

export const isExternalSourceApp = (src: string | undefined): boolean => {
  const low = src?.trim().toLowerCase() ?? "";
  return Boolean(low && low !== "assistant" && !low.startsWith("kulo:"));
};

export function resolveQualifiedSourceApp(rawSrc: string | undefined, accountId?: string): string {
  const s = rawSrc?.trim() ?? "";
  return !s ? "" : (accountId?.trim() && !s.includes(":") && s.toLowerCase() === "lark" ? `lark:${accountId.trim()}` : s);
}

export function isSourceActiveAndUnmuted(
  asstDoc: Readonly<AssistantDurableState> | undefined,
  rawSrc: string | undefined,
  accountId?: string,
): boolean {
  const eff = resolveQualifiedSourceApp(rawSrc, accountId);
  if (!isExternalSourceApp(eff)) return true;
  if (!asstDoc) return false;
  const base = eff.includes(":") ? eff.split(":")[0]! : eff;
  return isAssistantAppActive(asstDoc, eff) && !hasMutedAssistantApp(asstDoc.mutedApps, eff, base, rawSrc);
}

export interface ConnectorEpochTracker {
  initialized: boolean;
  lastAsst?: AssistantDurableState;
  knownApps: Set<string>;
  targetObs: Map<string, number>;
  persistScheduled: boolean;
  inflightPersist?: Promise<void>;
}

const CONNECTOR_EPOCH_TRACKERS = new WeakMap<Harness, ConnectorEpochTracker>();

const larkProfileSetSig = (d: Readonly<AssistantDurableState> | undefined): string =>
  `${Boolean(d?.lark?.enabled)}:${(d?.lark?.selectedProfiles ?? []).slice().sort().join(",")}:${hasMutedAssistantApp(d?.mutedApps, "lark")}`;

function readDurableProviderEpoch(asstDoc: Readonly<AssistantDurableState> | undefined, eff: string): number {
  const pe = asstDoc?.providerEpochs;
  if (!pe) return 0;
  const low = eff.toLowerCase();
  const get = (k: string) => {
    if (Object.hasOwn(pe, k)) return pe[k] ?? 0;
    let max = 0;
    for (const [ek, ev] of Object.entries(pe)) if (ek.trim().toLowerCase() === k && (ev ?? 0) > max) max = ev ?? 0;
    return max;
  };
  if (low === "spark" || low === "spark-mail") return Math.max(get("spark"), get("spark-mail"));
  if (low === "lark") return get("lark");
  if (low.startsWith("lark:")) return get(low) + get("lark");
  if (low === "home-assistant") return get("home-assistant");
  return (pe[eff] ?? get(low)) + get("macos-notifications");
}

function readDurableObs(asstDoc: Readonly<AssistantDurableState> | undefined, key: string): number {
  const obs = (asstDoc as Readonly<AssistantWithObservedEpochs> | undefined)?.connectorObservedEpochs;
  if (!obs) return 0;
  if (Object.hasOwn(obs, key)) return obs[key] ?? 0;
  const low = key.toLowerCase();
  let max = 0;
  for (const [k, v] of Object.entries(obs)) if (k.trim().toLowerCase() === low && (v ?? 0) > max) max = v ?? 0;
  return max;
}

function harvestKnownConnectorApps(d: Readonly<AssistantDurableState> | undefined, set: Set<string>): void {
  for (const k of ["lark", "spark", "spark-mail", "home-assistant"]) set.add(k);
  if (!d) return;
  for (const p of d.lark?.selectedProfiles ?? []) if (p.trim()) set.add(`lark:${p.trim()}`);
  for (const m of d.mutedApps ?? []) if (m.trim()) set.add(m.trim());
  for (const rawKey of Object.keys(d.providerEpochs ?? {})) {
    const k = rawKey.trim();
    if (k && k !== "macos-notifications") set.add(k);
  }
  for (const rawKey of Object.keys((d as Readonly<AssistantWithObservedEpochs>).connectorObservedEpochs ?? {})) {
    const k = rawKey.trim();
    if (k && k !== LARK_ALL_OBS_KEY) set.add(k);
  }
  for (const s of Object.values(d.situations ?? {})) {
    const acct = (s.matterIdentity as { accountId?: string; account?: string } | undefined)?.accountId
      ?? (s.matterIdentity as { account?: string } | undefined)?.account;
    const eff = resolveQualifiedSourceApp(s.sourceApp, acct);
    if (isExternalSourceApp(eff)) set.add(eff);
  }
}

function syncTargetsFromDurable(tracker: ConnectorEpochTracker, d: Readonly<AssistantDurableState> | undefined): void {
  for (const [key, val] of Object.entries((d as Readonly<AssistantWithObservedEpochs> | undefined)?.connectorObservedEpochs ?? {})) {
    if (key && typeof val === "number" && Number.isFinite(val) && val > (tracker.targetObs.get(key) ?? 0)) {
      tracker.targetObs.set(key, val);
    }
  }
}

function schedulePersistObservedEpochs(harness: Harness, tracker: ConnectorEpochTracker): void {
  if (tracker.persistScheduled || typeof harness.commit !== "function") return;
  tracker.persistScheduled = true;
  tracker.inflightPersist = harness.commit(async (tx) => {
    tracker.persistScheduled = false;
    const doc = (await tx.doc(AssistantDoc)) as AssistantWithObservedEpochs;
    let mutated = false;
    for (const [key, target] of tracker.targetObs.entries()) {
      if (target > (doc.connectorObservedEpochs?.[key] ?? 0)) {
        doc.connectorObservedEpochs ??= {};
        doc.connectorObservedEpochs[key] = target;
        mutated = true;
      }
    }
    if (mutated) tracker.lastAsst = plainJson(doc);
  }, BG).catch(() => {
    tracker.persistScheduled = false;
  }).finally(() => {
    if (!tracker.persistScheduled && tracker.lastAsst) {
      const saved = (tracker.lastAsst as AssistantWithObservedEpochs).connectorObservedEpochs;
      for (const [key, target] of tracker.targetObs.entries()) {
        if (target > (saved?.[key] ?? 0)) {
          schedulePersistObservedEpochs(harness, tracker);
          break;
        }
      }
    }
  });
}

function applyObservedAssistantSnapshot(
  harness: Harness | undefined,
  tracker: ConnectorEpochTracker,
  nextAsst: Readonly<AssistantDurableState> | undefined,
): void {
  if (!nextAsst) return;
  harvestKnownConnectorApps(nextAsst, tracker.knownApps);
  syncTargetsFromDurable(tracker, nextAsst);
  if (!tracker.initialized || !tracker.lastAsst) {
    tracker.lastAsst = plainJson(nextAsst as AssistantDurableState);
    tracker.initialized = true;
    return;
  }
  const prev = tracker.lastAsst;
  harvestKnownConnectorApps(prev, tracker.knownApps);
  let dirty = false;
  const bumpObs = (key: string) => {
    const nextVal = Math.max(readDurableObs(prev, key), readDurableObs(nextAsst, key), tracker.targetObs.get(key) ?? 0) + 1;
    tracker.targetObs.set(key, nextVal);
    dirty = true;
  };
  const larkGlobalChanged = Boolean(prev.lark?.enabled) !== Boolean(nextAsst.lark?.enabled)
    || hasMutedAssistantApp(prev.mutedApps, "lark") !== hasMutedAssistantApp(nextAsst.mutedApps, "lark");
  const larkPEpochChanged = readDurableProviderEpoch(prev, "lark") !== readDurableProviderEpoch(nextAsst, "lark");
  if (larkGlobalChanged && !larkPEpochChanged && readDurableObs(prev, LARK_ALL_OBS_KEY) === readDurableObs(nextAsst, LARK_ALL_OBS_KEY)) {
    bumpObs(LARK_ALL_OBS_KEY);
    bumpObs("lark");
  } else if (larkProfileSetSig(prev) !== larkProfileSetSig(nextAsst) && !larkPEpochChanged && readDurableObs(prev, "lark") === readDurableObs(nextAsst, "lark")) {
    bumpObs("lark");
  }
  for (const app of tracker.knownApps) {
    const lowApp = app.toLowerCase();
    if (lowApp === "lark" || !isExternalSourceApp(app)) continue;
    if (lowApp.startsWith("lark:") && larkGlobalChanged) continue;
    const pChanged = readDurableProviderEpoch(prev, app) !== readDurableProviderEpoch(nextAsst, app);
    const oChanged = readDurableObs(prev, app) !== readDurableObs(nextAsst, app);
    if (!pChanged && !oChanged && isSourceActiveAndUnmuted(prev, app) !== isSourceActiveAndUnmuted(nextAsst, app)) {
      bumpObs(app);
    }
  }
  tracker.lastAsst = plainJson(nextAsst as AssistantDurableState);
  if (dirty && harness) schedulePersistObservedEpochs(harness, tracker);
}

export function observeAssistantConnectorEpochs(
  harness: Harness | undefined,
  initialAsst?: Readonly<AssistantDurableState>,
): ConnectorEpochTracker | undefined {
  if (!harness) return undefined;
  let tracker = CONNECTOR_EPOCH_TRACKERS.get(harness);
  if (!tracker) {
    tracker = { initialized: false, knownApps: new Set<string>(), targetObs: new Map<string, number>(), persistScheduled: false };
    CONNECTOR_EPOCH_TRACKERS.set(harness, tracker);
    if (initialAsst) applyObservedAssistantSnapshot(harness, tracker, initialAsst);
    harness.observeCommits?.({
      advance: (pub) => {
        for (const ch of pub.changes) {
          if (ch.type === "document" && ch.conversationId === undefined && ch.record.kind === AssistantDoc.definition.kind && ch.kind === "change") {
            applyObservedAssistantSnapshot(harness, tracker!, ch.value as unknown as AssistantDurableState);
          }
        }
      },
      end: () => {},
    });
    if (!tracker.initialized) {
      void harness.snapshot(AssistantDoc, BG).then((s) => {
        if (s && !tracker!.initialized) applyObservedAssistantSnapshot(harness, tracker!, s);
      }).catch(() => {});
    }
  } else if (initialAsst) {
    syncTargetsFromDurable(tracker, initialAsst);
    if (!tracker.initialized) applyObservedAssistantSnapshot(harness, tracker, initialAsst);
  }
  return tracker;
}

export function snapshotObservedConnectorEpochs(
  harness: Harness | undefined,
  asstDoc: Readonly<AssistantDurableState> | undefined,
): (rawSrc: string | undefined, accountId?: string) => string {
  const tracker = observeAssistantConnectorEpochs(harness, asstDoc);
  const frozenTargets = new Map<string, number>();
  for (const [k, v] of tracker?.targetObs ?? []) {
    const low = k.toLowerCase();
    frozenTargets.set(k, v);
    if (v > (frozenTargets.get(low) ?? 0)) frozenTargets.set(low, v);
  }
  const frozenLast = tracker?.initialized && tracker.lastAsst ? plainJson(tracker.lastAsst) : undefined;
  const effObs = (key: string): number =>
    Math.max(readDurableObs(asstDoc, key), frozenTargets.get(key) ?? 0, frozenTargets.get(key.toLowerCase()) ?? 0);
  return (rawSrc: string | undefined, accountId?: string): string => {
    const eff = resolveQualifiedSourceApp(rawSrc, accountId);
    if (!isExternalSourceApp(eff)) return "internal:0";
    tracker?.knownApps.add(eff);
    const low = eff.toLowerCase();
    const p = readDurableProviderEpoch(asstDoc, eff);
    let o = low === "lark" ? effObs("lark") : low.startsWith("lark:") ? effObs(low) + effObs(LARK_ALL_OBS_KEY) : effObs(low);
    if (frozenLast && asstDoc && readDurableProviderEpoch(frozenLast, eff) === p) {
      const sameDurableObs = low === "lark"
        ? readDurableObs(frozenLast, "lark") === readDurableObs(asstDoc, "lark")
        : low.startsWith("lark:")
          ? readDurableObs(frozenLast, low) === readDurableObs(asstDoc, low) && readDurableObs(frozenLast, LARK_ALL_OBS_KEY) === readDurableObs(asstDoc, LARK_ALL_OBS_KEY)
          : readDurableObs(frozenLast, low) === readDurableObs(asstDoc, low);
      const stateDiff = low === "lark"
        ? larkProfileSetSig(frozenLast) !== larkProfileSetSig(asstDoc)
        : isSourceActiveAndUnmuted(frozenLast, eff) !== isSourceActiveAndUnmuted(asstDoc, eff);
      if (sameDurableObs && stateDiff) o += 1;
    }
    return `p${p}:o${o}`;
  };
}

export const getObservedConnectorEpoch = (
  harness: Harness | undefined,
  asstDoc: Readonly<AssistantDurableState> | undefined,
  rawSrc: string | undefined,
  accountId?: string,
): string => snapshotObservedConnectorEpochs(harness, asstDoc)(rawSrc, accountId);
