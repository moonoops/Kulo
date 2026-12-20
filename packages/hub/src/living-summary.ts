import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2, APPLE_HEALTH_SLEEP_STAGES,
  isAutonomousCoordinatorPromptText, isSilentCoordinatorReplyText, redactSecrets, redactSensitiveText,
} from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { findMatchingForgottenTerm, type ForgottenTermEntry } from "./personality.js";

export const MAX_LIVING_SUMMARY_BYTES = 2048;
export type LivingSummaryScope = "main" | "worker_project" | "worker_ephemeral";

export interface LivingSummaryAmbientSummarizeInput {
  scope: "global" | "project"; projectId?: string; existing: string; userText: string; assistantText: string;
}
export interface LivingSummaryTurnInput {
  projectId?: string; userText: string; assistantText: string; privateHealth?: boolean; containsSensitiveHealth?: boolean;
  conversationId?: number; inputEntryIds?: readonly number[];
  assertAccess?: () => Promise<void>;
}
export interface SummaryScope {
  scope: LivingSummaryScope; projectId?: string; conversationId?: number; ticketId?: string;
}
export interface SummaryAccess {
  read(scope: SummaryScope, epoch: number): Promise<{ files: string[]; selected: string[] } | undefined>;
  target(scope: SummaryScope & { inputEntryIds?: readonly number[]; unusedRootFile?: boolean }, epoch: number, expectedFile?: string):
    Promise<{ file: string; userText?: string } | undefined>;
}
export interface LivingSummaryServiceOptions {
  stateDir: string;
  /** Undefined from this callback means the scope no longer has memory access. */
  getClearEpoch?: (scope: LivingSummaryScope) => number | undefined;
  access?: SummaryAccess;
  ambientSummarize?: (opts: LivingSummaryAmbientSummarizeInput) => Promise<string | undefined>;
  redact?: (text: string) => string; getForgottenTerms?: (projectId?: string) => Promise<ForgottenTermEntry[]>; now?: () => number;
}

const HEALTH_KEYS = [
  ...new Set([...APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...APPLE_HEALTH_BODY_METRICS_V2, ...APPLE_HEALTH_SLEEP_STAGES]),
].filter((k) => k !== "steps" && k !== "bmi" && k !== "awake");
const HEALTH_KEY_RE = new RegExp(`\\b(?:${HEALTH_KEYS.join("|")})\\b`, "i");
const HEALTH_EXPLICIT_RE =
  /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|kulo_health_write|HK(?:Quantity|Category|Workout|Characteristic)(?:Type|Value|Session|Sample)?|<HealthData\b|dataSource["'\s:=]+apple-health|excludeFromMemory["'\s:=]+true|\[KULO_HEALTH_WAKE\]|\b(?:sleep_stage|stage)["'\s:=]+["']?awake\b|\bawake_sec\b|\bawakeSec\b|\bhealth_(?:status|summary|trends|sleep|sleep_stages|workouts|workout_detail|timeseries|profile_get|baselines|digest|training_logs|profile_update|log_training|update_training|fuse_workout|sync_training)\b/i;
const HEALTH_BIOMETRIC_RE =
  /\b(?:hrv|spo2|vo2\s*max|ecg|ekg|blood\s+pressure|blood\s+glucose|resting\s+heart\s*rate|heart\s+rate\s+variability|heart\s+rate|sleep\s+(?:analysis|duration|stages?|score)|deep\s+sleep|rem\s+sleep|body\s+fat)\b|\b\d+(?:\.\d+)?\s*(?:bpm|mmHg)\b|SpO₂|VO₂|苹果健康|心率|静息心率|血氧|血压|血糖|体脂|体重|体温|心电图|经期|排卵|卡路里|最大摄氧量|睡眠分析|睡眠时长|睡眠阶段|深睡|浅睡/i;
const INTERNAL_BLOCK_RE = /<kulo_(?:conversation_sync|attachments)>[\s\S]*?<\/kulo_(?:conversation_sync|attachments)>/gi;
const INTERNAL_TAG_RE = /\[KULO_(?:WORKER_RELAY|EXTERNAL_PERMISSION|HOST_ACTION_REQUEST|MAIN_CHECKIN|ASSISTANT_WAKE|TURN_ABORTED)\]/g;
const PROMPT_BREAKOUT_TAG_RE =
  /<\s*\/?\s*(?:living_summary|task|context_summary|task_board|review_pack|recalled_memory|attachments|follow_up|kulo_instructions|kulo_worker_project)\b[^>\r\n]*>?/gi;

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
  return true;
}

function assertRegularOrMissing(filePath: string): fs.Stats | undefined {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) throw new Error(`Unsafe living summary file: ${filePath}`);
  return st;
}

function readSafeMarkdownFile(filePath: string, parentDir: string, rootDir: string): string {
  if (!assertSafeDir(rootDir, false) || (parentDir !== rootDir && !assertSafeDir(parentDir, false))) return "";
  if (!assertRegularOrMissing(filePath)) return "";
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error(`Unsafe living summary file: ${filePath}`);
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

function appendSummary(header: string, existing: string, text: string, now: number): string {
  const date = new Date(now).toISOString().slice(0, 10);
  const newBullet = `- [${date}] ${text}`;
  const bullets = existing.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)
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

interface SummaryTarget extends SummaryScope {
  filePath: string; parentDir: string; header: string; epoch: number;
}
interface SummaryWrite extends SummaryScope {
  action: "update" | "append"; summary: string; section?: string;
}

/** Redacted, <=2KB Markdown snapshots isolated by scope and memory clear epoch. */
export class LivingSummaryService {
  readonly #rootDir: string;
  readonly #queue = new SerialQueue();
  readonly #o: LivingSummaryServiceOptions;

  constructor(options: LivingSummaryServiceOptions) {
    this.#o = options;
    // Legacy global and project files can both contain mixed scopes. Never import or overwrite them.
    this.#rootDir = path.join(path.resolve(options.stateDir), "living-summary-v2");
  }

  #redact = (text: string): string => redactSecrets(redactSensitiveText(this.#o.redact?.(text) ?? text));
  #now = (): number => this.#o.now?.() ?? Date.now();
  #epoch = (scope: LivingSummaryScope) => this.#o.getClearEpoch ? this.#o.getClearEpoch(scope) : 0;
  #forgotten = async (projectId?: string) => (await this.#o.getForgottenTerms?.(projectId)) ?? [];

  #target({ scope, projectId }: SummaryScope): SummaryTarget | undefined {
    if (scope !== "main" && scope !== "worker_project") return;
    if (projectId === undefined) {
      if (scope !== "main") return;
    } else if (typeof projectId !== "string" || !projectId.trim() || stripLoneSurrogates(projectId) !== projectId) return;
    const epoch = this.#epoch(scope);
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0) return;
    // Hash every ID, including already-safe ones, to avoid slug aliases and case-insensitive collisions.
    const name = projectId ? createHash("sha256").update(projectId).digest("hex") : "global";
    const parentDir = projectId ? path.join(this.#rootDir, "projects") : this.#rootDir;
    const filePath = path.join(parentDir, `${name}${epoch ? `.${epoch}` : ""}.md`);
    const header = projectId ? "# Living Summary (Project)" : "# Living Summary (Global)";
    return { scope, projectId, filePath, parentDir, header, epoch };
  }

  #sourceFile(target: SummaryTarget, file: string): SummaryTarget {
    if (!file) return target;
    const tag = createHash("sha256").update(file).digest("hex");
    return { ...target, filePath: target.filePath.replace(/\.md$/, `.${tag}.md`) };
  }

  #sanitizeStored(raw: string, forgotten: readonly ForgottenTermEntry[]): string {
    let clean = stripPromptBreakoutTags(stripLoneSurrogates(raw));
    if (hasAppleHealthPrivateMarkers(clean)) return "";
    clean = stripPromptBreakoutTags(this.#redact(clean));
    // Unlike fixed personality sections, model-generated headings can also contain forgotten facts.
    if (forgotten.length) clean = clean.split(/\r\n?|\n/).filter(line => !findMatchingForgottenTerm(line, forgotten)).join("\n");
    clean = truncateUtf8Markdown(clean.replace(/\n{3,}/g, "\n\n"));
    return hasSummaryBodyLines(clean) && !hasAppleHealthPrivateMarkers(clean) ? clean : "";
  }

  #read(target: SummaryTarget, forgotten: readonly ForgottenTermEntry[]): string {
    if (target.epoch !== this.#epoch(target.scope)) return "";
    const raw = readSafeMarkdownFile(target.filePath, target.parentDir, this.#rootDir);
    return raw ? this.#sanitizeStored(raw, forgotten) : "";
  }

  #write(target: SummaryTarget, next: string, forgotten: readonly ForgottenTermEntry[]): string | undefined {
    if (target.epoch !== this.#epoch(target.scope)) return;
    const clean = this.#sanitizeStored(next, forgotten);
    if (!clean) return;
    writeSafeMarkdownAtomic(target.filePath, target.parentDir, this.#rootDir, clean);
    return clean;
  }

  async readGlobal(): Promise<string> {
    return (await this.readForScope({ scope: "main" })) ?? "";
  }

  async readProject(projectId: string): Promise<string> {
    if (!projectId) return "";
    return (await this.readForScope({ scope: "main", projectId })) ?? "";
  }

  async readForScope(opts: SummaryScope, assertAccess?: () => Promise<void>): Promise<string | undefined> {
    const target = this.#target(opts);
    if (!target) return;
    const forgotten = await this.#forgotten(target.projectId);
    if (assertAccess) await assertAccess();
    if (!this.#o.access) return this.#read(target, forgotten) || undefined;
    const access = await this.#o.access.read(opts, target.epoch);
    if (!access) return;
    if (target.epoch !== this.#epoch(target.scope)) return;
    let live = "";
    for (const file of access.files) {
      const text = this.#read(this.#sourceFile(target, file), forgotten);
      if (!text) continue;
      live = live ? truncateUtf8Markdown(`${live}\n${text.replace(target.header, "").trim()}`) : text;
      if (Buffer.byteLength(live) >= MAX_LIVING_SUMMARY_BYTES) break;
    }
    // Keep revocable excerpts out of the file and out of automatic summarization.
    const excerpts = access.selected.filter(text => !findMatchingForgottenTerm(text, forgotten))
      .map(text => cleanTurnSnippet(text, 120)).filter(text => text && !live.includes(text));
    if (!excerpts.length) return live || undefined;
    const history = truncateUtf8Markdown(excerpts.map(text => `- ${text}`).join("\n"), live ? MAX_LIVING_SUMMARY_BYTES / 2 : MAX_LIVING_SUMMARY_BYTES);
    const current = live ? truncateUtf8Markdown(live, MAX_LIVING_SUMMARY_BYTES - Buffer.byteLength(history) - 1) : target.header;
    return this.#sanitizeStored(`${current}\n${history}`, forgotten) || undefined;
  }

  /** MCP writes and automatic updates share one queue and one resolver. */
  async writeForScope(input: SummaryWrite, assertAccess?: () => Promise<void>): Promise<string | undefined> {
    const base = this.#target(input);
    if (!base || hasAppleHealthPrivateMarkers(input.summary)) return;
    return this.#queue.run(async () => {
      const forgotten = await this.#forgotten(base.projectId);
      if (assertAccess) await assertAccess();
      const entry = this.#sanitizeStored(input.summary, forgotten);
      if (!entry) return;
      const access = await this.#o.access?.target({ ...input, unusedRootFile: !base.projectId && !fs.existsSync(base.filePath) }, base.epoch);
      if (this.#o.access && !access) return;
      const target = access ? this.#sourceFile(base, access.file) : base;
      const body = input.section ? `## ${input.section}\n${entry}` : entry;
      const next = input.action === "append"
        ? appendSummary(target.header, this.#read(target, forgotten), `${input.section ? `[${input.section}] ` : ""}${entry}`, this.#now())
        : body.startsWith("#") ? body : `${target.header}\n${body}`;
      return this.#write(target, next, forgotten);
    });
  }

  async updateFromTurn(input: LivingSummaryTurnInput): Promise<void> {
    if (input.privateHealth || input.containsSensitiveHealth || input.userText.split(/\r\n?|\n/).some(isAutonomousCoordinatorPromptText)) return;
    if (hasAppleHealthPrivateMarkers(input.userText) || hasAppleHealthPrivateMarkers(input.assistantText)) return;
    let userText = stripPromptBreakoutTags(this.#redact(input.userText ?? ""), " ").trim();
    const reply = stripPromptBreakoutTags(this.#redact(input.assistantText ?? ""), " ").trim();
    if (isSilentCoordinatorReplyText(reply)) return;
    // A model reply can repeat an unselected, revoked or private source from its own context.
    const assistantText = this.#o.access ? "" : reply;
    if (!userText && !assistantText) return;
    if (this.#o.access && input.conversationId !== undefined && !input.inputEntryIds?.length) return;
    if (hasAppleHealthPrivateMarkers(userText) || hasAppleHealthPrivateMarkers(assistantText)) return;
    const scope = { scope: "main" as const, projectId: input.projectId, conversationId: input.conversationId, inputEntryIds: input.inputEntryIds };
    const base = this.#target(scope);
    if (!base) return;
    await this.#queue.run(async () => {
      let forgotten = await this.#forgotten(base.projectId);
      if (input.assertAccess) await input.assertAccess();
      const access = await this.#o.access?.target({ ...scope, unusedRootFile: !base.projectId && !fs.existsSync(base.filePath) }, base.epoch);
      if (this.#o.access && !access) return;
      if (access?.userText !== undefined) userText = access.userText;
      const target = access ? this.#sourceFile(base, access.file) : base;
      if (target.epoch !== this.#epoch(target.scope)) return;
      if (findMatchingForgottenTerm(userText, forgotten) || findMatchingForgottenTerm(assistantText, forgotten)) return;
      const existing = this.#read(target, forgotten);
      let candidate: string | undefined;
      if (this.#o.ambientSummarize) {
        const { projectId } = target;
        try {
          candidate = await this.#o.ambientSummarize({
            scope: projectId ? "project" : "global", projectId, existing, userText, assistantText,
          });
        } catch { candidate = undefined; }
        // The user may have cleared memory or forgotten a source while the local model was running.
        forgotten = await this.#forgotten(base.projectId);
        if (input.assertAccess) await input.assertAccess();
        if (access && !await this.#o.access?.target(scope, base.epoch, access.file)) return;
        if (findMatchingForgottenTerm(userText, forgotten) || findMatchingForgottenTerm(assistantText, forgotten)
          || findMatchingForgottenTerm(existing, forgotten)) return;
      }
      if (!candidate?.trim()) {
        const u = cleanTurnSnippet(userText, 120), a = cleanTurnSnippet(assistantText, 160);
        if (!u && !a) return;
        candidate = appendSummary(target.header, existing, u && a ? `${u} → ${a}` : a || u, this.#now());
      }
      this.#write(target, candidate, forgotten);
    });
  }
}
