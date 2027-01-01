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
  ROOT_CONVERSATION_ID, type DocumentId, type JsonObject, type Seq, type Storage, type StorageWrite,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { EnvManager } from "@kulo/env";
import * as isolation from "../packages/env/src/isolation.js";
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
import { createOrchestratorCodingGuardExtension } from "../packages/hub/src/orchestrator-coding-guard.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { createHubFixture, createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir, withSqliteDb } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const secret = "sensitive-history-value-98451";
const MASK = "[已隐藏]";
const ERR_STORE = "凭据不能写入普通状态记录";
const ERR_UNAVAIL = "credential_history_unavailable";
const redact = (text: string) => text.replaceAll(secret, MASK);
const testKeyStore = { getOrCreateKey: async () => Buffer.alloc(32, 7) };
const j = path.join;
const str = JSON.stringify;
const eq = <T>(a: T, b: T, msg?: string) => expect(a, msg).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const has = (a: unknown, ...sub: string[]) => sub.forEach((s) => expect(a).toContain(s));
const no = (a: unknown, ...sub: string[]) => sub.forEach((s) => expect(a).not.toContain(s));
const rej = (p: Promise<unknown>, err: string | Record<string, unknown>) =>
  typeof err === "string" ? expect(p).rejects.toThrow(err) : expect(p).rejects.toMatchObject(err);
const hasBytes = (file: string, needle: string) => fs.readFileSync(file).includes(Buffer.from(needle));
const img = (data: string, mimeType = "image/png") => ({ type: "image", mimeType, data });
const rDoc = <T extends JsonObject>(h: Harness, d: Parameters<Harness["snapshot"]>[0], c?: number) =>
  c === undefined ? h.snapshot(d, ctx) : h.snapshot(d as never, c, ctx);

afterEach(() => vi.restoreAllMocks());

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
  const [values, known] = [new Map<string, Record<string, string>>(), new Set<string>()];
  return {
    values,
    redact: (text: string) => [...known].reduce((v, item) => v.replaceAll(item, MASK), text),
    options: {
      vault: {
        get: async (ref: string) => values.get(ref),
        set: async (ref: string, fields: Record<string, string>) => void values.set(ref, structuredClone(fields)),
      },
      rememberSecrets: (secrets: readonly string[]) => secrets.forEach((v) => known.add(v)),
    },
  };
}

async function openHarness(storage: Storage) {
  const h = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
  registerCleanup(() => h.close(ctx));
  await h.root(ctx);
  return h;
}
const openRedSql = async (
  file: string, r = redact, opts?: Parameters<typeof wrapRedactedStorage>[2], wrap = true,
) => openHarness(wrap ? wrapRedactedStorage(await openNodeSqliteStorage(file), r, opts) : await openNodeSqliteStorage(file));
const scrub = (root: string, r = redact, opts?: Parameters<typeof scrubStoredConversationSecrets>[2]) =>
  scrubStoredConversationSecrets(root, r, opts);
const uMsg = (text: string, kind: "pi.user" | "kulo.user" = "pi.user", extra?: Record<string, unknown>) => ({
  id: 2, conversationId: 1, kind,
  ...(kind === "kulo.user" ? { data: { text, kuloContentVersion: 1, attachments: [] } } : {}),
  model: [{ role: "user", content: text }], ...extra,
});

async function openConnections(stateDir: string, keyStore: { getOrCreateKey: () => Promise<Buffer> } = testKeyStore) {
  const vault = new LocalConnectionVault({ stateDir, keyStore });
  const manager = new KuloConnections({ stateDir, vault });
  await manager.initialize();
  return { vault, manager };
}

function seedRawSqlite(filename: string, rows: Array<[number, Record<string, unknown>]>) {
  withSqliteDb(filename, (db) => {
    db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO entries VALUES (?, ?)");
    rows.forEach(([id, rec]) => insert.run(id, str(rec)));
  });
}

function copyBackup(root: string, src: string, name = "kulo-before-state-v2.sqlite"): string {
  const dir = j(root, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const target = j(dir, name);
  fs.copyFileSync(src, target);
  return target;
}

function assertCleanFiles(files: readonly string[], needles: readonly string[]) {
  files.filter((f) => fs.existsSync(f)).forEach((file) =>
    needles.forEach((needle) => eq(hasBytes(file, needle), false, `${file} contains ${needle}`)),
  );
}

function extractHooks(redactFn: (text: string) => string, options?: Parameters<typeof createCredentialRedactionExtension>[1]) {
  const extension = createCredentialRedactionExtension(redactFn, options);
  const [g, t, c] = extension.hooks!;
  return {
    extension,
    generation: g!.handlers as { beforeRequest: (r: unknown) => { messages: unknown }; beforeProviderRequest: (r: unknown) => { payload: unknown } },
    tools: t!.handlers as { beforeTool: (c: unknown) => { arguments: unknown }; afterTool: (c: unknown, r: unknown) => Record<string, unknown> },
    compaction: c!.handlers as { beforeCompact: (i: unknown, a?: unknown, c?: unknown) => unknown },
  };
}

function makePngB64(opts: { payloadBytes?: Buffer; minTotalBytes?: number } = {}): string {
  const [sig, ihdr, iend] = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    Buffer.from("0000000d494844520000001000000010080200000000000000", "hex"),
    Buffer.from("0000000049454e44ae426082", "hex"),
  ];
  const extra = Math.max(0, (opts.minTotalBytes ?? 0) - (sig.length + ihdr.length + iend.length + 12 + (opts.payloadBytes?.length ?? 0)));
  const idatBody = Buffer.concat([Buffer.from([0x78]), opts.payloadBytes ?? Buffer.from([1, 2, 3]), extra > 0 ? Buffer.alloc(extra, 0x5a) : Buffer.alloc(0)]);
  const idatLen = Buffer.alloc(4);
  idatLen.writeUInt32BE(idatBody.length, 0);
  return Buffer.concat([sig, ihdr, idatLen, Buffer.from("IDAT"), idatBody, Buffer.alloc(4), iend]).toString("base64");
}

const [makeJpegB64, makeGifB64] = [
  () => Buffer.concat([Buffer.from("ffd8ffe000104a4649460001", "hex"), Buffer.alloc(50, 0x33), Buffer.from("ffd9", "hex")]).toString("base64"),
  () => Buffer.concat([Buffer.from("47494638396110001000000000", "hex"), Buffer.alloc(50, 0x22), Buffer.from([0x3b])]).toString("base64"),
];
const makeWebpB64 = () => {
  const [vp8l, subLen, riffLen] = [Buffer.concat([Buffer.from("2f00000000", "hex"), Buffer.alloc(39, 0x44)]), Buffer.alloc(4), Buffer.alloc(4)];
  subLen.writeUInt32LE(vp8l.length, 0);
  const payload = Buffer.concat([Buffer.from("WEBPVP8L"), subLen, vp8l]);
  riffLen.writeUInt32LE(payload.length, 0);
  return Buffer.concat([Buffer.from("RIFF"), riffLen, payload]).toString("base64");
};

describe("credential-safe durable history", () => {
  it("redacts free text, named secrets, protocol-like payload fields, and dynamic keys while preserving identities", () => {
    const data = {
      type: "api_key", provider: "openai", role: "user", status: "running", connectionId: secret,
      text: `saved ${secret}`,
      details: { password: "opaque-unlabelled-value", refresh_token: secret, username: "admin" },
      credentialRefs: { routerApiKey: "connection:connect-standard:routerApiKey", workerApiKey: secret },
      bytes: new Uint8Array([1, 2]), secretFields: ["password", "apiKey"],
    };
    const next = redactCredentialData(data, redact);
    mo(next, {
      text: `saved ${MASK}`, type: "api_key", connectionId: secret, secretFields: data.secretFields,
      details: { password: MASK, refresh_token: MASK, username: "admin" },
      credentialRefs: { routerApiKey: "connection:connect-standard:routerApiKey", workerApiKey: MASK },
    });
    expect(next.bytes).toBe(data.bytes);
    eq(data.details.password, "opaque-unlabelled-value");

    const arbitrary = Object.fromEntries(
      ["id", "type", "kind", "role", "status", "state", "api", "provider", "modelId", "connectionId"].map((k) => [k, secret]),
    );
    const wrapped = redactCredentialData({
      id: "entry-identity", type: "text", kind: "message", role: "user", status: "running",
      payload: { ...arbitrary, nested: [{ ...arbitrary }] },
      data: arbitrary, structuredOutput: arbitrary, details: arbitrary,
      credentialRefs: { routerApiKey: "connection:existing-job:routerApiKey" },
    }, redact);
    (["payload", "data", "structuredOutput", "details"] as const).forEach((ch) => no(str(wrapped[ch]), secret));
    mo(wrapped, {
      id: "entry-identity", type: "text", kind: "message", role: "user", status: "running",
      credentialRefs: { routerApiKey: "connection:existing-job:routerApiKey" },
    });

    const dyn = redactCredentialData({
      data: { text: "ordinary history text" },
      payload: { [secret]: { nested: true } },
      structuredOutput: { [secret]: "one", [MASK]: "two" },
      details: { nested: [{ [secret]: "three" }] },
    }, redact);
    eq(dyn.data, { text: "ordinary history text" });
    no(str(dyn), secret);
    eq(Object.values(dyn.structuredOutput), ["one", "two"]);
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
    const stored = str(await backend.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 100, undefined, ctx));
    no(stored, secret);
    has(stored, MASK);
    await rej(harness.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes = secret), ctx), ERR_STORE);

    const deltaH = await openHarness(wrapRedactedStorage(new MemoryStorage(), redact));
    await deltaH.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes = secret.slice(0, 10)), ctx);
    await rej(deltaH.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes += secret.slice(10)), ctx), ERR_STORE);

    const { generation, tools, compaction } = extractHooks(redact);
    no(str(generation.beforeRequest({ messages: [{ role: "user", content: secret }] })), secret);
    no(str(generation.beforeProviderRequest({ payload: { messages: [{ content: secret }], data: { id: secret, type: secret } } })), secret);
    eq(tools.beforeTool({ arguments: { command: `echo ${secret}`, id: "stable-id" } }), { arguments: { command: `echo ${MASK}`, id: "stable-id" } });
    const afterRes = str(tools.afterTool({}, {
      output: [{ type: "text", text: secret }],
      structuredOutput: { token: "opaque-token-value", id: secret },
      details: { error: secret, status: secret }, diagnostics: [{ code: "known", message: secret }], isError: true,
    }));
    no(afterRes, secret, "opaque-token-value");
    eq(compaction.beforeCompact({ messages: [{ role: "user", content: secret }] }), { kind: "decline" });
    eq(compaction.beforeCompact({ messages: [{ role: "user", content: "safe history" }] }), undefined);

    const failBackend = { commit: vi.fn(), document: vi.fn() } as unknown as Storage;
    const wrappedFail = wrapRedactedStorage(failBackend, () => {
      throw new Error("redactor unavailable");
    });
    await rej(wrappedFail.commit([[{ type: "entry", value: { id: 2, conversationId: 1, kind: "test", data: { text: secret } } }]] as never, () => {}, ctx), "redactor unavailable");
    expect(failBackend.commit).not.toHaveBeenCalled();

    const rawMem = new MemoryStorage();
    const docA = 501 as DocumentId, docB = 502 as DocumentId, docC = 503 as DocumentId;
    const mkRec = (id: DocumentId, kind: string, key?: string) => ({
      id, kind, scope: { kind: "conversation" as const, conversationId: ROOT_CONVERSATION_ID },
      ...(key ? { key } : {}), history: "latest" as const, fork: "initial" as const,
    });
    let nextRefuseAt: number | null = null;
    const seenWrites: StorageWrite[][] = [];
    const flakyStorage: Storage = new Proxy(rawMem, {
      get(target, prop) {
        if (prop !== "commit") {
          const m: unknown = Reflect.get(target, prop, target);
          return typeof m === "function" ? m.bind(target) : m;
        }
        return async (batches: readonly (readonly StorageWrite[])[], receive: (i: number, seq: Seq) => void, c: typeof ctx) => {
          const cut = nextRefuseAt;
          nextRefuseAt = null;
          if (cut === null) {
            seenWrites.push(...batches.map((b) => [...b]));
            return target.commit(batches, receive, c);
          }
          const accept = batches.slice(0, cut);
          seenWrites.push(...accept.map((b) => [...b]));
          if (accept.length > 0) await target.commit(accept, receive, c);
          return { kind: "refused" as const, stored: accept.length, refused: new Error(`refused-${cut}`) };
        };
      },
    });
    const onCommit = vi.fn();
    const guarded = wrapRedactedStorage(flakyStorage, redact, { onCommit });
    eq(await guarded.commit([[
      { type: "document.create", record: mkRec(docA, "pi.live"), content: { kind: "base", version: 1, value: { note: secret, step: 0 } } },
      { type: "document.create", record: mkRec(docC, "pi.live", "secondary"), content: { kind: "base", version: 1, value: { keep: "c0" } } },
    ]], () => {}, ctx), { kind: "stored", stored: 1 });
    eq(onCommit.mock.calls.length, 1);

    nextRefuseAt = 0;
    const ref0 = await guarded.commit([[
      { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["step"], 99]] } },
      { type: "document.retire", id: docC },
    ]], () => {}, ctx);
    mo(ref0, { kind: "refused", stored: 0 });
    eq(onCommit.mock.calls.length, 1);

    await guarded.commit([[
      { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["afterRef0"], true]] } },
    ]], () => {}, ctx);
    eq(onCommit.mock.calls.length, 2);
    const afterRef0Write = seenWrites.at(-1)![0] as Extract<StorageWrite, { type: "document.change" }>;
    eq(afterRef0Write.content, { kind: "base", version: 1, value: { note: MASK, step: 0, afterRef0: true } });

    nextRefuseAt = 1;
    const ref1 = await guarded.commit([
      [
        { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["step"], 1]] } },
        { type: "document.create", record: mkRec(docB, "pi.inbox"), content: { kind: "base", version: 1, value: { note: secret, tag: "b0" } } },
      ],
      [
        { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["step"], 2]] } },
        { type: "document.change", id: docB, content: { kind: "delta", version: 1, ops: [["s", ["tag"], "b1"]] } },
        { type: "document.retire", id: docC },
      ],
      [
        { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["step"], 3]] } },
      ],
    ], () => {}, ctx);
    mo(ref1, { kind: "refused", stored: 1 });
    eq(onCommit.mock.calls.length, 3);

    await guarded.commit([[
      { type: "document.change", id: docA, content: { kind: "delta", version: 1, ops: [["s", ["afterRef1"], true]] } },
      { type: "document.change", id: docB, content: { kind: "delta", version: 1, ops: [["s", ["afterRef1"], true]] } },
      { type: "document.change", id: docC, content: { kind: "delta", version: 1, ops: [["s", ["alive"], true]] } },
    ]], () => {}, ctx);
    eq(onCommit.mock.calls.length, 4);
    const finalBatch = seenWrites.at(-1)! as Array<Extract<StorageWrite, { type: "document.change" }>>;
    eq(finalBatch[0]!.content, { kind: "base", version: 1, value: { note: MASK, step: 1, afterRef0: true, afterRef1: true } });
    eq(finalBatch[1]!.content, { kind: "base", version: 1, value: { note: MASK, tag: "b0", afterRef1: true } });
    eq((await rawMem.document(docC, "current", ctx))?.value, { keep: "c0", alive: true });
  });

  it("scrubs legacy SQLite, WAL, migration backups and split document revisions without changing snapshots", async () => {
    const root = useTempDir("kulo-hist-redact-");
    const dbPath = j(root, "kulo.sqlite");
    const h = await openRedSql(dbPath, redact, undefined, false);
    await h.commit(async (tx) => {
      (await tx.doc(NotesDoc)).notes = `before ${secret.slice(0, 10)}`;
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, { data: { text: `remember ${secret}` } });
    }, ctx);
    await h.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes += secret.slice(10)), ctx);
    await h.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes += " preserved suffix"), ctx);
    await h.close(ctx);

    fs.mkdirSync(j(root, "backups"));
    const backupPath = j(root, "backups/kulo-before-state-v2.sqlite");
    const writer = new DatabaseSync(dbPath);
    registerCleanup(() => writer.close());
    writer.exec("PRAGMA journal_mode=WAL");
    writer.prepare("UPDATE entries SET record = ? WHERE id = (SELECT MIN(id) FROM entries)").run(
      str({ id: 2, conversationId: 1, kind: "redaction-test-user", data: { text: `WAL ${secret}` } }),
    );
    await backup(writer, backupPath);
    const revCount = () => (writer.prepare("SELECT COUNT(*) AS count FROM document_revisions").get() as { count: number }).count;
    const beforeCount = revCount();

    const result = await scrub(root);
    eq(result.databases, 2);
    expect(result.rows).toBeGreaterThan(2);
    assertCleanFiles([dbPath, `${dbPath}-wal`, backupPath, `${backupPath}-wal`], [secret]);
    eq(revCount(), beforeCount);
    const reopened = await openRedSql(dbPath, redact, undefined, false);
    eq((await rDoc(reopened, NotesDoc))?.notes, `before ${MASK} preserved suffix`);
    eq((writer.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
    eq(await scrub(root), { databases: 2, rows: 0 });
  });

  it("removes legacy and quoted invites from an existing chat, backups and search, then handles the next model turn", async () => {
    const stateDir = useTempDir("kulo-hist-invites-");
    const filename = j(stateDir, "kulo.sqlite");
    const hubUrl = "https://brain.example.test";
    const [legacy, quoted, streamed] = [
      "Old-Device-Invitation-Fixture-00000000001",
      "New-Device-Invitation-Fixture-00000000002",
      "Streamed-Invitation-Fixture-00000000003",
    ];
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
        { models, registry: createRegistry(), settings: { compaction: { enabled: false } } }, ctx,
      );
      registerCleanup(() => harness.close(ctx));
      return { harness, chat: await harness.root(ctx, { agent: { model: { provider: "history-fixture", modelId: "test" } } }) };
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
    const indexFile = j(stateDir, "conversation-history.sqlite");
    withSqliteDb(indexFile, (db) => {
      eq(db.prepare("PRAGMA user_version").get()?.user_version, 1);
      db.exec("DROP TABLE history_maintenance");
    });
    await orig.harness.close(ctx);
    const backupFile = copyBackup(stateDir, filename);

    expect((await scrub(stateDir, redactText, options)).rows).toBeGreaterThan(0);
    expect(options.processUserText).not.toHaveBeenCalled();
    eq((await manager.snapshot()).connections, []);
    eq(await vault.refs(), []);
    assertCleanFiles([filename, backupFile], [legacy, quoted, streamed, encodedEcho]);
    eq((await scrub(stateDir, redactText, options)).rows, 0);

    const { harness, chat } = await openChat(true);
    eq((await rDoc(harness, LiveDoc, ROOT_CONVERSATION_ID))?.tools?.[0]?.output, `echo ${MASK} / ${MASK}`);
    eq((await rDoc(harness, NotesDoc))?.notes, `KULO-JOIN/9 ${hubUrl} ${MASK}`);
    eq((await rDoc(harness, SecretSettingsDoc))?.model.apiKey, "");
    const history = new KuloConversationHistory({ harness, stateDir });
    registerCleanup(() => history.close());
    expect((await history.search(Number(chat.id), { query: quoted })).matches).toHaveLength(0);
    expect((await history.search(Number(chat.id), { query: "分析这条邀请" })).matches).toHaveLength(1);
    assertCleanFiles([indexFile, `${indexFile}-wal`], [legacy.toLowerCase(), quoted.toLowerCase()]);

    const response = vi.fn((input: TranscriptContext) => {
      const modelInput = str(input.messages);
      has(modelInput, "分析这条邀请", MASK);
      no(modelInput, legacy, quoted, streamed);
      return fauxAssistantMessage([fauxText("可以继续对话。")]);
    });
    provider.setResponses([response]);
    await (await chat.submit({ type: "input", content: "继续聊天。" }, ctx)).wait(ctx);
    await chat.waitForIdle(ctx);
    expect(response).toHaveBeenCalledTimes(1);
    has(str((await chat.entries({}, 10, undefined, ctx)).items), "可以继续对话。");
  });

  it("invalidates cleaned v1 search index after rollback invite and handles corrupt DB, VACUUM crash, temp/symlink backups, and writer locks", async () => {
    const v1Dir = useTempDir("kulo-hist-v1-");
    const harness = await openHarness(new MemoryStorage());
    await new KuloConversationHistory({ stateDir: v1Dir, harness }).close();
    const idxFile = j(v1Dir, "conversation-history.sqlite");
    const token = "Rollback-Invitation-Fixture-00000000007";
    const invite = formatDeviceChatInvitation({
      hubUrl: "https://rollback.example.test", inviteToken: token, hubId: "unit", hubName: "测试主机",
    });
    withSqliteDb(idxFile, (oldW) => {
      eq(oldW.prepare("PRAGMA user_version").get()?.user_version, 1);
      expect(oldW.prepare("SELECT name FROM history_maintenance").get()).toBeTruthy();
      oldW.prepare("INSERT INTO history_entries(conversation_id, entry_id, created_at, normalized) VALUES (1, 2, 0, ?)").run(invite.toLowerCase());
      oldW.exec("INSERT INTO history_cursors(conversation_id,entry_id) VALUES (1,2)");
    });
    seedRawSqlite(j(v1Dir, "kulo.sqlite"), [[2, { conversationId: 1, kind: "pi.user", model: [{ role: "user", content: invite }] }]]);

    eq((await scrub(v1Dir, (t) => t)).rows, 1);
    eq((await scrub(v1Dir, (t) => t)).rows, 0);
    const origPrep = DatabaseSync.prototype.prepare;
    const stopWal = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "PRAGMA wal_checkpoint(TRUNCATE)") throw new Error("interrupted WAL cleanup");
      return origPrep.call(this, sql);
    });
    try {
      expect(() => new KuloConversationHistory({ stateDir: v1Dir, harness })).toThrow("interrupted WAL cleanup");
    } finally {
      stopWal.mockRestore();
    }
    withSqliteDb(idxFile, (p) => eq(p.prepare("SELECT name FROM history_maintenance").get(), undefined));

    await new KuloConversationHistory({ stateDir: v1Dir, harness }).close();
    withSqliteDb(idxFile, (cl) => {
      eq(cl.prepare("PRAGMA user_version").get()?.user_version, 1);
      expect(cl.prepare("SELECT name FROM history_maintenance").get()).toBeTruthy();
      eq(cl.prepare("SELECT 1 FROM history_entries").get(), undefined);
      eq(cl.prepare("SELECT 1 FROM history_cursors").get(), undefined);
    });
    assertCleanFiles([idxFile], [token.toLowerCase()]);

    const corruptRoot = useTempDir("kulo-hist-corrupt-");
    fs.writeFileSync(j(corruptRoot, "kulo.sqlite"), secret);
    const failure = await scrub(corruptRoot).catch((e: unknown) => e) as Error & { code: string };
    eq(failure.code, ERR_UNAVAIL);
    no(failure.message, secret);

    const [vacRoot, origExec] = [useTempDir("kulo-hist-vac-"), DatabaseSync.prototype.exec];
    const vacFile = j(vacRoot, "kulo.sqlite");
    seedRawSqlite(vacFile, [[1, { text: secret }]]);
    const failVac = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "VACUUM") throw new Error("interrupted compaction");
      return origExec.call(this, sql);
    });
    try {
      await rej(scrub(vacRoot), { code: ERR_UNAVAIL });
    } finally {
      failVac.mockRestore();
    }
    eq(fs.existsSync(`${vacFile}.redaction-pending`), true);
    const retrySpy = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      eq(await scrub(vacRoot), { databases: 1, rows: 0 });
      eq(retrySpy.mock.calls.some(([sql]) => sql === "VACUUM"), true);
    } finally {
      retrySpy.mockRestore();
    }
    eq(fs.existsSync(`${vacFile}.redaction-pending`), false);

    const tmpRoot = useTempDir("kulo-hist-tmp-");
    const tmpFile = j(tmpRoot, "kulo.sqlite");
    seedRawSqlite(tmpFile, [[1, { text: secret }]]);
    const leftV2 = copyBackup(tmpRoot, tmpFile, "kulo-before-state-v2.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea40.tmp");
    const leftV3 = copyBackup(tmpRoot, tmpFile, "kulo-before-state-v3.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea41.tmp");
    const leftV4 = copyBackup(tmpRoot, tmpFile, "kulo-before-state-v4.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea42.tmp");
    eq(await scrub(tmpRoot), { databases: 4, rows: 4 });
    assertCleanFiles([leftV2, leftV3, leftV4], [secret]);
    withSqliteDb(leftV2, (v) => eq((v.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok"), true);

    const [symRoot, extFile] = [useTempDir("kulo-hist-sym-"), j(useTempDir("kulo-hist-ext-"), "external.sqlite")];
    seedRawSqlite(extFile, [[1, { text: secret }]]);
    fs.mkdirSync(j(symRoot, "backups"));
    fs.symlinkSync(extFile, j(symRoot, "backups/kulo-before-state-v2.sqlite.91fdc9cd-501b-4c63-9d26-5c128c99ea40.tmp"));
    await rej(scrub(symRoot), { code: ERR_UNAVAIL });
    eq(hasBytes(extFile, secret), true);

    const lockRoot = useTempDir("kulo-hist-lock-");
    const lockDb = new DatabaseSync(j(lockRoot, "kulo.sqlite"));
    registerCleanup(() => lockDb.close());
    lockDb.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    lockDb.prepare("INSERT INTO entries VALUES (1, ?)").run(str({ text: secret }));
    lockDb.exec("BEGIN EXCLUSIVE");
    await rej(scrub(lockRoot), { code: ERR_UNAVAIL });
    lockDb.exec("ROLLBACK");
    has(str(lockDb.prepare("SELECT record FROM entries").get()), secret);
  });

  it("seals runtime credentials, migrates legacy settings into vault, fails closed when missing, and redacts pi.live deltas", async () => {
    const [root, sealed] = [useTempDir("kulo-hist-seal-"), makeSealing()];
    const filename = j(root, "kulo.sqlite");
    const h = await openRedSql(filename, sealed.redact, sealed.options);
    await h.commit(async (tx) => {
      const doc = await tx.doc(SecretSettingsDoc);
      Object.assign(doc.model, { apiKey: "model-credential-value-92531" });
      Object.assign(doc.memory, {
        routerApiKey: "router-credential-value-92531",
        workerApiKey: "worker-credential-value-92531",
        sharedReadApiKey: "shared-credential-value-92531",
      });
      doc.snapshots.push({ model: { apiKey: doc.model.apiKey } });
    }, ctx);
    await h.commit(async (tx) => void ((await tx.doc(SecretSettingsDoc)).model.apiKey += "-rotated"), ctx);
    eq(new Set([...sealed.values.values()].map((f) => f.value)).size, sealed.values.size);
    const credCount = sealed.values.size;
    await h.commit(async (tx) => void ((await tx.doc(SecretSettingsDoc)).model.defaultProvider = "openrouter"), ctx);
    eq(sealed.values.size, credCount);
    const runtime = (await rDoc(h, SecretSettingsDoc))!;
    eq(runtime.model.apiKey, "model-credential-value-92531-rotated");
    eq(runtime.snapshots[0]?.model.apiKey, "model-credential-value-92531");
    await h.close(ctx);
    assertCleanFiles([filename], ["model-credential-value-92531", ...Object.values(runtime.memory)]);
    eq(hasBytes(filename, "kulo-secret:durable-secret:"), true);
    const reopened = await openRedSql(filename, sealed.redact, sealed.options);
    eq(await rDoc(reopened, SecretSettingsDoc), runtime);
    await reopened.commit(async (tx) => void ((await tx.doc(SecretSettingsDoc)).memory.workerApiKey += "-after-restart"), ctx);
    eq((await rDoc(reopened, SecretSettingsDoc))?.memory.workerApiKey, "worker-credential-value-92531-after-restart");
    await reopened.close(ctx);

    sealed.values.clear();
    await rej(scrub(root, sealed.redact, sealed.options), { code: ERR_UNAVAIL });
    assertCleanFiles([filename], ["model-credential-value-92531"]);

    const migRoot = useTempDir("kulo-hist-mig-");
    const migFile = j(migRoot, "kulo.sqlite");
    const migH = await openRedSql(migFile, redact, undefined, false);
    const legVal = "legacy-config-value-unique-46982";
    await migH.commit(async (tx) => {
      const doc = await tx.doc(SecretSettingsDoc);
      doc.model.apiKey = legVal;
      doc.memory.routerApiKey = `${legVal}-router`;
      doc.snapshots.push({ model: { apiKey: legVal } });
      await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, { data: { text: `An unlabelled previous echo: ${legVal}` } });
    }, ctx);
    await migH.commit(async (tx) => void ((await tx.doc(SecretSettingsDoc)).model.apiKey += "-rotated"), ctx);
    const expected = await rDoc(migH, SecretSettingsDoc);
    await migH.close(ctx);
    const migBackup = copyBackup(migRoot, migFile);
    const migSealed = makeSealing();
    await scrub(migRoot, migSealed.redact, migSealed.options);
    expect(migSealed.values.size).toBeGreaterThan(1);
    assertCleanFiles([migFile, migBackup], [legVal]);
    const migRe = await openRedSql(migFile, migSealed.redact, migSealed.options);
    eq(await rDoc(migRe, SecretSettingsDoc), expected);
    no(str((await (await migRe.root(ctx)).watch(ctx, { min: 1, max: 20 })).value), legVal);

    const liveFile = j(useTempDir("kulo-hist-live-"), "kulo.sqlite");
    const liveH = await openRedSql(liveFile);
    const setTools = (tools: NonNullable<Awaited<ReturnType<typeof rDoc<typeof LiveDoc.prototype>>>["tools"]>) =>
      liveH.commit(async (tx) => void ((await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools = tools), ctx);
    const appendOut = (s: string) =>
      liveH.commit(async (tx) => void ((await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).tools![0]!.output! += s), ctx);
    await setTools([{ callId: "call-1", name: "bash", status: "running", output: `first chunk ${secret}` }]);
    await appendOut(" and second chunk");
    await setTools([{ callId: "call-1", name: "bash", status: "done", output: "cleared clean state" }]);
    await appendOut(" after clear");
    eq((await rDoc(liveH, LiveDoc, ROOT_CONVERSATION_ID))?.tools, [{ callId: "call-1", name: "bash", status: "done", output: "cleared clean state after clear" }]);
    await liveH.close(ctx);
    assertCleanFiles([liveFile], [secret]);
  });

  it("archives unknown requested credentials before scrubbing backups and keeps history intact on vault lock", async () => {
    const root = useTempDir("kulo-hist-arch-");
    const filename = j(root, "kulo.sqlite");
    const values = ["legacy-tenant-72594", "legacy-sign-seed-72915", "legacy-exchange-ticket-20185"];
    const oneTime = "unit-ephemeral-device-invitation-0007";
    const invite = formatDeviceChatInvitation({ hubUrl: "https://node.example.test", inviteToken: oneTime, hubId: "unit", hubName: "测试主机" });
    const content = `请保存这组「星云网关」凭据：\n凭据类型：自定义签名\n租户代号=${values[0]}\n签名种子=${values[1]}\n交换票据=${values[2]}\n\n另有一条设备邀请：\n${invite}`;
    const archived = content.replace(oneTime, MASK);
    seedRawSqlite(filename, [
      [2, uMsg(content, "kulo.user", { id: 2 })],
      [3, uMsg(`不要保存，凭据：${values[0]}`, "pi.user", { id: 3 })],
      [4, { id: 4, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content }] }],
    ]);
    const backupPath = copyBackup(root, filename);
    const originalBackup = fs.readFileSync(backupPath);
    const { vault, manager } = await openConnections(root);

    const processUserText = vi.fn(async (text: string, requestId: string) => {
      [filename, backupPath].forEach((file) => eq(hasBytes(file, values[0]!), true));
      withSqliteDb(filename, (independent) => independent.exec("BEGIN EXCLUSIVE; COMMIT"));
      return manager.processText(text, { requestId });
    });
    await scrub(root, (t) => manager.redact(t), { processUserText });
    expect(processUserText).toHaveBeenCalledTimes(1);
    expect(processUserText).toHaveBeenCalledWith(archived, "history:1:2");
    const cards = (await manager.snapshot()).connections;
    expect(cards).toHaveLength(1);
    mo(cards[0], { kind: "custom", status: "saved", hasCredential: true });
    const stored = await vault.get(`connection:${cards[0]!.id}`);
    no(str(stored), oneTime);
    values.forEach((val) => expect(Object.values(stored!)).toContain(val));
    assertCleanFiles([filename, backupPath], values);

    processUserText.mockClear();
    await scrub(root, (t) => manager.redact(t), { processUserText });
    expect(processUserText).not.toHaveBeenCalled();
    expect((await manager.snapshot()).connections).toHaveLength(1);

    fs.writeFileSync(backupPath, originalBackup);
    const { manager: restored } = await openConnections(root);
    const retry = vi.fn((text: string, requestId: string) => restored.processText(text, { requestId }));
    await scrub(root, (t) => restored.redact(t), { processUserText: retry });
    expect(retry).toHaveBeenCalledWith(archived, "history:1:2");
    expect((await restored.snapshot()).connections).toHaveLength(1);
    assertCleanFiles([backupPath], values);

    const failRoot = useTempDir("kulo-hist-arch-fail-");
    const failDb = j(failRoot, "kulo.sqlite");
    const failContent = `请保存星云会话凭据：\n会话票据=${secret}\n校验材料=legacy-validation-value-93518`;
    seedRawSqlite(failDb, [[2, uMsg(failContent)]]);
    const failBackup = copyBackup(failRoot, failDb);
    const originals = [failDb, failBackup].map((f) => fs.readFileSync(f));
    const { manager: lockedMgr } = await openConnections(failRoot, {
      getOrCreateKey: async () => {
        throw new ConnectionVaultError("connection_vault_locked");
      },
    });
    await rej(scrub(failRoot, (t) => lockedMgr.redact(t), {
      processUserText: (text, requestId) => lockedMgr.processText(text, { requestId }),
    }), { code: ERR_UNAVAIL });
    [failDb, failBackup].forEach((file, idx) => eq(fs.readFileSync(file), originals[idx]));
    eq((await lockedMgr.snapshot()).connections, []);
    eq(fs.existsSync(`${failDb}.redaction-pending`), false);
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
    const redactV = (v: string) => v.replaceAll(known, MASK).replace(/\bBSA[A-Za-z0-9_-]{16,}/g, MASK);
    expect(redactV(bsaCollision)).not.toBe(bsaCollision);
    eq(redactCredentialData([googleMsg], redactV, { nativeContent: "messages", isKnownSecret: isKnownV })[0]!.content, [
      { type: "thinking", thinking: `plan mentioning ${MASK}`, thinkingSignature: bsaCollision },
      { type: "text", text: "safe answer", textSignature: bsaCollision },
      { type: "toolCall", id: "c1", name: "bash", arguments: { cmd: `echo ${MASK}` }, thoughtSignature: bsaCollision },
    ]);
    const wireG = redactCredentialData(
      { contents: [{ role: "model", parts: [{ text: `reply ${known}`, thoughtSignature: bsaCollision }] }] },
      redactV, { nativeContent: "wire", isKnownSecret: isKnownV },
    );
    eq(wireG.contents[0]!.parts[0], { text: `reply ${MASK}`, thoughtSignature: bsaCollision });
    const leakedSig = Buffer.from(known).toString("base64");
    expect(() => redactCredentialData(
      [{ ...googleMsg, content: [{ type: "text", text: "ok", textSignature: leakedSig }] }],
      redactV, { nativeContent: "messages", isKnownSecret: (v) => v.includes(leakedSig) },
    )).toThrow("凭据不能写入普通状态");

    const largePng = makePngB64({ minTotalBytes: 900_000 });
    expect(largePng.length).toBeGreaterThan(1_048_576);
    const collisionPng = makePngB64({ payloadBytes: Buffer.from("1234+BSAAAAAAAAAAAAAAAAAAAAAA/AIzaBBBBBBBBBBBBBBBBBBBBBBAAAA", "base64") });
    expect(collisionPng.length).toBeLessThan(1_048_576);
    has(collisionPng, "1234", "+BSAAAAAAAAAAAAAAAAAAAAAA", "/AIzaBBBBBBBBBBBBBBBBBBBBBB");
    const [validJpeg, validWebp, validGif] = [makeJpegB64(), makeWebpB64(), makeGifB64()];
    const knownSecrets = ["1234", secret];
    const redactAll = (text: string) => redactSensitiveText(text, knownSecrets, { definiteOnly: true });
    const isKnownSecret = (text: string) => knownSecrets.some((item) => text.includes(item));
    eq(redactAll(largePng), "[消息过长，敏感内容已隐藏]");
    has(redactAll(collisionPng), MASK);
    eq(isKnownSecret(collisionPng), true);

    const onCompactionDeclined = vi.fn();
    const { generation, tools, compaction } = extractHooks(redactAll, { isKnownSecret, onCompactionDeclined });
    const [readLarge, readCollision] = [img(largePng), img(collisionPng, "image/jpeg")];

    const afterRead = tools.afterTool({}, {
      output: [
        { type: "text", text: `caption ${secret}` }, readLarge, readCollision,
        img(validJpeg, "image/jpeg"), img(validWebp, "image/webp"), img(validGif, "image/gif"),
      ],
      structuredOutput: readLarge, details: { secretNote: secret },
    });
    const afterOut = afterRead.output as Array<Record<string, unknown>>;
    eq(afterOut[0], { type: "text", text: `caption ${MASK}` });
    eq(afterOut.slice(1).map((b) => b.data), [largePng, collisionPng, validJpeg, validWebp, validGif]);
    eq((afterRead.structuredOutput as Record<string, unknown>).data, largePng);
    eq(afterRead.details, { secretNote: MASK });

    const reqOut = generation.beforeRequest({
      messages: [
        { role: "user", content: [{ type: "text", text: `inspect ${secret}` }, readLarge, readCollision], timestamp: 1 },
        { role: "toolResult", toolCallId: "c1", toolName: "read", content: [readLarge, img(collisionPng)], isError: false, timestamp: 2 },
      ],
    }).messages as Array<{ content: Array<Record<string, unknown>> }>;
    eq(reqOut[0]!.content[0], { type: "text", text: `inspect ${MASK}` });
    eq([reqOut[0]!.content[1]!.data, reqOut[0]!.content[2]!.data, reqOut[1]!.content[0]!.data, reqOut[1]!.content[1]!.data],
      [largePng, collisionPng, largePng, collisionPng]);

    const [largeUrl, colUrl] = [`data:image/png;base64,${largePng}`, `data:image/png;base64,${collisionPng}`];
    const iu = (url: string) => ({ type: "image_url", image_url: { url } });
    const wireCases: Array<[string, Record<string, unknown>, string[]]> = [
      ["openaiResponses", {
        input: [
          { role: "user", content: [{ type: "input_text", text: secret }, { type: "input_image", detail: "auto", image_url: largeUrl }] },
          { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", detail: "auto", image_url: colUrl }] },
        ],
      }, [largeUrl, colUrl]],
      ["openaiCompletions", { messages: [{ role: "user", content: [{ type: "text", text: secret }, iu(largeUrl)] }] }, [largeUrl]],
      ["anthropic", {
        messages: [{ role: "user", content: [largePng, collisionPng].map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })) }],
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
        images: [largeUrl, colUrl], state: [iu(`data:image/webp;base64,${validWebp}`), `prompt ${secret}`],
      }, [largeUrl, colUrl]],
      ["systemOneAssets", {
        assets: { "<image-1>": { type: "image", format: "png", data_base64: largePng }, "<image-2>": { type: "image", format: "jpeg", data_base64: collisionPng } },
        state: ["<image-1>", "<image-2>", secret],
      }, [largePng, collisionPng]],
      ["mediaAdapter", { input: [{ type: "text", text: secret }, { type: "image", mime_type: "image/png", data: collisionPng }] }, [collisionPng]],
    ];
    wireCases.forEach(([name, payload, tokens]) => {
      const ser = str(generation.beforeProviderRequest({ payload }).payload);
      no(ser, secret, "[消息过长，敏感内容已隐藏]");
      tokens.forEach((tok) => expect(ser, name).toContain(tok));
    });
    eq(compaction.beforeCompact({
      messages: [{ role: "user", content: [{ type: "text", text: "safe text" }, readLarge, readCollision], timestamp: 1 }],
    }, { conversationId: 1 }), undefined);
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const stateDir = useTempDir("kulo-hist-img-");
    const dbFile = j(stateDir, "kulo.sqlite");
    const imgH = await openRedSql(dbFile, redactAll, { isKnownSecret });
    await imgH.commit(async (tx) => void await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
      data: { text: `note ${secret}` },
      model: [{ role: "user", content: [{ type: "text", text: `caption ${secret}` }, readLarge, readCollision], timestamp: 1 }],
    }), ctx);
    const storedMsg = (await (await imgH.root(ctx)).entries({}, 20, undefined, ctx))
      .items.find((e) => e.kind === UserEntry.kind)?.model?.[0] as { content: Array<Record<string, unknown>> };
    eq(storedMsg.content[0], { type: "text", text: `caption ${MASK}` });
    eq([storedMsg.content[1]!.data, storedMsg.content[2]!.data], [largePng, collisionPng]);
    await imgH.close(ctx);
    eq((await scrub(stateDir, redactAll, { isKnownSecret })).rows, 0);
    const allStored = withSqliteDb(dbFile, (d) =>
      (d.prepare("SELECT record FROM entries").all() as Array<{ record: string }>).map((r) => r.record).join("\n"), true);
    has(allStored, largePng, collisionPng);
    no(allStored, secret);

    const placeholder = { type: "text", text: "[图片数据不可用或已损坏，请重新读取]" };
    const forgedB64 = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from(` ${secret} `)]).toString("base64");
    const forgedPlain = `iVBORw0KGgoAAAANSUhEUg==${secret}`;
    no(str(tools.afterTool({}, { output: [img(forgedPlain)], structuredOutput: img(forgedPlain) })), secret);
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
    badReq.forEach((msg) => eq(msg.content[0], placeholder));

    const beforeToolOut = str(tools.beforeTool({ arguments: { img: img(collisionPng), url: colUrl } }).arguments);
    no(beforeToolOut, "+BSAAAAAAAAAAAAAAAAAAAAAA");
    has(beforeToolOut, MASK);
    const afterSmuggled = tools.afterTool({}, {
      output: [{ type: "text", text: "ok" }], details: { img: img(collisionPng) },
      structuredOutput: { nested: img(collisionPng), [secret]: "dynamic-key" },
    });
    has(str(afterSmuggled.details), MASK);
    no(str(afterSmuggled.structuredOutput), secret);
    has(str(afterSmuggled.structuredOutput), MASK);
    const wireSmuggled = generation.beforeProviderRequest({
      payload: { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: img(collisionPng) }] }] },
    }).payload;
    has(str(wireSmuggled), MASK);

    const docH = await openHarness(wrapRedactedStorage(new MemoryStorage(), redactAll, { isKnownSecret }));
    await docH.commit(async (tx) => void await tx.doc(NotesDoc), ctx);
    await rej(docH.commit(async (tx) => void ((await tx.doc(NotesDoc)).notes = colUrl), ctx), ERR_STORE);

    const svgPlain = redactCredentialData([{ role: "user", content: [img(svgContent, "image/svg+xml")] }], redactAll, { nativeContent: "messages", isKnownSecret });
    no(str(svgPlain), secret);
    const svgWire = generation.beforeProviderRequest({
      payload: { messages: [{ role: "user", content: [iu(`data:image/svg+xml;base64,${svgB64}${secret}`)] }] },
    }).payload;
    no(str(svgWire), secret);
  });

  it("heals already-poisoned SQLite conversations in beforeRequest and redacts compaction prompts cleanly", async () => {
    const dbFile = j(useTempDir("kulo-hist-heal-"), "kulo.sqlite");
    const provider = fauxProvider({ provider: "heal-fixture", models: [{ id: "vision-test", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(provider.provider);

    const seedH = await Harness.open(await openNodeSqliteStorage(dbFile), { models, registry: createRegistry(), settings: { compaction: { enabled: false } } }, ctx);
    const seedChat = await seedH.root(ctx, { agent: { model: { provider: "heal-fixture", modelId: "vision-test" } } });
    await seedH.commit(async (tx) => void await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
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
    }), ctx);
    await seedH.close(ctx);

    const redactAll = (text: string) => redactSensitiveText(text, [secret], { definiteOnly: true });
    const extension = createCredentialRedactionExtension(redactAll);
    const registry = createRegistry();
    registry.install(extension);
    const harness = await Harness.open(
      wrapRedactedStorage(await openNodeSqliteStorage(dbFile), redactAll),
      { models, registry, settings: { compaction: { enabled: false } } }, ctx,
    );
    registerCleanup(() => harness.close(ctx));
    const chat = await harness.root(ctx);
    await chat.configure({ model: { provider: "heal-fixture", modelId: "vision-test" }, extensions: [extension] }, ctx);

    const seen: unknown[] = [];
    provider.setResponses([(input: TranscriptContext) => (seen.push(input.messages), fauxAssistantMessage([fauxText("已恢复正常处理。")]))]);
    const settled = await (await chat.submit({ type: "input", content: "继续分析" }, ctx)).wait(ctx);
    await chat.waitForIdle(ctx);
    eq(settled.status, "done");
    expect(seen).toHaveLength(1);
    const outJson = str(seen[0]);
    no(outJson, '"type":"image"', "image_url", "[消息过长，敏感内容已隐藏]");
    has(outJson, "[图片数据不可用或已损坏，请重新读取]", "请看这张截图", "Read image file [image/png].");
    eq(seedChat.id, chat.id);

    const onCompactionDeclined = vi.fn();
    const summarizeRedacted = vi.fn(async (safeInput: { messages: unknown; instructions?: string }) => {
      const ser = str(safeInput);
      no(ser, secret, "opaque-tool-token-value");
      has(ser, MASK);
      return { kind: "summary", summary: "redacted summary" };
    });
    const { compaction } = extractHooks(redactAll, { onCompactionDeclined, summarizeRedacted: summarizeRedacted as never });
    const metadataOnly = [
      { role: "user", content: [{ type: "text", text: "普通用户消息" }, img("not-a-raster-image", "image/svg+xml")], timestamp: 1 },
      {
        role: "assistant", content: [{ type: "text", text: "普通模型回复" }], timestamp: 2,
        kuloNativeContent: { blocks: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://cdn.example.test/a?sig=raw_sig_value" }] }] },
      },
    ];
    eq(compaction.beforeCompact({ entries: [], messages: metadataOnly, firstKept: 1 }, { conversationId: 1 }, ctx), undefined);
    expect(summarizeRedacted).not.toHaveBeenCalled();
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const secretMsgs = [{
      role: "assistant", timestamp: 3,
      content: [
        { type: "text", text: `包含 ${secret}` },
        { type: "toolCall", id: "tc-1", name: "api_call", arguments: { token: "opaque-tool-token-value", id: "keep-id" } },
      ],
    }];
    eq(await compaction.beforeCompact(
      { entries: [], messages: secretMsgs, firstKept: 1, instructions: `focus ${secret}` },
      { conversationId: 1, taskId: 9 }, ctx,
    ), { kind: "summary", summary: "redacted summary" });
    expect(summarizeRedacted).toHaveBeenCalledTimes(1);
    expect(onCompactionDeclined).not.toHaveBeenCalled();

    const seenCompact: unknown[] = [];
    const { models: baseModels } = createScriptedModels({
      provider: "compact-proxy", modelId: "m1",
      respond: (input) => (seenCompact.push(input.messages), textTurn("ok")),
    });
    const wrapped = withKuloCompactionModels(baseModels, redactAll);
    await wrapped.completeSimple(wrapped.getModel("compact-proxy", "m1")!, {
      messages: [
        { role: "system", content: "You are a context summarization assistant.\nOnly summarize.", timestamp: 1 },
        { role: "user", content: [{ type: "text", text: `<conversation>\n[User]: ${secret}\n</conversation>` }], timestamp: 1 },
      ],
    });
    expect(seenCompact).toHaveLength(1);
    const promptJson = str(seenCompact[0]);
    no(promptJson, secret);
    has(promptJson, MASK, "Additional focus:");
  });
});

describe("Provider API keys remain bound to their saved origin", () => {
  const [providerId, gatewayId, dummyKey] = ["api-origin-test", "kulo-gateway", "dummy-origin-key"];

  beforeEach(() => stubEnv({
    HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", NO_PROXY: "",
    http_proxy: "", https_proxy: "", all_proxy: "", no_proxy: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
  }));

  async function mockEndpoint() {
    const requests: Array<{ url: string; authorization?: string }> = [];
    const chunk = (delta: Record<string, string>, finish_reason: string | null) =>
      `data: ${str({ id: "local-completion", object: "chat.completion.chunk", created: 0, model: "local-model", choices: [{ index: 0, delta, finish_reason }] })}`;
    const sse = [chunk({ role: "assistant", content: "ok" }, null), chunk({}, "stop"), "data: [DONE]", ""].join("\n\n");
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

  async function assertBlockedAtOrigin(mgr: KuloProviderManager, id: string, target: { requests: Array<{ authorization?: string }> }) {
    eq(await mgr.models.getAuth(id), undefined);
    await rej(mgr.refreshProvider(id), "授权状态");
    target.requests.length = 0;
    await mgr.discoverModels({ providerId: id, api: "openai-completions" });
    eq(target.requests.every((r) => r.authorization === undefined), true);
  }
  const rebindMgr = async (stateDir: string, cfg: KuloModelConfig, id: string, preCfg?: KuloModelConfig) => {
    const m = new KuloProviderManager({ stateDir });
    preCfg && m.syncProviders(preCfg, {});
    await m.bindLegacyApiKeyOrigins(cfg);
    m.syncProviders(cfg, {});
    eq(await m.models.getAuth(id), undefined);
    return m;
  };

  it.each([providerId, gatewayId])("binds request destination with auth when using a stale %s model", async (id) => {
    const [a, b] = [await mockEndpoint(), await mockEndpoint()];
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
    eq([completion.stopReason, oldModel.baseUrl, a.requests.some((r) => r.url.endsWith("/chat/completions"))], ["stop", `${a.origin}/v1`, false]);
    eq(b.requests.at(-1), { url: "/v1/chat/completions", authorization: "Bearer dummy-new-request-origin-key" });
  });

  it("blocks custom/legacy/gateway/env/inline keys on origin changes and binds explicit replacements", async () => {
    const [a, b] = [await mockEndpoint(), await mockEndpoint()];
    const stateDir = useTempDir("kulo-prov-custom-");
    const mgr = new KuloProviderManager({ stateDir });
    const orig = modelCfg(a.origin);
    mgr.syncProviders(orig, {});
    await mgr.setApiKey(providerId, dummyKey);
    eq([a.requests.at(-1)?.authorization, (await mgr.models.getAuth(providerId))?.auth.apiKey], [`Bearer ${dummyKey}`, dummyKey]);

    mgr.syncProviders({ ...orig, customProviders: [{ ...orig.customProviders[0]!, baseUrl: `${a.origin}/other/v1` }] }, {});
    await mgr.refreshProvider(providerId);
    eq(a.requests.at(-1), { url: "/other/v1/models", authorization: `Bearer ${dummyKey}` });

    const changed = modelCfg(b.origin);
    mgr.syncProviders(changed, {});
    eq([(await mgr.getProviderCatalogItem(providerId)).authenticated, b.requests.length], [false, 0]);
    await assertBlockedAtOrigin(mgr, providerId, b);

    const re = await rebindMgr(stateDir, changed, providerId);
    await re.setApiKey(providerId, "dummy-new-origin-key");
    eq([b.requests.at(-1)?.authorization, b.requests.some((r) => r.authorization === `Bearer ${dummyKey}`)], ["Bearer dummy-new-origin-key", false]);
    re.syncProviders(orig, {});
    eq(await re.models.getAuth(providerId), undefined);

    const legDir = useTempDir("kulo-prov-legacy-");
    fs.writeFileSync(j(legDir, "credentials.json"), str({
      [providerId]: { type: "api_key", key: dummyKey }, [gatewayId]: { type: "api_key", key: "dummy-legacy-gateway" },
    }));
    const legMgr = new KuloProviderManager({ stateDir: legDir });
    legMgr.syncProviders(orig, {});
    eq(await legMgr.models.getAuth(providerId), undefined);
    const restored = { ...changed, gatewayDisabled: false };
    await legMgr.bindLegacyApiKeyOrigins(restored);
    legMgr.syncProviders(restored, {});
    eq([(await legMgr.models.getAuth(providerId))?.auth.apiKey, (await legMgr.models.getAuth(gatewayId))?.auth.apiKey], [dummyKey, "dummy-legacy-gateway"]);
    await legMgr.refreshProvider(providerId);
    eq(b.requests.at(-1)?.authorization, `Bearer ${dummyKey}`);
    const changedA = { ...orig, gatewayDisabled: false };
    await legMgr.bindLegacyApiKeyOrigins(changedA);
    legMgr.syncProviders(changedA, {});
    eq([await legMgr.models.getAuth(providerId), await legMgr.models.getAuth(gatewayId)], [undefined, undefined]);

    stubEnv({ KULO_API_KEY: "dummy-environment-key" });
    const envDir = useTempDir("kulo-prov-env-");
    const envMgr = new KuloProviderManager({ stateDir: envDir });
    const origGw = { ...orig, defaultProvider: gatewayId, gatewayDisabled: false };
    envMgr.syncProviders(origGw, {});
    await envMgr.refreshProvider(gatewayId);
    eq(a.requests.at(-1)?.authorization, "Bearer dummy-environment-key");
    await envMgr.setApiKey(gatewayId, dummyKey);
    const changedGw = { ...origGw, baseUrl: `${b.origin}/v1` };
    envMgr.syncProviders(changedGw, {});
    await assertBlockedAtOrigin(envMgr, gatewayId, b);
    const reGw = await rebindMgr(envDir, changedGw, gatewayId, origGw);
    await reGw.setApiKey(gatewayId, "dummy-new-gateway-key");
    eq(b.requests.at(-1)?.authorization, "Bearer dummy-new-gateway-key");

    stubEnv({ KULO_API_KEY: "" });
    const inlineInit = { ...origGw, apiKey: dummyKey };
    const hubDefaults = resolveHubConfig({ stateDir: useTempDir("kulo-prov-cfg-"), model: inlineInit });
    const doc: KuloDurableSettings = {
      initialized: true, rolesMigratedV2: true, rolesMigratedV3: true, globalRevision: 1,
      revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1, memory: 1 },
      presentation: { agentName: "Kulo", workbenchName: "Table" },
      executor: { maxConcurrentWorkers: 1, maxSubagentsPerTicket: 1, paused: false, watchdogMinutes: 0 },
      roles: {}, model: { ...inlineInit }, identity: { directory: "", directoryRevision: 1 }, memory: hubDefaults.memory, expression: null, snapshots: [],
    };
    const inMgr = new KuloProviderManager({ stateDir: useTempDir("kulo-prov-inline-") });
    inMgr.syncProviders(inlineInit, {});
    const { apiKey: _k, ...pubDraft } = doc.model;
    applySettingsBlockUpdate(doc, "model", 1, { ...pubDraft, baseUrl: `${a.origin}/other/v1` });
    eq(doc.model.apiKey, dummyKey);
    applySettingsBlockUpdate(doc, "model", 2, { ...pubDraft, baseUrl: `${b.origin}/v1` });
    eq(doc.model.apiKey, undefined);
    inMgr.syncProviders(doc.model as KuloModelConfig, {});
    await assertBlockedAtOrigin(inMgr, gatewayId, b);
    hydrateSettingsFromConfig(doc, hubDefaults);
    eq(doc.model.apiKey, undefined);
    applySettingsBlockUpdate(doc, "model", 3, { ...pubDraft, baseUrl: `${b.origin}/v1`, apiKey: "dummy-new-inline-key" });
    inMgr.syncProviders(doc.model as KuloModelConfig, {});
    await inMgr.refreshProvider(gatewayId);
    eq(b.requests.at(-1)?.authorization, "Bearer dummy-new-inline-key");
  });
});

describe.skipIf(process.platform !== "darwin")("packaged macOS credential helper", () => {
  async function bundleFixture() {
    const root = useTempDir("kulo-vault-bundle-");
    const [dist, native, stateDir] = ["dist", "native", "state"].map((d) => j(root, d)) as [string, string, string];
    await Promise.all([dist, native, stateDir].map((d) => fsp.mkdir(d)));
    for (const mod of ["connection-vault-errors", "linux-keystore", "connection-vault"]) {
      const src = await fsp.readFile(new URL(`../packages/hub/src/${mod}.ts`, import.meta.url), "utf8");
      const out = await transform(src, { loader: "ts", format: "esm", target: "node22" });
      await fsp.writeFile(j(dist, `${mod}.${mod === "connection-vault" ? "mjs" : "js"}`), out.code);
    }
    await fsp.writeFile(j(native, "kulo-vault-keychain.c"), "compiler must not run");
    const [bundled, body] = [j(dist, "kulo-vault-keychain"), '#!/bin/sh\n[ "$1" = "--status" ]\n'];
    await fsp.writeFile(bundled, body, { mode: 0o500 });
    const { LocalConnectionVault: BundledVault } = await import(/* @vite-ignore */ pathToFileURL(j(dist, "connection-vault.mjs")).href);
    return { bundled, body, stateDir, vault: new BundledVault({ stateDir }) };
  }

  it("probes bundled helper without compiling and reuses private copy", async () => {
    const { bundled, body, stateDir, vault } = await bundleFixture();
    eq(await vault.ready(), { available: true });
    const secure = j(stateDir, ".secure");
    const files = await fsp.readdir(secure);
    expect(files).toHaveLength(1);
    const helper = j(secure, files[0]!);
    eq(await fsp.readFile(helper, "utf8"), body);
    eq([(await fsp.stat(helper)).mode & 0o777, (await fsp.stat(secure)).mode & 0o777], [0o500, 0o700]);
    await fsp.rm(bundled);
    eq(await vault.ready(), { available: true });
    eq(await fsp.readdir(secure), files);
  });

  it.each(["directory", "symlink"])("rejects bundled %s instead of executing or compiling it", async (kind) => {
    const { bundled, stateDir, vault } = await bundleFixture();
    await fsp.rm(bundled);
    if (kind === "directory") await fsp.mkdir(bundled);
    else await fsp.symlink("/usr/bin/true", bundled);
    eq(await vault.ready(), { available: false, error: "本机安全凭证存储不可用。" });
    eq(await fsp.readdir(j(stateDir, ".secure")), []);
  });
});

describe("P0 foundation hardening", () => {
  it("serves strict CSP on Hub HTML, refuses unsandboxed fallback, and bounds worker shell timeout", async () => {
    const webDist = useTempDir("kulo-p0-csp-web-");
    fs.writeFileSync(j(webDist, "index.html"), '<!doctype html><html><head><script>window.__kuloBoot = 1;</script></head><body><div id="root"></div></body></html>');
    const tok = "kulo-test-admin-token-0123456789abcdef";
    const { server } = await createHubFixture({ prefix: "kulo-p0-csp-", authToken: tok, http: { webDistDir: webDist } });
    const res = await fetch(`${server!.localUrl}/`);
    eq([res.status, res.headers.get("referrer-policy")], [200, "no-referrer"]);
    has(res.headers.get("content-security-policy") ?? "", "default-src 'self'", "frame-src 'self' about:", "object-src 'none'", "'sha256-");

    const rootDir = useTempDir("kulo-p0-nosandbox-");
    // The displayed capabilities are a filtered copy. Simulate an unavailable
    // isolation backend at discovery, not by mutating a returned descriptor.
    const discovery = vi.spyOn(isolation, "workerIsolationCapabilities").mockReturnValue(["worker-isolation-unavailable"]);
    try {
      const envManager = new EnvManager({ enableLocal: true, localRootDir: rootDir, authToken: tok });
      registerCleanup(() => envManager.close());
      await envManager.start();
      const caps = envManager.getEnvDescriptor("local")!.capabilities;
      expect(caps).toContain("worker-isolation-unavailable");
      expect(caps).not.toContain("worker-isolation");
      expect(() => envManager.createExecutionEnv("local", rootDir, { sandboxed: true, offline: true })).toThrow(/refusing unsandboxed fallback/i);
    } finally { discovery.mockRestore(); }
    let capturedArgs: Record<string, unknown> | undefined;
    const guardExt = createOrchestratorCodingGuardExtension({
      stateDir: rootDir,
      mainWorkspaceDir: rootDir,
      defaultIdentityDir: j(rootDir, "identity"),
      getLiveIdentityDir: () => j(rootDir, "identity"),
      hasExternalWorkers: () => false,
      envManager: { localEnvId: "local", isLocalEnv: (id: string) => id === "local" },
      redact: (text: string) => text,
      assertChatReadTarget: async () => undefined,
      getProject: async () => { throw new Error("unexpected project lookup"); },
    });
    const bashWrap = guardExt.wraps!.find((w) => w.tool === "bash")!;
    const wrappedBash = bashWrap.wrap({
      name: "bash",
      description: "bash",
      parameters: {} as never,
      execute: async (args) => { capturedArgs = args as Record<string, unknown>; return { content: [{ type: "text", text: "ok" }] }; },
    } as never);
    await wrappedBash.execute(
      { command: "echo hi", timeout: 1800 } as never,
      { conversationId: ROOT_CONVERSATION_ID, taskId: 1, snapshot: async () => ({ topics: { root: { id: "root", title: "Root" } }, conversationToTopic: { [String(ROOT_CONVERSATION_ID)]: "root" }, conversationToTicket: {} }) } as never,
      ctx,
    );
    eq(capturedArgs, { command: "echo hi", timeout: 300 });
  });
});
