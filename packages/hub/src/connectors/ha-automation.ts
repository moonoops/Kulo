import type { HomeAssistantAttributeValue, HomeAssistantEntityView } from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "../core/validation.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const JINJA_RE = /\{\{|\{%|\{#/;
const DOMAIN_RE = /^[a-z0-9_]{1,40}$/;
const SERVICE_RE = /^[a-z0-9_]{1,64}$/;
const ENTITY_ID_RE = /^[a-z0-9_]{1,40}\.[a-z0-9_]{1,120}$/;
const AUTOMATION_MODES = new Set(["single", "restart", "queued", "parallel"]);
const SAFE_FLOW_KEYS = ["delay", "wait_template", "wait_for_trigger", "condition", "stop", "variables"];

export const BLOCKED_PHYSICAL_DOMAINS = new Set<string>([
  "lock", "alarm_control_panel", "siren", "valve", "hassio", "shell_command", "rest_command", "command_line",
]);
export const BLOCKED_SERVICES = new Set<string>([
  "homeassistant.stop", "homeassistant.restart", "homeassistant.reload_all",
  "lock.unlock", "lock.open", "alarm_control_panel.alarm_disarm", "alarm_control_panel.alarm_arm_away",
  "siren.turn_off", "valve.open_valve", "valve.close_valve", "automation.turn_off",
]);
export const GARAGE_GATE_PATTERN = /(?:garage|gate|door_lock|smart_lock|deadbolt|security_alarm|车库|门锁|大门)/i;

const haErr = (status: number, code: string, msg: string) => new KuloHttpError(status, code, msg);
const secErr = (msg: string, code = "ha_physical_security_blocked") => haErr(403, code, msg);
const autoErr = (msg: string, code = "ha_invalid_automation") => haErr(400, code, msg);

export function isBlockedPhysicalEntity(entityId: string, deviceClass?: string): boolean {
  const norm = entityId.trim().toLowerCase(), domain = norm.split(".")[0] ?? "";
  if (BLOCKED_PHYSICAL_DOMAINS.has(domain)) return true;
  if (domain !== "cover") return false;
  const dc = (deviceClass ?? "").toLowerCase();
  return dc === "garage" || dc === "gate" || GARAGE_GATE_PATTERN.test(norm);
}

function checkPlainDepth(value: unknown, depth: number): void {
  const bad = (msg: string) => haErr(400, "ha_invalid_service_data", msg);
  if (depth > 4) throw bad("Home Assistant 服务参数嵌套层级过深。");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw bad("Home Assistant 服务参数包含非法数值。"); return; }
  if (Array.isArray(value)) {
    if (value.length > 64) throw bad("Home Assistant 服务参数数组长度超出限制。");
    for (const item of value) checkPlainDepth(item, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 48) throw bad("Home Assistant 服务参数字段数量超出限制。");
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || /[\x00-\x1f\x7f]/.test(k)) throw bad(`Home Assistant 服务参数包含非法键名「${k}」。`);
      checkPlainDepth(v, depth + 1);
    }
    return;
  }
  throw bad("Home Assistant 服务参数包含不支持的值类型。");
}

export function sanitizeServiceData(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try { parsed = JSON.parse(trimmed); }
    catch { throw haErr(400, "ha_invalid_service_data", "service_data 必须是合法的 JSON 对象。"); }
  }
  if (!isRecord(parsed)) throw haErr(400, "ha_invalid_service_data", "service_data 必须为键值对象。");
  checkPlainDepth(parsed, 0);
  const json = JSON.stringify(parsed);
  if (Buffer.byteLength(json, "utf8") > 8 * 1024) throw haErr(400, "ha_invalid_service_data", "service_data 体积超过 8KB 上限。");
  return JSON.parse(json) as Record<string, unknown>;
}

const normalizeStringList = (v: unknown): string[] =>
  (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
    .flatMap((s) => s.split(",").map((p) => p.trim())).filter(Boolean);

export interface ExtractedHaTargets {
  entityIds: string[]; areaIds: string[]; deviceIds: string[]; labelIds: string[]; floorIds: string[];
}

export function extractHaTargets(
  entityId?: string, data?: Record<string, unknown>, targetObj?: Record<string, unknown>,
): ExtractedHaTargets {
  const bags = [data, targetObj].filter(Boolean) as Record<string, unknown>[];
  const collect = (key: string, initial?: string) =>
    [...new Set([...normalizeStringList(initial), ...bags.flatMap((b) => normalizeStringList(b[key]))])];
  return {
    entityIds: collect("entity_id", entityId), areaIds: collect("area_id"),
    deviceIds: collect("device_id"), labelIds: collect("label_id"), floorIds: collect("floor_id"),
  };
}

export interface HaSecurityLookupContext {
  entities: ReadonlyMap<string, HomeAssistantEntityView>;
  stale?: boolean;
  fetchScriptConfig?: (scriptSlug: string) => Promise<Record<string, unknown> | undefined>;
}
export interface HaServiceCallCheckInput {
  domain: string; service: string; entityId?: string; deviceClass?: string;
  serviceData?: Record<string, unknown>; target?: Record<string, unknown>;
  triggerSource: "user_direct" | "user_confirmed_l2" | "external_untrusted";
  context?: HaSecurityLookupContext;
}

function assertGroupSafe(label: string, id: string, matched: readonly HomeAssistantEntityView[]): void {
  if (!matched.length) throw secErr(`安全校验失败：未在已同步目录中找到${label}「${id}」对应的设备。`);
  for (const e of matched) {
    if (isBlockedPhysicalEntity(e.entityId, e.deviceClass)) {
      throw secErr(`物理安防红线：${label}「${id}」包含高危安防实体「${e.entityId}」，不允许批量控制。`);
    }
  }
}

export function assertSafeHaServiceCall(input: HaServiceCallCheckInput): void {
  if (input.triggerSource === "external_untrusted") {
    throw secErr("安全红线：来自外部不可信消息源的事件严禁直接触发智能家居物理动作，仅允许推送只读提醒或待确认卡片。", "ha_untrusted_trigger_blocked");
  }
  const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase(), key = `${domain}.${service}`;
  if (JINJA_RE.test(domain) || JINJA_RE.test(service)) throw secErr("物理安防红线：禁止使用动态模板拼接服务名称。");
  if (BLOCKED_PHYSICAL_DOMAINS.has(domain) || BLOCKED_SERVICES.has(key)) {
    throw secErr(`物理安防红线：禁止 AI 执行高危服务「${key}」（门锁、安防撤防、阀门、系统启停永久锁死只读告警）。`);
  }

  const targets = extractHaTargets(input.entityId, input.serviceData, input.target);
  const allTargetIds = [...targets.entityIds, ...targets.areaIds, ...targets.deviceIds, ...targets.labelIds, ...targets.floorIds];
  if (allTargetIds.some((raw) => JINJA_RE.test(raw))) throw secErr("物理安防红线：目标实体或区域禁止使用动态模板表达式。");
  if (domain === "homeassistant" && (!targets.entityIds.length || targets.entityIds.some((id) => id.toLowerCase() === "all"))) {
    throw secErr(`物理安防红线：通用服务「${key}」必须显式指定具体实体列表，禁止全量或模糊调用。`);
  }

  for (const id of targets.entityIds) {
    const dc = input.context?.entities.get(id)?.deviceClass ?? (id === input.entityId ? input.deviceClass : undefined);
    if (isBlockedPhysicalEntity(id, dc)) throw secErr(`物理安防红线：实体「${id}」属于高危安防设备，永久锁死为只读告警，不允许控制。`);
  }

  if (targets.areaIds.length + targets.deviceIds.length + targets.labelIds.length + targets.floorIds.length > 0) {
    if (!input.context || input.context.stale) throw secErr("物理安防红线：当前设备拓扑未同步或已过期，禁止按区域/设备组批量执行控制。");
    if (targets.floorIds.length) throw secErr("物理安防红线：禁止按楼层全量下发控制，请指定具体房间或实体。");
    const all = [...input.context.entities.values()];
    for (const areaId of targets.areaIds) {
      const norm = areaId.trim().toLowerCase();
      if (GARAGE_GATE_PATTERN.test(norm)) throw secErr(`物理安防红线：禁止对高危区域「${areaId}」执行批量控制。`);
      assertGroupSafe("区域", areaId, all.filter((e) => e.areaId?.toLowerCase() === norm || e.area?.toLowerCase() === norm));
    }
    for (const id of targets.deviceIds) assertGroupSafe("设备", id, all.filter((e) => e.deviceId === id));
    for (const id of targets.labelIds) assertGroupSafe("标签", id, all.filter((e) => e.labels?.includes(id)));
  }

  if (domain === "scene" && service === "turn_on") {
    for (const sceneId of targets.entityIds) {
      const members = input.context?.entities.get(sceneId)?.attributes?.entity_id;
      if (!Array.isArray(members)) continue;
      for (const m of members) {
        if (isBlockedPhysicalEntity(m, input.context?.entities.get(m)?.deviceClass)) {
          throw secErr(`物理安防红线：场景「${sceneId}」包含高危安防设备「${m}」，禁止执行。`);
        }
      }
    }
  }
}

export async function assertSafeHaServiceCallDeep(
  input: HaServiceCallCheckInput & { visitedScripts?: Set<string> },
): Promise<void> {
  assertSafeHaServiceCall(input);
  const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase();
  if (domain !== "script") return;
  const visited = input.visitedScripts ?? new Set<string>();
  const targets = extractHaTargets(input.entityId, input.serviceData, input.target);
  const slugs = service === "turn_on" || service === "toggle"
    ? targets.entityIds.filter((id) => id.startsWith("script.")).map((id) => id.slice(7))
    : service !== "turn_off" && service !== "reload" ? [service] : [];
  if (!slugs.length) return;
  if (!input.context?.fetchScriptConfig) throw secErr("物理安防红线：无法验证脚本内部动作安全性，拒绝间接执行 Home Assistant 脚本。");
  for (const slug of slugs) {
    if (visited.has(slug)) continue;
    visited.add(slug);
    const cfg = await input.context.fetchScriptConfig(slug);
    if (!cfg) throw secErr(`物理安防红线：无法读取脚本「script.${slug}」配置以确认安全性，已拒绝执行。`);
    const seq = cfg.sequence ?? cfg.actions ?? cfg.action;
    if (!seq) throw secErr(`物理安防红线：脚本「script.${slug}」缺少可审计的动作序列，已拒绝执行。`);
    await validateActionSequence(seq, { context: input.context, requireKnownEntities: false, visitedScripts: visited });
  }
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : isRecord(v) ? [v] : []);

interface ActionValOpts {
  context: HaSecurityLookupContext; requireKnownEntities: boolean; visitedScripts: Set<string>;
  depth?: number; summarizedActions?: string[];
}

async function validateActionNode(node: unknown, opts: ActionValOpts & { depth: number }): Promise<void> {
  if (opts.depth > 8) throw autoErr("自动化动作嵌套层级过深（最多 8 层）。");
  const obj = asRecord(node);
  if (!obj) throw autoErr("自动化动作项格式无效。");
  if (obj.event !== undefined) throw secErr("安全红线：自动化禁止通过 event 总线间接触发未知规则。");
  if (typeof obj.type === "string" && typeof obj.device_id === "string" && !obj.action && !obj.service) {
    throw secErr("安全红线：自动化请使用显式服务调用（action/service），不支持不透明的 Device Action。");
  }
  const next = { ...opts, depth: opts.depth + 1 };
  if (obj.choose !== undefined) {
    for (const branch of asArray(obj.choose)) {
      const b = asRecord(branch);
      if (!b) throw autoErr("choose 分支格式无效。");
      await validateActionSequence(b.sequence, next);
    }
    if (obj.default !== undefined) await validateActionSequence(obj.default, next);
    return;
  }
  if (obj.if !== undefined) {
    await validateActionSequence(obj.then, next);
    if (obj.else !== undefined) await validateActionSequence(obj.else, next);
    return;
  }
  if (obj.repeat !== undefined) {
    const rep = asRecord(obj.repeat);
    if (!rep) throw autoErr("repeat 动作格式无效。");
    return validateActionSequence(rep.sequence, next);
  }
  if (obj.parallel !== undefined || obj.sequence !== undefined) return validateActionSequence(obj.parallel ?? obj.sequence, next);
  if (SAFE_FLOW_KEYS.some((k) => obj[k] !== undefined)) return;

  const rawCall = typeof obj.action === "string" ? obj.action : typeof obj.service === "string" ? obj.service : undefined;
  if (!rawCall) throw autoErr("自动化包含不支持或不可审计的动作类型，请改用标准服务调用。");
  if (JINJA_RE.test(rawCall)) throw secErr("物理安防红线：自动化服务名禁止包含 Jinja 模板表达式。");
  const parts = rawCall.trim().toLowerCase().split(".");
  if (parts.length !== 2 || !DOMAIN_RE.test(parts[0]!) || !SERVICE_RE.test(parts[1]!)) throw autoErr(`自动化服务名「${rawCall}」格式无效。`);
  const [domain, service] = parts as [string, string];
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
      if (!ENTITY_ID_RE.test(eid) || !opts.context.entities.has(eid)) {
        throw autoErr(`自动化引用的设备「${eid}」不在当前已同步的 Home Assistant 目录中，请先核实实体名称。`, "ha_unknown_entity");
      }
    }
  }
  if (opts.summarizedActions) {
    const names = targets.entityIds.map((id) => opts.context.entities.get(id)?.name ?? id);
    const label = humanServiceLabel(domain, service, dataObj);
    opts.summarizedActions.push(names.length ? `${names.join("、")}（${label}）` : label);
  }
}

async function validateActionSequence(seq: unknown, opts: ActionValOpts): Promise<void> {
  const list = asArray(seq);
  if (!list.length) throw autoErr("自动化动作列表不能为空。");
  if (list.length > 32) throw autoErr("单个自动化动作数量超出上限（最多 32 步）。");
  for (const item of list) await validateActionNode(item, { ...opts, depth: opts.depth ?? 0 });
}

function humanServiceLabel(domain: string, service: string, data?: Record<string, unknown>): string {
  if (service === "turn_on") return typeof data?.brightness_pct === "number" ? `打开并调至 ${data.brightness_pct}% 亮度` : "打开";
  if (service === "turn_off") return "关闭";
  if (service === "toggle") return "切换开关";
  if (domain === "climate" && service === "set_temperature" && typeof data?.temperature === "number") return `调温至 ${data.temperature}℃`;
  if (domain === "climate" && service === "set_hvac_mode" && typeof data?.hvac_mode === "string") return `切换为 ${data.hvac_mode} 模式`;
  if (domain === "cover" && service === "set_cover_position" && typeof data?.position === "number") return `开合至 ${data.position}%`;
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
  if (context.stale) throw haErr(503, "ha_stale_state", "Home Assistant 当前未同步最新设备状态，请等待重连后再配置自动化。");
  const alias = readNonEmptyString(rawDraft.alias, 120);
  if (!alias) throw autoErr("自动化必须提供 1–120 字的中文名称（alias）。");
  const mode = typeof rawDraft.mode === "string" ? rawDraft.mode.trim().toLowerCase() : "single";
  if (!AUTOMATION_MODES.has(mode)) throw autoErr("自动化运行模式 mode 仅支持 single / restart / queued / parallel。");
  const triggers = asArray(rawDraft.triggers ?? rawDraft.trigger);
  if (!triggers.length || triggers.length > 16) throw autoErr("自动化必须包含 1–16 个触发条件。");

  const triggerLabels: string[] = [];
  for (const item of triggers) {
    const trig = asRecord(item);
    if (!trig) throw autoErr("触发条件格式无效。");
    const trigEntities = normalizeStringList(trig.entity_id);
    for (const eid of trigEntities) {
      const view = ENTITY_ID_RE.test(eid) ? context.entities.get(eid) : undefined;
      if (!view) throw autoErr(`触发条件引用的设备「${eid}」不在当前 Home Assistant 目录中。`, "ha_unknown_entity");
      if (view.domain === "event" && typeof trig.to === "string" && trig.to.trim()) {
        const types = Array.isArray(view.attributes?.event_types) ? view.attributes.event_types : [];
        if (!trig.attribute) {
          const hint = types.length ? `（支持按键类型：${types.join(" / ")}）` : "";
          throw autoErr(
            `无线开关/事件实体「${view.name}」的主状态是时间戳，不能写 to: "${trig.to}"；请监听该实体状态变化并匹配 attribute: "event_type"${hint}。`,
            "ha_invalid_event_trigger",
          );
        }
        if (trig.attribute === "event_type" && types.length && !types.includes(trig.to)) {
          throw autoErr(`实体「${view.name}」不支持按键事件「${trig.to}」，仅支持：${types.join("、")}。`, "ha_invalid_event_trigger");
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
export const SPEAKER_TEXT_PATTERN = /(?:play_text|execute_text_directive|intelligent_speaker|xiaoai|小爱.*播报|播放文本|语音播报)/i;
const SENSOR_CLASSES = new Set([
  "temperature", "humidity", "illuminance", "pm25", "pm10", "co2", "aqi", "power",
  "energy", "battery", "door", "window", "garage_door", "motion", "occupancy",
  "presence", "moisture", "smoke", "gas", "problem", "safety", "opening",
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
    const entityId = row.entity_id.trim(), domain = entityId.split(".")[0]!.toLowerCase();
    const attrs = row.attributes ?? {}, reg = registry?.entities.get(entityId);
    if (reg?.disabledBy) continue;
    const cat = typeof attrs.entity_category === "string" ? attrs.entity_category.toLowerCase() : "";
    if (cat === "diagnostic" || cat === "config" || domain === "update" || domain === "button" || domain === "sun") continue;
    if (NOISE_RE.some((p) => p.test(entityId))) continue;

    const deviceClass = typeof attrs.device_class === "string" ? attrs.device_class.toLowerCase() : undefined;
    const name = readNonEmptyString(attrs.friendly_name)?.slice(0, 120) ?? entityId;
    if (domain === "sensor" || domain === "binary_sensor") {
      if (!deviceClass || !SENSOR_CLASSES.has(deviceClass)) continue;
    } else if (domain === "event") {
      if (!(Array.isArray(attrs.event_types) && attrs.event_types.length) && (!deviceClass || !EVENT_CLASSES.has(deviceClass))) continue;
    } else if (domain === "text") {
      if (!SPEAKER_TEXT_PATTERN.test(entityId) && !SPEAKER_TEXT_PATTERN.test(name)) continue;
    } else if (!ACTIONABLE.has(domain) && !READONLY_CTX.has(domain)) continue;

    const deviceId = reg?.deviceId;
    const areaId = reg?.areaId ?? (deviceId ? registry?.devices.get(deviceId)?.areaId : undefined);
    const area = (areaId ? registry?.areas.get(areaId) : undefined)?.trim().slice(0, 80) || readNonEmptyString(attrs.area_name)?.slice(0, 80);
    const configId = domain === "automation" ? readNonEmptyString(attrs.id)?.slice(0, 120) : undefined;
    entities.push(compact({
      entityId, domain, name, state: String(row.state ?? "unknown").slice(0, 80),
      area, areaId, deviceId, deviceClass, configId,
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
