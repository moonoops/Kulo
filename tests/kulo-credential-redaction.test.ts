import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { transform } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createRegistry, defineDoc, defineEntry, Harness, LiveDoc, MemoryStorage,
  ROOT_CONVERSATION_ID, type JsonObject, type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { EnvManager } from "@kulo/env";
import {
  formatDeviceChatInvitation, formatDeviceInstallerInstructions, redactSensitiveText,
} from "@kulo/protocol";
import { withKuloCompactionModels } from "../packages/hub/src/compaction-redaction.js";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { ConnectionVaultError, LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { KuloConversationHistory } from "../packages/hub/src/conversation-history.js";
import {
  createCredentialRedactionExtension, redactCredentialData,
  scrubStoredConversationSecrets, wrapRedactedStorage,
} from "../packages/hub/src/credential-redaction.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { MAX_WORKER_SHELL_TIMEOUT_SECONDS } from "../packages/hub/src/tools-worker.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const secret = "sensitive-history-value-98451";
const redact = (text: string) => text.replaceAll(secret, "[已隐藏]");
const testKeyStore = { getOrCreateKey: async () => Buffer.alloc(32, 7) };
const hasBytes = (file: string, needle: string) => fs.readFileSync(file).includes(Buffer.from(needle));
const img = (data: string, mimeType = "image/png") => ({ type: "image", mimeType, data });

afterEach(() => {
  vi.restoreAllMocks();
});

const NotesDoc = defineDoc<{ notes: string; password?: string } & JsonObject>({
  kind: "redaction-test-notes", version: 1, scope: "session",
  initial: () => ({ notes: "initial notes" }), checkpointWhen: () => false,
});
const UserEntry = defineEntry<{ text: string }>("redaction-test-user");
const SecretSettingsDoc = defineDoc<{
  model: { apiKey: string; defaultProvider: string };
  memory: { routerApiKey: string; workerApiKey: string; sharedReadApiKey: string };
  snapshots: Array<{ model: { apiKey: string } }>;
} & JsonObject>({
  kind: "kulo.settings", version: 1, scope: "session", checkpointWhen: () => false,
  initial: () => ({
    model: { apiKey: "", defaultProvider: "openai" },
    memory: { routerApiKey: "", workerApiKey: "", sharedReadApiKey: "" },
    snapshots: [],
  }),
});

function makeSealing() {
  const values = new Map<string, Record<string, string>>();
  const known = new Set<string>();
  return {
    values,
    redact: (text: string) => [...known].reduce((v, item) => v.replaceAll(item, "[已隐藏]"), text),
    options: {
      vault: {
        get: async (ref: string) => values.get(ref),
        set: async (ref: string, fields: Record<string, string>) => {
          values.set(ref, structuredClone(fields));
        },
      },
      rememberSecrets: (secrets: readonly string[]) => {
        for (const value of secrets) known.add(value);
      },
    },
  };
}

async function openHarness(storage: Storage) {
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
  registerCleanup(() => harness.close(ctx));
  await harness.root(ctx);
  return harness;
}

async function openConnections(stateDir: string, keyStore: { getOrCreateKey: () => Promise<Buffer> } = testKeyStore) {
  const vault = new LocalConnectionVault({ stateDir, keyStore });
  const manager = new KuloConnections({ stateDir, vault });
  await manager.initialize();
  return { vault, manager };
}

function seedRawSqlite(filename: string, rows: Array<[number, Record<string, unknown>]>) {
  const db = new DatabaseSync(filename);
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO entries VALUES (?, ?)");
  for (const [id, rec] of rows) insert.run(id, JSON.stringify(rec));
  db.close();
}

function copyBackup(root: string, src: string, name = "kulo-before-state-v2.sqlite"): string {
  const dir = path.join(root, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  fs.copyFileSync(src, target);
  return target;
}

function assertCleanFiles(files: readonly string[], needles: readonly string[]) {
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    for (const needle of needles) expect(hasBytes(file, needle), `${file} contains ${needle}`).toBe(false);
  }
}

function extractHooks(
  redactFn: (text: string) => string,
  options?: Parameters<typeof createCredentialRedactionExtension>[1],
) {
  const extension = createCredentialRedactionExtension(redactFn, options);
  return {
    extension,
    generation: extension.hooks![0]!.handlers as {
      beforeRequest: (r: unknown) => { messages: unknown };
      beforeProviderRequest: (r: unknown) => { payload: unknown };
    },
    tools: extension.hooks![1]!.handlers as {
      beforeTool: (c: unknown) => { arguments: unknown };
      afterTool: (c: unknown, r: unknown) => Record<string, unknown>;
    },
    compaction: extension.hooks![2]!.handlers as {
      beforeCompact: (i: unknown, a?: unknown, c?: unknown) => unknown;
    },
  };
}

function makePngB64(opts: { payloadBytes?: Buffer; minTotalBytes?: number } = {}): string {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.from("0000000d494844520000001000000010080200000000000000", "hex");
  const iend = Buffer.from("0000000049454e44ae426082", "hex");
  const extra = Math.max(0, (opts.minTotalBytes ?? 0) - (sig.length + ihdr.length + iend.length + 12 + (opts.payloadBytes?.length ?? 0)));
  const idatBody = Buffer.concat([
    Buffer.from([0x78]),
    opts.payloadBytes ?? Buffer.from([1, 2, 3]),
    extra > 0 ? Buffer.alloc(extra, 0x5a) : Buffer.alloc(0),
  ]);
  const idatLen = Buffer.alloc(4);
  idatLen.writeUInt32BE(idatBody.length, 0);
  return Buffer.concat([sig, ihdr, idatLen, Buffer.from("IDAT"), idatBody, Buffer.alloc(4), iend]).toString("base64");
}

const makeJpegB64 = () =>
  Buffer.concat([Buffer.from("ffd8ffe000104a4649460001", "hex"), Buffer.alloc(50, 0x33), Buffer.from("ffd9", "hex")]).toString("base64");
const makeGifB64 = () =>
  Buffer.concat([Buffer.from("47494638396110001000000000", "hex"), Buffer.alloc(50, 0x22), Buffer.from([0x3b])]).toString("base64");
const makeWebpB64 = () => {
  const vp8l = Buffer.concat([Buffer.from("2f00000000", "hex"), Buffer.alloc(39, 0x44)]);
  const subLen = Buffer.alloc(4);
  subLen.writeUInt32LE(vp8l.length, 0);
  const payload = Buffer.concat([Buffer.from("WEBPVP8L"), subLen, vp8l]);
  const riffLen = Buffer.alloc(4);
  riffLen.writeUInt32LE(payload.length, 0);
  return Buffer.concat([Buffer.from("RIFF"), riffLen, payload]).toString("base64");
};

describe("credential-safe durable history", () => {
  it("redacts free text, named secrets, protocol-like payload fields, and dynamic keys while preserving identities", () => {
    const data = {
      type: "api_key", provider: "openai", role: "user", status: "running", connectionId: secret,
      text: `saved ${secret}`,
      details: { password: "opaque-unlabelled-value", refresh_token: secret, username: "admin" },
      credentialRefs: { routerApiKey: "memory-service:connect-standard:routerApiKey", workerApiKey: secret },
      bytes: new Uint8Array([1, 2]), secretFields: ["password", "apiKey"],
    };
    const next = redactCredentialData(data, redact);
    expect(next).toMatchObject({
      text: "saved [已隐藏]", type: "api_key", connectionId: secret, secretFields: data.secretFields,
      details: { password: "[已隐藏]", refresh_token: "[已隐藏]", username: "admin" },
      credentialRefs: { routerApiKey: "memory-service:connect-standard:routerApiKey", workerApiKey: "[已隐藏]" },
    });
    expect(next.bytes).toBe(data.bytes);
    expect(data.details.password).toBe("opaque-unlabelled-value");

    const arbitrary = Object.fromEntries(
      ["id", "type", "kind", "role", "status", "state", "api", "provider", "modelId", "connectionId"].map((k) => [k, secret]),
    );
    const wrapped = redactCredentialData({
      id: "entry-identity", type: "text", kind: "message", role: "user", status: "running",
      payload: { ...arbitrary, nested: [{ ...arbitrary }] },
      data: arbitrary, structuredOutput: arbitrary, details: arbitrary,
      credentialRefs: { routerApiKey: "memory-service:existing-job:routerApiKey" },
    }, redact);
    for (const ch of ["payload", "data", "structuredOutput", "details"] as const) {
      expect(JSON.stringify(wrapped[ch])).not.toContain(secret);
    }
    expect(wrapped).toMatchObject({
      id: "entry-identity", type: "text", kind: "message", role: "user", status: "running",
      credentialRefs: { routerApiKey: "memory-service:existing-job:routerApiKey" },
    });

    const dyn = redactCredentialData({
      data: { text: "ordinary history text" },
      payload: { [secret]: { nested: true } },
      structuredOutput: { [secret]: "one", "[已隐藏]": "two" },
      details: { nested: [{ [secret]: "three" }] },
    }, redact);
    expect(dyn.data).toEqual({ text: "ordinary history text" });
    expect(JSON.stringify(dyn)).not.toContain(secret);
    expect(Object.values(dyn.structuredOutput)).toEqual(["one", "two"]);
  });

  it("filters committed entries, custom echoes, hooks, and refuses secret-bearing documents or split deltas", async () => {
    const backend = new MemoryStorage();
    const harness = await openHarness(wrapRedactedStorage(backend, redact));
    const customEntry = defineEntry<{ id: string; status: string; details: Record<string, string> }>("custom-credential-echo");
    await harness.commit(async (tx) => {
      await tx.doc(NotesDoc);
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
        data: { text: `please remember ${secret}` },
        model: [{ role: "user", content: `please remember ${secret}`, timestamp: 1 }],
      });
      await tx.appendEntry(customEntry, ROOT_CONVERSATION_ID, {
        data: { id: secret, status: secret, details: { [secret]: "dynamic-key-echo" } },
      });
    }, ctx);
    const stored = JSON.stringify(await backend.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 100, undefined, ctx));
    expect(stored).not.toContain(secret);
    expect(stored).toContain("[已隐藏]");

    await expect(harness.commit(async (tx) => { (await tx.doc(NotesDoc)).notes = secret; }, ctx))
      .rejects.toThrow("凭据不能写入普通状态记录");

    const deltaH = await openHarness(wrapRedactedStorage(new MemoryStorage(), redact));
    await deltaH.commit(async (tx) => { (await tx.doc(NotesDoc)).notes = secret.slice(0, 10); }, ctx);
    await expect(deltaH.commit(async (tx) => { (await tx.doc(NotesDoc)).notes += secret.slice(10); }, ctx))
      .rejects.toThrow("凭据不能写入普通状态记录");

    const { generation, tools, compaction } = extractHooks(redact);
    expect(JSON.stringify(generation.beforeRequest({ messages: [{ role: "user", content: secret }] }))).not.toContain(secret);
    expect(JSON.stringify(generation.beforeProviderRequest({
      payload: { messages: [{ content: secret }], data: { id: secret, type: secret } },
    }))).not.toContain(secret);
    expect(tools.beforeTool({ arguments: { command: `echo ${secret}`, id: "stable-id" } })).toEqual({
      arguments: { command: "echo [已隐藏]", id: "stable-id" },
    });
    const afterRes = JSON.stringify(tools.afterTool({}, {
      output: [{ type: "text", text: secret }],
      structuredOutput: { token: "opaque-token-value", id: secret },
      details: { error: secret, status: secret },
      diagnostics: [{ code: "known", message: secret }],
      isError: true,
    }));
    expect(afterRes).not.toContain(secret);
    expect(afterRes).not.toContain("opaque-token-value");
    expect(compaction.beforeCompact({ messages: [{ role: "user", content: secret }] })).toEqual({ decline: true });
    expect(compaction.beforeCompact({ messages: [{ role: "user", content: "safe history" }] })).toBeUndefined();

    const failBackend = { commit: vi.fn(), document: vi.fn() } as unknown as Storage;
    const wrappedFail = wrapRedactedStorage(failBackend, () => { throw new Error("redactor unavailable"); });
    await expect(
      wrappedFail.commit([[{ type: "entry", value: { id: 2, conversationId: 1, kind: "test", data: { text: secret } } }]] as never, () => {}, ctx),
    ).rejects.toThrow("redactor unavailable");
    expect(failBackend.commit).not.toHaveBeenCalled();
  });

  it("scrubs legacy SQLite, WAL, migration backups and split document revisions without changing snapshots", async () => {
    const root = useTempDir("kulo-hist-redact-");
    const dbPath = path.join(root, "kulo.sqlite");
    const h = await openHarness(await openNodeSqliteStorage(dbPath));
    await h.commit(async (tx) => {
      (await tx.doc(NotesDoc)).notes = `before ${secret.slice(0, 10)}`;
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, { data: { text: `remember ${secret}` } });
    }, ctx);
    await h.commit(async (tx) => { (await tx.doc(NotesDoc)).notes += secret.slice(10); }, ctx);
    await h.commit(async (tx) => { (await tx.doc(NotesDoc)).notes += " preserved suffix"; }, ctx);
    await h.close(ctx);

    fs.mkdirSync(path.join(root, "backups"));
    const backupPath = path.join(root, "backups/kulo-before-state-v2.sqlite");
    const writer = new DatabaseSync(dbPath);
    registerCleanup(() => writer.close());
    writer.exec("PRAGMA journal_mode=WAL");
    writer.prepare("UPDATE entries SET record = ? WHERE id = (SELECT MIN(id) FROM entries)").run(
      JSON.stringify({ id: 2, conversationId: 1, kind: "redaction-test-user", data: { text: `WAL ${secret}` } }),
    );
    await backup(writer, backupPath);
    const revCount = () => (writer.prepare("SELECT COUNT(*) AS count FROM document_revisions").get() as { count: number }).count;
    const beforeCount = revCount();

    const result = await scrubStoredConversationSecrets(root, redact);
    expect(result.databases).toBe(2);
    expect(result.rows).toBeGreaterThan(2);
    assertCleanFiles([dbPath, `${dbPath}-wal`, backupPath, `${backupPath}-wal`], [secret]);
    expect(revCount()).toBe(beforeCount);
    const reopened = await openHarness(await openNodeSqliteStorage(dbPath));
    expect((await reopened.snapshot(NotesDoc, ctx))?.notes).toBe("before [已隐藏] preserved suffix");
    expect((writer.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check).toBe("ok");
    expect(await scrubStoredConversationSecrets(root, redact)).toEqual({ databases: 2, rows: 0 });
  });

  it("removes legacy and quoted invites from an existing chat, backups and search, then handles the next model turn", async () => {
    const stateDir = useTempDir("kulo-hist-invites-");
    const filename = path.join(stateDir, "kulo.sqlite");
    const hubUrl = "https://brain.example.test";
    const legacy = "Old-Device-Invitation-Fixture-00000000001";
    const quoted = "New-Device-Invitation-Fixture-00000000002";
    const streamed = "Streamed-Invitation-Fixture-00000000003";
    const encodedEcho = Buffer.from(legacy).toString("base64");
    const command = formatDeviceInstallerInstructions({ hubUrl, inviteToken: legacy }).agentInstructions;
    const invitation = formatDeviceChatInvitation({ hubUrl, inviteToken: quoted, hubId: "unit-hub", hubName: "测试主机" });
    const provider = fauxProvider({ provider: "history-fixture", models: [{ id: "test" }] });
    const models = createModels();
    models.setProvider(provider.provider);

    const { vault, manager } = await openConnections(stateDir);
    const redactText = (text: string) => manager.redact(text);
    const options = {
      vault,
      rememberSecrets: (values: readonly string[]) => manager.rememberSecrets(values),
      isKnownSecret: (text: string) => manager.containsKnownSecret(text),
      processUserText: vi.fn((text: string, requestId: string) => manager.processText(text, { requestId })),
    };
    const openChat = async (clean: boolean) => {
      const backend = await openNodeSqliteStorage(filename);
      const harness = await Harness.open(
        clean ? wrapRedactedStorage(backend, redactText, options) : backend,
        { models, registry: createRegistry(), settings: { compaction: { enabled: false } } },
        ctx,
      );
      registerCleanup(() => harness.close(ctx));
      const chat = await harness.root(ctx, { agent: { model: { provider: "history-fixture", modelId: "test" } } });
      return { harness, chat };
    };

    const orig = await openChat(false);
    for (const text of [command, `分析这条邀请：\n${invitation}`, `请保存 token=${quoted}`, `请保存 token=${streamed}`]) {
      await (await orig.chat.submit({
        type: "write",
        entry: { kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text, attachments: [] }, model: [{ role: "user", content: text, timestamp: 1 }] },
      }, ctx)).wait(ctx);
    }
    await orig.harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      (await tx.doc(NotesDoc)).notes = `KULO-JOIN/9 ${hubUrl} ${streamed.slice(0, 12)}`;
      (await tx.doc(SecretSettingsDoc)).model.apiKey = legacy;
      (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools = [{ callId: "unit-call", name: "fixture", status: "done", output: `echo ${encodedEcho}` }];
    }, ctx);
    await orig.harness.commit(async (tx) => {
      (await tx.doc(NotesDoc)).notes += streamed.slice(12);
      (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools![0]!.output! += ` / ${quoted}`;
    }, ctx);

    const oldIdx = new KuloConversationHistory({ harness: orig.harness, stateDir });
    expect((await oldIdx.search(Number(orig.chat.id), { query: legacy })).matches).toHaveLength(1);
    await oldIdx.close();
    const indexFile = path.join(stateDir, "conversation-history.sqlite");
    const db = new DatabaseSync(indexFile);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    db.exec("DROP TABLE history_maintenance");
    db.close();
    await orig.harness.close(ctx);
    const backupFile = copyBackup(stateDir, filename);

    expect((await scrubStoredConversationSecrets(stateDir, redactText, options)).rows).toBeGreaterThan(0);
    expect(options.processUserText).not.toHaveBeenCalled();
    expect((await manager.snapshot()).connections).toEqual([]);
    expect(await vault.refs()).toEqual([]);
    assertCleanFiles([filename, backupFile], [legacy, quoted, streamed, encodedEcho]);
    expect((await scrubStoredConversationSecrets(stateDir, redactText, options)).rows).toBe(0);

    const { harness, chat } = await openChat(true);
    expect((await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, ctx))?.tools?.[0]?.output).toBe("echo [已隐藏] / [已隐藏]");
    expect((await harness.snapshot(NotesDoc, ctx))?.notes).toBe(`KULO-JOIN/9 ${hubUrl} [已隐藏]`);
    expect((await harness.snapshot(SecretSettingsDoc, ctx))?.model.apiKey).toBe("");
    const history = new KuloConversationHistory({ harness, stateDir });
    registerCleanup(() => history.close());
    expect((await history.search(Number(chat.id), { query: quoted })).matches).toHaveLength(0);
    expect((await history.search(Number(chat.id), { query: "分析这条邀请" })).matches).toHaveLength(1);
    assertCleanFiles([indexFile, `${indexFile}-wal`], [legacy.toLowerCase(), quoted.toLowerCase()]);

    const response = vi.fn((input: TranscriptContext) => {
      const modelInput = JSON.stringify(input.messages);
      expect(modelInput).toContain("分析这条邀请");
      expect(modelInput).toContain("[已隐藏]");
      for (const tok of [legacy, quoted, streamed]) expect(modelInput).not.toContain(tok);
      return fauxAssistantMessage([fauxText("可以继续对话。")]);
    });
    provider.setResponses([response]);
    await (await chat.submit({ type: "input", content: "继续聊天。" }, ctx)).wait(ctx);
    await chat.waitForIdle(ctx);
    expect(response).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((await chat.entries({}, 10, undefined, ctx)).items)).toContain("可以继续对话。");
  });

  it("invalidates cleaned v1 search index after rollback invite and handles corrupt DB, VACUUM crash, temp/symlink backups, and writer locks", async () => {
    const v1Dir = useTempDir("kulo-hist-v1-");
    const harness = await openHarness(new MemoryStorage());
    await new KuloConversationHistory({ stateDir: v1Dir, harness }).close();
    const idxFile = path.join(v1Dir, "conversation-history.sqlite");
    const token = "Rollback-Invitation-Fixture-00000000007";
    const invite = formatDeviceChatInvitation({
      hubUrl: "https://rollback.example.test", inviteToken: token, hubId: "unit", hubName: "测试主机",
    });
    const oldW = new DatabaseSync(idxFile);
    expect(oldW.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    expect(oldW.prepare("SELECT name FROM history_maintenance").get()).toBeTruthy();
    oldW.prepare("INSERT INTO history_entries(conversation_id, entry_id, created_at, normalized) VALUES (1, 2, 0, ?)").run(invite.toLowerCase());
    oldW.exec("INSERT INTO history_cursors(conversation_id,entry_id) VALUES (1,2)");
    oldW.close();
    seedRawSqlite(path.join(v1Dir, "kulo.sqlite"), [[2, { conversationId: 1, kind: "pi.user", model: [{ role: "user", content: invite }] }]]);

    expect((await scrubStoredConversationSecrets(v1Dir, (t) => t)).rows).toBe(1);
    expect((await scrubStoredConversationSecrets(v1Dir, (t) => t)).rows).toBe(0);
    const origPrep = DatabaseSync.prototype.prepare;
    const stopWal = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "PRAGMA wal_checkpoint(TRUNCATE)") throw new Error("interrupted WAL cleanup");
      return origPrep.call(this, sql);
    });
    try { expect(() => new KuloConversationHistory({ stateDir: v1Dir, harness })).toThrow("interrupted WAL cleanup"); }
    finally { stopWal.mockRestore(); }
    const pending = new DatabaseSync(idxFile);
    expect(pending.prepare("SELECT name FROM history_maintenance").get()).toBeUndefined();
    pending.close();

    await new KuloConversationHistory({ stateDir: v1Dir, harness }).close();
    const cleaned = new DatabaseSync(idxFile);
    expect(cleaned.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    expect(cleaned.prepare("SELECT name FROM history_maintenance").get()).toBeTruthy();
    expect(cleaned.prepare("SELECT 1 FROM history_entries").get()).toBeUndefined();
    expect(cleaned.prepare("SELECT 1 FROM history_cursors").get()).toBeUndefined();
    cleaned.close();
    assertCleanFiles([idxFile], [token.toLowerCase()]);

    const corruptRoot = useTempDir("kulo-hist-corrupt-");
    fs.writeFileSync(path.join(corruptRoot, "kulo.sqlite"), secret);
    const failure = await scrubStoredConversationSecrets(corruptRoot, redact).catch((e: unknown) => e) as Error & { code: string };
    expect(failure.code).toBe("credential_history_unavailable");
    expect(failure.message).not.toContain(secret);

    const vacRoot = useTempDir("kulo-hist-vac-");
    const vacFile = path.join(vacRoot, "kulo.sqlite");
    seedRawSqlite(vacFile, [[1, { text: secret }]]);
    const origExec = DatabaseSync.prototype.exec;
    const failVac = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "VACUUM") throw new Error("interrupted compaction");
      return origExec.call(this, sql);
    });
    try { await expect(scrubStoredConversationSecrets(vacRoot, redact)).rejects.toMatchObject({ code: "credential_history_unavailable" }); }
    finally { failVac.mockRestore(); }
    expect(fs.existsSync(`${vacFile}.redaction-pending`)).toBe(true);
    const retrySpy = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      expect(await scrubStoredConversationSecrets(vacRoot, redact)).toEqual({ databases: 1, rows: 0 });
      expect(retrySpy.mock.calls.some(([sql]) => sql === "VACUUM")).toBe(true);
    } finally { retrySpy.mockRestore(); }
    expect(fs.existsSync(`${vacFile}.redaction-pending`)).toBe(false);

    const tmpRoot = useTempDir("kulo-hist-tmp-");
    const tmpFile = path.join(tmpRoot, "kulo.sqlite");
    seedRawSqlite(tmpFile, [[1, { text: secret }]]);
    const leftV2 = copyBackup(tmpRoot, tmpFile, "kulo-before-state-v2.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea40.tmp");
    const leftV3 = copyBackup(tmpRoot, tmpFile, "kulo-before-state-v3.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea41.tmp");
    expect(await scrubStoredConversationSecrets(tmpRoot, redact)).toEqual({ databases: 3, rows: 3 });
    assertCleanFiles([leftV2, leftV3], [secret]);
    const verified = new DatabaseSync(leftV2, { readOnly: true });
    expect((verified.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check).toBe("ok");
    verified.close();

    const symRoot = useTempDir("kulo-hist-sym-");
    const extFile = path.join(useTempDir("kulo-hist-ext-"), "external.sqlite");
    seedRawSqlite(extFile, [[1, { text: secret }]]);
    fs.mkdirSync(path.join(symRoot, "backups"));
    fs.symlinkSync(extFile, path.join(symRoot, "backups/kulo-before-state-v2.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea40.tmp"));
    await expect(scrubStoredConversationSecrets(symRoot, redact)).rejects.toMatchObject({ code: "credential_history_unavailable" });
    expect(hasBytes(extFile, secret)).toBe(true);

    const lockRoot = useTempDir("kulo-hist-lock-");
    const lockDb = new DatabaseSync(path.join(lockRoot, "kulo.sqlite"));
    registerCleanup(() => lockDb.close());
    lockDb.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    lockDb.prepare("INSERT INTO entries VALUES (1, ?)").run(JSON.stringify({ text: secret }));
    lockDb.exec("BEGIN EXCLUSIVE");
    await expect(scrubStoredConversationSecrets(lockRoot, redact)).rejects.toMatchObject({ code: "credential_history_unavailable" });
    lockDb.exec("ROLLBACK");
    expect(JSON.stringify(lockDb.prepare("SELECT record FROM entries").get())).toContain(secret);
  });

  it("seals runtime credentials, migrates legacy settings into vault, fails closed when missing, and redacts pi.live deltas", async () => {
    const root = useTempDir("kulo-hist-seal-");
    const filename = path.join(root, "kulo.sqlite");
    const sealed = makeSealing();
    const h = await openHarness(wrapRedactedStorage(await openNodeSqliteStorage(filename), sealed.redact, sealed.options));
    await h.commit(async (tx) => {
      const doc = await tx.doc(SecretSettingsDoc);
      doc.model.apiKey = "model-credential-value-92531";
      doc.memory.routerApiKey = "router-credential-value-92531";
      doc.memory.workerApiKey = "worker-credential-value-92531";
      doc.memory.sharedReadApiKey = "shared-credential-value-92531";
      doc.snapshots.push({ model: { apiKey: doc.model.apiKey } });
    }, ctx);
    await h.commit(async (tx) => { (await tx.doc(SecretSettingsDoc)).model.apiKey += "-rotated"; }, ctx);
    expect(new Set([...sealed.values.values()].map((f) => f.value)).size).toBe(sealed.values.size);
    const credCount = sealed.values.size;
    await h.commit(async (tx) => { (await tx.doc(SecretSettingsDoc)).model.defaultProvider = "openrouter"; }, ctx);
    expect(sealed.values.size).toBe(credCount);
    const runtime = (await h.snapshot(SecretSettingsDoc, ctx))!;
    expect(runtime.model.apiKey).toBe("model-credential-value-92531-rotated");
    expect(runtime.snapshots[0]?.model.apiKey).toBe("model-credential-value-92531");
    await h.close(ctx);
    assertCleanFiles([filename], ["model-credential-value-92531", ...Object.values(runtime.memory)]);
    expect(hasBytes(filename, "kulo-secret:durable-secret:")).toBe(true);
    const reopened = await openHarness(wrapRedactedStorage(await openNodeSqliteStorage(filename), sealed.redact, sealed.options));
    expect(await reopened.snapshot(SecretSettingsDoc, ctx)).toEqual(runtime);
    await reopened.commit(async (tx) => { (await tx.doc(SecretSettingsDoc)).memory.workerApiKey += "-after-restart"; }, ctx);
    expect((await reopened.snapshot(SecretSettingsDoc, ctx))?.memory.workerApiKey).toBe("worker-credential-value-92531-after-restart");
    await reopened.close(ctx);

    sealed.values.clear();
    await expect(scrubStoredConversationSecrets(root, sealed.redact, sealed.options)).rejects.toMatchObject({ code: "credential_history_unavailable" });
    assertCleanFiles([filename], ["model-credential-value-92531"]);

    const migRoot = useTempDir("kulo-hist-mig-");
    const migFile = path.join(migRoot, "kulo.sqlite");
    const migH = await openHarness(await openNodeSqliteStorage(migFile));
    const legVal = "legacy-config-value-unique-46982";
    await migH.commit(async (tx) => {
      const doc = await tx.doc(SecretSettingsDoc);
      doc.model.apiKey = legVal;
      doc.memory.routerApiKey = `${legVal}-router`;
      doc.snapshots.push({ model: { apiKey: legVal } });
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, { data: { text: `An unlabelled previous echo: ${legVal}` } });
    }, ctx);
    await migH.commit(async (tx) => { (await tx.doc(SecretSettingsDoc)).model.apiKey += "-rotated"; }, ctx);
    const expected = await migH.snapshot(SecretSettingsDoc, ctx);
    await migH.close(ctx);
    const migBackup = copyBackup(migRoot, migFile);
    const migSealed = makeSealing();
    await scrubStoredConversationSecrets(migRoot, migSealed.redact, migSealed.options);
    expect(migSealed.values.size).toBeGreaterThan(1);
    assertCleanFiles([migFile, migBackup], [legVal]);
    const migRe = await openHarness(wrapRedactedStorage(await openNodeSqliteStorage(migFile), migSealed.redact, migSealed.options));
    expect(await migRe.snapshot(SecretSettingsDoc, ctx)).toEqual(expected);
    expect(JSON.stringify((await (await migRe.root(ctx)).watch(ctx, { min: 1, max: 20 })).value)).not.toContain(legVal);

    const liveFile = path.join(useTempDir("kulo-hist-live-"), "kulo.sqlite");
    const liveH = await openHarness(wrapRedactedStorage(await openNodeSqliteStorage(liveFile), redact));
    await liveH.commit(async (tx) => {
      (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools = [{ callId: "call-1", name: "bash", status: "running", output: `first chunk ${secret}` }];
    }, ctx);
    await liveH.commit(async (tx) => { (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools![0]!.output! += " and second chunk"; }, ctx);
    await liveH.commit(async (tx) => {
      (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools = [{ callId: "call-1", name: "bash", status: "done", output: "cleared clean state" }];
    }, ctx);
    await liveH.commit(async (tx) => { (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools![0]!.output! += " after clear"; }, ctx);
    expect((await liveH.snapshot(LiveDoc, ROOT_CONVERSATION_ID, ctx))?.tools).toEqual([
      { callId: "call-1", name: "bash", status: "done", output: "cleared clean state after clear" },
    ]);
    await liveH.close(ctx);
    assertCleanFiles([liveFile], [secret]);
  });

  it("archives unknown requested credentials before scrubbing backups and keeps history intact on vault lock", async () => {
    const root = useTempDir("kulo-hist-arch-");
    const filename = path.join(root, "kulo.sqlite");
    const values = ["legacy-tenant-72594", "legacy-sign-seed-72915", "legacy-exchange-ticket-20185"];
    const oneTime = "unit-ephemeral-device-invitation-0007";
    const invite = formatDeviceChatInvitation({ hubUrl: "https://node.example.test", inviteToken: oneTime, hubId: "unit", hubName: "测试主机" });
    const content = `请保存这组「星云网关」凭据：\n凭据类型：自定义签名\n租户代号=${values[0]}\n签名种子=${values[1]}\n交换票据=${values[2]}\n\n另有一条设备邀请：\n${invite}`;
    const archived = content.replace(oneTime, "[已隐藏]");
    seedRawSqlite(filename, [
      [2, { id: 2, conversationId: 1, kind: "kulo.user", data: { text: content, kuloContentVersion: 1, attachments: [] }, model: [{ role: "user", content }] }],
      [3, { id: 3, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: `不要保存，凭据：${values[0]}` }] }],
      [4, { id: 4, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content }] }],
    ]);
    const backupPath = copyBackup(root, filename);
    const originalBackup = fs.readFileSync(backupPath);
    const { vault, manager } = await openConnections(root);

    const processUserText = vi.fn(async (text: string, requestId: string) => {
      for (const file of [filename, backupPath]) expect(hasBytes(file, values[0]!)).toBe(true);
      const independent = new DatabaseSync(filename);
      independent.exec("BEGIN EXCLUSIVE; COMMIT");
      independent.close();
      return manager.processText(text, { requestId });
    });
    await scrubStoredConversationSecrets(root, (t) => manager.redact(t), { processUserText });
    expect(processUserText).toHaveBeenCalledTimes(1);
    expect(processUserText).toHaveBeenCalledWith(archived, "history:1:2");
    const cards = (await manager.snapshot()).connections;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "custom", status: "saved", hasCredential: true });
    const stored = await vault.get(`connection:${cards[0]!.id}`);
    expect(JSON.stringify(stored)).not.toContain(oneTime);
    for (const val of values) expect(Object.values(stored!)).toContain(val);
    assertCleanFiles([filename, backupPath], values);

    processUserText.mockClear();
    await scrubStoredConversationSecrets(root, (t) => manager.redact(t), { processUserText });
    expect(processUserText).not.toHaveBeenCalled();
    expect((await manager.snapshot()).connections).toHaveLength(1);

    fs.writeFileSync(backupPath, originalBackup);
    const { manager: restored } = await openConnections(root);
    const retry = vi.fn((text: string, requestId: string) => restored.processText(text, { requestId }));
    await scrubStoredConversationSecrets(root, (t) => restored.redact(t), { processUserText: retry });
    expect(retry).toHaveBeenCalledWith(archived, "history:1:2");
    expect((await restored.snapshot()).connections).toHaveLength(1);
    assertCleanFiles([backupPath], values);

    const failRoot = useTempDir("kulo-hist-arch-fail-");
    const failDb = path.join(failRoot, "kulo.sqlite");
    const failContent = `请保存星云会话凭据：\n会话票据=${secret}\n校验材料=legacy-validation-value-93518`;
    seedRawSqlite(failDb, [[2, { id: 2, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: failContent }] }]]);
    const failBackup = copyBackup(failRoot, failDb);
    const originals = [failDb, failBackup].map((f) => fs.readFileSync(f));
    const { manager: lockedMgr } = await openConnections(failRoot, {
      getOrCreateKey: async () => { throw new ConnectionVaultError("connection_vault_locked"); },
    });
    await expect(scrubStoredConversationSecrets(failRoot, (t) => lockedMgr.redact(t), {
      processUserText: (text, requestId) => lockedMgr.processText(text, { requestId }),
    })).rejects.toMatchObject({ code: "credential_history_unavailable" });
    for (const [idx, file] of [failDb, failBackup].entries()) expect(fs.readFileSync(file)).toEqual(originals[idx]);
    expect((await lockedMgr.snapshot()).connections).toEqual([]);
    expect(fs.existsSync(`${failDb}.redaction-pending`)).toBe(false);
  });

  it("preserves Google thought signatures and verified raster images across all channels while blocking forged/smuggled bypasses", async () => {
    const known = "known-vertex-credential-value-88712";
    const bsaCollision = `+BSA${"A".repeat(20)}`.padEnd(28, "B");
    const googleMsg = {
      role: "assistant", api: "google-vertex", provider: "api-google-vertex", model: "gemini-4-hydrogen",
      content: [
        { type: "thinking", thinking: `plan mentioning ${known}`, thinkingSignature: bsaCollision },
        { type: "text", text: "safe answer", textSignature: bsaCollision },
        { type: "toolCall", id: "c1", name: "bash", arguments: { cmd: `echo ${known}` }, thoughtSignature: bsaCollision },
      ],
    };
    const isKnownV = (v: string) => v.includes(known);
    const redactV = (v: string) => v.replaceAll(known, "[已隐藏]").replace(/\bBSA[A-Za-z0-9_-]{16,}/g, "[已隐藏]");
    expect(redactV(bsaCollision)).not.toBe(bsaCollision);
    expect(redactCredentialData([googleMsg], redactV, { nativeContent: "messages", isKnownSecret: isKnownV })[0]!.content).toEqual([
      { type: "thinking", thinking: "plan mentioning [已隐藏]", thinkingSignature: bsaCollision },
      { type: "text", text: "safe answer", textSignature: bsaCollision },
      { type: "toolCall", id: "c1", name: "bash", arguments: { cmd: "echo [已隐藏]" }, thoughtSignature: bsaCollision },
    ]);
    const wireG = redactCredentialData(
      { contents: [{ role: "model", parts: [{ text: `reply ${known}`, thoughtSignature: bsaCollision }] }] },
      redactV, { nativeContent: "wire", isKnownSecret: isKnownV },
    );
    expect(wireG.contents[0]!.parts[0]).toEqual({ text: "reply [已隐藏]", thoughtSignature: bsaCollision });
    const leakedSig = Buffer.from(known).toString("base64");
    expect(() => redactCredentialData(
      [{ ...googleMsg, content: [{ type: "text", text: "ok", textSignature: leakedSig }] }],
      redactV, { nativeContent: "messages", isKnownSecret: (v) => v.includes(leakedSig) },
    )).toThrow("凭据不能写入普通状态");

    const largePng = makePngB64({ minTotalBytes: 900_000 });
    expect(largePng.length).toBeGreaterThan(1_048_576);
    const collisionPng = makePngB64({ payloadBytes: Buffer.from("1234+BSAAAAAAAAAAAAAAAAAAAAAA/AIzaBBBBBBBBBBBBBBBBBBBBBBAAAA", "base64") });
    expect(collisionPng.length).toBeLessThan(1_048_576);
    for (const frag of ["1234", "+BSAAAAAAAAAAAAAAAAAAAAAA", "/AIzaBBBBBBBBBBBBBBBBBBBBBB"]) {
      expect(collisionPng).toContain(frag);
    }
    const [validJpeg, validWebp, validGif] = [makeJpegB64(), makeWebpB64(), makeGifB64()];
    const knownSecrets = ["1234", secret];
    const redactAll = (text: string) => redactSensitiveText(text, knownSecrets, { definiteOnly: true });
    const isKnownSecret = (text: string) => knownSecrets.some((item) => text.includes(item));
    expect(redactAll(largePng)).toBe("[消息过长，敏感内容已隐藏]");
    expect(redactAll(collisionPng)).toContain("[已隐藏]");
    expect(isKnownSecret(collisionPng)).toBe(true);

    const onCompactionDeclined = vi.fn();
    const { generation, tools, compaction } = extractHooks(redactAll, { isKnownSecret, onCompactionDeclined });
    const readLarge = img(largePng);
    const readCollision = img(collisionPng, "image/jpeg");

    const afterRead = tools.afterTool({}, {
      output: [
        { type: "text", text: `caption ${secret}` }, readLarge, readCollision,
        img(validJpeg, "image/jpeg"), img(validWebp, "image/webp"), img(validGif, "image/gif"),
      ],
      structuredOutput: readLarge, details: { secretNote: secret },
    });
    const afterOut = afterRead.output as Array<Record<string, unknown>>;
    expect(afterOut[0]).toEqual({ type: "text", text: "caption [已隐藏]" });
    expect(afterOut.slice(1).map((b) => b.data)).toEqual([largePng, collisionPng, validJpeg, validWebp, validGif]);
    expect((afterRead.structuredOutput as Record<string, unknown>).data).toBe(largePng);
    expect(afterRead.details).toEqual({ secretNote: "[已隐藏]" });

    const reqOut = generation.beforeRequest({
      messages: [
        { role: "user", content: [{ type: "text", text: `inspect ${secret}` }, readLarge, readCollision], timestamp: 1 },
        { role: "toolResult", toolCallId: "c1", toolName: "read", content: [readLarge, img(collisionPng)], isError: false, timestamp: 2 },
      ],
    }).messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(reqOut[0]!.content[0]).toEqual({ type: "text", text: "inspect [已隐藏]" });
    expect([
      reqOut[0]!.content[1]!.data, reqOut[0]!.content[2]!.data,
      reqOut[1]!.content[0]!.data, reqOut[1]!.content[1]!.data,
    ]).toEqual([largePng, collisionPng, largePng, collisionPng]);

    const largeUrl = `data:image/png;base64,${largePng}`;
    const colUrl = `data:image/png;base64,${collisionPng}`;
    const wireCases: Array<[string, Record<string, unknown>, string[]]> = [
      ["openaiResponses", {
        input: [
          { role: "user", content: [{ type: "input_text", text: secret }, { type: "input_image", detail: "auto", image_url: largeUrl }] },
          { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", detail: "auto", image_url: colUrl }] },
        ],
      }, [largeUrl, colUrl]],
      ["openaiCompletions", {
        messages: [{ role: "user", content: [{ type: "text", text: secret }, { type: "image_url", image_url: { url: largeUrl } }] }],
      }, [largeUrl]],
      ["anthropic", {
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: largePng } },
          { type: "image", source: { type: "base64", media_type: "image/png", data: collisionPng } },
        ] }],
      }, [largePng, collisionPng]],
      ["google", {
        contents: [{ role: "user", parts: [
          { inlineData: { mimeType: "image/png", data: largePng } },
          { functionResponse: { name: "read", response: { output: secret }, parts: [{ inlineData: { mimeType: "image/png", data: collisionPng } }] } },
        ] }],
      }, [largePng, collisionPng]],
      ["mistral", {
        inputs: [
          { role: "user", content: [{ type: "text", text: secret }, { type: "image_url", imageUrl: largeUrl }] },
          { role: "tool", toolCallId: "c1", name: "read", content: [{ type: "image_url", imageUrl: colUrl }] },
        ],
      }, [largeUrl, colUrl]],
      ["systemOneImages", {
        images: [largeUrl, colUrl],
        state: [{ type: "image_url", image_url: { url: `data:image/webp;base64,${validWebp}` } }, `prompt ${secret}`],
      }, [largeUrl, colUrl]],
      ["systemOneAssets", {
        assets: { "<image-1>": { type: "image", format: "png", data_base64: largePng }, "<image-2>": { type: "image", format: "jpeg", data_base64: collisionPng } },
        state: ["<image-1>", "<image-2>", secret],
      }, [largePng, collisionPng]],
      ["mediaAdapter", {
        input: [{ type: "text", text: secret }, { type: "image", mime_type: "image/png", data: collisionPng }],
      }, [collisionPng]],
    ];
    for (const [name, payload, tokens] of wireCases) {
      const ser = JSON.stringify(generation.beforeProviderRequest({ payload }).payload);
      expect(ser, name).not.toContain(secret);
      expect(ser, name).not.toContain("[消息过长，敏感内容已隐藏]");
      for (const tok of tokens) expect(ser, name).toContain(tok);
    }
    expect(compaction.beforeCompact({
      messages: [{ role: "user", content: [{ type: "text", text: "safe text" }, readLarge, readCollision], timestamp: 1 }],
    }, { conversationId: 1 })).toBeUndefined();
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const stateDir = useTempDir("kulo-hist-img-");
    const dbFile = path.join(stateDir, "kulo.sqlite");
    const imgH = await openHarness(wrapRedactedStorage(await openNodeSqliteStorage(dbFile), redactAll, { isKnownSecret }));
    await imgH.commit(async (tx) => {
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
        data: { text: `note ${secret}` },
        model: [{ role: "user", content: [{ type: "text", text: `caption ${secret}` }, readLarge, readCollision], timestamp: 1 }],
      });
    }, ctx);
    const storedMsg = (await (await imgH.root(ctx)).entries({}, 20, undefined, ctx))
      .items.find((e) => e.kind === UserEntry.kind)?.model?.[0] as { content: Array<Record<string, unknown>> };
    expect(storedMsg.content[0]).toEqual({ type: "text", text: "caption [已隐藏]" });
    expect([storedMsg.content[1]!.data, storedMsg.content[2]!.data]).toEqual([largePng, collisionPng]);
    await imgH.close(ctx);
    expect((await scrubStoredConversationSecrets(stateDir, redactAll, { isKnownSecret })).rows).toBe(0);
    const verifyDb = new DatabaseSync(dbFile, { readOnly: true });
    registerCleanup(() => verifyDb.close());
    const allStored = (verifyDb.prepare("SELECT record FROM entries").all() as Array<{ record: string }>).map((r) => r.record).join("\n");
    expect(allStored).toContain(largePng);
    expect(allStored).toContain(collisionPng);
    expect(allStored).not.toContain(secret);

    const placeholder = { type: "text", text: "[图片数据不可用或已损坏，请重新读取]" };
    const forgedB64 = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from(` ${secret} `)]).toString("base64");
    const forgedPlain = `iVBORw0KGgoAAAANSUhEUg==${secret}`;
    expect(JSON.stringify(tools.afterTool({}, { output: [img(forgedPlain)], structuredOutput: img(forgedPlain) }))).not.toContain(secret);
    const pngTrailing = Buffer.concat([Buffer.from(collisionPng, "base64"), Buffer.from(secret)]).toString("base64");
    const svgContent = `<svg xmlns="http://www.w3.org/2000/svg"><text>${secret}</text></svg>`;
    const svgB64 = Buffer.from(svgContent).toString("base64");
    const badReq = generation.beforeRequest({
      messages: [
        { role: "user", content: [img(forgedB64)] },
        { role: "toolResult", toolCallId: "c1", toolName: "read", content: [img(forgedPlain)] },
        { role: "user", content: [img(pngTrailing)] },
        { role: "user", content: [img(svgB64, "image/svg+xml")] },
      ],
    }).messages as Array<{ content: Array<Record<string, unknown>> }>;
    for (const msg of badReq) expect(msg.content[0]).toEqual(placeholder);

    const beforeToolOut = JSON.stringify(tools.beforeTool({ arguments: { img: img(collisionPng), url: colUrl } }).arguments);
    expect(beforeToolOut).not.toContain("+BSAAAAAAAAAAAAAAAAAAAAAA");
    expect(beforeToolOut).toContain("[已隐藏]");
    const afterSmuggled = tools.afterTool({}, {
      output: [{ type: "text", text: "ok" }], details: { img: img(collisionPng) },
      structuredOutput: { nested: img(collisionPng), [secret]: "dynamic-key" },
    });
    expect(JSON.stringify(afterSmuggled.details)).toContain("[已隐藏]");
    expect(JSON.stringify(afterSmuggled.structuredOutput)).not.toContain(secret);
    expect(JSON.stringify(afterSmuggled.structuredOutput)).toContain("[已隐藏]");
    const wireSmuggled = generation.beforeProviderRequest({
      payload: { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: img(collisionPng) }] }] },
    }).payload;
    expect(JSON.stringify(wireSmuggled)).toContain("[已隐藏]");

    const docH = await openHarness(wrapRedactedStorage(new MemoryStorage(), redactAll, { isKnownSecret }));
    await docH.commit(async (tx) => { await tx.doc(NotesDoc); }, ctx);
    await expect(docH.commit(async (tx) => { (await tx.doc(NotesDoc)).notes = colUrl; }, ctx)).rejects.toThrow("凭据不能写入普通状态记录");

    const svgPlain = redactCredentialData([{ role: "user", content: [img(svgContent, "image/svg+xml")] }], redactAll, { nativeContent: "messages", isKnownSecret });
    expect(JSON.stringify(svgPlain)).not.toContain(secret);
    const svgWire = generation.beforeProviderRequest({
      payload: { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/svg+xml;base64,${svgB64}${secret}` } }] }] },
    }).payload;
    expect(JSON.stringify(svgWire)).not.toContain(secret);
  });

  it("heals already-poisoned SQLite conversations in beforeRequest and redacts compaction prompts cleanly", async () => {
    const dbFile = path.join(useTempDir("kulo-hist-heal-"), "kulo.sqlite");
    const provider = fauxProvider({ provider: "heal-fixture", models: [{ id: "vision-test", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(provider.provider);

    const seedH = await Harness.open(
      await openNodeSqliteStorage(dbFile),
      { models, registry: createRegistry(), settings: { compaction: { enabled: false } } },
      ctx,
    );
    const seedChat = await seedH.root(ctx, { agent: { model: { provider: "heal-fixture", modelId: "vision-test" } } });
    await seedH.commit(async (tx) => {
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
        data: { text: "old image turn" },
        model: [
          { role: "user", content: [{ type: "text", text: "请看这张截图" }, img("[消息过长，敏感内容已隐藏]")], timestamp: 1 },
          {
            role: "assistant", api: "openai-responses", provider: "heal-fixture", model: "vision-test",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse", content: [{ type: "toolCall", id: "read-poisoned-1", name: "read", arguments: { path: "shot.png" } }], timestamp: 2,
          },
          { role: "toolResult", toolCallId: "read-poisoned-1", toolName: "read", content: [{ type: "text", text: "Read image file [image/png]." }, img("[消息过长，敏感内容已隐藏]")], isError: false, timestamp: 3 },
        ],
      });
    }, ctx);
    await seedH.close(ctx);

    const redactAll = (text: string) => redactSensitiveText(text, [secret], { definiteOnly: true });
    const extension = createCredentialRedactionExtension(redactAll);
    const registry = createRegistry();
    registry.install(extension);
    const harness = await Harness.open(
      wrapRedactedStorage(await openNodeSqliteStorage(dbFile), redactAll),
      { models, registry, settings: { compaction: { enabled: false } } },
      ctx,
    );
    registerCleanup(() => harness.close(ctx));
    const chat = await harness.root(ctx);
    await chat.configure({ model: { provider: "heal-fixture", modelId: "vision-test" }, extensions: [extension] }, ctx);

    const seen: unknown[] = [];
    provider.setResponses([(input: TranscriptContext) => {
      seen.push(input.messages);
      return fauxAssistantMessage([fauxText("已恢复正常处理。")]);
    }]);
    const settled = await (await chat.submit({ type: "input", content: "继续分析" }, ctx)).wait(ctx);
    await chat.waitForIdle(ctx);
    expect(settled.status).toBe("done");
    expect(seen).toHaveLength(1);
    const outJson = JSON.stringify(seen[0]);
    for (const forbidden of ['"type":"image"', "image_url", "[消息过长，敏感内容已隐藏]"]) expect(outJson).not.toContain(forbidden);
    for (const kept of ["[图片数据不可用或已损坏，请重新读取]", "请看这张截图", "Read image file [image/png]."]) expect(outJson).toContain(kept);
    expect(seedChat.id).toBe(chat.id);

    const onCompactionDeclined = vi.fn();
    const summarizeRedacted = vi.fn(async (safeInput: { messages: unknown; instructions?: string }) => {
      const ser = JSON.stringify(safeInput);
      expect(ser).not.toContain(secret);
      expect(ser).not.toContain("opaque-tool-token-value");
      expect(ser).toContain("[已隐藏]");
      return { summary: "redacted summary" };
    });
    const { compaction } = extractHooks(redactAll, { onCompactionDeclined, summarizeRedacted: summarizeRedacted as never });
    const metadataOnly = [
      { role: "user", content: [{ type: "text", text: "普通用户消息" }, img("not-a-raster-image", "image/svg+xml")], timestamp: 1 },
      {
        role: "assistant", content: [{ type: "text", text: "普通模型回复" }], timestamp: 2,
        kuloNativeContent: { blocks: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://cdn.example.test/a?sig=raw_sig_value" }] }] },
      },
    ];
    expect(compaction.beforeCompact({ entries: [], messages: metadataOnly, firstKept: 1 }, { conversationId: 1 }, ctx)).toBeUndefined();
    expect(summarizeRedacted).not.toHaveBeenCalled();
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const secretMsgs = [{
      role: "assistant", timestamp: 3,
      content: [
        { type: "text", text: `包含 ${secret}` },
        { type: "toolCall", id: "tc-1", name: "api_call", arguments: { token: "opaque-tool-token-value", id: "keep-id" } },
      ],
    }];
    expect(await compaction.beforeCompact(
      { entries: [], messages: secretMsgs, firstKept: 1, instructions: `focus ${secret}` },
      { conversationId: 1, taskId: 9 },
      ctx,
    )).toEqual({ summary: "redacted summary" });
    expect(summarizeRedacted).toHaveBeenCalledTimes(1);
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const seenCompact: unknown[] = [];
    const cProvider = fauxProvider({ provider: "compact-proxy", models: [{ id: "m1" }] });
    cProvider.setResponses([(input: TranscriptContext) => {
      seenCompact.push(input.messages);
      return fauxAssistantMessage([fauxText("ok")]);
    }]);
    const baseModels = createModels();
    baseModels.setProvider(cProvider.provider);
    const wrapped = withKuloCompactionModels(baseModels, redactAll);
    await wrapped.completeSimple(wrapped.getModel("compact-proxy", "m1")!, {
      messages: [
        { role: "system", content: "You are a context summarization assistant.\nOnly summarize.", timestamp: 1 },
        { role: "user", content: [{ type: "text", text: `<conversation>\n[User]: ${secret}\n</conversation>` }], timestamp: 1 },
      ],
    });
    expect(seenCompact).toHaveLength(1);
    const promptJson = JSON.stringify(seenCompact[0]);
    expect(promptJson).not.toContain(secret);
    expect(promptJson).toContain("[已隐藏]");
    expect(promptJson).toContain("Additional focus:");
  });
});

describe("Provider API keys remain bound to their saved origin", () => {
  const providerId = "api-origin-test";
  const gatewayId = "kulo-gateway";
  const dummyKey = "dummy-origin-key";

  beforeEach(() => {
    stubEnv({
      HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", NO_PROXY: "",
      http_proxy: "", https_proxy: "", all_proxy: "", no_proxy: "",
      KULO_API_KEY: "", OPENAI_API_KEY: "",
    });
  });

  async function mockEndpoint() {
    const requests: Array<{ url: string; authorization?: string }> = [];
    const sse = [
      `data: ${JSON.stringify({ id: "local-completion", object: "chat.completion.chunk", created: 0, model: "local-model", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: "local-completion", object: "chat.completion.chunk", created: 0, model: "local-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]", "",
    ].join("\n\n");
    const server = await createMockHttpServer((req) => {
      requests.push({ url: req.url.pathname + req.url.search, authorization: req.headers.authorization });
      return req.pathname.endsWith("/chat/completions")
        ? { status: 200, headers: { "Content-Type": "text/event-stream" }, body: sse }
        : { status: 200, body: { data: [{ id: "local-model" }] } };
    });
    return { origin: server.origin, requests };
  }

  function modelCfg(origin: string): KuloModelConfig {
    return {
      ...resolveHubConfig({}).model,
      baseUrl: `${origin}/v1`, apiMode: "openai-completions", defaultProvider: providerId, defaultModel: "local-model",
      thinkingLevel: "off", gatewayDisabled: true,
      customProviders: [{ id: providerId, name: "Local origin test", api: "openai-completions", baseUrl: `${origin}/v1`, models: [{ id: "local-model" }] }],
    };
  }

  async function assertBlockedAtOrigin(
    mgr: KuloProviderManager,
    id: string,
    target: { requests: Array<{ authorization?: string }> },
  ) {
    expect(await mgr.models.getAuth(id)).toBeUndefined();
    await expect(mgr.refreshProvider(id)).rejects.toThrow("授权状态");
    target.requests.length = 0;
    await mgr.discoverModels({ providerId: id, api: "openai-completions" });
    expect(target.requests.every((r) => r.authorization === undefined)).toBe(true);
  }

  it.each([providerId, gatewayId])("binds request destination with auth when using a stale %s model", async (id) => {
    const a = await mockEndpoint();
    const b = await mockEndpoint();
    const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-prov-origin-") });
    mgr.syncProviders({ ...modelCfg(a.origin), defaultProvider: id, gatewayDisabled: id !== gatewayId }, {});
    await mgr.setApiKey(id, dummyKey);
    const oldModel = mgr.models.getModel(id, "local-model")!;
    mgr.syncProviders({ ...modelCfg(b.origin), defaultProvider: id, gatewayDisabled: id !== gatewayId }, {});
    await mgr.setApiKey(id, "dummy-new-request-origin-key");
    const completion = await mgr.models.completeSimple(
      oldModel,
      { messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
      { signal: AbortSignal.timeout(2_000) },
    );
    expect(completion.stopReason).toBe("stop");
    expect(oldModel.baseUrl).toBe(`${a.origin}/v1`);
    expect(a.requests.some((r) => r.url.endsWith("/chat/completions"))).toBe(false);
    expect(b.requests.at(-1)).toEqual({ url: "/v1/chat/completions", authorization: "Bearer dummy-new-request-origin-key" });
  });

  it("blocks custom/legacy/gateway/env/inline keys on origin changes and binds explicit replacements", async () => {
    const a = await mockEndpoint();
    const b = await mockEndpoint();
    const stateDir = useTempDir("kulo-prov-custom-");
    const mgr = new KuloProviderManager({ stateDir });
    const orig = modelCfg(a.origin);
    mgr.syncProviders(orig, {});
    await mgr.setApiKey(providerId, dummyKey);
    expect(a.requests.at(-1)?.authorization).toBe(`Bearer ${dummyKey}`);
    expect((await mgr.models.getAuth(providerId))?.auth.apiKey).toBe(dummyKey);

    mgr.syncProviders({ ...orig, customProviders: [{ ...orig.customProviders[0]!, baseUrl: `${a.origin}/other/v1` }] }, {});
    await mgr.refreshProvider(providerId);
    expect(a.requests.at(-1)).toEqual({ url: "/other/v1/models", authorization: `Bearer ${dummyKey}` });

    const changed = modelCfg(b.origin);
    mgr.syncProviders(changed, {});
    expect((await mgr.getProviderCatalogItem(providerId)).authenticated).toBe(false);
    expect(b.requests).toHaveLength(0);
    await assertBlockedAtOrigin(mgr, providerId, b);

    const re = new KuloProviderManager({ stateDir });
    await re.bindLegacyApiKeyOrigins(changed);
    re.syncProviders(changed, {});
    expect(await re.models.getAuth(providerId)).toBeUndefined();
    await re.setApiKey(providerId, "dummy-new-origin-key");
    expect(b.requests.at(-1)?.authorization).toBe("Bearer dummy-new-origin-key");
    expect(b.requests.some((r) => r.authorization === `Bearer ${dummyKey}`)).toBe(false);
    re.syncProviders(orig, {});
    expect(await re.models.getAuth(providerId)).toBeUndefined();

    const legDir = useTempDir("kulo-prov-legacy-");
    fs.writeFileSync(path.join(legDir, "credentials.json"), JSON.stringify({
      [providerId]: { type: "api_key", key: dummyKey },
      [gatewayId]: { type: "api_key", key: "dummy-legacy-gateway" },
    }));
    const legMgr = new KuloProviderManager({ stateDir: legDir });
    legMgr.syncProviders(orig, {});
    expect(await legMgr.models.getAuth(providerId)).toBeUndefined();
    const restored = { ...changed, gatewayDisabled: false };
    await legMgr.bindLegacyApiKeyOrigins(restored);
    legMgr.syncProviders(restored, {});
    expect((await legMgr.models.getAuth(providerId))?.auth.apiKey).toBe(dummyKey);
    expect((await legMgr.models.getAuth(gatewayId))?.auth.apiKey).toBe("dummy-legacy-gateway");
    await legMgr.refreshProvider(providerId);
    expect(b.requests.at(-1)?.authorization).toBe(`Bearer ${dummyKey}`);
    const changedA = { ...orig, gatewayDisabled: false };
    await legMgr.bindLegacyApiKeyOrigins(changedA);
    legMgr.syncProviders(changedA, {});
    expect(await legMgr.models.getAuth(providerId)).toBeUndefined();
    expect(await legMgr.models.getAuth(gatewayId)).toBeUndefined();

    stubEnv({ KULO_API_KEY: "dummy-environment-key" });
    const envDir = useTempDir("kulo-prov-env-");
    const envMgr = new KuloProviderManager({ stateDir: envDir });
    const origGw = { ...orig, defaultProvider: gatewayId, gatewayDisabled: false };
    envMgr.syncProviders(origGw, {});
    await envMgr.refreshProvider(gatewayId);
    expect(a.requests.at(-1)?.authorization).toBe("Bearer dummy-environment-key");
    await envMgr.setApiKey(gatewayId, dummyKey);
    const changedGw = { ...origGw, baseUrl: `${b.origin}/v1` };
    envMgr.syncProviders(changedGw, {});
    await assertBlockedAtOrigin(envMgr, gatewayId, b);
    const reGw = new KuloProviderManager({ stateDir: envDir });
    reGw.syncProviders(origGw, {});
    await reGw.bindLegacyApiKeyOrigins(changedGw);
    reGw.syncProviders(changedGw, {});
    expect(await reGw.models.getAuth(gatewayId)).toBeUndefined();
    await reGw.setApiKey(gatewayId, "dummy-new-gateway-key");
    expect(b.requests.at(-1)?.authorization).toBe("Bearer dummy-new-gateway-key");

    stubEnv({ KULO_API_KEY: "" });
    const inlineInit = { ...origGw, apiKey: dummyKey };
    const hubDefaults = resolveHubConfig({ stateDir: useTempDir("kulo-prov-cfg-"), model: inlineInit });
    const doc: KuloDurableSettings = {
      initialized: true, rolesMigratedV2: true, rolesMigratedV3: true, globalRevision: 1,
      revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1, memory: 1 },
      presentation: { agentName: "Kulo", workbenchName: "Table" },
      executor: { maxConcurrentWorkers: 1, maxSubagentsPerTicket: 1, paused: false, watchdogMinutes: 0 },
      roles: {}, model: { ...inlineInit }, identity: { directory: "", directoryRevision: 1 },
      memory: hubDefaults.memory, expression: null, snapshots: [],
    };
    const inMgr = new KuloProviderManager({ stateDir: useTempDir("kulo-prov-inline-") });
    inMgr.syncProviders(inlineInit, {});
    const { apiKey: _k, ...pubDraft } = doc.model;
    applySettingsBlockUpdate(doc, "model", 1, { ...pubDraft, baseUrl: `${a.origin}/other/v1` });
    expect(doc.model.apiKey).toBe(dummyKey);
    applySettingsBlockUpdate(doc, "model", 2, { ...pubDraft, baseUrl: `${b.origin}/v1` });
    expect(doc.model.apiKey).toBeUndefined();
    inMgr.syncProviders(doc.model as KuloModelConfig, {});
    expect(await inMgr.models.getAuth(gatewayId)).toBeUndefined();
    b.requests.length = 0;
    await inMgr.discoverModels({ providerId: gatewayId, api: "openai-completions" });
    expect(b.requests.every((r) => r.authorization === undefined)).toBe(true);
    hydrateSettingsFromConfig(doc, hubDefaults);
    expect(doc.model.apiKey).toBeUndefined();
    applySettingsBlockUpdate(doc, "model", 3, { ...pubDraft, baseUrl: `${b.origin}/v1`, apiKey: "dummy-new-inline-key" });
    inMgr.syncProviders(doc.model as KuloModelConfig, {});
    await inMgr.refreshProvider(gatewayId);
    expect(b.requests.at(-1)?.authorization).toBe("Bearer dummy-new-inline-key");
  });
});

describe.skipIf(process.platform !== "darwin")("packaged macOS credential helper", () => {
  async function bundleFixture() {
    const root = useTempDir("kulo-vault-bundle-");
    const [dist, native, stateDir] = ["dist", "native", "state"].map((d) => path.join(root, d)) as [string, string, string];
    await Promise.all([dist, native, stateDir].map((d) => fsp.mkdir(d)));
    for (const mod of ["connection-vault-errors", "linux-keystore", "connection-vault"]) {
      const src = await fsp.readFile(new URL(`../packages/hub/src/${mod}.ts`, import.meta.url), "utf8");
      const out = await transform(src, { loader: "ts", format: "esm", target: "node22" });
      await fsp.writeFile(path.join(dist, `${mod}.${mod === "connection-vault" ? "mjs" : "js"}`), out.code);
    }
    await fsp.writeFile(path.join(native, "kulo-vault-keychain.c"), "compiler must not run");
    const bundled = path.join(dist, "kulo-vault-keychain");
    const body = '#!/bin/sh\n[ "$1" = "--status" ]\n';
    await fsp.writeFile(bundled, body, { mode: 0o500 });
    const { LocalConnectionVault: BundledVault } = await import(/* @vite-ignore */ pathToFileURL(path.join(dist, "connection-vault.mjs")).href);
    return { bundled, body, stateDir, vault: new BundledVault({ stateDir }) };
  }

  it("probes bundled helper without compiling and reuses private copy", async () => {
    const { bundled, body, stateDir, vault } = await bundleFixture();
    expect(await vault.ready()).toEqual({ available: true });
    const secure = path.join(stateDir, ".secure");
    const files = await fsp.readdir(secure);
    expect(files).toHaveLength(1);
    const helper = path.join(secure, files[0]!);
    expect(await fsp.readFile(helper, "utf8")).toBe(body);
    expect((await fsp.stat(helper)).mode & 0o777).toBe(0o500);
    expect((await fsp.stat(secure)).mode & 0o777).toBe(0o700);
    await fsp.rm(bundled);
    expect(await vault.ready()).toEqual({ available: true });
    expect(await fsp.readdir(secure)).toEqual(files);
  });

  it.each(["directory", "symlink"])("rejects bundled %s instead of executing or compiling it", async (kind) => {
    const { bundled, stateDir, vault } = await bundleFixture();
    await fsp.rm(bundled);
    if (kind === "directory") await fsp.mkdir(bundled);
    else await fsp.symlink("/usr/bin/true", bundled);
    expect(await vault.ready()).toEqual({ available: false, error: "本机安全凭证存储不可用。" });
    expect(await fsp.readdir(path.join(stateDir, ".secure"))).toEqual([]);
  });
});

describe("P0 foundation hardening", () => {
  it("serves strict CSP on Hub HTML, refuses unsandboxed fallback, and bounds worker shell timeout", async () => {
    const webDist = useTempDir("kulo-p0-csp-web-");
    fs.writeFileSync(
      path.join(webDist, "index.html"),
      '<!doctype html><html><head><script>window.__kuloBoot = 1;</script></head><body><div id="root"></div></body></html>',
    );
    const { server } = await createHubFixture({
      prefix: "kulo-p0-csp-", authToken: "kulo-test-admin-token-0123456789abcdef", http: { webDistDir: webDist },
    });
    const res = await fetch(`${server!.localUrl}/`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const token of ["default-src 'self'", "frame-src 'self' about:", "object-src 'none'", "'sha256-"]) {
      expect(csp).toContain(token);
    }
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const rootDir = useTempDir("kulo-p0-nosandbox-");
    const envManager = new EnvManager({
      enableLocal: true, localRootDir: rootDir, authToken: "kulo-test-admin-token-0123456789abcdef",
    });
    await envManager.start();
    registerCleanup(() => envManager.close());
    const localDesc = envManager.getEnvDescriptor("local");
    expect(localDesc).toBeDefined();
    const caps = localDesc!.capabilities as string[];
    const idx = caps.indexOf("worker-isolation");
    if (idx >= 0) caps.splice(idx, 1);
    expect(() => envManager.createExecutionEnv("local", rootDir, { sandboxed: true, offline: true }))
      .toThrow(/refusing unsandboxed fallback/i);
    expect(MAX_WORKER_SHELL_TIMEOUT_SECONDS).toBe(1800);
  });
});
