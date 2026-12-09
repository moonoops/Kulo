import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2, APPLE_HEALTH_SLEEP_STAGES,
  isSilentCoordinatorReplyText, redactSecrets, redactSensitiveText,
} from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { stripAllForgottenTermsFromMarkdown, type ForgottenTermEntry } from "./personality.js";

export const MAX_LIVING_SUMMARY_BYTES = 2048;
export type LivingSummaryScope = "main" | "worker_project" | "worker_ephemeral";

export interface LivingSummaryAmbientSummarizeInput {
  scope: "global" | "project"; projectId?: string; existing: string; userText: string; assistantText: string;
}
export interface LivingSummaryTurnInput {
  projectId?: string; userText: string; assistantText: string; privateHealth?: boolean; containsSensitiveHealth?: boolean;
}
export interface LivingSummaryServiceOptions {
  stateDir: string;
  ambientSummarize?: (opts: LivingSummaryAmbientSummarizeInput) => Promise<string | undefined>;
  redact?: (text: string) => string; getForgottenTerms?: () => Promise<ForgottenTermEntry[]>; now?: () => number;
}

const HEALTH_KEYS = [
  ...new Set([...APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...APPLE_HEALTH_BODY_METRICS_V2, ...APPLE_HEALTH_SLEEP_STAGES]),
].filter((k) => k !== "steps" && k !== "bmi");
const HEALTH_KEY_RE = new RegExp(`\\b(?:${HEALTH_KEYS.join("|")})\\b`, "i");
const HEALTH_EXPLICIT_RE =
  /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|kulo_health_write|HK(?:Quantity|Category|Workout|Characteristic)(?:Type|Value|Session|Sample)?|<HealthData\b|dataSource["'\s:=]+apple-health|excludeFromMemory["'\s:=]+true|\[KULO_HEALTH_WAKE\]|\bhealth_(?:status|summary|trends|sleep|sleep_stages|workouts|workout_detail|timeseries|profile_get|baselines|digest|training_logs|profile_update|log_training|update_training|fuse_workout|sync_training)\b/i;
const HEALTH_BIOMETRIC_RE =
  /\b(?:hrv|spo2|vo2\s*max|ecg|ekg|blood\s+pressure|blood\s+glucose|resting\s+heart\s*rate|heart\s+rate\s+variability|heart\s+rate|sleep\s+(?:analysis|duration|stages?|score)|deep\s+sleep|rem\s+sleep|body\s+fat)\b|\b\d+(?:\.\d+)?\s*(?:bpm|mmHg)\b|SpO₂|VO₂|苹果健康|心率|静息心率|血氧|血压|血糖|体脂|体重|体温|心电图|经期|排卵|卡路里|最大摄氧量|睡眠分析|睡眠时长|睡眠阶段|深睡|浅睡/i;
const INTERNAL_BLOCK_RE = /<kulo_(?:conversation_sync|attachments)>[\s\S]*?<\/kulo_(?:conversation_sync|attachments)>/gi;
const INTERNAL_TAG_RE = /\[KULO_(?:WORKER_RELAY|EXTERNAL_PERMISSION|HOST_ACTION_REQUEST|MAIN_CHECKIN|ASSISTANT_WAKE|TURN_ABORTED)\]/g;
const PROMPT_BREAKOUT_TAG_RE =
  /<\s*\/?\s*(?:living_summary|task|context_summary|task_board|review_pack|recalled_memory|attachments|follow_up|kulo_instructions|kulo_worker_project)\b[^>\r\n]*>?/gi;
const SAFE_PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function stripLoneSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function stripPromptBreakoutTags(text: string, replacement = ""): string {
  let out = text;
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(PROMPT_BREAKOUT_TAG_RE, replacement);
  }
  return out;
}

function hasSummaryBodyLines(markdown: string): boolean {
  return markdown.replace(/\r\n?/g, "\n").split("\n").some((line) => {
    const t = line.trim();
    return Boolean(t && !t.startsWith("#"));
  });
}

/** Returns true when text contains Apple Health private markers or biometric telemetry. */
export function hasAppleHealthPrivateMarkers(text: string): boolean {
  return Boolean(text) && (HEALTH_EXPLICIT_RE.test(text) || HEALTH_KEY_RE.test(text) || HEALTH_BIOMETRIC_RE.test(text));
}

function truncateUtf8Chars(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = "", bytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

/** Truncates Markdown cleanly to <= maxBytes UTF-8 on line/codepoint boundaries. */
export function truncateUtf8Markdown(text: string, maxBytes = MAX_LIVING_SUMMARY_BYTES): string {
  const norm = stripLoneSurrogates(text).replace(/\r\n?/g, "\n").trim();
  if (!norm || maxBytes <= 0) return "";
  if (Buffer.byteLength(norm, "utf8") <= maxBytes) return norm;
  const kept: string[] = [];
  let usedBytes = 0;
  for (const line of norm.split("\n")) {
    const sepBytes = kept.length ? 1 : 0, lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + sepBytes + lineBytes <= maxBytes) { kept.push(line); usedBytes += sepBytes + lineBytes; continue; }
    if (kept.length === 0 || kept.every((l) => !l.trim() || l.trim().startsWith("#"))) {
      const sliced = truncateUtf8Chars(line, maxBytes - usedBytes - sepBytes);
      if (sliced) kept.push(sliced);
    }
    break;
  }
  return kept.join("\n").trimEnd();
}

function safeProjectSlug(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed) throw new Error("Project ID is required");
  if (SAFE_PROJECT_RE.test(trimmed)) return trimmed;
  const base = trimmed.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "project";
  return `${base}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
}

function assertSafeDir(dirPath: string, create: boolean): boolean {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Unsafe living summary directory: ${dirPath}`);
    return true;
  }
  if (!create) return false;
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) throw new Error(`Unsafe living summary directory: ${dirPath}`);
  try { fs.chmodSync(dirPath, 0o700); } catch {}
  return true;
}

function assertRegularOrMissing(filePath: string): fs.Stats | undefined {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`Unsafe living summary file: ${filePath}`);
  return st;
}

function readSafeMarkdownFile(filePath: string, parentDir: string, rootDir: string): string {
  if (!assertSafeDir(rootDir, false) || (parentDir !== rootDir && !assertSafeDir(parentDir, false))) return "";
  if (!assertRegularOrMissing(filePath)) return "";
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Unsafe living summary file: ${filePath}`);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

function writeSafeMarkdownAtomic(filePath: string, parentDir: string, rootDir: string, content: string): void {
  assertSafeDir(rootDir, true);
  if (parentDir !== rootDir) assertSafeDir(parentDir, true);
  assertRegularOrMissing(filePath);
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    const fd = fs.openSync(tmpPath, flags, 0o600);
    try { fs.writeFileSync(fd, content, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    assertRegularOrMissing(filePath);
    fs.renameSync(tmpPath, filePath);
  } finally { fs.rmSync(tmpPath, { force: true }); }
}

function cleanTurnSnippet(text: string, maxChars: number): string {
  const withoutTags = stripPromptBreakoutTags(
    stripLoneSurrogates(text).replace(INTERNAL_BLOCK_RE, " ").replace(INTERNAL_TAG_RE, " "),
    " ",
  );
  const stripped = withoutTags.replace(/^\[[^\]]+\]\s*/gm, "").replace(/\s+/g, " ").trim();
  if (!stripped) return "";
  const chars = Array.from(stripped);
  return chars.length <= maxChars ? stripped : `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function mergeDeterministicSummary(opts: {
  scope: "global" | "project"; projectId?: string; existing: string; userText: string; assistantText: string; now: number;
}): string {
  const header = opts.scope === "global" ? "# Living Summary (Global)" : `# Living Summary (${safeProjectSlug(opts.projectId!)})`;
  const u = cleanTurnSnippet(opts.userText, 120), a = cleanTurnSnippet(opts.assistantText, 160);
  if (!u && !a) return truncateUtf8Markdown(opts.existing, MAX_LIVING_SUMMARY_BYTES);
  const date = new Date(opts.now).toISOString().slice(0, 10);
  const newBullet = `- [${date}] ${u && a ? `${u} → ${a}` : (a || u)}`;
  const bullets = opts.existing.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)
    .filter((l) => !l.startsWith("#")).map((l) => (l.startsWith("- ") ? l : `- ${l}`));
  const normKey = (b: string) => b.replace(/^- \[\d{4}-\d{2}-\d{2}\]\s*/, "- ").toLowerCase();
  const deduped = [...bullets.filter((b) => normKey(b) !== normKey(newBullet)), newBullet];

  // Pack header + newest bullets within 2048 UTF-8 bytes so summaries stay rolling instead of freezing.
  const keptRev: string[] = [];
  const headerBytes = Buffer.byteLength(`${header}\n`, "utf8");
  let used = headerBytes;
  for (let i = deduped.length - 1; i >= 0; i--) {
    const b = deduped[i]!, bBytes = Buffer.byteLength(b, "utf8") + (keptRev.length ? 1 : 0);
    if (used + bBytes > MAX_LIVING_SUMMARY_BYTES) break;
    keptRev.push(b); used += bBytes;
  }
  const combined = keptRev.length
    ? `${header}\n${keptRev.reverse().join("\n")}`
    : `${header}\n${truncateUtf8Chars(newBullet, Math.max(0, MAX_LIVING_SUMMARY_BYTES - headerBytes))}`;
  return truncateUtf8Markdown(combined, MAX_LIVING_SUMMARY_BYTES);
}

function packScopedSummaries(primary: string, secondary: string): string | undefined {
  const p = truncateUtf8Markdown(primary, MAX_LIVING_SUMMARY_BYTES);
  const s = truncateUtf8Markdown(secondary, MAX_LIVING_SUMMARY_BYTES);
  if (!p && !s) return undefined;
  if (!s) return p;
  if (!p) return s;
  const joined = `${p}\n\n${s}`;
  if (Buffer.byteLength(joined, "utf8") <= MAX_LIVING_SUMMARY_BYTES) return joined;
  const pClipped = truncateUtf8Markdown(p, Math.max(1200, MAX_LIVING_SUMMARY_BYTES - Buffer.byteLength(s, "utf8") - 2));
  const remaining = MAX_LIVING_SUMMARY_BYTES - Buffer.byteLength(pClipped, "utf8") - 2;
  if (remaining < 64) return pClipped;
  const sClipped = truncateUtf8Markdown(s, remaining);
  return sClipped ? `${pClipped}\n\n${sClipped}` : pClipped;
}

/**
 * Tier-0 Living Summary manager storing redacted, <=2KB Markdown snapshots
 * with strict Apple Health exclusion and symlink-safe atomic writes.
 */
export class LivingSummaryService {
  readonly #rootDir: string;
  readonly #projectsDir: string;
  readonly #globalPath: string;
  readonly #queue = new SerialQueue();
  readonly #o: LivingSummaryServiceOptions;

  constructor(options: LivingSummaryServiceOptions) {
    this.#o = options;
    this.#rootDir = path.join(path.resolve(options.stateDir), "living-summary");
    this.#projectsDir = path.join(this.#rootDir, "projects");
    this.#globalPath = path.join(this.#rootDir, "global.md");
  }

  #redact = (text: string): string => redactSecrets(redactSensitiveText(this.#o.redact?.(text) ?? text));
  #now = (): number => this.#o.now?.() ?? Date.now();
  #sanitizeStored = (raw: string, forgotten: readonly ForgottenTermEntry[]): string => {
    let clean = stripPromptBreakoutTags(stripLoneSurrogates(raw));
    if (forgotten.length) clean = stripAllForgottenTermsFromMarkdown(clean, forgotten).content;
    clean = stripPromptBreakoutTags(this.#redact(clean)).replace(/\n{3,}/g, "\n\n").trim();
    if (!clean || !hasSummaryBodyLines(clean)) return "";
    return truncateUtf8Markdown(clean, MAX_LIVING_SUMMARY_BYTES);
  };
  #projectPath(projectId: string): string {
    const file = path.join(this.#projectsDir, `${safeProjectSlug(projectId)}.md`);
    const rel = path.relative(this.#projectsDir, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Invalid project summary path");
    return file;
  }

  async readGlobal(): Promise<string> {
    const raw = readSafeMarkdownFile(this.#globalPath, this.#rootDir, this.#rootDir);
    if (!raw) return "";
    const forgotten = await this.#o.getForgottenTerms?.().catch(() => []) ?? [];
    return this.#sanitizeStored(raw, forgotten);
  }

  async readProject(projectId: string): Promise<string> {
    if (!projectId?.trim()) return "";
    const raw = readSafeMarkdownFile(this.#projectPath(projectId), this.#projectsDir, this.#rootDir);
    if (!raw) return "";
    const forgotten = await this.#o.getForgottenTerms?.().catch(() => []) ?? [];
    return this.#sanitizeStored(raw, forgotten);
  }

  async readForScope(opts: { scope: LivingSummaryScope; projectId?: string }): Promise<string | undefined> {
    if (opts.scope === "worker_ephemeral") return (await this.readGlobal()) || undefined;
    const pid = opts.projectId?.trim();
    const [globalText, projectText] = await Promise.all([this.readGlobal(), pid ? this.readProject(pid) : Promise.resolve("")]);
    return opts.scope === "main" ? packScopedSummaries(globalText, projectText) : packScopedSummaries(projectText, globalText);
  }

  async updateFromTurn(input: LivingSummaryTurnInput): Promise<void> {
    if (input.privateHealth || input.containsSensitiveHealth) return;
    if (hasAppleHealthPrivateMarkers(input.userText) || hasAppleHealthPrivateMarkers(input.assistantText)) return;
    const cleanUser = stripPromptBreakoutTags(this.#redact(input.userText ?? ""), " ").trim();
    const cleanAssistant = stripPromptBreakoutTags(this.#redact(input.assistantText ?? ""), " ").trim();
    if ((!cleanUser && !cleanAssistant) || isSilentCoordinatorReplyText(cleanAssistant)) return;
    if (hasAppleHealthPrivateMarkers(cleanUser) || hasAppleHealthPrivateMarkers(cleanAssistant)) return;
    const projectId = input.projectId?.trim() || undefined;
    await this.#queue.run(async () => {
      const forgotten = await this.#o.getForgottenTerms?.().catch(() => []) ?? [];
      await this.#updateTarget("global", undefined, this.#globalPath, this.#rootDir, cleanUser, cleanAssistant, forgotten);
      if (projectId) {
        await this.#updateTarget("project", projectId, this.#projectPath(projectId), this.#projectsDir, cleanUser, cleanAssistant, forgotten);
      }
    });
  }

  async #updateTarget(
    scope: "global" | "project", projectId: string | undefined, filePath: string, parentDir: string,
    userText: string, assistantText: string, forgotten: readonly ForgottenTermEntry[],
  ): Promise<void> {
    const rawExisting = readSafeMarkdownFile(filePath, parentDir, this.#rootDir);
    const existing = rawExisting ? this.#sanitizeStored(rawExisting, forgotten) : "";
    let candidate: string | undefined;
    if (this.#o.ambientSummarize) {
      try { candidate = await this.#o.ambientSummarize({ scope, ...(projectId ? { projectId } : {}), existing, userText, assistantText }); }
      catch { candidate = undefined; }
    }
    const cleanCandidate = candidate?.trim() ? stripPromptBreakoutTags(this.#redact(candidate)).trim() : "";
    if (cleanCandidate && hasAppleHealthPrivateMarkers(cleanCandidate)) return;
    let next = cleanCandidate
      ? cleanCandidate
      : mergeDeterministicSummary({ scope, projectId, existing, userText, assistantText, now: this.#now() });
    if (hasAppleHealthPrivateMarkers(next)) return;
    next = this.#sanitizeStored(next, forgotten);
    if (!next || next === existing || hasAppleHealthPrivateMarkers(next)) return;
    writeSafeMarkdownAtomic(filePath, parentDir, this.#rootDir, `${next}\n`);
  }
}
