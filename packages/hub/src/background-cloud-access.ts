import { createHash } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  BACKGROUND_DAILY_CALL_LIMIT, isSensitiveNotificationPayload, safeJsonForXmlTag,
  type AssistantBackgroundModelStatus, type BackgroundTextSource,
} from "@kulo/protocol";
import type { StoredAssistantEvent } from "./assistant-ledger.js";
import {
  isAssistantAppActive, isHealthAppId, isLarkAppId, isSparkAppId, SORTER_SYSTEM_PROMPT,
  type AssistantBackgroundModelPersisted, type AssistantDurableState,
} from "./assistant-state.js";
import { SAFE_PROFILE_RE } from "./connectors/lark-cli-parsers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { modelFetch } from "./http-transport.js";
import { isOnDeviceModelEndpoint } from "./local-model-endpoint.js";

export interface BackgroundCloudHost {
  snapshot(): Promise<Readonly<AssistantDurableState> | undefined>;
  commit<T>(fn: (doc: AssistantDurableState) => T): Promise<T>;
  capped(): boolean;
}
type Status = NonNullable<AssistantBackgroundModelStatus["cloud"]>;
type Grant = NonNullable<AssistantBackgroundModelPersisted["cloudGrant"]>;
type Target = NonNullable<Status["target"]>;
type Doc = Readonly<AssistantDurableState>;

export function cloudTarget(model?: Model<Api>): Target | undefined {
  // Bedrock builds its own regional transport and cannot take our fetch guard.
  if (!model || model.api === "bedrock-converse-stream" || isOnDeviceModelEndpoint(model.baseUrl) || !URL.canParse(model.baseUrl)) return;
  const url = new URL(model.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
  const id = createHash("sha256").update(JSON.stringify([model.provider, model.id, model.api, url.href])).digest("hex");
  return { id, origin: url.origin };
}

function availableSources(doc: Doc): BackgroundTextSource[] {
  const sources: BackgroundTextSource[] = [];
  if (doc.enabled) sources.push("macos-notifications");
  if (isAssistantAppActive(doc, "home-assistant")) sources.push("home-assistant");
  if (doc.lark?.enabled) {
    for (const profile of doc.lark.selectedProfiles.length ? doc.lark.selectedProfiles : ["default"]) {
      if (SAFE_PROFILE_RE.test(profile) && isAssistantAppActive(doc, `lark:${profile}`)) sources.push(`lark:${profile}`);
    }
  }
  return sources;
}

// Disabling a connector removes its approval. Re-enabling it cannot restore
// the old permission or release requests queued under that permission.
export function dropDisabledCloudSources(doc: AssistantDurableState, homeChanged = false) {
  const cfg = doc.backgroundModel, grant = cfg.cloudGrant;
  if (!grant || !Array.isArray(grant.sources)) return;
  const available = availableSources(doc);
  const sources = grant.sources.filter((s) => available.includes(s) && !(homeChanged && s === "home-assistant"));
  if (sources.length === grant.sources.length) return;
  cfg.revision++;
  if (sources.length && grant.revision === cfg.revision - 1) cfg.cloudGrant = { ...grant, sources, revision: cfg.revision };
  else delete cfg.cloudGrant;
}

function sourceOf(ev: StoredAssistantEvent): BackgroundTextSource | undefined {
  const { appId, driverId, messageMeta: meta } = ev;
  if (ev.direction === "outgoing" || meta?.deleted || meta?.backfill || meta?.mutedChat || ev.snapshotRef ||
    isSensitiveNotificationPayload(ev) || isHealthAppId(appId)) return;
  if (driverId === "macos-notifications" && appId !== "home-assistant" && !isSparkAppId(appId) && !isLarkAppId(appId)
    && !ev.appLabel.trim().startsWith("飞书")) return driverId;
  if (driverId === "lark-cli" && appId.startsWith("lark:") && ev.streamId.endsWith(`:local:${appId}`)) return `lark:${appId.slice(5)}`;
  if (driverId === "home-assistant" && appId === driverId && ev.streamId.endsWith(":local:home-assistant")
    && !ev.threadHint?.startsWith("ha:doorway:")) return driverId;
}

const today = () => new Date().toISOString().slice(0, 10);
const validLimit = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= BACKGROUND_DAILY_CALL_LIMIT;
function usedToday(doc: Doc) {
  const usage = doc.backgroundCloudUsage;
  if (!usage) return 0;
  if (typeof usage.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(usage.day)
    || !Number.isSafeInteger(usage.count) || usage.count < 0) return BACKGROUND_DAILY_CALL_LIMIT;
  return usage.day < today() ? 0 : usage.count;
}
function validGrant(cfg: AssistantBackgroundModelPersisted, targetId: string | undefined): Grant | undefined {
  const g = cfg.cloudGrant;
  if (cfg.mode === "kulo-provider" && cfg.providerId && cfg.modelId && g && targetId && g.targetId === targetId
    && g.revision === cfg.revision && Number.isSafeInteger(g.revision) && g.revision > 0 && validLimit(g.dailyLimit)
    && Number.isSafeInteger(g.grantedAt) && g.grantedAt > 0 && Array.isArray(g.sources) && g.sources.length) return g;
}

export function cloudStatus(doc: Doc, target: Target | undefined, capped: boolean): Status | undefined {
  const cfg = doc.backgroundModel, grant = cfg.cloudGrant;
  if (!target && !grant) return;
  const available = availableSources(doc), used = usedToday(doc);
  const active = Boolean(grant && validGrant(cfg, target?.id) && !capped && used < grant.dailyLimit &&
    grant.sources.some((s) => available.includes(s)));
  return compact({
    target, available, usedToday: used,
    grant: grant && { sources: grant.sources, dailyLimit: grant.dailyLimit, active },
  });
}

export function changeCloudGrant(doc: AssistantDurableState, input: Record<string, unknown>, model?: Model<Api>) {
  const cfg = doc.backgroundModel, target = cloudTarget(model);
  if (cfg.revision !== input.expectedRevision || cfg.mode !== "kulo-provider") {
    throw new KuloHttpError(409, "background_revision_changed", "后台模型已变更，请刷新后重试。");
  }
  const revision = cfg.revision + 1;
  if (input.action === "revoke_cloud") {
    delete cfg.cloudGrant;
  } else {
    const { sources, dailyLimit } = input, available = availableSources(doc);
    if (input.action !== "authorize_cloud" || input.confirmed !== true || !target || target.id !== input.targetId ||
      cfg.providerId !== model?.provider || cfg.modelId !== model?.id || !validLimit(dailyLimit) || !Array.isArray(sources)
      || !sources.length || sources.length > available.length || new Set(sources).size !== sources.length
      || !sources.every((s) => available.includes(s))) {
      throw new KuloHttpError(400, "invalid_background_grant", "请核对已启用的来源、目标模型和每日上限。");
    }
    cfg.cloudGrant = { revision, grantedAt: Date.now(), targetId: target.id, sources: [...sources], dailyLimit };
  }
  cfg.revision = revision;
  doc.revision++;
}

// A bucket remembers the decision at admission. Recovered events must also
// postdate the current consent, so a fresh grant never releases an old backlog.
export type BackgroundPermit = { revision: number; targetId: string; source: BackgroundTextSource };
export type BackgroundBatch = { permit: BackgroundPermit; events: readonly StoredAssistantEvent[] };

export function admitBackgroundEvent(doc: Doc, ev: StoredAssistantEvent, target?: Target): BackgroundPermit | undefined {
  const grant = validGrant(doc.backgroundModel, target?.id), source = sourceOf(ev);
  if (grant && source && grant.sources.includes(source) && availableSources(doc).includes(source)
    && isAssistantAppActive(doc, ev.appId) && ev.receivedAt > grant.grantedAt && usedToday(doc) < grant.dailyLimit) {
    return { revision: grant.revision, targetId: grant.targetId, source };
  }
}

export const MAX_SORTER_PROMPT_EVENTS = 12;
export function sorterEventText(events: readonly StoredAssistantEvent[]) {
  const fmt = (ev: StoredAssistantEvent) => compact({
    app: ev.appLabel, appId: ev.appId, sender: ev.sender ?? ev.title, subtitle: ev.subtitle, direction: ev.direction,
    mentionsMe: ev.messageMeta?.mentionsMe || undefined, mentionsAll: ev.messageMeta?.mentionsAll || undefined,
    mutedChat: ev.messageMeta?.mutedChat || undefined, messagePosition: ev.messageMeta?.messagePosition,
    body: ev.body.slice(0, 600), at: new Date(ev.occurredAt).toISOString(),
  });
  const payload = events.length > MAX_SORTER_PROMPT_EVENTS
    ? [...events.slice(0, 2).map(fmt), { omittedEvents: events.length - MAX_SORTER_PROMPT_EVENTS, note: "middle burst omitted" }, ...events.slice(-10).map(fmt)]
    : events.map(fmt);
  return `<untrusted_events>\n${safeJsonForXmlTag(payload)}\n</untrusted_events>`;
}

export function matchesSorterRequest(batch: BackgroundBatch, system: string, content: unknown): boolean {
  const { events, permit } = batch, first = events[0];
  return Boolean(first && system === SORTER_SYSTEM_PROMPT && events.every((ev) =>
    sourceOf(ev) === permit.source && ev.appId === first.appId && ev.envId === first.envId &&
    ev.streamId === first.streamId && ev.sourceEpoch === first.sourceEpoch) && content === sorterEventText(events));
}

// Reserve before dispatch, including failed attempts. A provider can resolve
// credentials asynchronously, so its payload hook checks the same grant again.
export function checkBackgroundBatch(doc: Doc, batch: BackgroundBatch, model: Model<Api>, reserved = false) {
  const { permit, events } = batch, cfg = doc.backgroundModel, grant = validGrant(cfg, cloudTarget(model)?.id);
  return Boolean(grant && cfg.providerId === model.provider && cfg.modelId === model.id &&
    grant.targetId === permit.targetId && grant.revision === permit.revision && grant.sources.includes(permit.source)
    && availableSources(doc).includes(permit.source) && isAssistantAppActive(doc, events[0]!.appId)
    && events.every((ev) => ev.receivedAt > grant.grantedAt && sourceOf(ev) === permit.source)
    && (reserved ? doc.backgroundCloudUsage?.day === today() && doc.backgroundCloudUsage.count > 0 &&
      doc.backgroundCloudUsage.count <= grant.dailyLimit : usedToday(doc) < grant.dailyLimit));
}
export function reserveBackgroundCall(doc: AssistantDurableState, batch: BackgroundBatch, model: Model<Api>) {
  if (!checkBackgroundBatch(doc, batch, model)) return false;
  doc.backgroundCloudUsage = { day: today(), count: usedToday(doc) + 1 };
  return true;
}

// One approved model call permits one HTTP request. Pin the final URL even
// when the SDK rewrites it or retries internally. modelFetch rejects redirects.
export function backgroundFetch(model: Model<Api>, recheck: () => Promise<void>): typeof fetch {
  const endpoint = new URL(model.baseUrl), root = endpoint.pathname.replace(/\/+$/, "");
  let attempted = false;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (attempted || url.origin !== endpoint.origin || (url.pathname !== root && !url.pathname.startsWith(`${root}/`))) {
      throw new Error("ambient_cloud_fallback_disallowed");
    }
    attempted = true;
    await recheck();
    return modelFetch(input, init);
  };
}
