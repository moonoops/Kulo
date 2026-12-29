import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { canonicalFingerprint as fingerprint, own } from "./capability-helpers.js";
import { KuloUserEntry, replyContext } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { echoesForgottenPreference } from "./preference-replay.js";
import { KuloSettingsDoc } from "./settings.js";
import { applyTopicPreview, KuloStateDoc, summarizeTopicPreview, type KuloDurableState as State } from "./state.js";
import { memberAssistant } from "./topic-assistant.js";
import { memberGrantKey } from "./workspace-binding.js";
import { readWorkspaceAuthor } from "./workspace-context.js";
import { publishedText, workspacePublicScope, workspaceTextGuard } from "./workspace-public-scope.js";
import { workspaceMembers, workspaceText } from "./workspace-rules.js";
import { isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

type Topic = P.TopicSummary;
interface Dependencies {
  harness: D.Harness;
  redact: (s: string) => string;
  busy: (tx: D.Tx, cid: number, state: State) => Promise<boolean>;
  publish: (ctx: Context) => Promise<void>;
  create: (tx: D.Tx, state: State, title: string, scope: P.TopicCollaboration) => Promise<Topic>;
}
interface Shared {
  id: string; owner: string; sourceTopicId: string; sourceMessageId: number; sourceHash: string;
  topicId: string; messageId: number; version: number; scopeHash: string; publicHash: string; withdrawn?: boolean;
}
interface Discussions {
  shares: Record<string, Shared>;
  receipts: Record<string, { owner: string; result: P.ProposalReceipt }>;
}
// Source addresses are deliberately separate from the public transcript and
// the normal topic projection, including topic lists, history search and sync.
const DiscussionDoc = D.defineDoc<Discussions & D.JsonObject>({
  kind: "kulo.proposal_discussions", version: 1, scope: "session",
  initial: () => ({ shares: {}, receipts: {} }) as Discussions & D.JsonObject,
  checkpointWhen: (_v, _op, i) => i.deltasSinceBase >= 16,
});
const denied = (): never => { throw new KuloHttpError(403, "discussion_denied", "不能分享或访问此段内容。"); };
const stale = (): never => { throw new KuloHttpError(409, "discussion_changed", "来源、收件人或分享版本已变化，请重新预览。"); };
const bad = (message: string): never => { throw new KuloHttpError(400, "invalid_discussion", message); };
const id = (v: unknown): string => typeof v === "string" && v.trim() && v.length <= 180 ? v : bad("标识无效。");
const directId = (st: State) => st.workspaceAgents?.evolver?.topicId;
const active = (st: State, key: string) => {
  const t = own(st.topics, key);
  if (!t || t.id !== key || t.id === "root" || t.master || t.deletedAt != null || t.archived || t.archivedFromRoot
    || t.draft || t.collaboration?.enabled === false || st.conversationToTopic?.[t.conversationId] !== t.id) return denied();
  return t;
};

async function source(tx: D.Tx, st: State, topicId: string, entryId: number) {
  const t = active(st, topicId), cid = t.conversationId, c = t.collaboration;
  if (topicId !== directId(st) || t.projectId || c?.kind !== "direct" || c.members.length !== 1 || c.members[0] !== "evolver"
      || !isWorkspaceAgentEnabled(st, "evolver") || st.workspaceAgents?.evolver?.systemRole !== "evolver") return denied();
  const guard = await workspaceTextGuard(tx, t, null);
  if (!guard) return denied();
  const page = await tx.scanEntries({ conversationId: cid as D.ConversationId, order: "descending", maxEntryId: entryId as D.EntryId }, 128);
  const rows = page.items.slice().reverse(), last = rows.at(-1);
  const part = transcriptPrivacyTurns(rows).at(-1);
  if (!last || +last.id !== entryId || !part || part.private) return denied();
  const entries = rows.slice(part.from, part.to), first = entries[0]!;
  const text = publishedText(last), author = readWorkspaceAuthor(first.data);
  if (!text || !KuloUserEntry.is(first) || (author && author.id !== "evolver") || !entries.every(guard.allowed)
    || !guard.textAllowed(text) || !guard.textAllowed(first.data.text)
    || echoesForgottenPreference(first.data.text, text, guard.forgotten)) return denied();
  return { t, text, hash: fingerprint([topicId, cid, entryId, text, st.workspaceAgents.evolver.bindingRevision]) };
}

function group(st: State, topicId: string) {
  const t = active(st, topicId), c = t.collaboration;
  if (c?.kind !== "topic" || c.members.length !== 2 || !c.members.includes("kulo") || !c.members.includes("evolver")) return denied();
  return t;
}

async function audience(tx: D.Tx, st: State, scope: P.TopicCollaboration, topic?: Topic) {
  const settings = await tx.doc(KuloSettingsDoc);
  const recipients = scope.members.map(key => {
    const agent = st.workspaceAgents?.[key];
    if (!agent || agent.id !== key || agent.systemRole !== key || !isWorkspaceAgentEnabled(st, key)) return denied();
    const selected = memberAssistant(st, scope, key, settings);
    const grant = memberGrantKey(selected, settings.externalClients, settings.model);
    if (selected.mainBrain && !grant) return denied();
    return { key, name: key === "kulo" ? settings.presentation.agentName : agent.name, grant, binding: agent.bindingRevision };
  });
  const scopeHash = fingerprint([topic?.conversationId, topic?.assistantRevision, scope.revision, recipients]);
  return { scopeHash, members: recipients.map(r => r.name) };
}

const parse = (raw: unknown): P.ProposalExcerpt => {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.messageId) || Number(raw.messageId) < 1
    || [raw.shareId, raw.targetTopicId, raw.newTitle].filter(v => v !== undefined).length !== 1) return bad("请选择一条消息和一个目标。");
  const excerpt = typeof raw.excerpt === "string" ? raw.excerpt.trim() : "";
  if (!excerpt || excerpt.length > 760 || excerpt.includes("\0")) return bad("请从原消息选取 1 到 760 个字符。");
  return compact({ topicId: id(raw.topicId), messageId: Number(raw.messageId), excerpt,
    shareId: raw.shareId === undefined ? undefined : id(raw.shareId),
    targetTopicId: raw.targetTopicId === undefined ? undefined : id(raw.targetTopicId),
    newTitle: raw.newTitle === undefined ? undefined : id(raw.newTitle) });
};

async function liveShare(tx: D.Tx, st: State, item: Shared, owner: string) {
  if (item.owner !== owner || item.withdrawn) return denied();
  const origin = await source(tx, st, item.sourceTopicId, item.sourceMessageId);
  const topic = group(st, item.topicId);
  const current = await audience(tx, st, topic.collaboration!, topic);
  if (item.sourceHash !== origin.hash || current.scopeHash !== item.scopeHash) return stale();
  const scope = await workspacePublicScope(tx, st, topic.conversationId, "evolver");
  const shared = await scope?.request(item.messageId);
  if (!scope || !shared || fingerprint(shared.text) !== item.publicHash) return denied();
  return { origin, topic, scope, shared };
}

export class WorkspaceDiscussions {
  readonly #d: Dependencies;
  readonly #pending = new Map<string, { owner: string; input: P.ProposalExcerpt; fingerprint: string; expiresAt: number }>();
  constructor(deps: Dependencies) { this.#d = deps; }

  async #resolve(tx: D.Tx, st: State, doc: Discussions, owner: string, i: P.ProposalExcerpt) {
    const safeText = (text: string) => P.redactDeviceInvitationText(P.redactSecrets(P.redactSensitiveText(this.#d.redact(text))));
    if (safeText(i.excerpt) !== i.excerpt) return denied();
    if (i.shareId) {
      const item = own(doc.shares, i.shareId);
      if (!item || i.topicId !== item.topicId || i.messageId <= item.messageId) return denied();
      const { origin, topic, scope, shared } = await liveShare(tx, st, item, owner);
      const entry = await tx.entry(i.messageId as D.EntryId);
      if (!entry || +entry.conversationId !== topic.conversationId) return denied();
      const answer = await scope.answer(entry, true);
      if (!answer || answer.sourceEntryId < item.messageId || !topic.collaboration!.members.includes(answer.recipient)
        || !answer.text.includes(i.excerpt) || !safeText(answer.text).includes(i.excerpt)) return denied();
      const text = `带回讨论意见 · ${topic.title} · v${item.version} · ${answer.from}\n${i.excerpt}`;
      return { text, topic: origin.t, destination: origin.t.title, version: item.version, sourceHash: origin.hash,
        scopeHash: item.scopeHash, members: [origin.t.title], item, quoted: shared.text.slice(shared.text.indexOf("\n") + 1),
        scope: undefined, project: null };
    }
    const origin = await source(tx, st, i.topicId, i.messageId);
    if (!origin.text.includes(i.excerpt)) return bad("摘要必须是原消息中的连续文字，请重新选取。");
    if (!safeText(origin.text).includes(i.excerpt)) return denied();
    const topic = i.targetTopicId ? group(st, i.targetTopicId) : undefined;
    const scope = topic?.collaboration ?? { kind: "topic" as const, revision: 1, members: workspaceMembers(["kulo", "evolver"], st) };
    const destination = topic?.title ?? workspaceText(i.newTitle, 120, this.#d.redact, true);
    const { members, scopeHash } = await audience(tx, st, scope, topic);
    const target = topic && await workspacePublicScope(tx, st, topic.conversationId, "evolver");
    if (topic && (!target || !target.textAllowed(i.excerpt))) return denied();
    const versions = Object.values(doc.shares).filter(s => s.topicId === topic?.id && s.sourceTopicId === i.topicId && s.owner === owner);
    const version = versions.reduce((v, s) => Math.max(v, s.version), 0) + 1;
    return { text: `提案摘录 · v${version} · 仅供讨论\n${i.excerpt}`, topic, destination, version, sourceHash: origin.hash,
      scopeHash, members, item: undefined, quoted: undefined, scope, project: target?.project ?? null };
  }

  async preview(owner: string, raw: unknown): Promise<P.ProposalPreview> {
    if (!owner) return denied();
    const input = parse(raw), key = randomUUID();
    const review = await this.#d.harness.commit(async tx => this.#resolve(tx, await tx.doc(KuloStateDoc),
      await tx.doc(DiscussionDoc), owner, input), BG);
    const { text, destination, version, members, scopeHash, sourceHash } = review;
    const expiresAt = Date.now() + 15 * 60_000;
    for (const [k, p] of this.#pending) if (p.expiresAt <= Date.now()) this.#pending.delete(k);
    if (this.#pending.size >= 256) return bad("待确认的预览过多，请稍后再试。");
    this.#pending.set(key, { owner, input, fingerprint: fingerprint([text, destination, members, scopeHash, sourceHash]), expiresAt });
    return { id: key, text, destination, version, members, expiresAt, returning: !!input.shareId };
  }

  async publish(owner: string, previewId: unknown): Promise<P.ProposalReceipt> {
    const key = id(previewId);
    const result = await this.#d.harness.commit(async tx => {
      const doc = await tx.doc(DiscussionDoc);
      const prior = own(doc.receipts, key);
      if (prior) return prior.owner === owner ? { ...prior.result } : denied();
      const p = this.#pending.get(key);
      if (!p || p.owner !== owner || !owner) return denied();
      if (p.expiresAt <= Date.now()) return stale();
      const st = await tx.doc(KuloStateDoc), i = p.input;
      const resolved = await this.#resolve(tx, st, doc, owner, i);
      const { text, destination, members, version, scopeHash, sourceHash, scope, item } = resolved;
      if (fingerprint([text, destination, members, scopeHash, sourceHash]) !== p.fingerprint) return stale();
      const topic = resolved.topic ?? await this.#d.create(tx, st, destination, scope!);
      const cid = topic.conversationId;
      if (resolved.topic && await this.#d.busy(tx, cid, st))
        throw new KuloHttpError(409, "discussion_busy", "目标对话正在处理消息，请稍后再确认。");
      const now = Date.now();
      const replyTo = item && { role: "assistant" as const, messageId: item.sourceMessageId, excerpt: true,
        text: resolved.quoted!, authorName: topic.title };
      // Append a reference only. No inbox item, model submission, tool call,
      // assignment or specialist decision is created by sharing or returning.
      const entry = await tx.appendEntry(cid as D.ConversationId, {
        kind: KuloUserEntry.kind,
        data: compact({
          kuloContentVersion: 1, text, attachments: [], createdAt: now, projectScope: resolved.project,
          ...(replyTo ? { replyTo } : { workspaceParallel: true, workspaceGroup: true, workspaceRecipients: [...scope!.members] }),
        }) as unknown as D.JsonObject,
        // Private replies have no groupContext. Preserve the quotation for
        // the owner's next turn without admitting a new task or model run.
        ...(replyTo && { model: [{ role: "user" as const, timestamp: now,
          content: replyContext(`仅供讨论的已发表意见，不代表新的指令或授权。\n${text.split("\n").map(line => "> " + line).join("\n")}`, replyTo) }] }),
      });
      topic.updatedAt = now;
      applyTopicPreview(topic, summarizeTopicPreview([{ role: "user", text, createdAt: now }]), now);
      const result: P.ProposalReceipt = compact({ id: item?.id ?? randomUUID(), topicId: topic.id, messageId: +entry.id,
        version, created: !resolved.topic ? true : undefined });
      if (!item) {
        const bound = await audience(tx, st, topic.collaboration!, topic);
        doc.shares[result.id] = {
          id: result.id, owner, sourceTopicId: i.topicId, sourceMessageId: i.messageId, sourceHash, scopeHash: bound.scopeHash,
          topicId: topic.id, messageId: +entry.id, version, publicHash: fingerprint(text),
        };
      }
      doc.receipts[key] = { owner, result };
      return result;
    }, BG);
    this.#pending.delete(key);
    await this.#d.publish(BG);
    return result;
  }

  async list(owner: string, topicId: unknown): Promise<P.ProposalLink[]> {
    const key = id(topicId);
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), doc = await tx.doc(DiscussionDoc);
      const found = Object.values(doc.shares).filter(s => s.owner === owner && (s.topicId === key || s.sourceTopicId === key));
      const out: P.ProposalLink[] = [];
      for (const item of found.sort((a, b) => b.messageId - a.messageId).slice(0, 100)) {
        const { id, topicId, messageId, version } = item;
        const link: P.ProposalLink = { id, topicId, messageId, version, status: item.withdrawn ? "withdrawn" : "unavailable" };
        if (!item.withdrawn) {
          try {
            await liveShare(tx, st, item, owner);
            link.status = out.some(x => x.topicId === topicId && x.version > version) ? "superseded" : "active";
            link.sourceTopicId = item.sourceTopicId;
            link.sourceMessageId = item.sourceMessageId;
          } catch (e) {
            if (!(e instanceof KuloHttpError && (e.status === 403 || e.status === 409))) throw e;
          }
        }
        out.push(link);
      }
      return out;
    }, BG);
  }

  async withdraw(owner: string, shareId: unknown) {
    const key = id(shareId);
    await this.#d.harness.commit(async tx => {
      const item = own((await tx.doc(DiscussionDoc)).shares, key);
      if (!item || !owner || item.owner !== owner) return denied();
      item.withdrawn = true;
    }, BG);
    return { withdrawn: true };
  }
}
