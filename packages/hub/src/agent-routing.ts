import * as P from "@kulo/protocol";
import { memberBindingBlock } from "./workspace-binding.js";
import { KuloHttpError } from "./core/errors.js";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { defaultExternalAgentRolePrompt, defaultExternalAgentWhenToUse } from "./prompts/external-agent.js";
import { changedWorkerModel, requireWorkerModelDevice, workerClientId, WorkerModelError } from "./worker-model.js";

type Roles = Readonly<Record<string, P.RolePreset>>;
type Clients = Readonly<Record<string, P.ExternalClientConnection>>;

export class AgentRoutingError extends KuloHttpError {
  readonly humanError: string;
  declare readonly status: 400 | 409;
  constructor(code: string, message: string, status: 400 | 409 = 409) {
    super(status, code, message);
    this.name = "AgentRoutingError";
    this.humanError = message;
  }
}

function fail(code: string, msg: string, status: 400 | 409 = 409): never { throw new AgentRoutingError(code, msg, status); }
const canonical = (v: string) => v.normalize("NFKC").trim().toLocaleLowerCase("en-US");
const display = (r: P.RolePreset) => `${r.label} (${r.id})`;
const ownRole = (roles: Roles, id: string) => (Object.hasOwn(roles, id) ? roles[id] : undefined);
const escaped = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const blank = (s: string) => s.replace(/[^\r\n]/g, " ");
const STABLE: readonly P.ExternalAgentKind[] = P.SUPPORTED_EXTERNAL_AGENT_KINDS;

const validName = (v: unknown, maxLen = 200): v is string =>
  typeof v === "string" && Boolean(v.trim()) && v.length <= maxLen &&
  !/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(v) && !/\p{Cs}/u.test(v);

const RESERVED_AT = new Set((
  "param return returns throws exception type typedef template callback property prop deprecated see link example since " +
  "version author default readonly satisfies ts-ignore ts-expect-error ts-nocheck ts-check override bean autowired component " +
  "service repository controller restcontroller requestmapping getmapping postmapping putmapping deletemapping patchmapping " +
  "transactional configuration value qualifier inject singleton nullable nonnull notnull suppresswarnings functionalinterface " +
  "test beforeeach aftereach beforeall afterall parameterizedtest dataclass staticmethod classmethod abstractmethod " +
  "contextmanager asynccontextmanager lru_cache cache cached_property pytest fixture mainactor objc available published state " +
  "binding observedobject environment interface protocol synthesize dynamic media import keyframes layer supports tailwind " +
  "apply charset font-face namespace page counter-style container scope starting-style echo rem endif function object " +
  "tls_object gnu_indirect_function gnu_unique_object progbits nobits note notype"
).split(" "));

const isKnownAt = (raw: string, known: ReadonlySet<string>) => {
  const full = canonical(raw), head = full.split(".")[0];
  return known.has(full) || Boolean(head && known.has(head));
};

function maskNonConvAt(text: string, known: ReadonlySet<string>) {
  return text
    .replace(/^(?: {4,}|\t+)(?![-*+]\s|\d+[.)]\s)(?=[^\n]*(?:[{}();=<>[\]]|^\s*(?:\.|#|\/\/|\/\*|\*)))[^\n]*/gm, blank)
    .replace(/^[ \t]*\.(?:type|globl|global|section|rodata|text|data|bss|align|p2align|balign|cfi_\w+|size|ident|file|comm|lcomm|weak|hidden|protected|internal|symver)\b[^\n]*/gim, blank)
    .replace(/,\s*@(?:function|object|tls_object|gnu_indirect_function|gnu_unique_object|progbits|nobits|note|init_array|fini_array|preinit_array|notype)\b/gi, blank)
    .replace(/\b[\w.$]+@(?:PLT|GOT|GOTOFF|GOTPCREL|GOTPCREL64|TLSGD|TLSLD|TPOFF|DTPOFF|NTPOFF|PAGE|PAGEOFF|GOTPAGE|GOTPAGEOFF|AUTH)\b/g, blank)
    .replace(/(?<![\w])@[a-z0-9][\w.-]*\/[\w./-]+/gi, blank)
    .replace(/[/\\]@[A-Za-z0-9_][\w.-]*/g, blank)
    .replace(/\b[\w.-]+@(?:[\w-]+(?:\.[\w-]+)+|\d{1,3}(?:\.\d{1,3}){3}|localhost)(?::[\w./~-]*)?/gi, blank)
    .replace(/^[ \t]*(?:\/\/|\/\*+|\*(?!\*)|#|--|;)[ \t]*@([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)/gmu, (f, tok: string) => isKnownAt(tok, known) ? f : blank(f))
    .replace(/(^|\s)(?:\/\/|\/\*+)[ \t]*@([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)/gu, (f, lead: string, tok: string) => isKnownAt(tok, known) ? f : `${lead}${blank(f.slice(lead.length))}`)
    .replace(
      /^([ \t]*)@([A-Za-z_][\w.]*)(?=[ \t]*(?:\(|$|\r?\n|(?:async\s+)?(?:def|function|class|interface|enum|type|struct|impl|fn|pub|public|private|protected|static|final|abstract|override|export)\b))/gm,
      (f, ind: string, tok: string) => isKnownAt(tok, known) ? f : `${ind}${" ".repeat(f.length - ind.length)}`,
    )
    .replace(/@([A-Za-z_][\w.-]*)/g, (f, tok: string) => {
      if (isKnownAt(tok, known)) return f;
      const low = canonical(tok), head = low.split(".")[0]!;
      return RESERVED_AT.has(low) || RESERVED_AT.has(head) || /^(?:app|router|blueprint|celery|click|typer)\.[a-z_]/i.test(low) ? blank(f) : f;
    });
}

function hasUnknownAtIntent(before: string, after: string, between: string, hasVerb: boolean) {
  if (hasVerb && between.length <= 120 && !/(?:介绍|解释|比较|对比)|\b(?:explain|compare)\b/i.test(between) && !/[=;<>{}[\]()]/.test(between)) return true;
  const lead = (before.endsWith("@") ? before.slice(0, -1) : before)
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/@[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,79}/gu, "")
    .replace(/[*_~]+/g, "")
    .replace(/[\s,，、:：]|和|与|或|以及|\b(?:and|or)\b/giu, "");
  if (lead.length > 0) return false;
  const tail = after
    .replace(/^[*_~]+/, "")
    .replace(/^(?:\s*(?:[,，、]|和|与|或|以及|\b(?:and|or)\b)?\s*[*_~]*@[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,79}[*_~]*)+/giu, "");
  const body = /^(?:\s*[,，:：]\s*|\s+)(.+)$/su.exec(tail)?.[1]?.trim();
  return Boolean(body && !/^[=();{}[\]./*+\-<>|&^%~]/.test(body) && (body.match(/[\p{L}\p{N}]/gu) ?? []).length >= 2);
}

function bindingFromClient(c: P.ExternalClientConnection): P.ExternalAgentBinding {
  const executable = c.executable && !(c.kind === "claude-code" && P.isBundledClaudeSdkExecutable(c.executable)) ? c.executable : undefined;
  return compact({
    kind: c.kind, envId: c.envId, executable,
    acpArgs: c.kind === "acp" && c.acpArgs?.length ? [...c.acpArgs] : undefined,
    agentRef: c.agentRef || undefined, cdpUrl: c.cdpUrl || undefined,
    experimental: c.experimental, version: c.version || undefined, verifiedAt: c.verifiedAt,
    capabilities: c.capabilities ? { ...c.capabilities } : undefined,
    executionPlane: c.executionPlane, bridgeTransport: c.bridgeTransport,
    endpointUrl: c.endpointUrl || undefined, webhookRef: c.webhookRef || undefined,
    credentialRef: c.credentialRef || undefined, bridgeAccountId: c.bridgeAccountId || undefined,
    privacyTier: c.privacyTier,
  });
}

export function synthesizeDirectClientRole(c: P.ExternalClientConnection, lang?: P.KuloLanguage): P.RolePreset {
  return {
    id: P.directExternalClientRoleId(c.id), label: P.externalClientDisplayName(c),
    whenToUse: defaultExternalAgentWhenToUse(c.kind, lang), prompt: defaultExternalAgentRolePrompt(lang),
    enabled: true, readOnly: false, allowSubagents: false, thinkingLevel: "auto",
    externalClientId: c.id, external: bindingFromClient(c),
  };
}

export function resolveRoleOrDirectClient(roleId: string | undefined, roles: Roles, clients?: Clients, lang?: P.KuloLanguage): P.RolePreset | undefined {
  const clean = roleId?.trim();
  if (!clean) return undefined;
  const direct = ownRole(roles, clean);
  if (direct) return direct;
  const cid = P.parseDirectExternalClientRoleId(clean);
  return cid && clients && Object.hasOwn(clients, cid) ? synthesizeDirectClientRole(clients[cid]!, lang) : undefined;
}

/**
 * Resolves a dispatcher-supplied agent reference to a canonical dispatchable role id. Accepts a role id/label,
 * `client:<id>`, a raw connected-client id, a client display name/label/agentRef, or an agent kind. A client
 * that is bound to a configured role resolves to that role so its prompt and model settings still apply.
 * Returns undefined when nothing matches; throws when the reference is ambiguous.
 */
export function resolveRequestedAgentId(
  ref: string | undefined, roles: Roles, clients?: Clients, opts: { envId?: string; lang?: P.KuloLanguage; exactModel?: boolean } = {},
): string | undefined {
  const clean = ref?.trim();
  if (!clean) return undefined;
  if (ownRole(roles, clean) || (!opts.exactModel && resolveRoleOrDirectClient(clean, roles, clients, opts.lang))) return clean;
  const key = canonical(clean), inEnv = (envId: string) => !opts.envId || envId === opts.envId;
  const ext = Object.values(roles).filter((r) => r.external && r.enabled !== false);
  const viaClient = (c: P.ExternalClientConnection) => {
    if (opts.exactModel) {
      const bound = Object.values(roles).filter((r) => workerClientId(r) === c.id);
      if (bound.length > 1) fail("agent_selection_ambiguous", "该客户端绑定了多个角色，请指定具体角色后再选择型号。");
      return bound[0]?.id ?? P.directExternalClientRoleId(c.id);
    }
    const bound = ext.filter((r) => r.externalClientId === c.id && r.external!.envId === c.envId && !r.readOnly);
    return bound.length === 1 ? bound[0]!.id : P.directExternalClientRoleId(c.id);
  };
  const direct = P.parseDirectExternalClientRoleId(clean);
  if (direct && clients && Object.hasOwn(clients, direct)) return viaClient(clients[direct]!);
  if (clients && Object.hasOwn(clients, clean)) return viaClient(clients[clean]!);
  const pick = (ids: readonly string[]) => {
    const uniq = [...new Set(ids)];
    if (uniq.length > 1) fail("agent_selection_ambiguous", `${clean} 对应多个已配置智能体（${uniq.join("、")}），请改用其中一个 id 或指定执行设备。`);
    return uniq[0];
  };
  const scoped = ext.filter((r) => inEnv(r.external!.envId)), cl = Object.values(clients ?? {}).filter((c) => inEnv(c.envId));
  const byRole = scoped.filter((r) => canonical(r.id) === key || canonical(r.label) === key).map((r) => r.id);
  if (byRole.length) return pick(byRole);
  const byClient = cl.filter((c) => [P.externalClientDisplayName(c), c.label, c.agentRef].some((n) => Boolean(n && canonical(n) === key)));
  if (byClient.length) return pick(byClient.map(viaClient));
  const kind = P.EXTERNAL_AGENT_KINDS.find((k) => canonical(k) === key);
  if (!kind) return undefined;
  const kindRoles = scoped.filter((r) => r.external!.kind === kind).map((r) => r.id);
  return kindRoles.length ? pick(kindRoles) : pick(cl.filter((c) => c.kind === kind).map(viaClient));
}

const TASK_KIND_HINTS: ReadonlyArray<readonly [P.AgentTaskKind, RegExp]> = [
  ["review", /\b(?:code[\s-]*review|review|audit)\b|审查|评审|审阅|代码审核/i],
  ["debugging", /\b(?:debug(?:ging)?|bugs?|crash(?:es|ing)?|exceptions?|stack\s*traces?|failing|broken|regressions?|troubleshoot)\b|调试|排查|修复|报错|崩溃|故障/i],
  ["research", /\b(?:research|investigate|survey|compare|look\s+up|find\s+out|summari[sz]e)\b|调研|研究|查资料|对比|调查|总结/i],
  ["writing", /\b(?:write\s+(?:an?\s+|the\s+)?(?:article|essay|blog|post|copy|story|letter)|draft|translate|proofread)\b|写作|撰写|文章|文案|翻译|润色/i],
  ["architecture", /\b(?:architecture|architect|system\s+design)\b|架构|系统设计/i],
  ["design", /\b(?:ui|ux|mockups?|wireframes?|visual\s+design|prototype)\b|界面设计|视觉设计|原型|交互设计/i],
  ["coding", /\b(?:implement|refactor|script|function|class|module|code|compile|build|tests?|install|run|command|shell|terminal|files?|director(?:y|ies))\b|实现|重构|脚本|代码|编写程序|编译|构建|测试|安装|运行|命令|终端|文件|目录/i],
];

/** Deterministic task-kind inference for dispatches that omit task_kind (first matching hint wins). */
export function inferAgentTaskKind(text: string, readOnly = false): P.AgentTaskKind {
  const head = text.normalize("NFKC").slice(0, 600);
  return TASK_KIND_HINTS.find(([, re]) => re.test(head))?.[0] ?? (readOnly ? "research" : "coding");
}

export function normalizeAgentDispatchPolicy(value: unknown): P.AgentDispatchPolicy | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) || Object.keys(value).some((k) => k !== "defaultFor" && k !== "projectIds") ||
    !Array.isArray(value.defaultFor) ||
    value.defaultFor.some((k) => typeof k !== "string" || !(P.AGENT_TASK_KINDS as readonly string[]).includes(k))
  ) fail("invalid_agent_dispatch_policy", "智能体的默认承接范围无效，请选择已支持的任务类型。", 400);
  const defaultFor = P.AGENT_TASK_KINDS.filter((k) => (value.defaultFor as unknown[]).includes(k));
  let projectIds: string[] | undefined;
  if (value.projectIds !== undefined) {
    if (
      !Array.isArray(value.projectIds) ||
      value.projectIds.some((id) =>
        typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id) ||
        ["constructor", "prototype", "__proto__"].includes(id) || P.redactSensitiveText(id) !== id,
      )
    ) fail("invalid_agent_dispatch_policy", "智能体的目录范围只能包含有效的公开目录编号。", 400);
    if (value.projectIds.length) projectIds = [...new Set(value.projectIds as string[])].sort();
  }
  return defaultFor.length ? compact({ defaultFor, projectIds }) : undefined;
}

const rolesWithPolicies = (roles: Roles) =>
  Object.values(roles)
    .map((role) => ({ role, policy: normalizeAgentDispatchPolicy(role.dispatchPolicy) }))
    .filter((e): e is { role: P.RolePreset; policy: P.AgentDispatchPolicy } => e.policy !== undefined);

export function assertAgentDefaultScopes(roles: Roles): void {
  const entries = rolesWithPolicies(roles);
  for (const { role } of entries) {
    if (role.external && !STABLE.includes(role.external.kind) && !P.isCloudExternalAgentKind(role.external.kind)) {
      fail("agent_default_kind_unsupported", `${display(role)} 的 ${role.external.kind} 接入尚未正式支持默认派发，请保留用户点名使用。`, 400);
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!, b = entries[j]!;
      if ((a.role.external?.envId ?? "") !== (b.role.external?.envId ?? "")) continue;
      const overlap = a.policy.defaultFor.filter((k) => b.policy.defaultFor.includes(k));
      if (!overlap.length || Boolean(a.policy.projectIds) !== Boolean(b.policy.projectIds)) continue;
      if (a.policy.projectIds && !a.policy.projectIds.some((id) => b.policy.projectIds!.includes(id))) continue;
      fail("agent_default_scope_conflict", `${display(a.role)} 与 ${display(b.role)} 的默认承接范围重叠（${overlap.join("、")}），请保留一个或调整目录范围。`);
    }
  }
}

const BUILTIN_KINDS: Readonly<Record<string, P.AgentTaskKind>> = {
  coder: "coding", engineer: "coding", checker: "review", reviewer: "review", "code-reviewer": "review",
  architect: "architecture", designer: "design", "ui-designer": "design", scout: "research", explorer: "research", writer: "writing",
};

const PLATFORM_ALIASES: Readonly<Record<P.ExternalAgentKind, readonly string[]>> = {
  codex: ["OpenAI Codex", "Codex CLI", "Codex客户端", "Codex"],
  "claude-code": ["Claude Code CLI", "Claude Code", "ClaudeCode", "claude-code", "Claude", "克劳德代码"],
  antigravity: ["Antigravity", "Anti Gravity", "反重力智能体", "反重力", "agy"],
  grok: ["Grok Build", "Grok CLI", "GrokCode", "Grok"],
  cursor: ["Cursor Agent", "Cursor CLI", "cursor-agent"],
  opencode: ["OpenCode", "Open Code"],
  "gemini-cli": ["Gemini CLI", "gemini-cli"],
  kiro: ["Kiro CLI", "Kiro"],
  copilot: ["GitHub Copilot CLI", "Copilot CLI", "GitHub Copilot", "Copilot"],
  dsh: ["DeepSeek Harness", "DeepSeekHarness", "DeepSeek-Harness", "DSH"],
  hermes: ["Hermes Agent", "Hermes", "hermes-agent"],
  openclaw: ["OpenClaw", "Open Claw", "openclaw"],
  pi: ["Pi", "Pi AI", "Pi Agent", "Pi CLI", "pi-coding-agent"],
  acp: [],
  "grok-bot": ["Grok Bot", "GrokBot", "Grok机器人", "Grok 机器人"],
  dots: ["OpenAI Dots", "ChatGPT Dots", "GPT Dots", "GPTDots", "Dots"],
  muse: ["Meta Muse", "Personal Muse", "Muse Agent", "Muse"],
  "gemini-agent": ["Gemini Agent", "Gemini Spark", "GeminiApp", "Gemini App", "Gemini 个人助理"],
  "gemini-deep-research": ["Gemini Deep Research", "Deep Research", "Gemini深度调研", "Gemini 深度调研"],
  "google-jules": ["Google Jules", "Jules"],
  manus: ["Manus", "Manus AI", "Manus Agent"],
  "claude-managed": ["Claude Managed Agents", "Claude Managed Agent", "Claude Managed", "Claude云端"],
  perplexity: ["Perplexity", "Perplexity Agent", "Perplexity Research", "Wide Research"],
  "cursor-cloud": ["Cursor Cloud Agent", "Cursor Cloud", "Cursor云端"],
  devin: ["Devin", "Devin AI", "Cognition Devin"],
  a2a: ["A2A", "A2A Agent", "Google ADK", "Gemini Enterprise"],
};

const INTERNAL_ALIASES = ["内置 Worker", "内置Worker", "内置智能体", "Kulo Worker", "built-in Worker", "builtin worker", "internal worker"];

const DEVICE_MODELS: readonly [RegExp, readonly string[]][] = ([
  ["mac\\s*[-_]?\\s*mini", ["Macmini", "Mac mini", "Mac-mini"]],
  ["mac\\s*[-_]?\\s*studio", ["MacStudio", "Mac Studio", "Mac-Studio"]],
  ["mac\\s*[-_]?\\s*pro", ["MacPro", "Mac Pro", "Mac-Pro"]],
  ["mac\\s*[-_]?\\s*book\\s*[-_]?\\s*pro", ["MacBookPro", "MacBook Pro", "MacBook-Pro", "MacBook"]],
  ["mac\\s*[-_]?\\s*book\\s*[-_]?\\s*air", ["MacBookAir", "MacBook Air", "MacBook-Air", "MacBook"]],
  ["mac\\s*[-_]?\\s*book", ["MacBook"]],
  ["imac", ["iMac"]],
] as const).map(([pat, vars]) => [new RegExp(`(?:^|[^a-z0-9])${pat}(?=\\d|[^a-z0-9]|$)`, "i"), vars]);

interface Alias { text: string; kind?: P.ExternalAgentKind; internal?: boolean; ids: string[]; }

function aliases(roles: Roles, clients?: Clients): Alias[] {
  const names = new Map<string, Alias>();
  const add = (text: string, data: Partial<Alias>) => {
    if (!validName(text)) fail("invalid_agent_registry_name", "智能体的名称或编号包含无效字符，请先检查智能体配置。", 400);
    const norm = text.normalize("NFKC"), key = canonical(norm), prev = names.get(key) ?? { text: norm, ids: [] };
    names.set(key, { ...prev, ...data, ids: [...new Set([...prev.ids, ...(data.ids ?? [])])] });
  };
  for (const r of Object.values(roles)) { add(r.id, { ids: [r.id] }); add(r.label, { ids: [r.id] }); }
  for (const [alias, target] of Object.entries(P.LEGACY_ROLE_ALIASES)) {
    if (ownRole(roles, target) && !names.has(canonical(alias))) add(alias, { ids: [target] });
  }
  for (const c of Object.values(clients ?? {})) {
    if (c.kind !== "acp") continue;
    const vid = P.directExternalClientRoleId(c.id);
    for (const raw of [c.label, c.agentRef]) if (raw?.trim() && validName(raw.trim())) add(raw.trim(), { ids: [vid] });
  }
  for (const kind of P.EXTERNAL_AGENT_KINDS) for (const t of PLATFORM_ALIASES[kind]) add(t, { kind });
  for (const t of INTERNAL_ALIASES) add(t, { internal: true });
  return [...names.values()].sort((a, b) => b.text.length - a.text.length);
}

export function unquotedText(text: string, names: readonly { text: string }[]) {
  const exact = new Set(names.map((n) => canonical(n.text)));
  const stripped = text
    .replace(/```[^]*?(?:```|$)|~~~[^]*?(?:~~~|$)|`[^`\n]*`/g, " ")
    .replace(/<(?:code|pre|blockquote)\b[^>]*>[^]*?<\/(?:code|pre|blockquote)>/gi, " ")
    .replace(/^\s*>[^\n]*(?:\n|$)/gm, "\n")
    .replace(/^\s*(?:引用|示例|例如|原文|example|quote)\s*[:：][^\n]*/gim, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  return maskNonConvAt(stripped, exact)
    .replace(/\b(?:https?|plugin|app):\/\/[^\s<>()]+|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, " ")
    .replace(/“([^”]*)”|「([^」]*)」|『([^』]*)』|"([^"\n]*)"|(?<![\p{L}\p{N}])'([^'\n]*)'(?![\p{L}\p{N}])/gu, (_m, ...g: unknown[]) => {
      const content = g.slice(0, 5).find((v) => typeof v === "string") as string;
      return exact.has(canonical(content)) ? ` ${content} ` : " ";
    });
}

function modelVariants(raw: string) {
  const out = new Set<string>(), norm = raw.normalize("NFKC").trim();
  if (validName(norm)) for (const [re, vars] of DEVICE_MODELS) if (re.test(norm)) for (const v of vars) out.add(canonical(v));
  return out;
}

function expandDeviceVariants(raw: string) {
  const norm = raw.normalize("NFKC").trim();
  if (!validName(norm)) return [];
  const seeds = new Set<string>([norm]);
  const add = (s: string | undefined) => { if (s && validName(s)) seeds.add(s); };
  add(/^Local\s*\(([^()]+)\)$/i.exec(norm)?.[1]?.trim());
  add(norm.replace(/\s*\([^()]*\)\s*$/, "").trim());
  for (const s of [...seeds]) add(s.replace(/\.(?:local|lan|home\.arpa)\.?$/i, "").trim());
  const out = new Set<string>();
  for (const seed of seeds) {
    out.add(seed);
    if (/^[A-Za-z0-9._\-\s]+$/.test(seed)) {
      const sp = seed.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
      if (sp.length >= 3 && validName(sp)) {
        out.add(sp);
        const hy = sp.replace(/\s+/g, "-");
        if (validName(hy)) out.add(hy);
      }
      const joined = seed.replace(/[\s_-]+/g, "");
      if (joined.length >= 3 && validName(joined)) out.add(joined);
    }
    for (const [re, vars] of DEVICE_MODELS) if (re.test(seed)) for (const v of vars) out.add(v);
  }
  return [...out];
}

function deviceAliases(envs: readonly P.EnvNodeDescriptor[]): Alias[] {
  const map = new Map<string, Alias>(), primaryKeys = new Set<string>();
  const reg = (name: string, id: string, primary: boolean, local: boolean) => {
    if (!validName(name)) return;
    const key = canonical(name);
    if ((local && key === "local") || (!primary && primaryKeys.has(key))) return;
    const a = map.get(key) ?? { text: name.normalize("NFKC"), ids: [] };
    if (!a.ids.includes(id)) a.ids.push(id);
    map.set(key, a);
    if (primary) primaryKeys.add(key);
  };
  const explicitOf = (d: P.EnvNodeDescriptor, local: boolean) => [
    ...(d.name && !(local && canonical(d.name) === "local") ? [d.name] : []),
    ...(d.info?.hostname ? [d.info.hostname] : []),
  ];
  for (const d of envs) {
    const local = d.kind === "local" || d.id === "local";
    for (const raw of [...explicitOf(d, local), ...(d.id !== "local" ? [d.id] : []), ...(local ? ["主脑", "Hub"] : [])]) {
      for (const v of expandDeviceVariants(raw)) reg(v, d.id, true, local);
    }
  }
  for (const d of envs) {
    if (!d.info?.model) continue;
    const local = d.kind === "local" || d.id === "local";
    const expFam = new Set(explicitOf(d, local).flatMap((s) => [...modelVariants(s)])), modFam = modelVariants(d.info.model);
    if (expFam.size && modFam.size && ![...modFam].some((v) => expFam.has(v))) continue;
    for (const v of expandDeviceVariants(d.info.model)) reg(v, d.id, false, local);
  }
  return [...map.values()].sort((a, b) => b.text.length - a.text.length);
}

function namesIn(text: string, names: readonly Alias[]) {
  const hits: Array<{ alias: Alias; start: number; end: number; at: boolean }> = [];
  const overlaps = (s: number, e: number) => hits.some((m) => s < m.end && e > m.start);
  for (const alias of names) {
    for (const m of text.matchAll(new RegExp(escaped(alias.text).replace(/\s+/g, "\\s+"), "giu"))) {
      const start = m.index, end = start + m[0].length;
      if (/[A-Za-z0-9_-]/.test(alias.text[0]!) && /[A-Za-z0-9_-]/.test(text[start - 1] ?? "")) continue;
      if (/[A-Za-z0-9_-]/.test(alias.text.at(-1)!) && /[A-Za-z0-9_-]/.test(text[end] ?? "")) continue;
      if (!overlaps(start, end)) hits.push({ alias, start, end, at: text[start - 1] === "@" });
    }
  }
  for (const m of text.matchAll(/(?:让|使用|用|交给|交由|指派给?|委派给?|换成|换用|改成)\s*([\p{L}\p{N}][\p{L}\p{N}_-]{0,63}?(?:\s+Agent|智能体))/giu)) {
    const name = m[1]!, start = m.index + m[0].indexOf(name), end = start + name.length;
    if (!/^(?:新的|一个|某个|现有|另一个|your|new|an?|the)\s*(?:Agent|智能体)$/i.test(name) && !overlaps(start, end)) {
      hits.push({ alias: { text: name, ids: [] }, start, end, at: false });
    }
  }
  for (const m of text.matchAll(/@([\p{L}\p{N}][\p{L}\p{N}_.:-]{0,79})/gu)) {
    const start = m.index + 1, end = start + m[1]!.length;
    if (!overlaps(start, end)) hits.push({ alias: { text: m[1]!, ids: [] }, start, end, at: true });
  }
  return hits.sort((a, b) => a.start - b.start);
}

export function namedDispatchDevices(text: string | undefined, envs: readonly P.EnvNodeDescriptor[]): string[][] {
  if (!text) return [];
  const names = deviceAliases(envs);
  if (!names.length) return [];
  const src = unquotedText(text.normalize("NFKC"), names);
  return namesIn(src, names)
    .filter(({ alias, start, end }) => {
      if (!alias.ids.length) return false;
      const clause = src.slice(0, start).split(/[。.!！？?；;，,\n]/).at(-1)!, after = src.slice(end);
      if (/(?:不要|别|不用|无需|不必|不能|不得|禁止|避免|不是|除了|例如|假设|如果|假如)|\b(?:not|never|avoid|without|except|instead\s+of|if|example)\b/i.test(clause)) return false;
      if (/^\s*(?:(?:本机|本地|上|里|中)\s*)?(?:请勿|请不要|不要|别|不用|无需|禁止|避免|do not\b|don't\b|must not\b)/i.test(after)) return false;
      return (
        /(?:在|到|去|用|通过|让|交给|给|把|将|对|向|从)\s*(?:设备\s*)?$|\b(?:on|using|to|use|in|at|for|from|of)\s+(?:(?:my|your|the)\s+)?$/i.test(clause) ||
        /(?:检查|查看|看看|看下|看一看|排查|确认|检测|查询|查一下|查下|修改|更改|调整|配置|设置|更新|安装|卸载|删除|删掉|清理|清除|移除|启动|停止|重启|关闭|打开|操作|运行|执行|测试|登录|连接|同步|备份)(?:一下|下|看看)?\s*(?:设备\s*)?$/i.test(clause) ||
        /\b(?:check|inspect|verify|configure|config|update|edit|modify|change|install|uninstall|remove|delete|clean|restart|reboot|start|stop|run|test|access|open|sync)\s+(?:(?:if|whether)\s+)?(?:(?:my|your|the)\s+)?$/i.test(clause) ||
        /^\s*(?:本机|本地|电脑|机器|主机|主脑|节点|设备|终端|系统|环境|桌面|目录|文件|端口|服务|配置|设置|上|里|中|的)/.test(after) ||
        /^(?:['’]s\b|\s+(?:local|machine|host|computer|device|config|settings|system|environment|files?|directories?|folders?)\b)/i.test(after)
      );
    })
    .map(({ alias }) => alias.ids);
}

export function extractAgentDispatchIntent(
  text: string, roles: Roles, envs: readonly P.EnvNodeDescriptor[] = [], clients?: Clients,
): P.AgentDispatchIntent | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  const names = aliases(roles, clients), src = unquotedText(text.normalize("NFKC"), names), devPool = deviceAliases(envs);
  const targets: P.AgentRoutingTarget[] = [];

  for (const hit of namesIn(src, names)) {
    const pfx = src.slice(0, hit.start);
    const sStart = Math.max(...[..."。.!！？?；;\n"].map((m) => pfx.lastIndexOf(m) + 1));
    const sEndRel = src.slice(hit.end).search(/[。.!！？?；;\n]/), sEnd = sEndRel < 0 ? undefined : hit.end + sEndRel;
    const sentence = src.slice(sStart, sEnd), before = src.slice(sStart, hit.start), after = src.slice(hit.end, sEnd);
    const clause = before.split(/[,，]|(?:而是|但是|改用|转用|instead)/i).at(-1)!;
    const req = clause.replace(/能不能|可不可以|是否可以|是否能|能否|可否/g, "");
    if (/(?:不要|别|不用|无需|不必|不能|不得|不想|不让|不是|不一定|不打算|未批准|不批准|不同意|请勿|禁止|避免|不(?:再)?(?:使用|用|让|交给|交由|指派|委派|换成|换用|改成))|\b(?:not|never|avoid|without|neither|don't)\b/i.test(req)) continue;
    if (/(?:介绍|讲解|解释|比较|对比|区别|使用方法|如何使用|怎么使用|怎么用|如何用|怎么让|如何让|假设|如果|假如|是否|你觉得|翻译|改写|复述|转述|写道|写着|提到|看到|引用|原话|据说|说过|他说|文档中|示例|例如|配置|连接|安装|接入|讨论(?:一下|是否|如何|怎么|让|用))|\b(?:introduce|explain|compare|comparison|difference|whether|suppose|how|why|when|tutorial|example|translate|quote|mentioned|says)\b/i.test(req)) continue;
    if (/(?:哪个好|哪个更|更好用|有什么区别|会怎样|怎么样)|\b(?:which\s+(?:one\s+)?(?:is|would)|better\s+than)\b/i.test(sentence)) continue;
    if (/^\s*(?:模型|API\b|接口|SDK\b|model\b|pagination\b|pointer\b|position\b|style\b|分页|指针|光标|游标|的\s*(?:模型|API\b|接口|SDK\b|model\b|教程|介绍|说明|配置))|^\s*(?:了(?:吗|么|没)|用过)/i.test(after)) continue;

    const verb = [...before.matchAll(/让|叫|请|使用|用|交给|交由|交予|换成|换用|改成|指派(?:给)?|委派(?:给)?|派给|指定(?:给)?|\b(?:use|using|ask|have|let|assign|delegate|send|hand)\b/gi)].at(-1);
    const between = verb ? before.slice(verb.index + verb[0].length) : "";
    if (verb && /^(?:请|ask|have|let)$/i.test(verb[0])) {
      let dn = between;
      for (const a of names) dn = dn.replace(new RegExp(escaped(a.text), "giu"), " ");
      if (dn.replace(/\b(?:and|or|the|my|your|local)\b|[\s@、,，:：]|以及|和|与|或/gi, "")) continue;
    }
    const direct = !before.replace(/[@\s,，:：]/g, "") && /^(?:\s*[,，:：]?\s*)(?:帮我|请|负责|来|修复|实现|检查|审查|写|做|fix\b|please\b|review\b|implement\b)/i.test(after);
    const atMatched = Boolean(hit.at && (ownRole(roles, hit.alias.text) || resolveRoleOrDirectClient(hit.alias.text, roles, clients)));
    const isKnown = hit.alias.ids.length > 0 || Boolean(hit.alias.kind) || Boolean(hit.alias.internal) || atMatched;
    if (!isKnown) { if (!hasUnknownAtIntent(before, after, between, Boolean(verb))) continue; }
    else if (!hit.at && !direct && (!verb || between.length > 120 || /(?:介绍|解释|比较|对比)|\b(?:explain|compare)\b/i.test(between))) continue;
    if (!/[A-Za-z0-9_-]/.test(hit.alias.text.at(-1)!) && /^[\p{L}]/u.test(after) && !/^(?:在|于|从|到|来|去|帮|负责|写|修|做|检|审|查|设|研|调|实|开|处|排|测|接|协|完|跑|执|和|与|或|以及)/.test(after)) continue;

    const devIds = new Set(namesIn(clause || before.slice(-120), devPool).flatMap((m) => m.alias.ids));
    const namedEnv = devIds.size === 1 ? [...devIds][0] : undefined;
    let ids = hit.alias.ids;
    if (hit.alias.internal) {
      const ints = Object.values(roles).filter((r) => !r.external), coder = ownRole(roles, "coder");
      const pref = (coder && !coder.external && coder.enabled !== false ? "coder" : undefined) ?? ints.find((r) => r.enabled !== false)?.id ?? ints[0]?.id;
      ids = pref ? [pref] : [];
    } else if (atMatched) ids = [hit.alias.text];
    else if (hit.alias.kind) {
      ids = Object.values(roles).filter((r) => r.external?.kind === hit.alias.kind && (!namedEnv || r.external?.envId === namedEnv)).map((r) => r.id);
      if (!ids.length && clients) ids = Object.values(clients).filter((c) => c.kind === hit.alias.kind && (!namedEnv || c.envId === namedEnv)).map((c) => P.directExternalClientRoleId(c.id));
    } else if (namedEnv && ids.length > 1) {
      ids = ids.filter((id) => {
        const r = resolveRoleOrDirectClient(id, roles, clients);
        return !r?.external || r.external.envId === namedEnv;
      });
    }

    const target: P.AgentRoutingTarget = compact({
      name: hit.alias.text, internal: hit.alias.internal ? true : undefined,
      agentId: ids.length === 1 ? ids[0] : undefined, kind: hit.alias.kind, envId: namedEnv,
    });
    const keyOf = (t: P.AgentRoutingTarget) => `${t.internal ? "internal" : t.agentId ? `id:${t.agentId}` : `${t.kind ?? "name"}:${canonical(t.name)}`}:${t.envId ?? ""}`;
    if (!targets.some((t) => keyOf(t) === keyOf(target))) {
      if (targets.length >= 16) fail("agent_intent_too_many_targets", "一次最多点名 16 个智能体，请缩小本次任务范围。", 400);
      targets.push(target);
    }
  }
  return targets.length ? { version: 1, targets } : undefined;
}

function isValidIntent(value: unknown, strict: boolean): value is P.AgentDispatchIntent {
  if (!isRecord(value) || value.version !== 1 || (value.sequential !== undefined && typeof value.sequential !== "boolean") || !Array.isArray(value.targets) || value.targets.length > 16 || (strict && !value.targets.length)) return false;
  const okStr = (v: unknown, max: number) => (strict ? validName(v, max) : typeof v === "string" && Boolean(v.trim()) && v.length <= max);
  return !value.targets.some((t) =>
    !isRecord(t) || !okStr(t.name, 200) || (t.agentId !== undefined && !okStr(t.agentId, 200)) ||
    (t.envId !== undefined && !okStr(t.envId, strict ? 200 : 256)) ||
    (t.kind !== undefined && !(P.EXTERNAL_AGENT_KINDS as readonly unknown[]).includes(t.kind)) ||
    (strict && t.internal !== undefined && typeof t.internal !== "boolean"),
  );
}

function targetCandidates(roles: Roles, clients: Clients | undefined, target: P.AgentRoutingTarget, envId?: string, lang?: P.KuloLanguage): P.RolePreset[] {
  if (target.internal) {
    const ints = Object.values(roles).filter((r) => !r.external), en = ints.filter((r) => r.enabled !== false);
    return en.length ? en : ints;
  }
  if (target.agentId) {
    const r = resolveRoleOrDirectClient(target.agentId, roles, clients, lang);
    return r ? [r] : [];
  }
  const scope = target.envId ?? envId, key = canonical(target.name);
  const matching = target.kind
    ? Object.values(roles).filter((r) => r.external?.kind === target.kind)
    : Object.values(roles).filter((r) => canonical(r.id) === key || canonical(r.label) === key);
  const scoped = matching.filter((r) => !scope || !r.external || r.external.envId === scope);
  if (scoped.length || !clients) return scoped;
  return Object.values(clients)
    .filter((c) => (!scope || c.envId === scope) && (target.kind
      ? c.kind === target.kind
      : canonical(P.directExternalClientRoleId(c.id)) === key || canonical(c.id) === key ||
        (c.kind === "acp" && (Boolean(c.label && canonical(c.label) === key) || Boolean(c.agentRef && canonical(c.agentRef) === key)))))
    .map((c) => synthesizeDirectClientRole(c, lang));
}

export interface SelfDispatchMainBrainInput {
  enabled?: boolean;
  provider?: P.MainBrainProviderId | string;
  posture?: P.MainBrainPosture;
  clientId?: string;
  envId?: string;
}

function resolveIsolatedMainBrainClient(
  mainBrain: SelfDispatchMainBrainInput | undefined,
  clients: Clients | undefined,
  envId: string | undefined,
  onlineEnvIds: ReadonlySet<string> | undefined,
): P.ExternalClientConnection | undefined {
  if (!mainBrain || mainBrain.enabled === false || !clients) return undefined;
  const kind = P.parseMainBrainProviderId(mainBrain.provider);
  if (!P.isKuloMainBrainKind(kind)) return undefined;
  if ((mainBrain.posture ?? P.mainBrainPostureForKind(kind)) !== "isolated_brain") return undefined;
  const targetEnv = envId ?? mainBrain.envId;
  const candidates = Object.values(clients).filter((c) =>
    c.kind === kind &&
    STABLE.includes(c.kind) &&
    Boolean(c.verifiedAt && Number.isFinite(c.verifiedAt) && c.verifiedAt > 0) &&
    (!targetEnv || c.envId === targetEnv) &&
    (onlineEnvIds === undefined || onlineEnvIds.has(c.envId)),
  );
  if (!candidates.length) return undefined;
  if (mainBrain.clientId) return candidates.find((c) => c.id === mainBrain.clientId);
  return candidates.find((c) => c.envId === "local") ?? candidates.sort((a, b) => (b.verifiedAt ?? 0) - (a.verifiedAt ?? 0))[0];
}

const AUTO_FALLBACK_LADDERS: Readonly<Record<P.AgentTaskKind, readonly string[]>> = {
  research: ["scout", "explorer", "checker", "reviewer"],
  review: ["checker", "reviewer", "code-reviewer", "scout", "explorer"],
  architecture: ["architect", "coder", "engineer"],
  design: ["designer", "ui-designer", "coder", "engineer"],
  writing: ["writer", "coder", "engineer"],
  coding: ["coder", "engineer", "architect"],
  debugging: ["coder", "engineer", "architect"],
};
const READ_ONLY_FALLBACK_LADDER: readonly string[] = ["scout", "explorer", "checker", "reviewer", "code-reviewer"];
const isAutoFallbackReadOnlyRole = (r: P.RolePreset) => Boolean(r.readOnly || P.isHubRemoteAgentBinding(r.external));

function listEligibleAutoFallbackRoles(
  roles: Roles,
  envId: string | undefined,
  onlineEnvIds: ReadonlySet<string> | undefined,
): P.RolePreset[] {
  return Object.values(roles).filter((r) => {
    const b = r.external;
    if (!b || r.enabled === false) return false;
    if (typeof b.verifiedAt !== "number" || !Number.isFinite(b.verifiedAt) || b.verifiedAt <= 0) return false;
    if (!P.isStableExternalAgentBinding(b) || P.isPersonalExternalAgentKind(b.kind)) return false;
    if (envId && b.envId !== envId) return false;
    if (onlineEnvIds !== undefined && !P.isHubRemoteAgentBinding(b) && !onlineEnvIds.has(b.envId)) return false;
    return true;
  });
}

function pickByLadder(pool: readonly P.RolePreset[], ladder: readonly string[]): P.RolePreset | undefined {
  for (const id of ladder) {
    const hits = pool.filter((r) => canonical(r.id) === id);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined;
  }
  return pool.length === 1 ? pool[0] : undefined;
}

function selectZeroConfigFallbackRole(
  eligible: readonly P.RolePreset[],
  effectiveKind: P.AgentTaskKind,
  wantsReadOnly: boolean,
): { role: P.RolePreset; forceReadOnly: boolean } | undefined {
  if (!eligible.length) return undefined;
  const readOnlyPool = eligible.filter(isAutoFallbackReadOnlyRole);
  const writablePool = eligible.filter((r) => !isAutoFallbackReadOnlyRole(r));
  const isReadOnlyKind = effectiveKind === "research" || effectiveKind === "review";

  if (wantsReadOnly || isReadOnlyKind) {
    if (readOnlyPool.length) {
      const picked = pickByLadder(readOnlyPool, isReadOnlyKind ? AUTO_FALLBACK_LADDERS[effectiveKind] : READ_ONLY_FALLBACK_LADDER);
      return picked ? { role: picked, forceReadOnly: true } : undefined;
    }
    const picked = wantsReadOnly && !isReadOnlyKind
      ? pickByLadder(writablePool, AUTO_FALLBACK_LADDERS[effectiveKind])
      : writablePool.length === 1 ? writablePool[0] : undefined;
    return picked ? { role: picked, forceReadOnly: true } : undefined;
  }

  // Write task (!wantsReadOnly && !isReadOnlyKind): never auto-route to a read-only role.
  const picked = pickByLadder(writablePool, AUTO_FALLBACK_LADDERS[effectiveKind]);
  return picked ? { role: picked, forceReadOnly: false } : undefined;
}

function formatNoAutoMatchError(
  eligible: readonly P.RolePreset[],
  clients: Clients | undefined,
  envId: string | undefined,
  onlineEnvIds: ReadonlySet<string> | undefined,
  effectiveKind: P.AgentTaskKind,
  wantsReadOnly: boolean,
): string {
  const summarize = (items: readonly string[]) =>
    items.length > 12 ? `${items.slice(0, 12).join("、")} 等共 ${items.length} 个` : items.join("、");
  if (eligible.length) {
    const sorted = [...eligible].sort((a, b) => a.id.localeCompare(b.id));
    const list = summarize(sorted.map((r) => `${display(r)}${isAutoFallbackReadOnlyRole(r) ? " [只读]" : ""}`));
    const isReadOnlyKind = effectiveKind === "research" || effectiveKind === "review";
    if (!wantsReadOnly && !isReadOnlyKind && sorted.every(isAutoFallbackReadOnlyRole)) {
      return `当前在线的外部智能体均为只读角色（${list}），写入类任务（${effectiveKind}）不会自动派发到只读角色；请启用可写角色或显式指定智能体。`;
    }
    return `未能自动匹配默认的外部智能体角色（当前在线可用：${list}），请显式指定其中一个智能体 id 或为其配置默认承接范围。`;
  }
  const onlineClients = Object.values(clients ?? {})
    .filter((c) =>
      typeof c.verifiedAt === "number" && Number.isFinite(c.verifiedAt) && c.verifiedAt > 0 &&
      P.isStableExternalAgentBinding(c) && !P.isPersonalExternalAgentKind(c.kind) &&
      (!envId || c.envId === envId) &&
      (onlineEnvIds === undefined || P.isHubRemoteAgentBinding(c) || onlineEnvIds.has(c.envId)),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  if (onlineClients.length) {
    const list = summarize(onlineClients.map((c) => `${P.externalClientDisplayName(c)} (${P.directExternalClientRoleId(c.id)})`));
    return `未能自动匹配默认的外部智能体角色（当前在线已连接客户端：${list}），请显式指定外部智能体或为其配置角色预设。`;
  }
  return "未能自动匹配默认的外部智能体角色，请显式指定外部智能体或为其配置默认承接范围。";
}

export function resolveAgentDispatch(input: {
  roles: Roles; externalClients?: Clients; language?: P.KuloLanguage; intent?: P.AgentDispatchIntent;
  inheritedAssignment?: P.AgentAssignment; relaySettledReady?: boolean; workspaceMode?: "staged" | "direct" | "read_only";
  requestedRole?: string; taskKind?: P.AgentTaskKind; projectId?: string; envId?: string; trustedManual?: boolean;
  mainBrain?: SelfDispatchMainBrainInput; onlineEnvIds?: ReadonlySet<string>;
}): { role: string; taskKind?: P.AgentTaskKind; source: "explicit" | "default" | "orchestrator" | "manual" | "legacy"; requestedName?: string; readOnly: boolean } {
  const { roles, externalClients: clients, language: lang } = input;
  const reqId = input.requestedRole?.trim();
  const resolveExact = (id: string) =>
    resolveRoleOrDirectClient(id, roles, clients, lang)
    ?? (Object.hasOwn(P.LEGACY_ROLE_ALIASES, id) ? ownRole(roles, P.LEGACY_ROLE_ALIASES[id]!) : undefined);
  let req = reqId ? resolveExact(reqId) : undefined;
  if (!req && reqId && !input.intent) {
    const matchedId = resolveRequestedAgentId(reqId, roles, clients, { envId: input.envId, lang });
    if (matchedId) req = resolveExact(matchedId);
  }
  const reqKind = req && !req.external ? BUILTIN_KINDS[req.id] : undefined;
  const candsOf = (t: P.AgentRoutingTarget) => targetCandidates(roles, clients, t, input.envId, lang);
  const finish = (
    r: P.RolePreset,
    source: "explicit" | "default" | "orchestrator" | "manual" | "legacy",
    taskKind?: P.AgentTaskKind,
    requestedName?: string,
    forceReadOnly = false,
  ) => compact({ role: r.id, source, taskKind, requestedName, readOnly: Boolean(r.readOnly || req?.readOnly || forceReadOnly) });

  if (input.taskKind !== undefined && !(P.AGENT_TASK_KINDS as readonly string[]).includes(input.taskKind)) fail("invalid_agent_task_kind", "智能体任务类型无效。", 400);
  if (input.intent !== undefined && !isValidIntent(input.intent, true)) fail("invalid_agent_dispatch_intent", "智能体点名记录无效，请重新指定智能体。", 400);

  if (input.intent) {
    const targets = input.intent.targets;
    let target = targets[0]!, cands = candsOf(target);
    if (targets.length > 1) {
      const hits = req ? targets.filter((it) => {
        if (candsOf(it).some((r) => r.id === req.id)) return true;
        if (P.isDirectExternalClientRoleId(req.id) && it.kind && req.external?.kind === it.kind) {
          const sc = it.envId ?? input.envId;
          return !sc || req.external.envId === sc;
        }
        return false;
      }) : [];
      const hit = hits.find((it) => candsOf(it).length === 1) ?? hits[0];
      if (!req || !hit) fail("agent_selection_required", `你点名了 ${targets.map((i) => i.name).join("、")}，请明确本任务交给其中哪一个智能体。`);
      target = hit;
      cands = candsOf(target);
    }
    if (target.internal || INTERNAL_ALIASES.some((n) => canonical(n) === canonical(target.name))) {
      fail("builtin_worker_removed", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请连接并指定外部智能体。");
    }
    if (!cands.length) fail("agent_not_configured", `${target.name}${target.envId ? ` 在设备 ${target.envId} 上` : ""} 尚未配置或已移除，请先连接该智能体；本任务不会改派其他智能体。`);
    if (
      req && P.isDirectExternalClientRoleId(req.id) && target.kind && req.external?.kind === target.kind &&
      (!target.envId || req.external.envId === target.envId) && (!input.envId || req.external.envId === input.envId) &&
      cands.every((r) => r.external && (r.externalClientId ?? `${r.external.kind}:${r.external.envId}`) === req.externalClientId)
    ) cands = [req];
    if (cands.length > 1) {
      const scopes = new Set(cands.map((r) => r.external ? `${r.externalClientId ?? `${r.external.kind}:${r.external.envId}`}` : `internal:${r.id}`));
      if (scopes.size === 1 && req && cands.some((r) => r.id === req.id)) cands = [req];
    }
    if (cands.length !== 1) fail("agent_selection_ambiguous", `${target.name} 对应多个已配置智能体（${cands.map(display).join("、")}），请指定具体名称或设备。`);
    const sel = cands[0]!;
    if (target.envId && sel.external && sel.external.envId !== target.envId) fail("agent_device_conflict", `${display(sel)} 绑定设备 ${sel.external.envId}，与点名设备 ${target.envId} 不一致。`);
    if (!sel.external) fail("builtin_worker_removed", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请连接并指定外部智能体。");
    return finish(sel, "explicit", input.taskKind ?? reqKind, target.name);
  }

  const inh = input.inheritedAssignment;
  if (inh && (inh.source === "explicit" || inh.source === "manual")) {
    const postReady = Boolean(input.relaySettledReady && req && req.id !== inh.agentId && req.id !== "coder" && req.id !== "engineer" && (req.readOnly || input.workspaceMode === "read_only"));
    if (!postReady) {
      const sel = resolveRoleOrDirectClient(inh.agentId, roles, clients, lang);
      if (!sel) fail("agent_not_configured", `${inh.requestedName ?? inh.agentId} 的原任务绑定已移除，请重新指定智能体；不会自动改派。`);
      if (!sel.external) {
        if (!req?.external) fail("builtin_worker_removed", "原任务绑定的内置 Coding Worker 已在 Kulo 0.2.0 移除，请重新派单给外部智能体。");
      } else {
        return finish(sel, inh.source, input.taskKind ?? inh.taskKind, inh.requestedName);
      }
    }
  }

  if (reqId && !req) fail("agent_not_configured", `${reqId} 未配置，不能创建无角色定义的 Worker。`);
  const taskKind = input.taskKind ?? reqKind;
  if (input.trustedManual && req) {
    if (!req.external) fail("builtin_worker_removed", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请选择外部智能体。");
    return finish(req, "manual", taskKind);
  }
  // An external agent explicitly chosen by the dispatcher (configured role or connected client) always wins
  // over default-routing policies; defaults only apply when no agent was named.
  if (req?.external) return finish(req, "orchestrator", taskKind);

  const defaults = rolesWithPolicies(roles).filter(({ role, policy }) =>
    Boolean(role.external) &&
    role.enabled !== false &&
    (!input.envId || role.external!.envId === input.envId) &&
    (!policy.projectIds || Boolean(input.projectId && policy.projectIds.includes(input.projectId))),
  );
  if (defaults.length && !taskKind) fail("agent_task_kind_required", `默认承接智能体 ${defaults.map(({ role }) => display(role)).join("、")} 需要先明确任务类型，请为本任务分类。`);
  const matching = defaults.filter(({ policy }) => taskKind && policy.defaultFor.includes(taskKind));
  const prio = matching.some(({ policy }) => policy.projectIds) ? matching.filter(({ policy }) => policy.projectIds) : matching;
  if (prio.length > 1) fail("agent_default_ambiguous", `${taskKind} 对应多个同优先级默认智能体（${prio.map(({ role }) => display(role)).join("、")}），请指定智能体或执行设备。`);
  if (prio.length === 1) return finish(prio[0]!.role, "default", taskKind);

  // Zero-config fallback routing: when no agent was named and no explicit dispatchPolicy matched,
  // deterministically match an eligible online verified external role by taskKind & read-only safety.
  const wantsReadOnly = input.workspaceMode === "read_only";
  const effectiveKind: P.AgentTaskKind = taskKind ?? (wantsReadOnly ? "research" : "coding");
  const autoEligible = !req ? listEligibleAutoFallbackRoles(roles, input.envId, input.onlineEnvIds) : [];
  if (!req) {
    const autoPicked = selectZeroConfigFallbackRole(autoEligible, effectiveKind, wantsReadOnly);
    if (autoPicked) return finish(autoPicked.role, "default", effectiveKind, undefined, autoPicked.forceReadOnly);
  }

  // Decision #2 Self-Dispatch: when no dedicated external worker is available,
  // an isolated_brain Main Brain with a connected external client dispatches to
  // a dedicated external worker session bound to that Main Brain client/env.
  const mbClient = resolveIsolatedMainBrainClient(input.mainBrain, clients, input.envId, input.onlineEnvIds);
  const nonMbClients = mbClient && clients
    ? Object.fromEntries(Object.entries(clients).filter(([id]) => id !== mbClient.id))
    : clients;
  if (!P.hasAvailableExternalWorker(roles, nonMbClients, input.onlineEnvIds)) {
    if (mbClient) {
      return finish(synthesizeDirectClientRole(mbClient, lang), "default", taskKind ?? "coding");
    }
    fail("no_external_worker_available", "当前没有可用的外部智能体，内置 Coding Worker 已在 Kulo 0.2.0 移除。请连接至少一个外部智能体，或配置隔离主脑（isolated_brain）。");
  }
  if (req && !req.external) {
    fail("builtin_worker_removed", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请将任务派单给已配置的外部智能体。");
  }
  fail("no_external_worker_available", formatNoAutoMatchError(autoEligible, clients, input.envId, input.onlineEnvIds, effectiveKind, wantsReadOnly));
}

export function assertAgentDispatchAvailable(
  role: P.RolePreset | undefined, opts: { envs: readonly P.EnvNodeDescriptor[]; envId?: string; allowOffline?: boolean },
): void {
  if (!role) fail("agent_not_configured", "所选智能体尚未配置，请先连接或选择现有智能体。");
  const name = display(role);
  if (role.enabled === false) fail("agent_disabled", `${name} 已停用，请启用后重试或由用户明确选择其他智能体。`);
  if (!role.external) fail("builtin_worker_removed", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请连接并选择外部智能体。");
  const b = role.external;
  if (!P.isStableExternalAgentBinding(b)) fail("agent_not_stable", `${name} 的 ${b.kind} 接入尚不支持稳定任务派发。`);
  if (!Number.isFinite(b.verifiedAt) || !b.verifiedAt || b.verifiedAt < 0) fail("agent_unverified", `${name} 尚未完成本地任务通信验证，请在智能体设置页继续配置。`);
  if (P.isHubRemoteAgentBinding(b)) {
    if (opts.envId && opts.envId !== b.envId) fail("agent_device_conflict", `${name} 绑定控制面 ${b.envId}，不能改派到 ${opts.envId}。`);
    return;
  }
  if (opts.envId && opts.envId !== b.envId) fail("agent_device_conflict", `${name} 绑定设备 ${b.envId}，不能改派到 ${opts.envId}。`);
  const env = opts.envs.find((e) => e.id === b.envId);
  if (!env) fail("agent_device_unavailable", `${name} 绑定的设备 ${b.envId} 尚未接入。`);
  if (env.executionKind === "native-device" || !["darwin", "linux", "win32"].includes(env.platform)) fail("agent_device_invalid", `${name} 绑定的 ${env.name} 不是支持本地智能体的电脑设备。`);
  if (!env.online && !opts.allowOffline) fail("agent_device_offline", `${name} 绑定的设备 ${env.name} 当前离线，请恢复设备连接后重试。`);
}

export function capturedAgentIntent(value: unknown): P.AgentDispatchIntent | undefined {
  if (value === undefined) return;
  if (!isRecord(value)) fail("agent_assignment_invalid", "无法核对原消息中的 Agent 指派，请重新说明要使用的智能体。");
  if (!isValidIntent(value, false)) fail("agent_assignment_invalid", "原消息的 Agent 指派记录无效，请重新说明要使用的智能体。");
  return value.targets.length ? cloneJson(value) : undefined;
}

export function evaluateTicketAgentBlock(
  t: Readonly<P.TicketRecord>, roles: Roles, clients?: Clients, lang?: P.KuloLanguage, model?: P.PublicModelGatewayConfig,
): string | undefined {
  if (t.executionVersion !== undefined || t.memberExecution) return memberBindingBlock(t, clients, model);
  if (!t.externalExecution) return undefined;
  const role = resolveRoleOrDirectClient(t.role, roles, clients, lang);
  if (!role) return "原任务绑定的 Agent 已被移除，请明确选择其他 Agent 后新建任务。";
  if (t.agentAssignment && t.agentAssignment.agentId !== t.role) return "任务的 Agent 绑定已改变，请重新指派。";
  if (role.enabled === false) return `任务指定的 Agent「${role.label}」已停用，请启用它或明确选择其他 Agent。`;
  if (t.externalExecution) {
    const old = t.externalExecution;
    if (
      !role.external || role.external.kind !== old.binding.kind || role.external.envId !== old.binding.envId ||
      role.external.executable !== old.binding.executable || role.external.agentRef !== old.binding.agentRef ||
      role.external.executionPlane !== old.binding.executionPlane || role.external.bridgeTransport !== old.binding.bridgeTransport ||
      role.external.endpointUrl !== old.binding.endpointUrl || role.external.webhookRef !== old.binding.webhookRef ||
      role.external.credentialRef !== old.binding.credentialRef || role.external.bridgeAccountId !== old.binding.bridgeAccountId ||
      role.external.privacyTier !== old.binding.privacyTier ||
      JSON.stringify(role.external.acpArgs ?? []) !== JSON.stringify(old.binding.acpArgs ?? []) ||
      changedWorkerModel(t, role, clients) || role.serviceTier !== old.serviceTier ||
      (old.modelRequirement && P.isDirectExternalClientRoleId(t.role) && Object.values(roles).some((r) => workerClientId(r) === role.externalClientId))
    ) return `任务指定的 Agent「${role.label}」配置已改变，请核对后重新指派。`;
    if (!role.external.verifiedAt || !P.isStableExternalAgentBinding(role.external)) {
      return `任务指定的 Agent「${role.label}」尚未完成可用性验证，请先在智能体设置页完成验证。`;
    }
  }
  return undefined;
}

export function assertExactWorkerAccess(
  t: Readonly<P.TicketRecord>, settings: { roles: Roles; externalClients?: Clients; model?: P.PublicModelGatewayConfig } | undefined,
  env: P.EnvNodeDescriptor | undefined, requireConfirmation = false,
) {
  const e = t.externalExecution;
  if (t.executionVersion !== undefined || t.memberExecution) {
    const block = memberBindingBlock(t, settings?.externalClients, settings?.model);
    if (block) throw new WorkerModelError(409, "member_binding_changed", block);
    if (e?.modelRequirement) {
      requireWorkerModelDevice(env, t.envId);
      if (requireConfirmation && e.confirmedModelId !== e.modelRequirement.modelId) throw new WorkerModelError(409, "external_model_changed", "执行型号未确认。");
    }
    return;
  }
  if (e?.modelRequirement === undefined) {
    if (t.delegation && (!settings?.roles || evaluateTicketAgentBlock(t, settings.roles, settings.externalClients))) {
      throw new WorkerModelError(409, "worker_binding_changed", "执行客户端或原任务授权已变化，请核对后再继续。");
    }
    return;
  }
  requireWorkerModelDevice(env, t.envId);
  if (!settings?.roles || e.binding.envId !== t.envId || evaluateTicketAgentBlock(t, settings.roles, settings.externalClients)
    || (requireConfirmation && (!e.confirmedModelId || e.confirmedModelId !== e.modelRequirement.modelId))) {
    throw new WorkerModelError(409, "external_model_changed", "指定型号、账号或客户端验证已改变，请核对原任务后重新派单。");
  }
}
