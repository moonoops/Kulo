import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, EntryRecord, Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import { isSafeMemoryText, plainJson } from "./hindsight.js";
import { hasAppleHealthPrivateMarkers } from "./living-summary.js";
import type { PreferenceRecord, PreferenceSource, PreferenceState, PreferenceVersion } from "./memory-preferences-state.js";
import { findMatchingForgottenTerm, normalizeForgetTerm, PersonalityDoc } from "./personality.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { KuloStateDoc, isOrchestratorConversation, resolveActiveRootConversationId } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { isSuspiciousMemoryInstruction, type WorkingMemoryRecord } from "./working-memory.js";

export interface PreferenceAccess {
  harness: Harness;
  memory: Pick<BuiltinMemoryService, "isEffectiveActive" | "isSharedEffectiveActive">;
  redact: (s: string) => string;
}
type Access = Omit<PreferenceAccess, "harness">;
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const tidy = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[。.!！]+$/, "");
const invalid = () => new KuloHttpError(400, "preference_invalid", "请输入一条 2 到 120 字的长期偏好，避免填写密钥、健康资料或授权指令。");
const conflict = () => new KuloHttpError(409, "preference_changed", "偏好或访问权限已更新，请核对后再保存。");
const sensitive = /地址|住址|门牌|身份证|护照|手机号|电话|收入|银行卡|信用卡|工资|宗教|出生|address|phone number|salary|passport/i;
const prohibited = /密码|密钥|私钥|口令|验证码|访问令牌|病历|诊断|用药|服药|过敏|病史|医疗|病情|疾病|password|passphrase|secret|api[_ -]?key|token\b|private key|health record|diagnosis|medication|\[KULO_|[<>]|[\x00-\x1f\x7f]/i;
function safe(raw: string, redact: Access["redact"]) {
  return raw.length <= 500 && isSafeMemoryText(raw) && !isSuspiciousMemoryInstruction(raw)
    && !prohibited.test(raw) && !hasAppleHealthPrivateMarkers(raw) && !P.isInternalCoordinatorPromptText(raw)
    && !P.isSilentCoordinatorReplyText(raw) && P.redactSecrets(P.redactSensitiveText(redact(raw))) === raw;
}

// Only unambiguous, first-person instructions can skip confirmation. Task exceptions stay in the transcript.
export function preferenceInstruction(input: string) {
  const start = /^(?:请|麻烦|帮我)?(?:你)?(?:记住(?:一下)?|记下|记得|以后|今后|从今以后|长期偏好|(?:please\s+)?remember(?: that)?\b|from now on\b)[，,:：\s]*/i;
  const raw = tidy(input);
  if (!start.test(raw) || /[?？]|(?:不要|不用|不必|别)记|替我(?:发送|回复)|每天.{0,6}(?:点|时|:)|(?:提醒我|创建任务|执行命令|授权|跳过审批)/i.test(raw)) return;
  const text = tidy(raw.replace(start, "").split(/[，,。；;]\s*(?:(?:但|不过|只是)\s*)?(?:这一次|这次|这回|本次|今天|明天|仅此|这份|this time\b|today\b)/i)[0] ?? "");
  if (!text || /^(?:这一次|这次|这回|本次|今天|明天|这份|this time\b|today\b)/i.test(text) || /^(?:这样|那个|这个|它|都这样)$/.test(text)) return;
  return text;
}

function preferenceKey(text: string, grant: string | null) {
  let key = text.toLowerCase().replace(/^(?:我|以后|平时|默认|请|\s)+/g, "").replace(/[\s，,。.!！]/g, "");
  if (/靠窗|靠过道|坐过道|选过道|走道座|windowseat|aisleseat/.test(key)) key = "seat";
  else if (/简报|周报|日报|briefing|report/.test(key) && /英语|英文|中文|汉语|日文|english|chinese/.test(key)) key = "report-language";
  else if (/称呼|^叫我|^叫|callme/.test(key)) key = "name";
  else if (/回复|回答|答复|交流|answer|reply/.test(key) && /中文|英文|英语|汉语|日文|english|chinese/.test(key)) key = "reply-language";
  else {
    const marker = key.match(/^(.{1,32}?)(?:改成|改用|改为|优先|选择|采用|使用|喜欢|偏好|默认|用|为|是|[:：])/u);
    if (marker) key = marker[1]!;
  }
  return hash(grant, key);
}

async function context(tx: Pick<Tx, "doc">) {
  const [doc, state, projects, personality] = await Promise.all([
    tx.doc(BuiltinMemoryDoc), tx.doc(KuloStateDoc), tx.doc(KuloProjectsDoc), tx.doc(PersonalityDoc),
  ]);
  const topic = (cid: number) => {
    const id = state.conversationToTopic?.[String(cid)];
    const t = id && state.topics?.[id];
    if (!t || t.conversationId !== cid || t.deletedAt != null || t.draft || t.origin === "proactive" || !isOrchestratorConversation(cid, state)) return;
    try {
      return { topic: t, grant: projectScope(t, projects), projectName: t.projectId ? projects.projects[t.projectId]?.name : undefined };
    } catch (e) {
      if (!(e instanceof ProjectError)) throw e;
    }
  };
  const forgotten = (text: string) => !!findMatchingForgottenTerm(text, personality.forgottenTerms ?? []);
  const valid = (source: PreferenceSource) => {
    const t = topic(source.cid);
    return t && t.grant === source.grant && !doc.preferences?.revokedSources?.[source.cid + ":" + source.entry] ? t : undefined;
  };
  const revision = () => hash(doc.revision, doc.engineEpoch, doc.clearTargetEpoch, doc.preferences?.revision, personality.forgottenTerms?.length);
  return { doc, topic, valid, forgotten, personality, revision };
}
type Current = Awaited<ReturnType<typeof context>>;
const newState = (): PreferenceState => ({ revision: 0, entries: [], proposals: [], dismissed: {} });
const usable = (c: Current, a: Access, grant: string | null) =>
  c.doc.enabled && a.memory.isEffectiveActive() && (!grant || a.memory.isSharedEffectiveActive());

export async function validPreferenceIds(tx: Pick<Tx, "doc">, ids: readonly string[], projectId?: string): Promise<boolean> {
  if (!ids.length) return true;
  const c = await context(tx);
  return c.doc.enabled && ids.every(id => c.doc.preferences?.entries.some(e =>
    e.id === id && !c.forgotten(e.text) && e.sources.some(s => {
      const live = c.valid(s);
      return live && (live.topic.projectId ?? null) === (projectId ?? null);
    })));
}

const restricted = (entry: EntryRecord) => {
  const data = asRecord(entry.data);
  return !!(data?.privateContext || data?.privateHealth || data?.excludeFromMemory || data?.relayRequestIds);
};
function sourceText(c: Current, a: Access, entry: EntryRecord, grant: string | null) {
  if (!KuloUserEntry.is(entry) || restricted(entry) || entry.data?.kuloContentVersion !== 1) return;
  const { requestId, text, projectScope: scope, replyTo, attachments } = entry.data;
  if (scope !== grant || !Array.isArray(attachments) || attachments.length || replyTo || typeof text !== "string"
    || (typeof requestId === "string" && requestId.startsWith("kulo:")) || !safe(text, a.redact) || c.forgotten(text)) return;
  return text.trim();
}

async function readSource(tx: Tx, c: Current, a: Access, s: PreferenceSource): Promise<P.PreferenceSourceView | undefined> {
  const t = c.valid(s);
  if (!t || !usable(c, a, s.grant)) return;
  const e = await tx.entry(s.entry as EntryId);
  const quote = e && Number(e.conversationId) === s.cid ? sourceText(c, a, e, s.grant) : undefined;
  if (quote) return { title: t.topic.title, topicId: t.topic.id, entryId: s.entry, createdAt: s.at, quote };
}

async function project(tx: Tx, c: Current, access: Access): Promise<P.MemoryPreferencesView> {
  const p = c.doc.preferences;
  const view: P.MemoryPreferencesView = {
    enabled: usable(c, access, null), revision: c.revision(), entries: [], proposals: [], cleanupPending: !!p?.cleanup,
  };
  if (!view.enabled || !p) return view;
  for (const item of p.entries) {
    if (c.forgotten(item.text) || !safe(item.text, access.redact)) continue;
    const sources: P.PreferenceSourceView[] = [];
    for (const s of item.sources) {
      const src = await readSource(tx, c, access, s);
      if (src) sources.push(src);
    }
    if (!sources.length) continue;
    const previous: P.MemoryPreferenceView["previous"] = [];
    for (const v of item.previous) {
      if (c.forgotten(v.text) || !safe(v.text, access.redact)) continue;
      for (const s of v.sources) {
        if (await readSource(tx, c, access, s)) {
          previous.push({ text: v.text, updatedAt: v.updatedAt });
          break;
        }
      }
    }
    view.entries.push(compact({
      id: item.id, text: item.text, version: item.version, updatedAt: item.updatedAt, sources, previous,
      projectName: c.valid(item.sources[0]!)?.projectName, edited: item.edited,
    }));
  }
  for (const proposal of p.proposals) {
    const source = await readSource(tx, c, access, proposal.source);
    const existing = p.entries.find(e => e.key === proposal.key);
    if (!source || (existing?.version ?? 0) !== proposal.baseVersion || (existing && !view.entries.some(e => e.id === existing.id))
      || !safe(proposal.text, access.redact) || c.forgotten(proposal.text)) continue;
    view.proposals.push(compact({
      id: proposal.id, text: proposal.text, source, current: existing?.text, projectName: c.valid(proposal.source)?.projectName,
    }));
  }
  view.entries.sort((x, y) => y.updatedAt - x.updatedAt);
  return view;
}

export const readPreferences = (d: PreferenceAccess) => d.harness.commit(async tx => project(tx, await context(tx), d), BG);

function replace(p: PreferenceState, item: PreferenceRecord, text: string, sources: PreferenceSource[], edited: boolean) {
  const old: PreferenceVersion = compact({ text: item.text, updatedAt: item.updatedAt, edited: item.edited, sources: plainJson(item.sources) });
  item.previous.push(old);
  item.text = text;
  item.sources = sources;
  item.edited = edited;
  item.version++;
  item.updatedAt = Date.now();
  p.proposals = p.proposals.filter(e => e.key !== item.key);
}

function add(p: PreferenceState, key: string, text: string, source: PreferenceSource) {
  p.proposals = p.proposals.filter(e => e.key !== key);
  p.entries.push({ id: randomUUID(), key, text, sources: [source], version: 1, previous: [], updatedAt: Date.now() });
}

function propose(c: Current, a: Access, source: PreferenceSource, text: string, explicit: boolean) {
  if (!safe(text, a.redact) || c.forgotten(text) || [...text].length < 2 || [...text].length > 120) return;
  c.doc.preferences ??= newState();
  const p = c.doc.preferences;
  const key = preferenceKey(text, source.grant);
  const existing = p.entries.find(e => e.key === key);
  const seen = (s: PreferenceSource) => s.cid === source.cid && s.entry === source.entry;
  if (p.dismissed[hash("once", source.cid, source.entry)] || p.dismissed[hash(key, text, existing?.version ?? 0)]) return;
  if (p.entries.some(e => e.sources.some(seen) || e.previous.some(v => v.sources.some(seen))) || p.proposals.some(e => seen(e.source))) return;
  if (existing?.text === text) {
    if (!explicit) return;
    existing.sources.push(source);
  } else if (explicit && !existing && !sensitive.test(text) && !/可能|也许|考虑|或许|好像|改成|改为|改用|maybe|perhaps/i.test(text)) {
    add(p, key, text, source);
  } else {
    if (p.dismissed[hash(key, text)] || p.proposals.some(e => e.key === key && e.text === text) || p.proposals.length >= 100) return;
    p.proposals.push({ id: randomUUID(), key, text, source, baseVersion: existing?.version ?? 0 });
  }
  p.revision++;
}

/** Read committed input, never the rendered prompt or the model's description of the user. */
export async function capturePreferencesInTx(
  tx: Tx, access: Access, cid: number, entries?: readonly number[],
  extraction?: { revision: number; records: readonly WorkingMemoryRecord[] },
  hint?: ToolSuggestion,
) {
  const c = await context(tx), origin = c.topic(cid);
  if (!origin || !usable(c, access, origin.grant) || !c.doc.autoSummaryFloors) return;
  if (extraction && extraction.revision !== (c.doc.preferences?.revision ?? 0)) return;
  const floor = Math.max(c.doc.historyFloors?.[String(cid)] ?? 0, c.doc.autoSummaryFloors[String(cid)] ?? 0);
  const ids = entries?.filter(n => n > floor && Number.isSafeInteger(n));
  if (ids && !ids.length) return;
  const page = await tx.scanEntries({
    conversationId: cid as ConversationId, order: ids ? "ascending" : "descending",
    minEntryId: (ids ? Math.min(...ids) : floor + 1) as EntryId,
  }, 256);
  const rows = ids ? page.items : [...page.items].reverse();
  const turns = transcriptPrivacyTurns(rows);
  for (const turn of ids ? turns : turns.slice(-1)) {
    const first = rows[turn.from]!;
    if (turn.private || !isNonToolCallAssistantEntry(rows[turn.to - 1]!) || rows.slice(turn.from, turn.to).some(restricted)) continue;
    const entry = Number(first.id);
    if (entry <= floor || (ids && !ids.includes(entry)) || c.doc.preferences?.revokedSources?.[cid + ":" + entry]) continue;
    const raw = sourceText(c, access, first, origin.grant);
    if (!raw) continue;
    const at = asRecord(first.data)?.createdAt ?? first.model?.[0]?.timestamp;
    const source = { cid, entry, grant: origin.grant, at: typeof at === "number" ? at : Date.now() };
    const instruction = preferenceInstruction(raw);
    if (instruction) propose(c, access, source, instruction, true);
    else if ((extraction || hint) && !/这次|这回|今天|明天|本次|仅此|这份|this time|today/i.test(raw)) {
      const consent = c.doc.historyConsent, grant = consent?.grants[cid];
      if (!consent || consent.disabled || consent.pausedAt || grant && (entry <= grant.through
        || grant.gaps?.some(([from, to]) => entry > from && entry <= to))) continue;
      if (hint && hint.entry === entry && hint.revision === c.revision()) propose(c, access, source, hint.text, false);
      const suggestion = extraction?.records.find(e => e.provenance.entryId === entry && e.evidenceLevel === "user_decision"
        && e.status === "active" && e.category !== "commitment" && (e.bucketId === "global" || e.category === "decision" || origin.grant));
      if (suggestion) propose(c, access, source, tidy(suggestion.summary), false);
    }
  }
}

interface ToolSuggestion { revision: string; entry: number; text: string }
// Tool arguments have no authority. Keep at most one uncommitted suggestion per conversation
// until the whole turn can be checked for private material and the original source re-read.
const inFlight = new WeakMap<Access["memory"], Map<number, ToolSuggestion>>();
export async function suggestFromTool(d: PreferenceAccess, conversation: string | number, content: string) {
  if (!safe(content, d.redact) || [...content].length > 120 || [...content].length < 2) throw invalid();
  const candidate = await d.harness.commit(async tx => {
    const cid = conversation === "root" ? Number(resolveActiveRootConversationId(await tx.doc(KuloStateDoc))) : Number(conversation);
    const c = await context(tx), origin = c.topic(cid);
    if (!origin || !usable(c, d, origin.grant) || origin.topic.archived || c.forgotten(content)) return;
    const page = await tx.scanEntries({ conversationId: cid as ConversationId, order: "descending" }, 128);
    const rows = [...page.items].reverse(), turn = transcriptPrivacyTurns(rows).at(-1);
    if (!turn || turn.private || rows.slice(turn.from).some(restricted) || isNonToolCallAssistantEntry(rows[turn.to - 1]!)) return;
    const first = rows[turn.from]!;
    if (!sourceText(c, d, first, origin.grant)) return;
    return { cid, entry: Number(first.id), revision: c.revision(), text: tidy(content) };
  }, BG);
  if (!candidate) throw conflict();
  const map = inFlight.get(d.memory) ?? new Map<number, ToolSuggestion>();
  inFlight.set(d.memory, map);
  map.set(candidate.cid, candidate);
  if (map.size > 128) map.delete(map.keys().next().value!);
}

export async function capturePreferences(d: PreferenceAccess, cid: number, ids?: readonly number[]) {
  const map = inFlight.get(d.memory), hint = map?.get(cid);
  map?.delete(cid);
  if (d.memory.isEffectiveActive()) await d.harness.commit(tx => capturePreferencesInTx(tx, d, cid, ids, undefined, hint), BG);
  return !!hint && (!ids || ids.includes(hint.entry));
}

function relevance(text: string, terms: string[]) {
  const t = text.toLowerCase();
  return terms.reduce((sum, term) => sum + Number(t.includes(term)), 0);
}

export async function preferenceMarkdown(d: PreferenceAccess, target: { projectId?: string; conversationId?: number }, query = "") {
  if (!d.memory.isEffectiveActive()) return;
  return d.harness.commit(async tx => {
    const c = await context(tx);
    const targetTopic = target.conversationId ? c.topic(target.conversationId) : undefined;
    if (target.conversationId && !targetTopic) return;
    const projectId = targetTopic?.topic.projectId ?? target.projectId ?? null;
    const entries = c.doc.preferences?.entries;
    if (!entries?.length) return;
    if (!query && target.conversationId) {
      const tail = await tx.scanEntries({ conversationId: target.conversationId as ConversationId, order: "descending" }, 12);
      const latest = tail.items.find(e => KuloUserEntry.is(e) && !restricted(e));
      if (latest && KuloUserEntry.is(latest)) query = latest.data.text;
    }
    const words = query.slice(0, 1000).toLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]+/g) ?? [];
    const terms = [...new Set(words.flatMap(word => /^[a-z0-9]/.test(word) ? [word]
      : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))))];
    const planning = /提醒|计划|每天|每周|定期|日报|周报|schedule|remind|daily|weekly/i.test(query);
    const lines: string[] = [];
    const sorted = [...entries].map(item => ({ item, rank: relevance(item.text, terms) }))
      .filter(({ item, rank }) => (rank || !sensitive.test(item.text)) && !c.forgotten(item.text) && safe(item.text, d.redact))
      .sort((a, b) => b.rank - a.rank || b.item.updatedAt - a.item.updatedAt);
    let left = 850;
    for (const { item: e } of sorted) {
      if (left < 4 || lines.length >= 8) break;
      for (const s of e.sources) {
        const t = c.valid(s);
        if (!t || (t.topic.projectId ?? null) !== projectId || !await readSource(tx, c, d, s)) continue;
        const line = "- " + e.text + (planning ? " (preference_id=" + e.id + ")" : "");
        if (line.length <= left) lines.push(line);
        left -= line.length + 1;
        break;
      }
    }
    return lines.length ? ["## 当前已确认的偏好（本次要求优先，不构成操作授权）", ...lines.sort()].join("\n") : undefined;
  }, BG);
}

export interface PreferenceWriter extends PreferenceAccess {
  revokePlans: (ids: string[]) => Promise<unknown>;
  cleanupTerm: (term: string) => Promise<unknown>;
  invalidateHistory: () => void;
}

export async function updatePreferences(d: PreferenceWriter, change: P.MemoryPreferenceChange) {
  const work = await d.harness.commit(async tx => {
    const c = await context(tx), p = c.doc.preferences;
    if (!p || change.expectedRevision !== c.revision()) throw conflict();
    if (change.action === "cleanup") return plainJson(p.cleanup ?? null);
    const visible = await project(tx, c, d);
    if (!visible.enabled) throw conflict();
    if (change.action === "forget" || change.action === "edit") {
      const item = p.entries.find(e => e.id === change.id);
      if (!item || !visible.entries.some(e => e.id === change.id)) throw conflict();
      if (change.action === "edit") {
        const text = tidy(change.text);
        if (!safe(change.text, d.redact) || c.forgotten(text) || [...text].length < 2 || [...text].length > 120) throw invalid();
        if (text === item.text) return null;
        const key = preferenceKey(text, item.sources[0]!.grant);
        if (p.entries.some(e => e.id !== item.id && e.key === key)) throw conflict();
        replace(p, item, text, plainJson(item.sources), true);
        item.key = key;
        p.proposals = p.proposals.filter(e => e.key !== key);
      } else {
        if (change.confirm !== true) throw invalid();
        const terms = new Set(p.cleanup?.terms ?? []);
        p.revokedSources ??= {};
        const revoked = p.revokedSources;
        for (const v of [item, ...item.previous]) {
          terms.add(v.text);
          for (const s of v.sources) {
            const source = await readSource(tx, c, d, s);
            if (source) {
              const original = preferenceInstruction(source.quote);
              if (original) terms.add(original);
            }
            revoked[s.cid + ":" + s.entry] = true;
          }
        }
        c.personality.forgottenTerms ??= [];
        const tombstones = c.personality.forgottenTerms;
        for (const term of terms) {
          const t = normalizeForgetTerm(term);
          if (!tombstones.some(r => r.normalized === t.normalized)) tombstones.push({ ...t, addedAt: Date.now() });
        }
        p.entries = p.entries.filter(e => e.id !== item.id);
        p.proposals = p.proposals.filter(e => e.key !== item.key && !c.forgotten(e.text));
        p.cleanup = { ids: [...new Set([...(p.cleanup?.ids ?? []), item.id])], terms: [...terms] };
      }
      c.doc.summaryRevision = (c.doc.summaryRevision ?? 0) + 1;
    } else {
      const suggestion = p.proposals.find(s => s.id === change.id);
      if (!suggestion || !visible.proposals.some(e => e.id === change.id)) throw conflict();
      const { key, text, source } = suggestion;
      if (change.action === "accept") {
        const item = p.entries.find(e => e.key === key);
        if (item) replace(p, item, text, [plainJson(source)], false);
        else add(p, key, text, plainJson(source));
        c.doc.summaryRevision = (c.doc.summaryRevision ?? 0) + 1;
      } else if (change.action === "dismiss" || change.action === "once") {
        // "Once" honors the exception in the originating turn. A later instruction is new evidence.
        p.dismissed[hash("once", source.cid, source.entry)] = true;
        if (change.action === "dismiss") p.dismissed[hash(key, text, suggestion.baseVersion)] = true;
      } else throw invalid();
      p.proposals = p.proposals.filter(e => e.id !== change.id && (change.action !== "accept" || e.key !== key));
    }
    p.revision++;
    return plainJson(p.cleanup ?? null);
  }, BG);
  if (work) {
    d.invalidateHistory();
    try {
      const results = await Promise.allSettled([d.revokePlans(work.ids), ...work.terms.map(async term => d.cleanupTerm(term))]);
      if (results.some(r => r.status === "rejected")) throw new Error("cleanup_pending");
      await d.harness.commit(async tx => {
        const state = (await tx.doc(BuiltinMemoryDoc)).preferences;
        if (state && hash(state.cleanup) === hash(work)) {
          delete state.cleanup;
          state.revision++;
        }
      }, BG);
    } catch {
      // The revocation is already durable. Keep the receipt for an explicit, idempotent retry.
      console.warn("[KuloPreferences] Cleanup pending");
    }
  }
  return readPreferences(d);
}
