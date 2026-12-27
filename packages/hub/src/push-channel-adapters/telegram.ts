import { createHash, randomInt, randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { isRecord } from "../core/validation.js";
import type { PushOutboundHttpRequest, PushOutboundHttpResult, PushOutboundRequester } from "../push-outbound-guard.js";
import { raceAbort } from "../push-vault-store.js";
import type { WebhookAdapterPayload } from "./bark.js";

type Target = Pick<P.TelegramPushChannelConfig, "botToken" | "chatId">;
export type VerifiedTelegramTarget = Target & { botName: string; deviceId: string };
type Begin = ReturnType<typeof P.TelegramBeginSchema.parse>;
type Confirm = ReturnType<typeof P.TelegramConfirmSchema.parse>;
const origin = "https://api.telegram.org";
const botId = (t: Target) => t.botToken.split(":", 1)[0]!;
export const telegramFingerprint = (t: Target) => createHash("sha256").update(["telegram", botId(t), t.chatId].join(":")).digest("hex");
export const telegramLabel = (t: VerifiedTelegramTarget) => "@" + t.botName + (t.chatId.length > 4 ? " · …" + t.chatId.slice(-4) : "");
export const telegramRedactions = (t: Target) => [t.botToken, encodeURIComponent(t.botToken), t.botToken.split(":")[1]!];
const request = (t: Target, method: "sendMessage" | "getMe" | "getChat", data: object): PushOutboundHttpRequest => ({
  url: origin + "/bot" + t.botToken + "/" + method, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});
const send = (t: Target, text: string) => request(t, "sendMessage", {
  chat_id: t.chatId, text, link_preview_options: { is_disabled: true }, protect_content: true,
});
export function buildTelegramRequest(t: Target, p: WebhookAdapterPayload) {
  const text = [p.title, p.subtitle, p.body].filter(Boolean).join("\n");
  const clean = P.redactSensitiveText(text, telegramRedactions(t)).replace(/\d{1,16}(?::|%3a)[a-z0-9_-]{30,}/gi, "[redacted]");
  return send(t, clean.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ""));
}
function result(res: PushOutboundHttpResult) {
  if (!res.ok || res.status !== 200) return;
  try {
    const v: unknown = JSON.parse(res.bodyText);
    if (isRecord(v) && v.ok === true && isRecord(v.result)) return v.result;
  } catch { return undefined; }
}
const isMatch = (value: unknown, id: string) => Number.isSafeInteger(value) && String(value) === id;
const isChat = (chat: unknown, t: Target) => isRecord(chat) && chat.type === "private" && isMatch(chat.id, t.chatId);
const isBot = (user: unknown, t: Target) => isRecord(user) && user.is_bot === true && isMatch(user.id, botId(t));
export function interpretTelegramResponse(t: Target, res: Extract<PushOutboundHttpResult, { ok: true }>): P.PushChannelTestResponse {
  const msg = result(res);
  return msg && isChat(msg.chat, t) && isBot(msg.from, t) && Number.isSafeInteger(msg.message_id) && Number(msg.message_id) > 0
    ? { ok: true, status: res.status } : { ok: false, code: "provider_error", status: res.status };
}

interface Pending {
  owner: string; target: VerifiedTelegramTarget; replace?: Begin["replace"]; code: string; attempts: number; expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}
const invalid = () => new KuloHttpError(400, "telegram_target_invalid", "请检查 Bot 令牌和个人会话，并先在 Telegram 中启动 Bot。");
const expired = () => new KuloHttpError(409, "telegram_challenge_expired", "验证已失效，请重新绑定。");

/** Verify possession without reading other messages or altering a bot's inbound webhook. */
export class TelegramChallenges {
  readonly #pending = new Map<string, Pending>();
  readonly #active = new AbortController();
  readonly #recent = new Map<string, number>();
  constructor(private readonly requester: PushOutboundRequester, private readonly now: () => number,
    private readonly available: () => boolean, private readonly device: () => string) {}
  #forget(id: string) {
    const p = this.#pending.get(id);
    if (p) { clearTimeout(p.timer); this.#pending.delete(id); }
  }
  close() {
    this.#active.abort();
    for (const id of this.#pending.keys()) this.#forget(id);
  }
  async begin(owner: string, input: Begin, isCurrent: () => boolean, authorize?: (consume: boolean) => Promise<boolean>) {
    const { replace, ...t } = input;
    const id = randomUUID(), key = telegramFingerprint(t), now = this.now(), deviceId = this.device();
    for (const [k, until] of this.#recent) if (until <= now) this.#recent.delete(k);
    if (this.#recent.size >= 32 || this.#recent.has(key) || this.#pending.size >= 32) {
      throw new KuloHttpError(429, "telegram_rate_limited", "请稍候再发送验证码。");
    }
    this.#recent.set(key, now + 30_000);
    const signal = AbortSignal.any([this.#active.signal, AbortSignal.timeout(20_000)]);
    const current = () => !signal.aborted && this.available() && deviceId === this.device() && isCurrent();
    const call = async (req: PushOutboundHttpRequest, sendsNotice = false) => {
      const quiet = () => new KuloHttpError(409, "quiet_hours", "免打扰时段内暂停发送验证码。");
      if (sendsNotice && authorize && !await authorize(false)) throw quiet();
      let vetoed = false;
      const allowed = async () => {
        if (!current()) return false;
        if (sendsNotice && authorize && !await authorize(true)) vetoed = true;
        return !vetoed && current();
      };
      if (!current()) throw expired();
      const failure = () => new KuloHttpError(502, "telegram_transport_error", "无法确认 Telegram 响应，请检查网络和会话。");
      let r: PushOutboundHttpResult;
      try { r = await raceAbort(() => this.requester(req, signal, allowed), signal); }
      catch { throw failure(); } // Underlying transport errors may contain a token-bearing URL.
      if (vetoed) throw quiet();
      if (r.ok) return r;
      if (r.code === "http_error" && r.status && r.status < 500) throw invalid();
      throw failure();
    };
    const me = result(await call(request(t, "getMe", {})));
    if (!me || !isBot(me, t) || typeof me.username !== "string" || !/^[a-zA-Z0-9_]{1,64}$/.test(me.username)) throw invalid();
    if (!isChat(result(await call(request(t, "getChat", { chat_id: t.chatId }))), t)) throw invalid();
    const target = { ...t, botName: me.username, deviceId };
    const code = String(randomInt(100_000, 1_000_000));
    const accepted = interpretTelegramResponse(t, await call(send(t, "Kulo 绑定验证码 " + code + "，5 分钟内有效。仅在 Kulo 内填写。"), true));
    if (!accepted.ok) throw invalid();
    if (!current()) throw expired();
    // Only the latest challenge for this bot/chat can be redeemed.
    for (const [oldId, p] of this.#pending) if (telegramFingerprint(p.target) === key) this.#forget(oldId);
    const expiresAt = this.now() + 300_000;
    const timer = setTimeout(() => this.#forget(id), 300_000);
    timer.unref();
    this.#pending.set(id, { owner, target, replace, code, attempts: 0, expiresAt, timer });
    return { challengeId: id, accountLabel: telegramLabel(target), expiresAt };
  }
  consume(owner: string, { challengeId: id, code }: Confirm) {
    const p = this.#pending.get(id);
    if (!p || p.owner !== owner || p.expiresAt <= this.now() || !this.available() || p.target.deviceId !== this.device()) throw expired();
    if (p.code !== code) {
      if (++p.attempts >= 5) { this.#forget(id); throw expired(); }
      throw new KuloHttpError(400, "telegram_code_invalid", "验证码不正确。");
    }
    this.#forget(id);
    return { target: p.target, replace: p.replace };
  }
}
