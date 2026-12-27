import type { HomeAssistantAttributeValue, HomeAssistantEntityView } from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "../core/validation.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const JINJA_RE = /\{\{|\{%|\{#/;
const ENTITY_ID_RE = /^[a-z0-9_]{1,40}\.[a-z0-9_]{1,120}$/;
const AUTOMATION_MODES = new Set(["single", "restart", "queued", "parallel"]);
const SAFE_FLOW_KEYS = ["delay", "wait_template", "wait_for_trigger", "condition", "stop", "variables"];

export const BLOCKED_PHYSICAL_DOMAINS = new Set<string>([
  "lock", "alarm_control_panel", "siren", "valve", "hassio", "shell_command", "rest_command", "command_line",
]);
export const BLOCKED_SERVICES = new Set<string>([
  "homeassistant.stop", "homeassistant.restart", "homeassistant.reload_all", "lock.unlock", "lock.open",
  "alarm_control_panel.alarm_disarm", "alarm_control_panel.alarm_arm_away", "siren.turn_off",
  "valve.open_valve", "valve.close_valve", "automation.turn_off",
]);
export const GARAGE_GATE_PATTERN = /(?:garage|gate|door_lock|smart_lock|deadbolt|security_alarm|车库|门锁|大门)/i;
export const SPEAKER_TEXT_PATTERN = /(?:play_text|execute_text_directive|intelligent_speaker|xiaoai|小爱.*播报|播放文本|语音播报)/i;

const haErr = (status: number, code: string, msg: string) => new KuloHttpError(status, code, msg);
const secErr = (msg: string, code = "ha_physical_security_blocked") => haErr(403, code, msg);
const autoErr = (msg: string, code = "ha_invalid_automation") => haErr(400, code, msg);
const dataErr = (msg: string) => haErr(400, "ha_invalid_service_data", msg);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : isRecord(v) ? [v] : []);
const normList = (v: unknown): string[] =>
  (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
    .flatMap((s) => s.split(",").map((p) => p.trim())).filter(Boolean);

export function isSomeoneHome(entities: Iterable<HomeAssistantEntityView>): boolean {
  const people = [...entities].filter((e) => e.domain === "person");
  return !people.length || people.some((p) => p.state.toLowerCase() === "home");
}

export function isBlockedPhysicalEntity(entityId: string, deviceClass?: string): boolean {
  const norm = entityId.trim().toLowerCase(), domain = norm.split(".")[0] ?? "";
  if (BLOCKED_PHYSICAL_DOMAINS.has(domain)) return true;
  if (domain !== "cover") return false;
  const dc = (deviceClass ?? "").toLowerCase();
  return dc === "garage" || dc === "gate" || GARAGE_GATE_PATTERN.test(norm);
}
function checkPlainDepth(value: unknown, depth: number): void {
  if (depth > 4) throw dataErr("服务参数嵌套层级过深。");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw dataErr("服务参数包含非法数值。");
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) throw dataErr("服务参数数组长度超出限制。");
    for (const item of value) checkPlainDepth(item, depth + 1);
    return;
  }
  if (typeof value !== "object") throw dataErr("服务参数包含不支持的值类型。");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 48) throw dataErr("服务参数字段数量超出限制。");
  for (const [k, v] of entries) {
    if (FORBIDDEN_KEYS.has(k) || /[\x00-\x1f\x7f]/.test(k)) throw dataErr(`服务参数包含非法键名「${k}」。`);
    checkPlainDepth(v, depth + 1);
  }
}
export function sanitizeServiceData(raw: unknown): Record<string, unknown> | undefined {
  if (raw == null) return undefined;
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch { throw dataErr("service_data 必须是合法的 JSON 对象。"); }
  }
  if (!isRecord(parsed)) throw dataErr("service_data 必须为键值对象。");
  checkPlainDepth(parsed, 0);
  const json = JSON.stringify(parsed);
  if (Buffer.byteLength(json, "utf8") > 8 * 1024) throw dataErr("service_data 体积超过 8KB 上限。");
  return JSON.parse(json) as Record<string, unknown>;
}

export interface ExtractedHaTargets {
  entityIds: string[]; areaIds: string[]; deviceIds: string[]; labelIds: string[]; floorIds: string[];
}
export function extractHaTargets(
  entityId?: string, data?: Record<string, unknown>, targetObj?: Record<string, unknown>,
): ExtractedHaTargets {
  const bags = [data, targetObj].filter((b): b is Record<string, unknown> => Boolean(b));
  const col = (key: string, init?: string, lower = false) =>
    [...new Set([...normList(init), ...bags.flatMap((b) => normList(b[key]))].map((s) => (lower ? s.toLowerCase() : s)))];
  return {
    entityIds: col("entity_id", entityId, true), areaIds: col("area_id"),
    deviceIds: col("device_id"), labelIds: col("label_id"), floorIds: col("floor_id"),
  };
}

function lookupHaEntity(entities: ReadonlyMap<string, HomeAssistantEntityView> | undefined, rawId: string): HomeAssistantEntityView | undefined {
  if (!entities) return undefined;
  const exact = entities.get(rawId);
  if (exact) return exact;
  const lower = rawId.trim().toLowerCase();
  const normHit = entities.get(lower);
  if (normHit) return normHit;
  for (const [k, v] of entities) {
    if (k.trim().toLowerCase() === lower) return v;
  }
  return undefined;
}

export interface HaSecurityLookupContext {
  entities: ReadonlyMap<string, HomeAssistantEntityView>;
  stale?: boolean;
  fetchScriptConfig?: (scriptSlug: string) => Promise<Record<string, unknown> | undefined>;
  onAnnouncement?: (action: HaServiceCallCheckInput) => void;
}
export interface HaServiceCallCheckInput {
  domain: string; service: string; entityId?: string; deviceClass?: string;
  serviceData?: Record<string, unknown>; target?: Record<string, unknown>;
  triggerSource: "user_direct" | "user_confirmed_l2" | "external_untrusted";
  context?: HaSecurityLookupContext;
}

function assertGroupSafe(label: string, id: string, matched: readonly HomeAssistantEntityView[]): void {
  if (!matched.length) throw secErr(`未在已同步目录中找到${label}「${id}」对应的设备。`);
  for (const e of matched) {
    if (isBlockedPhysicalEntity(e.entityId, e.deviceClass)) {
      throw secErr(`物理安防红线：${label}「${id}」包含高危安防实体「${e.entityId}」，不允许批量控制。`);
    }
  }
}

export function assertSafeHaServiceCall(input: HaServiceCallCheckInput): void {
  if (input.triggerSource === "external_untrusted") {
    throw secErr("安全红线：外部不可信消息源严禁直接触发智能家居物理动作。", "ha_untrusted_trigger_blocked");
  }
  const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase(), key = `${domain}.${service}`;
  if (JINJA_RE.test(domain) || JINJA_RE.test(service)) throw secErr("物理安防红线：禁止动态模板拼接服务名。");
  if (BLOCKED_PHYSICAL_DOMAINS.has(domain) || BLOCKED_SERVICES.has(key)) {
    throw secErr(`物理安防红线：禁止执行高危服务「${key}」。`);
  }
  const t = extractHaTargets(input.entityId, input.serviceData, input.target);
  // Inspect the same normalized service calls inside scripts and nested branches.
  // A title or word in a message can never authorize an alert.
  if (domain === "notify" || domain === "tts" || key === "persistent_notification.create" ||
      key === "media_player.play_media" || key === "xiaomi_miot.intelligent_speaker" ||
      key === "automation.trigger" || key === "text.set_value" &&
      (!t.entityIds.length || t.entityIds.some(id => SPEAKER_TEXT_PATTERN.test(id) ||
        SPEAKER_TEXT_PATTERN.test(lookupHaEntity(input.context?.entities, id)?.name ?? "")))) {
    input.context?.onAnnouncement?.(input);
  }
  if ([...t.entityIds, ...t.areaIds, ...t.deviceIds, ...t.labelIds, ...t.floorIds].some((r) => JINJA_RE.test(r))) {
    throw secErr("物理安防红线：目标实体或区域禁止模板表达式。");
  }
  if (domain === "homeassistant" && (!t.entityIds.length || t.entityIds.some((id) => id.toLowerCase() === "all"))) {
    throw secErr(`物理安防红线：通用服务「${key}」必须显式指定具体实体。`);
  }
  const inEntityLower = input.entityId?.trim().toLowerCase();
  for (const id of t.entityIds) {
    const dc = lookupHaEntity(input.context?.entities, id)?.deviceClass ?? (id === inEntityLower ? input.deviceClass : undefined);
    if (isBlockedPhysicalEntity(id, dc)) throw secErr(`物理安防红线：实体「${id}」属于高危安防设备，不允许控制。`);
  }
  if (t.areaIds.length + t.deviceIds.length + t.labelIds.length + t.floorIds.length > 0) {
    if (!input.context || input.context.stale) throw secErr("物理安防红线：设备拓扑未同步或已过期，禁止批量控制。");
    if (t.floorIds.length) throw secErr("物理安防红线：禁止按楼层全量下发控制。");
    const all = [...input.context.entities.values()];
    const groups: Array<[string, string[], (e: HomeAssistantEntityView, id: string) => boolean]> = [
      ["区域", t.areaIds, (e, id) => e.areaId?.toLowerCase() === id.toLowerCase() || e.area?.toLowerCase() === id.toLowerCase()],
      ["设备", t.deviceIds, (e, id) => e.deviceId === id],
      ["标签", t.labelIds, (e, id) => Boolean(e.labels?.includes(id))],
    ];
    for (const [label, ids, pred] of groups) {
      for (const id of ids) {
        if (label === "区域" && GARAGE_GATE_PATTERN.test(id.trim())) throw secErr(`物理安防红线：禁止对高危区域「${id}」批量控制。`);
        assertGroupSafe(label, id, all.filter((e) => pred(e, id.trim())));
      }
    }
  }
  if ((domain === "scene" || domain === "homeassistant") && (service === "turn_on" || service === "toggle")) {
    for (const sid of t.entityIds) {
      if (!sid.startsWith("scene.")) continue;
      const members = normList(lookupHaEntity(input.context?.entities, sid)?.attributes?.entity_id).map((m) => m.toLowerCase());
      for (const m of members) {
        if (isBlockedPhysicalEntity(m, lookupHaEntity(input.context?.entities, m)?.deviceClass)) {
          throw secErr(`物理安防红线：场景「${sid}」包含高危安防设备「${m}」，禁止执行。`);
        }
      }
    }
  }
}

export async function assertSafeHaServiceCallDeep(input: HaServiceCallCheckInput & { visitedScripts?: Set<string> }): Promise<void> {
  assertSafeHaServiceCall(input);
  const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase();
  if (domain !== "script" && !(domain === "homeassistant" && (service === "turn_on" || service === "toggle"))) return;
  const visited = input.visitedScripts ?? new Set<string>(), targets = extractHaTargets(input.entityId, input.serviceData, input.target);
  const slugs = domain === "homeassistant" || service === "turn_on" || service === "toggle"
    ? targets.entityIds.filter((id) => id.startsWith("script.")).map((id) => id.slice(7))
    : service !== "turn_off" && service !== "reload" ? [service] : [];
  if (!slugs.length) return;
  if (!input.context?.fetchScriptConfig) throw secErr("物理安防红线：无法验证脚本内部动作安全性，拒绝执行。");
  for (const slug of slugs) {
    if (visited.has(slug)) continue;
    visited.add(slug);
    const cfg = await input.context.fetchScriptConfig(slug), seq = cfg?.sequence ?? cfg?.actions ?? cfg?.action;
    if (!seq) throw secErr(`物理安防红线：无法读取或审计脚本「script.${slug}」，已拒绝执行。`);
    await validateActionSequence(seq, { context: input.context, requireKnownEntities: false, visitedScripts: visited });
  }
}

interface ActionValOpts {
  context: HaSecurityLookupContext; requireKnownEntities: boolean; visitedScripts: Set<string>;
  depth?: number; summarizedActions?: string[];
}

function childSequences(obj: Record<string, unknown>): unknown[] | undefined {
  if (obj.choose !== undefined) {
    const seqs = asArray(obj.choose).map((br) => asRecord(br)?.sequence ?? (() => { throw autoErr("choose 分支格式无效。"); })());
    return obj.default !== undefined ? [...seqs, obj.default] : seqs;
  }
  if (obj.if !== undefined) return obj.else !== undefined ? [obj.then, obj.else] : [obj.then];
  if (obj.repeat !== undefined) return [asRecord(obj.repeat)?.sequence ?? (() => { throw autoErr("repeat 动作格式无效。"); })()];
  if (obj.parallel !== undefined || obj.sequence !== undefined) return [obj.parallel ?? obj.sequence];
  return undefined;
}

async function validateActionNode(node: unknown, opts: ActionValOpts & { depth: number }): Promise<void> {
  if (opts.depth > 8) throw autoErr("自动化动作嵌套层级过深（最多 8 层）。");
  const obj = asRecord(node);
  if (!obj) throw autoErr("自动化动作项格式无效。");
  if (obj.event !== undefined) throw secErr("安全红线：自动化禁止通过 event 总线间接触发规则。");
  if (typeof obj.type === "string" && typeof obj.device_id === "string" && !obj.action && !obj.service) {
    throw secErr("安全红线：不支持不透明的 Device Action，请使用显式服务调用。");
  }
  const nested = childSequences(obj);
  const hasSafeFlow = SAFE_FLOW_KEYS.some((k) => obj[k] !== undefined);
  if (nested || hasSafeFlow) {
    if (obj.action !== undefined || obj.service !== undefined || obj.scene !== undefined || (obj.condition === undefined && obj.device_id !== undefined)) {
      throw autoErr("自动化动作项不能同时包含流程控制与动作调用字段。");
    }
    if (nested) {
      for (const seq of nested) await validateActionSequence(seq, { ...opts, depth: opts.depth + 1 });
    }
    return;
  }

  const rawCall = typeof obj.action === "string" ? obj.action : typeof obj.service === "string" ? obj.service : undefined;
  if (!rawCall) throw autoErr("自动化包含不可审计的动作类型。");
  if (JINJA_RE.test(rawCall)) throw secErr("物理安防红线：自动化服务名禁止包含 Jinja 模板。");
  const m = /^([a-z0-9_]{1,40})\.([a-z0-9_]{1,64})$/.exec(rawCall.trim().toLowerCase());
  if (!m) throw autoErr(`自动化服务名「${rawCall}」格式无效。`);
  const [, domain, service] = m as unknown as [string, string, string];
  const targetObj = asRecord(obj.target), dataObj = asRecord(obj.data) ?? asRecord(obj.service_data);
  const topEntity = typeof obj.entity_id === "string" ? obj.entity_id : undefined;
  if (dataObj) sanitizeServiceData(dataObj);
  if (targetObj) sanitizeServiceData(targetObj);
  await assertSafeHaServiceCallDeep({
    domain, service, entityId: topEntity, serviceData: dataObj, target: targetObj,
    triggerSource: "user_confirmed_l2", context: opts.context, visitedScripts: opts.visitedScripts,
  });
  const targets = extractHaTargets(topEntity, dataObj, targetObj);
  if (opts.requireKnownEntities) {
    for (const eid of targets.entityIds) {
      if (!ENTITY_ID_RE.test(eid) || !lookupHaEntity(opts.context.entities, eid)) {
        throw autoErr(`自动化引用的设备「${eid}」不在当前已同步目录中。`, "ha_unknown_entity");
      }
    }
  }
  if (opts.summarizedActions) {
    const names = targets.entityIds.map((id) => lookupHaEntity(opts.context.entities, id)?.name ?? id);
    const label = humanServiceLabel(domain, service, dataObj);
    opts.summarizedActions.push(names.length ? `${names.join("、")}（${label}）` : label);
  }
}
async function validateActionSequence(seq: unknown, opts: ActionValOpts): Promise<void> {
  const list = asArray(seq);
  if (!list.length || list.length > 32) throw autoErr("自动化动作列表需包含 1–32 步。");
  for (const item of list) await validateActionNode(item, { ...opts, depth: opts.depth ?? 0 });
}

function humanServiceLabel(domain: string, service: string, d?: Record<string, unknown>): string {
  if (service === "turn_on") return typeof d?.brightness_pct === "number" ? `打开并调至 ${d.brightness_pct}% 亮度` : "打开";
  if (service === "turn_off") return "关闭";
  if (service === "toggle") return "切换开关";
  if (domain === "climate" && service === "set_temperature" && typeof d?.temperature === "number") return `调温至 ${d.temperature}℃`;
  if (domain === "climate" && service === "set_hvac_mode" && typeof d?.hvac_mode === "string") return `切换为 ${d.hvac_mode} 模式`;
  if (domain === "cover" && service === "set_cover_position" && typeof d?.position === "number") return `开合至 ${d.position}%`;
  if (domain === "cover" && (service === "open_cover" || service === "close_cover")) return service === "open_cover" ? "打开窗帘" : "关闭窗帘";
  return domain === "scene" ? "启用场景" : `${domain}.${service}`;
}

export interface ValidatedAutomationDraft {
  normalized: Record<string, unknown>; alias: string; humanSummary: string; targetSummary: string;
}
export async function validateHaAutomationDraft(
  rawDraft: Record<string, unknown>, context: HaSecurityLookupContext,
): Promise<ValidatedAutomationDraft> {
  if (!isRecord(rawDraft)) throw autoErr("自动化配置必须是 JSON 对象。");
  if (context.stale) throw haErr(503, "ha_stale_state", "Home Assistant 未同步最新状态，请等待重连。");
  const alias = readNonEmptyString(rawDraft.alias, 120);
  if (!alias) throw autoErr("自动化必须提供 1–120 字名称（alias）。");
  const mode = typeof rawDraft.mode === "string" ? rawDraft.mode.trim().toLowerCase() : "single";
  if (!AUTOMATION_MODES.has(mode)) throw autoErr("mode 仅支持 single / restart / queued / parallel。");
  const triggers = asArray(rawDraft.triggers ?? rawDraft.trigger);
  if (!triggers.length || triggers.length > 16) throw autoErr("自动化必须包含 1–16 个触发条件。");

  const triggerLabels: string[] = [];
  for (const item of triggers) {
    const trig = asRecord(item);
    if (!trig) throw autoErr("触发条件格式无效。");
    const trigEntities = normList(trig.entity_id).map((e) => e.toLowerCase());
    for (const eid of trigEntities) {
      const view = ENTITY_ID_RE.test(eid) ? lookupHaEntity(context.entities, eid) : undefined;
      if (!view) throw autoErr(`触发条件引用的设备「${eid}」不在目录中。`, "ha_unknown_entity");
      if (view.domain === "event" && typeof trig.to === "string" && trig.to.trim()) {
        const types = Array.isArray(view.attributes?.event_types) ? view.attributes.event_types : [];
        if (!trig.attribute) {
          throw autoErr(`事件实体「${view.name}」的主状态是时间戳，请匹配 attribute: "event_type"${types.length ? `（${types.join(" / ")}）` : ""}。`, "ha_invalid_event_trigger");
        }
        if (trig.attribute === "event_type" && types.length && !types.includes(trig.to)) {
          throw autoErr(`实体「${view.name}」不支持按键事件「${trig.to}」。`, "ha_invalid_event_trigger");
        }
      }
      triggerLabels.push(view.name);
    }
    if (!trigEntities.length) {
      const kind = String(trig.trigger ?? trig.platform ?? "条件");
      triggerLabels.push(kind === "time" && typeof trig.at === "string" ? `每天 ${trig.at}` : kind);
    }
  }

  const rawActions = rawDraft.actions ?? rawDraft.action, summarizedActions: string[] = [];
  await validateActionSequence(rawActions, { context, requireKnownEntities: true, visitedScripts: new Set<string>(), summarizedActions });
  const conditions = rawDraft.conditions ?? rawDraft.condition;
  const baseDesc = typeof rawDraft.description === "string" ? rawDraft.description.trim().slice(0, 300) : "";
  const description = baseDesc.includes("[Kulo]") ? baseDesc : `${baseDesc ? `${baseDesc} ` : ""}[Kulo]`;
  const trigText = triggerLabels.length ? [...new Set(triggerLabels)].slice(0, 3).join("、") : "触发条件满足时";
  const actText = summarizedActions.length ? summarizedActions.slice(0, 3).join("；") : "执行家居动作";
  return {
    normalized: { alias, description, triggers, conditions: conditions !== undefined ? asArray(conditions) : [], actions: asArray(rawActions), mode },
    alias, humanSummary: `当 ${trigText} 触发时 → ${actText}`, targetSummary: alias,
  };
}

export interface RawHaState {
  entity_id: string; state: string; attributes?: Record<string, unknown>; last_changed?: string;
}
export interface HaRegistryMetadata {
  areas: Map<string, string>;
  devices: Map<string, { areaId?: string; name?: string }>;
  entities: Map<string, { areaId?: string; deviceId?: string; labels?: string[]; disabledBy?: string | null }>;
}

const ACTIONABLE = new Set([
  "light", "switch", "climate", "cover", "fan", "vacuum", "media_player",
  "scene", "script", "humidifier", "water_heater", "lock", "alarm_control_panel",
]);
const READONLY_CTX = new Set(["person", "zone", "camera", "automation"]);
const EVENT_CLASSES = new Set(["button", "doorbell", "motion"]);
const SENSOR_CLASSES = new Set([
  "temperature", "humidity", "illuminance", "pm25", "pm10", "co2", "aqi", "power", "energy", "battery",
  "door", "window", "garage_door", "motion", "occupancy", "presence", "moisture", "smoke", "gas", "problem", "safety", "opening",
]);
const NOISE_RE = [
  /_(?:rssi|signal_strength|linkquality|lqi|firmware|sw_version|hw_version|ip_address|mac_address|ssid|bssid|uptime|restart|reboot|identify)$/i,
  /_(?:indicator_light|led_indicator|buzzer|beep|child_lock_status|motor_reverse|fault_code|diagnostic|last_seen|action|click|event)$/i,
  /^sensor\..*_(?:action|button|click|gesture|battery_voltage|chip_temperature|wifi_signal)$/i,
];
const ATTR_KEYS: Readonly<Record<string, readonly string[]>> = {
  climate: ["hvac_modes", "current_temperature", "temperature", "min_temp", "max_temp", "fan_mode", "fan_modes"],
  light: ["brightness", "color_temp_kelvin", "supported_color_modes"],
  cover: ["current_position", "current_tilt_position"],
  fan: ["percentage", "preset_mode", "preset_modes"],
  media_player: ["volume_level", "is_volume_muted", "source", "supported_features"],
  event: ["event_type", "event_types"], scene: ["entity_id"], person: ["source", "gps_accuracy"],
  automation: ["id", "last_triggered", "mode"], text: ["min", "max", "mode"],
};

function pickAttrs(domain: string, attrs: Record<string, unknown>): Record<string, HomeAssistantAttributeValue> | undefined {
  const keys = ATTR_KEYS[domain];
  if (!keys) return undefined;
  const out: Record<string, HomeAssistantAttributeValue> = {};
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "string") out[k] = v.slice(0, 120);
    else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) {
      const strs = v.filter((x): x is string => typeof x === "string").map((s) => s.slice(0, 120)).slice(0, 32);
      if (strs.length) out[k] = strs;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function curateHomeAssistantEntities(
  rawStates: readonly RawHaState[], registry?: HaRegistryMetadata,
): { entities: HomeAssistantEntityView[]; totalCount: number; filteredNoiseCount: number } {
  const entities: HomeAssistantEntityView[] = [];
  for (const row of rawStates) {
    if (!row || typeof row.entity_id !== "string" || !row.entity_id.includes(".")) continue;
    const rawEntityId = row.entity_id.trim(), entityId = rawEntityId.toLowerCase(), domain = entityId.split(".")[0]!, attrs = row.attributes ?? {};
    const reg = registry?.entities.get(entityId) ?? registry?.entities.get(rawEntityId);
    const cat = typeof attrs.entity_category === "string" ? attrs.entity_category.toLowerCase() : "";
    if (reg?.disabledBy || cat === "diagnostic" || cat === "config" || domain === "update" || domain === "button" || domain === "sun") continue;
    if (NOISE_RE.some((p) => p.test(entityId))) continue;
    const deviceClass = typeof attrs.device_class === "string" ? attrs.device_class.toLowerCase() : undefined;
    const name = readNonEmptyString(attrs.friendly_name)?.slice(0, 120) ?? entityId;
    const keep = domain === "sensor" || domain === "binary_sensor"
      ? Boolean(deviceClass && SENSOR_CLASSES.has(deviceClass))
      : domain === "event"
        ? (Array.isArray(attrs.event_types) && attrs.event_types.length > 0) || Boolean(deviceClass && EVENT_CLASSES.has(deviceClass))
        : domain === "text"
          ? SPEAKER_TEXT_PATTERN.test(entityId) || SPEAKER_TEXT_PATTERN.test(name)
          : ACTIONABLE.has(domain) || READONLY_CTX.has(domain);
    if (!keep) continue;
    const deviceId = reg?.deviceId, areaId = reg?.areaId ?? (deviceId ? registry?.devices.get(deviceId)?.areaId : undefined);
    const area = (areaId ? registry?.areas.get(areaId) : undefined)?.trim().slice(0, 80) || readNonEmptyString(attrs.area_name)?.slice(0, 80);
    const configId = domain === "automation" ? readNonEmptyString(attrs.id)?.slice(0, 120) : undefined;
    entities.push(compact({
      entityId, domain, name, state: String(row.state ?? "unknown").slice(0, 80), area, areaId, deviceId, deviceClass, configId,
      labels: reg?.labels?.length ? reg.labels.slice(0, 8) : undefined,
      unit: readNonEmptyString(attrs.unit_of_measurement)?.slice(0, 24),
      readOnlySecurity: isBlockedPhysicalEntity(entityId, deviceClass) ? true : undefined,
      readOnlyContext: READONLY_CTX.has(domain) || domain === "event" ? true : undefined,
      editable: domain === "automation" ? Boolean(configId) : undefined,
      attributes: pickAttrs(domain, attrs),
      lastChanged: typeof row.last_changed === "string" ? row.last_changed : undefined,
    }));
  }
  entities.sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
  return { entities, totalCount: rawStates.length, filteredNoiseCount: Math.max(0, rawStates.length - entities.length) };
}
