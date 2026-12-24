import { createHash } from "node:crypto";
import { isSensitiveNotificationPayload } from "@kulo/protocol";
import { asRecord } from "./core/validation.js";
import {
  extractImMessagesFromData, formatLarkLocalIso, larkImArgs, larkProfileArgs, SAFE_CHAT_ID_RE,
  type LarkCliEnvelopeResult,
} from "./connectors/lark-cli-parsers.js";

export interface RecurringLarkAccount { profile: string; fingerprint: string }
type Invoke = (args: string[], authorize: () => Promise<void>) => Promise<LarkCliEnvelopeResult>;
export const documentProof = (xml: string) => createHash("sha256").update(xml.trim().replace(/>\s+</g, "><")).digest("hex");
export const sourceProof = (chatId: string, s: { since: number; until: number; count: number; material?: string }) =>
  createHash("sha256").update(JSON.stringify([chatId, s.since, s.until, s.count, s.material])).digest("hex");
const documentToken = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const incomplete = () => new Error("飞书消息未完整同步，已停止交付。");

// A member's draft is text. In particular, it must never become an XML
// instruction to upload a local file, resolve a link, or mention someone.
export function appendXml(draft: string) {
  const text = draft.trim().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error("本轮稿件无法写入文档。");
  return text.split(/\r\n?|\n/).map(line => "<p>" + line + "</p>").join("");
}

/** Only the bound chat window and revision-guarded document append are
 * exposed. The connector verifies a live account before every page and I/O. */
export function recurringLarkAccess(profile: string, invoke: Invoke, redact: (s: string) => string) {
  return {
    async read(chatId: string, since: number, until: number, authorize: () => Promise<void>) {
      if (!SAFE_CHAT_ID_RE.test(chatId) || !(until > since)) throw incomplete();
      const seen = new Set<string>();
      const messages: Array<{ id: string; at: number; text: string; sender?: string }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const args = ["--chat-id", chatId, "--order", "asc", "--page-size", "50",
          "--start", formatLarkLocalIso(since), "--end", formatLarkLocalIso(until), ...(cursor ? ["--page-token", cursor] : [])];
        const response = await invoke(larkImArgs(profile, "+chat-messages-list", args), authorize);
        if (!response.ok || response.identity !== "user") throw incomplete();
        const data = asRecord(response.data);
        if (!Array.isArray(response.data) && !Array.isArray(data?.messages) && !Array.isArray(data?.items)) throw incomplete();
        const result = extractImMessagesFromData(response.data, { chatId, sourceOrder: "asc" });
        if (result.partial || result.incomplete || result.pendingMessageIds.length || result.pendingThreadIds.length) throw incomplete();
        for (const msg of result.messages) {
          if (msg.chatId !== chatId || !Number.isSafeInteger(msg.occurredAt)) throw incomplete();
          if (msg.occurredAt! < since || msg.occurredAt! >= until || seen.has(msg.messageId)) continue;
          seen.add(msg.messageId);
          if (msg.msgType === "system" || msg.deleted) continue;
          if (!msg.content.trim() || isSensitiveNotificationPayload({
            appId: "lark:" + profile, title: msg.chatName ?? "", subtitle: msg.senderName, body: msg.content,
          })) throw incomplete();
          messages.push({ id: msg.messageId, at: msg.occurredAt!, text: redact(msg.content),
            sender: msg.senderName ? redact(msg.senderName) : undefined });
        }
        if (!result.hasMore) {
          messages.sort((a, b) => a.at - b.at);
          const material = JSON.stringify({ since, until, messages });
          if (material.length > 48_000) throw new Error("本轮消息超出可核对范围，请缩短查询时段。");
          const source = { since, until, count: messages.length, material };
          return { ...source, revision: sourceProof(chatId, source) };
        }
        if (!result.pageToken || cursor === result.pageToken) throw incomplete();
        cursor = result.pageToken;
      }
      throw incomplete();
    },

    async inspect(documentId: string, authorize: () => Promise<void>) {
      if (!documentToken.test(documentId)) throw new Error("请核对飞书文档编号。");
      const args = larkProfileArgs(profile, "docs", "+fetch", "--as", "user", "--doc", documentId,
        "--doc-format", "xml", "--detail", "simple");
      const response = await invoke(args, authorize);
      const data = response.ok && response.identity === "user" ? asRecord(response.data) : undefined;
      const doc = asRecord(data?.document);
      if (!doc || doc.document_id !== documentId || typeof doc.content !== "string" || !doc.content.trim() ||
          !Number.isSafeInteger(doc.revision_id) || Number(doc.revision_id) < 1 || data?.truncated || data?.partial) {
        throw new Error("无法核对飞书文档内容或版本。");
      }
      return { revision: Number(doc.revision_id), xml: doc.content };
    },

    async append(documentId: string, revision: number, draft: string, authorize: () => Promise<void>) {
      if (!documentToken.test(documentId) || !Number.isSafeInteger(revision) || revision < 1) throw new Error("目标文档版本无效。");
      const args = larkProfileArgs(profile, "docs", "+update", "--as", "user", "--doc", documentId,
        "--doc-format", "xml", "--command", "append", "--revision-id", String(revision), "--content", appendXml(draft));
      // A CLI result (including a success) is never the delivery receipt.
      await invoke(args, authorize);
    },
  };
}
