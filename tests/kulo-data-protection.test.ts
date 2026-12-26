import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { collectDeviceSystemInfo, EnvManager } from "@kulo/env";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { KEY_RECORD, KEY_SIZE, readDataKeyFile } from "../packages/hub/src/data-key.js";
import { DataProtection } from "../packages/hub/src/data-protection.js";
import { DataSwap } from "../packages/hub/src/data-swap.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { useTempDir } from "./helpers/temp-env.js";

const start = (stateDir: string, keyStore: MemoryKeyStore) => createHubFixture({
  enableLocalEnv: true,
  config: { stateDir, identityDir: path.join(stateDir, "identity") },
  hubInit: { dataProtection: { keyStore } },
});
function client(host: string, token: string = HUB_TEST_ADMIN_TOKEN) {
  return async (route: string, body?: object | Buffer) => {
    const binary = Buffer.isBuffer(body);
    return fetch(new URL("/api/data/" + route, host), {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + token,
        "content-type": binary ? "application/octet-stream" : "application/json",
      },
      body: binary ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
    });
  };
}
async function payload(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return Buffer.from(await res.arrayBuffer());
}
describe("encrypted data lifecycle", () => {
  it("在 Hub 执行数据操作，允许不同的授权 PC 和 Mac 发起备份、恢复和保存密钥", async () => {
    const dir = useTempDir("kulo-protected-"), store = new MemoryKeyStore();
    const devices = new DeviceInterconnectionManager(dir, new EnvManager({ enableLocal: false }));
    devices.setEnabled(true);
    const pair = (name: string) => {
      const { inviteToken } = devices.createInvitation({ name, hubUrl: "https://hub.example.org" });
      return devices.pair({ inviteToken, info: { ...collectDeviceSystemInfo(), hostname: name, ips: [] } });
    };
    const mac = pair("Mac"), pc = pair("PC");
    const first = await start(dir, store);
    const next = Promise.withResolvers<typeof first>();
    const { server, api } = await first.startHttpServer({
      host: "127.0.0.1",
      dataRestart: {
        close: first.close,
        start: async () => { const host = await start(dir, store); next.resolve(host); },
        onFailure: next.reject,
      },
    });
    const local = client(server.url);
    const call = client(server.url, mac.clientToken);
    const another = client(server.url, pc.clientToken);
    expect((await call("status")).ok).toBe(true);
    expect((await another("status")).status).toBe(200);
    expect((await local("status")).status).toBe(200);
    expect((await api.get("/api/data/status", { token: null })).status).toBe(401);
    expect((await api.get("/api/data/status", { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
    expect((await api.get("/api/data/status?token=no")).status).toBe(403);
    expect((await call("backup", { version: "" })).status).toBe(409);
    const initial = await (await call("status")).json();
    const key = await payload(await call("key/start", { rotate: false, version: initial.version }));
    expect(key.length).toBe(KEY_SIZE);
    expect((await call("key/start", { rotate: false, version: initial.version })).status).toBe(409);
    expect((await another("key/confirm", key)).status).toBe(409);
    const { version, saved } = await (await call("key/confirm", key)).json();
    expect(saved).toBe(true);
    await first.hub.collaboration.savePreferences({ text: "before-restore", revision: 0 });
    const workspaceDir = useTempDir("kulo-authorize-");
    const project = await first.hub.projects.create({ name: "Work", commandId: "create-work", deviceId: "local", workspaceDir });
    const group = await first.hub.collaboration.saveTopic({ title: "Group",
      directories: [{ projectId: project.id, grantRevision: project.grantRevision }],
    });
    await first.hub.harness.commit(async tx => {
      const state = await tx.doc(AssistantDoc);
      state.lark = { enabled: true, selectedProfiles: ["work"] };
      state.enabled = true;
    }, BG);
    const plan = await first.hub.mainCheckins.create({
      topicId: group.id, boundConversationId: group.conversationId, domain: "general", enabled: true,
      title: "Daily", instruction: "review", delivery: "always", sources: ["lark"],
      schedule: { kind: "weekly", daysOfWeek: [1], hour: 9, minute: 0, timezone: "UTC" },
    });
    const attachment = path.join(dir, "uploads", "sample.bin");
    fs.mkdirSync(path.dirname(attachment), { recursive: true });
    fs.writeFileSync(attachment, "protected-file-content");
    const summaries = first.hub._rt.capAssembly!.livingSummary;
    await summaries.writeForScope({ scope: "main", action: "update", summary: "summary-before-restore" });
    expect(await summaries.readGlobal()).toContain("summary-before-restore");
    const backup = await payload(await another("backup", { version }));
    expect(backup.includes("summary-before-restore")).toBe(false);
    await summaries.writeForScope({ scope: "main", action: "update", summary: "summary-after-backup" });
    expect(backup.includes("protected-file-content")).toBe(false);
    expect(backup.includes("before-restore")).toBe(false);
    expect(fs.readFileSync(path.join(dir, "kulo.sqlite")).includes("SQLite format 3")).toBe(false);
    fs.writeFileSync(attachment, "later");
    await first.hub.collaboration.savePreferences({ text: "later", revision: 1 });
    const candidate = await payload(await call("key/start", { rotate: true, version }));
    expect((await call("key/confirm", key)).status).toBe(400);
    expect((await call("key/cancel", {})).ok).toBe(true);
    expect((await call("key/confirm", candidate)).status).toBe(409);
    expect((await (await call("status")).json()).version === version).toBe(true);
    const key2 = await payload(await call("key/start", { rotate: true, version }));
    store.locked = true;
    expect((await call("key/confirm", key2)).ok).toBe(false);
    store.locked = false;
    expect((await (await call("status")).json()).version === version).toBe(true);
    expect((await call("key/confirm", key2)).ok).toBe(true);
    expect((await another("key/start", { rotate: true, version })).status).toBe(409);
    expect((await call("key/start", { rotate: true, version })).status).toBe(409);
    expect((await call("backup", { version })).status).toBe(409);
    const verify = (file: Buffer, k = key) => call("restore/verify", Buffer.concat([k, file]));
    expect((await verify(backup, key2)).status).toBe(400);
    expect((await verify(backup.subarray(0, -4))).status).toBe(400);
    const corrupt = Buffer.from(backup);
    corrupt[corrupt.length - 1] = corrupt.at(-1)! ^ 1;
    expect((await verify(corrupt)).status).toBe(400);
    const cancel = await (await verify(backup)).json();
    expect((await call("restore/cancel", cancel)).ok).toBe(true);
    expect((await call("restore/commit", { ...cancel, overwrite: true })).status).toBe(409);
    const result = await verify(backup);
    expect(result.status).toBe(200);
    const { ticket } = await result.json();
    expect((await another("restore/verify", Buffer.concat([key, backup]))).status).toBe(409);
    expect((await another("restore/commit", { ticket, overwrite: true })).status).toBe(409);
    expect((await call("restore/commit", { ticket })).status).toBe(400);
    expect((await first.hub.collaboration.getPreferences()).text).toBe("later");
    expect((await call("restore/commit", { ticket, overwrite: true })).status).toBe(202);
    const restored = await next.promise;
    await new Promise(resolve => setImmediate(resolve));
    expect((await restored.hub.collaboration.getPreferences()).text).toBe("before-restore");
    const savedSummaries = JSON.stringify((await restored.hub.harness.snapshot(BuiltinMemoryDoc, BG))!.summaryFiles);
    expect(savedSummaries).toContain("summary-before-restore");
    expect(savedSummaries).not.toContain("summary-after-backup");
    expect(fs.readFileSync(attachment, "utf8")).toBe("protected-file-content");
    expect((await restored.hub.ongoingTasks.list()).tasks.find(t => t.sourceId === plan.id)?.enabled).toBe(false);
    expect((await restored.hub.projects.list())[0]?.requiresAuthorization).toBe(true);
    await expect(restored.hub.projects.ensureAuthorized(project.id)).rejects.toMatchObject({ code: "project_restore_approval_required" });
    const status = restored.hub.dataProtection!.status();
    expect(status.restored === ticket && status.version === version).toBe(true);
    await restored.close();
    const reopened = await start(dir, store);
    expect((await reopened.hub.collaboration.getPreferences()).text).toBe("before-restore");
    const { api: again } = await reopened.startHttpServer({ host: "127.0.0.1" });
    const approve = "/api/projects/" + project.id + "/reauthorize";
    const { revision, deviceId } = project;
    const binding = { revision, deviceId, workspaceDir: project.workspaceDir };
    expect((await again.post(approve, { ...binding, workspaceDir: dir })).status).toBe(409);
    expect((await again.post(approve, binding)).status).toBe(200);
    expect((await again.post(approve, binding)).status).toBe(409);
    expect((await reopened.hub.projects.ensureAuthorized(project.id)).grantRevision).toBe(project.grantRevision);
    expect((await reopened.hub.ongoingTasks.list()).tasks.find(t => t.sourceId === plan.id)?.enabled).toBe(false);
    await reopened.close();
    store.keys.clear();
    const attempts: boolean[] = [];
    const unlocked = await DataProtection.open(dir, { keyStore: store, unlock: async failed => {
      attempts.push(failed);
      return Buffer.from(failed ? key : key2);
    } });
    expect(attempts).toEqual([false, true]);
    unlocked!.close();
    const last = await DataProtection.open(dir, { keyStore: store });
    expect(last!.status().version === version).toBe(true);
    last!.close();
  }, 30_000);

  it("fails closed on missing keys, supports retry and only commits a confirmed reset after startup", async () => {
    const dir = useTempDir("kulo-key-"), keyStore = new MemoryKeyStore();
    const live = await DataProtection.open(dir, { keyStore });
    const initial = live!.status().version;
    const abandoned = live!.beginKey("owner", false, initial);
    live!.cancelKey("owner");
    const file = path.join(dir, "example.kulokey");
    fs.writeFileSync(file, live!.beginKey("owner", false, initial));
    const key = readDataKeyFile(file);
    fs.appendFileSync(file, "x");
    expect(() => readDataKeyFile(file)).toThrow();
    expect(key.equals(abandoned)).toBe(false);
    await expect(live!.confirmKey("owner", abandoned)).rejects.toMatchObject({ status: 400 });
    const { version } = await live!.confirmKey("owner", key);
    live!.close();
    const marker = path.join(dir, KEY_RECORD);
    keyStore.locked = true;
    await expect(DataProtection.open(dir, { keyStore, unlock: async () => undefined })).rejects.toThrow();
    expect(fs.existsSync(marker)).toBe(true);
    const retried = await DataProtection.open(dir, { keyStore, unlock: async () => { keyStore.locked = false; return "retry"; } });
    expect(retried!.status().version === version).toBe(true);
    retried!.close();
    keyStore.keys.clear();
    const reset = () => DataProtection.open(dir, { keyStore, unlock: async () => "reset" });
    const cancelled = await reset();
    cancelled!.close();
    const restored = await DataProtection.open(dir, { keyStore, unlock: async failed => failed ? undefined : Buffer.from(key) });
    expect(restored!.status().version === version).toBe(true);
    restored!.close();
    keyStore.keys.clear();
    const fresh = await reset();
    fresh!.ready();
    expect(fresh!.status().version === version).toBe(false);
    expect(fresh!.status().saved).toBe(false);
    fresh!.close();
  });

  it("rolls back the data and current key together when a replacement Hub fails to finish starting", async () => {
    const dir = useTempDir("kulo-rollback-"), store = new MemoryKeyStore();
    const original = await start(dir, store);
    const data = original.hub.dataProtection!;
    const save = () => data.confirmKey("owner", data.beginKey("owner", true, data.status().version));
    const key = data.beginKey("owner", false, data.status().version);
    const { version } = await data.confirmKey("owner", key);
    await original.hub.collaboration.savePreferences({ text: "archive", revision: 0 });
    const file = await data.backup(version, new AbortController().signal);
    const active = await save();
    await original.hub.collaboration.savePreferences({ text: "current", revision: 1 });
    const { ticket } = await data.verify("owner", async target => {
      fs.copyFileSync(file.file, target);
      return key;
    });
    file.dispose();
    let calls = 0;
    let current: typeof original | undefined;
    const seen: boolean[] = [];
    await data.restart(data.takeRestore("owner", ticket), {
      close: original.close,
      start: async () => {
        const host = await start(dir, store);
        seen.push(host.hub.dataProtection!.awaitingCommit);
        if (++calls === 1) {
          await host.close();
          throw new Error("service failed to bind");
        }
        current = host;
      },
      onFailure: err => { throw err; },
    });
    expect(seen).toEqual([true, false]);
    expect(current!.hub.dataProtection!.status().version).toBe(active.version);
    expect(current!.hub.dataProtection!.status().restored).toBeUndefined();
    expect((await current!.hub.collaboration.getPreferences()).text).toBe("current");
    await current!.close();
  }, 30_000);

  it("rolls back an interrupted replacement without touching unrelated workspaces", () => {
    const dir = useTempDir("kulo-swap-");
    const swap = new DataSwap(dir), stage = swap.scratch();
    const db = path.join(dir, "kulo.sqlite"), user = path.join(dir, "workspace");
    fs.writeFileSync(db, "original");
    fs.writeFileSync(user, "external");
    fs.mkdirSync(path.join(stage, "new"));
    fs.writeFileSync(path.join(stage, "new", "kulo.sqlite"), "replacement");
    swap.install(stage);
    fs.writeFileSync(path.join(dir, "kulo.sqlite-wal"), "partial");
    expect(fs.readFileSync(db, "utf8")).toBe("replacement");
    new DataSwap(dir).rollback();
    expect(fs.readFileSync(db, "utf8")).toBe("original");
    expect(fs.existsSync(db + "-wal")).toBe(false);
    expect(fs.readFileSync(user, "utf8")).toBe("external");
  });
});
