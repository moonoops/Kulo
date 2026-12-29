// Copied into the disposable migration directory by verify-mac-migration.mjs.
// Each process loads the Hub, data layer and scripted provider from one bundle.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// Only a stage label goes to the parent, never an API payload or a path.
let checkName = "加载签名包内的 Hub";
process.on("uncaughtExceptionMonitor", () => process.stderr.write("\nKULO_CHECK " + checkName + "\n"));
const [phase, initial] = process.argv.slice(2), root = dirname(fileURLToPath(import.meta.url));
assert.ok(["protected", "legacy"].includes(initial));
assert.ok(["baseline", "upgrade", "rollback", "forward"].includes(phase));
const writer = phase === "baseline" || phase === "rollback" ? "legacy" : "candidate";
const resources = join(root, writer, "Kulo.app/Contents/Resources"), app = join(resources, "app");
const data = process.cwd(), stateDir = join(data, "hub");
assert.equal(process.execPath, join(resources, "runtime/node"));
assert.equal(dirname(dirname(data)), root);
const entry = fs.realpathSync(join(app, "node_modules/@kulo/hub/dist/index.js"));
assert.ok(entry.startsWith(app + "/"));
const load = name => import(import.meta.resolve(name, pathToFileURL(entry).href));
const { KuloHub } = await import(pathToFileURL(entry));
const { DeviceInterconnectionManager } = await load("./devices.js");
const { createModels, fauxProvider, fauxAssistantMessage, fauxText } = await load("@earendil-works/pi-ai");
const { BACKGROUND_CONTEXT: ctx } = await load("@earendil-works/chord/context");
const model = "migration-fixture", providerId = "openai", models = createModels();
const provider = fauxProvider({ provider: providerId, models: [{ id: model }] });
models.setProvider(provider.provider);
let calls = 0;
provider.setResponses(Array(16).fill(async () => {
  calls++;
  return fauxAssistantMessage([fauxText("response-" + phase)]);
}));
// Equivalent to MemoryKeyStore in domain-fixtures, including across processes.
// This is a synthetic fixture, with no access to an account or Keychain.
const keyStore = {
  async checkAvailability() {},
  async getOrCreateKey(namespace) { return createHash("sha256").update(root).update(namespace).digest(); },
};
const plain = initial === "legacy" && phase === "baseline";
const { LocalConnectionVault } = await load("./connection-vault.js");
checkName = "打开或迁移临时数据库";
const hub = await KuloHub.open({
  models, providerId,
  ...(plain ? { connectionVault: new LocalConnectionVault({ stateDir, keyStore }) } : { dataProtection: { keyStore } }),
  config: {
    stateDir, identityDir: join(stateDir, "identity"), localEnvRoot: join(data, "work"),
    enableLocalEnv: false, host: "127.0.0.1", authToken: randomUUID(), envTokens: {}, watchdogMinutes: 0,
    model: { baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultProvider: providerId,
      defaultModel: model, thinkingLevel: "off" },
  },
});

const view = async () => (await hub.getTopicView("root")).messages;
async function published(count) {
  for (let i = 0; i < 200; i++) {
    const messages = await view();
    if (messages.filter(m => m.role === "assistant").length === count) return messages;
    await delay(50);
  }
  assert.fail("No matching publication after " + phase);
}
async function send(text) {
  const turn = await hub.sendUserMessage(text);
  assert.equal((await turn.wait(ctx)).status, "done");
  await hub.rootConversation.waitForIdle(ctx);
}
const ledger = join(data, "synthetic.json");
const catalog = JSON.parse(fs.readFileSync(join(app, "kulo-release.identity.json"), "utf8"));
const proof = { phase, version: catalog.version, inventory: catalog.inventoryHash };
try {
  const { isProtectedDatabase } = await load("./core/protected-sqlite.js");
  proof.protected = isProtectedDatabase(join(stateDir, "kulo.sqlite"));
  assert.equal(proof.protected, !plain, "Database did not open with the expected storage");
  assert.equal(Boolean(hub.dataProtection), !plain);
  checkName = "核对原主机、成员、对话与已发表回复";
  const bm = hub.memoryRuntime.builtinMemory, cid = +hub.rootConversation.id;
  const devices = new DeviceInterconnectionManager(stateDir, hub.envManager);
  const identity = { cid, owner: devices.hubId, node: devices.localNodeId };
  const members = (await hub.collaboration.listAgents()).map(m => [m.id, m.topicId]);
  assert.ok(identity.owner && identity.node && cid);
  const retain = (content, sourceId, supersedesId) => bm.store.retain({
    callerRole: "router", bank: "private", scopeKind: "global", source: "tool", sourceId,
    evidenceLevel: "user_decision", category: "decision", content, supersedesId,
  });
  const check = phase === "baseline" ? { identity, members, entries: [] } : JSON.parse(fs.readFileSync(ledger, "utf8"));
  assert.deepEqual(identity, check.identity);
  for (const [id, topic] of check.members) assert.ok(members.some(([a, b]) => a === id && b === topic));
  const prior = await view();
  for (const { id, text, role } of check.entries) assert.ok(prior.some(m => m.id === id && m.role === role && m.text === text));
  if (phase === "baseline") {
    await send("Before upgrade");
    check.first = (await retain("CalendarPalette orange", "r1")).id;
  } else if (phase === "upgrade") {
    checkName = "写入附件、修正记忆并撤销历史授权";
    const attachment = hub.uploads.saveUpload({ name: "new.txt", bytes: Buffer.from("new attachment"), ownerId: "sender" });
    check.message = { type: "chat.send", topicId: "root", requestId: "after-upgrade", content: "Record shipment.",
      whenBusy: "steer", attachments: [attachment] };
    await hub.deliverClientMessage(check.message, "sender");
    const input = (await published(2)).find(m => m.requestId === check.message.requestId);
    assert.ok(input);
    check.input = input.id;
    check.corrected = (await retain("CalendarPalette green", "r2", check.first)).id;
    await bm.history.drain();
    check.ref = (await bm.history.recent(cid, Number.MAX_SAFE_INTEGER)).matches.find(m => m.excerpt === input.text)?.ref;
    assert.ok(check.ref);
    assert.equal((await bm.history.read(cid, { ref: check.ref })).text, input.text);
    await bm.history.setEnabled(false, (await bm.history.options()).revision);
  } else {
    checkName = "复查记忆、历史撤权、附件与消息去重";
    const seen = await bm.store.recall("CalendarPalette", { callerRole: "router", bank: "private" });
    assert.deepEqual(seen.map(r => r.id), [check.corrected]);
    await assert.rejects(bm.history.read(cid, { ref: check.ref }), { status: 403 });
    const asset = check.message.attachments[0].id;
    assert.equal(fs.readFileSync(hub.uploads.getUpload(asset).filePath, "utf8"), "new attachment");
    const count = calls;
    assert.equal((await hub.deliverClientMessage(check.message, "sender")).deduplicated, true);
    assert.equal(calls, count);
    const repeated = (await view()).filter(m => m.requestId === check.message.requestId);
    assert.deepEqual(repeated.map(m => [m.id, m.attachments[0].id]), [[check.input, asset]]);
    Object.assign(proof, { correctedMemoryOnly: true, historyRevoked: true, attachmentReadable: true, deduplicated: true });
    if (phase === "rollback") await send("Back on prior build");
  }
  checkName = "核对每一条回复及编号";
  const expected = { baseline: 1, upgrade: 2, rollback: 3, forward: 3 }[phase];
  const messages = await published(expected);
  const turns = messages.filter(m => m.role === "user" || m.role === "assistant");
  assert.equal(turns.length, expected * 2);
  assert.deepEqual(turns.filter(t => t.role === "assistant").map(t => t.text),
    ["response-baseline", "response-upgrade", "response-rollback"].slice(0, expected));
  check.entries = turns.map(({ id, role, text }) => ({ id, role, text }));
  fs.writeFileSync(ledger, JSON.stringify(check), { mode: 0o600 });
  proof.replies = turns.filter(t => t.role === "assistant").map(t => t.id);
  proof.conversation = cid;
} finally { await hub.close(); }
checkName = "检查关闭后的主库和关联库格式";
const { HUB_DATABASES, isPlainDatabase } = await load("./core/protected-sqlite.js");
proof.databases = HUB_DATABASES.filter(name => fs.statSync(join(stateDir, name), { throwIfNoEntry: false })?.size);
assert.ok(proof.databases.includes("kulo.sqlite") && proof.databases.includes("memory.sqlite"));
for (const name of proof.databases) assert.equal(isPlainDatabase(join(stateDir, name)), plain);
process.stdout.write(JSON.stringify(proof));
