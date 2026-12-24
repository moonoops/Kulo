import { createHash } from "node:crypto";

const pushCap = <T extends { expiresAt: number }>(list: readonly T[], item: T, now: number, max: number): T[] =>
  [...list.filter((x) => x.expiresAt > now), item].slice(-max);
// --- Echo Suppressor ---
export const ECHO_DEFAULT_TTL_MS = 15_000;
const BROWSER_RE = new RegExp(
  "^(?:com\\.google\\.chrome|com\\.apple\\.safari|company\\.thebrowser\\.browser|com\\.microsoft\\.edgemac|"
  + "org\\.mozilla\\.firefox|com\\.brave\\.browser|com\\.operasoftware\\.opera|com\\.vivaldi\\.vivaldi|com\\.github\\.electron)(?:\\.|$)",
  "i",
);
const SEC_RE = /(?:门锁|安防|告警|报警|烟雾|燃气|漏水|入侵|alarm|security|lock|smoke|gas|leak)/i;
const normEcho = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
type EchoToken = { appId: string; hash: string; senders: Set<string>; reqSender: boolean; expiresAt: number };
type EchoIn = { appId: string; driverId?: string; sender?: string; title?: string; body: string; now?: number };
type EchoOut = { appId: string; body: string; selfSenders?: readonly string[]; requireSenderMatch?: boolean; ttlMs?: number; now?: number };

function prepEcho(appRaw: string, body: string, title?: string) {
  const appId = appRaw.trim().toLowerCase();
  const norm = normEcho(body);
  if (!appId || appId === "home-assistant" || SEC_RE.test(`${title ?? ""} ${body}`) || Array.from(norm).length < 12) return null;
  return { appId, hash: createHash("sha256").update(norm).digest("hex") };
}
export class AssistantEchoSuppressor {
  #tokens: EchoToken[] = [];
  #self: Array<{ norm: string; expiresAt: number }> = [];
  recordSelfNotification(body: string | undefined, now = Date.now()) {
    const norm = normEcho(body ?? "");
    if (norm) this.#self = pushCap(this.#self, { norm, expiresAt: now + 30_000 }, now, 64);
  }
  isSelfNotificationEcho(c: EchoIn): boolean {
    if (!BROWSER_RE.test(c.appId.trim().toLowerCase()) || (c.title ?? "").trim().toLowerCase() !== "kulo") return false;
    this.#self = this.#self.filter((t) => t.expiresAt > (c.now ?? Date.now()));
    const body = normEcho(c.body);
    return Boolean(body && this.#self.some((t) => body === t.norm || body.includes(t.norm) || t.norm.includes(body)));
  }
  recordOutgoing(i: EchoOut): boolean {
    const p = prepEcho(i.appId, i.body);
    if (!p) return false;
    const now = i.now ?? Date.now();
    const ttl = Math.max(1_000, Math.min(i.ttlMs ?? ECHO_DEFAULT_TTL_MS, 30_000));
    const senders = new Set((i.selfSenders ?? []).map(normEcho).filter(Boolean));
    this.#tokens = pushCap(this.#tokens, { ...p, senders, reqSender: Boolean(i.requireSenderMatch), expiresAt: now + ttl }, now, 128);
    return true;
  }
  consumeIfEcho(c: EchoIn): boolean {
    const p = prepEcho(c.appId, c.body, c.title);
    if (!p) return false;
    this.#tokens = this.#tokens.filter((t) => t.expiresAt > (c.now ?? Date.now()));
    const sender = c.sender ? normEcho(c.sender) : "";
    const idx = this.#tokens.findIndex((t) =>
      t.appId === p.appId && t.hash === p.hash &&
      (!sender || (t.senders.size ? t.senders.has(sender) : !t.reqSender && c.driverId !== "lark-cli")),
    );
    if (idx < 0) return false;
    this.#tokens.splice(idx, 1);
    return true;
  }
  get activeCount() {
    this.#tokens = this.#tokens.filter((t) => t.expiresAt > Date.now());
    return this.#tokens.length;
  }
  clear() {
    this.#tokens = [];
    this.#self = [];
  }
}
