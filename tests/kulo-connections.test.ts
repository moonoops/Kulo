import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  formatDeviceChatInvitation,
  type ConnectionRecordView, type ConnectionSaveRequest,
  type ConnectionSetupInput, type ConnectionUseResult, type ConnectionWorkspaceSnapshot,
  type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { KuloConnections, type ConnectionVault } from "../packages/hub/src/connections.js";
import {
  ConnectionVaultError, LocalConnectionVault, type ConnectionVaultKeyStore,
} from "../packages/hub/src/connection-vault.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import type { ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import type { ConnectionApplicationBackend } from "../packages/hub/src/connection-applications.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { makeConnection } from "./helpers/domain-fixtures.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const rej = (p: Promise<unknown>, match: string | Record<string, unknown>) =>
  expect(p).rejects.toMatchObject(typeof match === "string" ? { code: match } : match);
const upd = (m: KuloConnections, c: ConnectionRecordView, extra: Partial<ConnectionSaveRequest>) =>
  m.save({ ...c, expectedRevision: c.revision, ...extra });
const localVault = (stateDir: string, fill = 7) => new LocalConnectionVault({
  stateDir,
  keyStore: { getOrCreateKey: async () => Buffer.alloc(32, fill), checkAvailability: async () => undefined },
});

function mkMemVault() {
  const values = new Map<string, Record<string, string>>();
  const v: ConnectionVault & { values: typeof values; available: boolean } = {
    values, available: true,
    async get(ref) { return values.has(ref) ? structuredClone(values.get(ref)!) : undefined; },
    async set(ref, fields) {
      if (!v.available) throw new Error("vault unavailable");
      values.set(ref, structuredClone(fields));
    },
    async delete(ref) { values.delete(ref); },
    async entries() { return [...values].map(([ref, fields]) => ({ ref, fields: structuredClone(fields) })); },
    async refs() { return [...values.keys()]; },
    async ready() {
      return { available: v.available, ...(!v.available ? { error: "系统密钥库已锁定。" } : {}) };
    },
  };
  return v;
}

function mkKeyStore(): ConnectionVaultKeyStore & {
  keys: Map<string, Buffer>; calls: boolean[]; available: boolean;
} {
  const ks = {
    keys: new Map<string, Buffer>(), calls: [] as boolean[], available: true,
    async checkAvailability() {
      if (!ks.available) throw new ConnectionVaultError("connection_vault_locked");
    },
    async getOrCreateKey(ns: string, create = true) {
      ks.calls.push(create);
      if (!ks.available) throw new ConnectionVaultError("connection_vault_locked");
      let key = ks.keys.get(ns);
      if (!key && create) {
        key = randomBytes(32);
        ks.keys.set(ns, key);
      }
      if (!key) throw new ConnectionVaultError("connection_vault_key_missing");
      return Buffer.from(key);
    },
  };
  return ks;
}

function mkGate() {
  let entered!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  const wait = new Promise<void>((r) => { unblock = r; });
  return { entered, unblock, started, wait };
}

function connFx(platform?: NodeJS.Platform) {
  const stateDir = useTempDir("kulo-conn-");
  const vault = mkMemVault();
  const executor: ConnectionExecutionBackend = {
    scan: vi.fn(async () => ({ fingerprint: "ssh-ed25519 SHA256:synth-fp", lines: ["synth-host-key"] })),
    trust: vi.fn(async () => undefined),
    execute: vi.fn(async (_r, _s, op) => op.kind === "ssh"
      ? { kind: "ssh" as const, exitCode: 0, output: "done" }
      : { kind: "http" as const, status: 200, output: "done" }),
  };
  const mgr = new KuloConnections({ stateDir, vault, executor, ...(platform ? { platform } : {}) });
  const reopen = () => new KuloConnections({ stateDir, vault, executor, ...(platform ? { platform } : {}) });
  const vGet = (id: string) => vault.get(`connection:${id}`);
  return { stateDir, vault, executor, mgr, reopen, vGet };
}

const apiReq = (extra: Partial<ConnectionSaveRequest> = {}) => makeConnection({ name: "代码服务", ...extra });
const customReq = (extra: Partial<ConnectionSaveRequest> = {}): ConnectionSaveRequest => ({
  name: "制品凭据", kind: "custom", typeLabel: "制品平台", instructions: "用于同步制品。",
  credentialFields: [{ key: "tenant", label: "租户" }, { key: "proof", label: "证明" }],
  secrets: { tenant: "opq-tenant-val", proof: "opq-proof-1\nopq-proof-2" },
  ...extra,
});
const scanFiles = (root: string): Buffer[] => fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(root, e.name);
  return e.isDirectory() ? scanFiles(p) : e.isFile() ? [fs.readFileSync(p)] : [];
});

function isolateEnv() {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  registerCleanup(() => vi.restoreAllMocks());
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
}

describe("local connection vault", () => {
  const vaultFx = () => {
    const stateDir = useTempDir("kulo-vault-");
    const ks = mkKeyStore();
    return { stateDir, ks, vault: new LocalConnectionVault({ stateDir, keyStore: ks }) };
  };

  it("encrypts at rest, rotates nonces, isolates copies, handles empty/CRUD & concurrency", async () => {
    const { stateDir, ks, vault } = vaultFx();
    expect([await vault.get("x"), await vault.entries(), await vault.refs(), await vault.ready()])
      .toEqual([undefined, [], [], { available: true }]);
    expect([ks.calls, fs.existsSync(vault.filePath)]).toEqual([[], false]);
    const fields = {
      username: "acct-p", password: "pw-S38@!", apiKey: "api-1283982",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbody\n-----END OPENSSH PRIVATE KEY-----",
    };
    await vault.set("c1", fields);
    expect(await vault.get("c1")).toEqual(fields);
    const raw = fs.readFileSync(vault.filePath, "utf8");
    const master = ks.keys.get(vault.namespace)!;
    for (const s of [...Object.values(fields), "body", master.toString("base64"), master.toString("hex")]) {
      expect(raw).not.toContain(s);
    }
    expect(fs.readdirSync(stateDir)).toEqual(["connection-vault.json"]);
    if (process.platform !== "win32") expect(fs.statSync(vault.filePath).mode & 0o777).toBe(0o600);
    expect(await new LocalConnectionVault({ stateDir, keyStore: ks }).get("c1")).toEqual(fields);
    const before = JSON.parse(raw).entries.c1;
    await vault.set("c1", fields);
    const after = JSON.parse(fs.readFileSync(vault.filePath, "utf8")).entries.c1;
    expect([after.iv === before.iv, after.data === before.data]).toEqual([false, false]);
    const copy = (await vault.get("c1"))!;
    copy.password = "mut";
    fields.password = "mut2";
    expect((await vault.get("c1"))?.password).toBe("pw-S38@!");
    await vault.set("c2", { apiKey: "k2" });
    expect(await vault.refs()).toEqual(["c1", "c2"]);
    await vault.delete("c1");
    await vault.delete("c1");
    expect([await vault.get("c1"), await vault.get("c2")]).toEqual([undefined, { apiKey: "k2" }]);
    await vault.delete("c2");
    expect(await vault.entries()).toEqual([]);
    const other = new LocalConnectionVault({ stateDir, keyStore: ks });
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? vault : other).set(`k-${i}`, { password: `p-${i}` })),
    );
    expect(await vault.refs()).toHaveLength(40);
    expect([await other.get("k-0"), await other.get("k-39")]).toEqual([{ password: "p-0" }, { password: "p-39" }]);
    expect(fs.readdirSync(stateDir)).toEqual(["connection-vault.json"]);
  });

  it.each(["entry", "manifest", "delete-entry", "rename-entry", "invalid-json", "version"] as const)(
    "rejects %s tampering without overwriting damaged file",
    async (kind) => {
      const { vault } = vaultFx();
      await vault.set("c1", { password: "t-sec" });
      const doc = JSON.parse(fs.readFileSync(vault.filePath, "utf8"));
      if (kind === "entry") doc.entries.c1.data = Buffer.from("x").toString("base64");
      if (kind === "manifest") doc.manifest.tag = Buffer.alloc(16).toString("base64");
      if (kind === "delete-entry") delete doc.entries.c1;
      if (kind === "rename-entry") {
        doc.entries.c2 = doc.entries.c1;
        delete doc.entries.c1;
      }
      if (kind === "version") doc.version = 2;
      const bad = kind === "invalid-json" ? "{bad" : JSON.stringify(doc);
      fs.writeFileSync(vault.filePath, bad);
      for (const op of [vault.get("c1"), vault.entries(), vault.set("c2", { password: "x" }), vault.delete("c1")]) {
        await rej(op, "connection_vault_corrupt");
      }
      expect([fs.readFileSync(vault.filePath, "utf8"), (await vault.ready()).available]).toEqual([bad, false]);
    },
  );

  it("enforces missing/wrong key, namespace copy, lock, error redaction, symlinks & inputs", async () => {
    const { stateDir, ks, vault } = vaultFx();
    await vault.set("c1", { password: "m-sec" });
    const orig = fs.readFileSync(vault.filePath);
    const empty = mkKeyStore();
    const noKey = new LocalConnectionVault({ stateDir, keyStore: empty });
    await rej(noKey.get("c1"), "connection_vault_key_missing");
    await rej(noKey.set("c2", { password: "x" }), "connection_vault_key_missing");
    expect([empty.calls, fs.readFileSync(vault.filePath)]).toEqual([[false, false], orig]);
    const copied = new LocalConnectionVault({ stateDir: useTempDir("kulo-vcopy-"), keyStore: ks });
    fs.copyFileSync(vault.filePath, copied.filePath);
    const nCalls = ks.calls.length;
    await rej(copied.get("c1"), "connection_vault_corrupt");
    expect(ks.calls).toHaveLength(nCalls);
    const wrong = new LocalConnectionVault({ stateDir, keyStore: { getOrCreateKey: async () => randomBytes(32) } });
    await rej(wrong.get("c1"), "connection_vault_corrupt");
    await rej(wrong.delete("c1"), "connection_vault_corrupt");
    expect(fs.readFileSync(vault.filePath)).toEqual(orig);

    const locked = vaultFx();
    locked.ks.available = false;
    expect(await locked.vault.ready())
      .toEqual({ available: false, error: "系统密钥库已锁定或未授权，请解锁后重试。" });
    await rej(locked.vault.set("c1", { password: "x" }), "connection_vault_locked");
    expect(fs.existsSync(locked.vault.filePath)).toBe(false);
    locked.ks.available = true;
    await locked.vault.set("c1", { password: "x" });
    expect(await locked.vault.get("c1")).toEqual({ password: "x" });

    const errDir = useTempDir("kulo-verr-");
    const errV = new LocalConnectionVault({
      stateDir: errDir,
      keyStore: { getOrCreateKey: async () => { throw new Error("diag secret-no-leak"); } },
    });
    await rej(
      errV.set("c1", { password: "secret-no-leak" }),
      { code: "connection_vault_unavailable", message: "本机安全凭证存储不可用。" },
    );
    expect(fs.readdirSync(errDir)).toEqual([]);
    if (process.platform !== "win32") {
      for (const exists of [true, false]) {
        const s = vaultFx();
        const target = path.join(useTempDir("kulo-sym-"), "target");
        if (exists) fs.writeFileSync(target, "untouched");
        fs.symlinkSync(target, s.vault.filePath);
        await rej(s.vault.set("c1", { password: "x" }), "connection_vault_corrupt");
        if (exists) expect(fs.readFileSync(target, "utf8")).toBe("untouched");
        else expect([fs.lstatSync(s.vault.filePath).isSymbolicLink(), fs.existsSync(target)]).toEqual([true, false]);
      }
    }
    const inv = vaultFx();
    for (const [ref, fields] of [
      ["../../outside", { password: "s" }],
      ["c1", { password: { value: "s" } as unknown as string }],
      ["__proto__", { password: "s" }],
      ["c1", JSON.parse('{"__proto__":"s"}')],
    ] as Array<[string, Record<string, string>]>) await rej(inv.vault.set(ref, fields), "connection_vault_invalid_input");
    expect(fs.existsSync(inv.vault.filePath)).toBe(false);
  });
});

describe("connection records, redaction, scoping, fencing & SSH trust", () => {
  it("isolates secrets, validates edits/tampering, redaction scopes, rollback & symlinks", async () => {
    const f = connFx();
    const c = await f.mgr.save(apiReq());
    await f.mgr.prepare({ clientId: "w1", kind: "ssh", name: "S" });
    const snap = await f.mgr.snapshot();
    expect([snap.connections.length, snap.inputs.length, (await f.mgr.snapshot("w1")).inputs.length])
      .toEqual([1, 0, 1]);
    expect(JSON.stringify(snap)).not.toContain("synthetic-test-api-secret");
    const metaPath = path.join(f.stateDir, "connections.json");
    expect(fs.readFileSync(metaPath, "utf8")).not.toContain("synthetic-test-api-secret");
    expect((await upd(f.mgr, c, { url: "https://api.example.test/v2" })).hasCredential).toBe(true);
    const doc = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    doc.connections[c.id].url = "https://attacker.example.test";
    fs.writeFileSync(metaPath, JSON.stringify(doc));
    const re = f.reopen();
    re.grant("T1", 1, [c.id]);
    await rej(re.use("T1", 1, c.id, { kind: "http", path: "/" }), "connection_credential_mismatch");
    expect(f.executor.execute).not.toHaveBeenCalled();

    const f2 = connFx();
    const acc0 = await f2.mgr.save({ name: "账号", kind: "account", secrets: { password: "pw1" } });
    expect(acc0.status).toBe("incomplete");
    const acc1 = await upd(f2.mgr, acc0, { url: "https://acc.example.test", username: "p" });
    f2.mgr.grant("T1", 1, [acc1.id]);
    await f2.mgr.use("T1", 1, acc1.id, { kind: "http", path: "/p" });
    expect(f2.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: acc1.id }), expect.objectContaining({ password: "pw1" }),
      expect.anything(), expect.any(AbortSignal),
    );
    expect(await upd(f2.mgr, acc1, { url: "https://other.example.test" }))
      .toMatchObject({ status: "incomplete", hasCredential: false });
    await rej(upd(f2.mgr, acc1, { name: "旧" }), { code: "connection_conflict", status: 409 });

    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nc3ludGg=\n-----END OPENSSH PRIVATE KEY-----";
    const s1 = await f2.mgr.save({
      name: "S", kind: "ssh", host: "s.test", username: "k", secrets: { privateKey: key, passphrase: "old" },
    });
    const s2 = await upd(f2.mgr, s1, { secrets: { password: "pw2" } });
    expect([s2.secretFields, (await f2.vGet(s1.id))?.privateKey]).toEqual([["password"], undefined]);
    const s3 = await upd(f2.mgr, s2, { secrets: { privateKey: key } });
    expect([s3.secretFields, (await f2.vGet(s1.id))?.password]).toEqual([["privateKey"], undefined]);

    const invTok = "synthetic-quoted-device-invitation";
    const replyText = formatDeviceChatInvitation({
      hubUrl: "http://host.example.test", hubId: "test-hub", hubName: "测试主机", inviteToken: invTok,
    });
    const invRes = await f2.mgr.processText(`请帮我保存这段信息，配对号是 ${invTok}`, { replyText });
    expect([invRes.text.includes(invTok), JSON.stringify(await f2.vault.entries()).includes(invTok), f2.mgr.redact(replyText).includes(invTok)])
      .toEqual([false, false, false]);

    const pf = connFx();
    await pf.mgr.save({ name: "已存", kind: "account", username: "d", url: "https://e.test", secrets: { password: "saved-vault-pw-7788" } });
    for (const s of [
      "命令中包含配对令牌 `example_invite_token_123456`",
      "为你生成的随机密码：K9#mP2$vL8qR4wX1",
      "kulo env --token node-demo-token",
      "Here is a basic configuration for Bearer authentication",
    ]) {
      expect(pf.mgr.redact(s)).toBe(s);
      expect(await pf.mgr.processText(s)).toMatchObject({ text: s, saved: false });
    }
    expect(pf.mgr.redact("回显 saved-vault-pw-7788")).toBe("回显 [已隐藏]");

    const rbf = connFx();
    const o1 = await rbf.mgr.save(apiReq());
    const oSet = rbf.vault.set.bind(rbf.vault);
    rbf.vault.set = vi.fn(async (ref, fields) => {
      await oSet(ref, fields);
      if (fields.apiKey === "fail-rep") throw new Error("boom");
    });
    await expect(upd(rbf.mgr, o1, { secrets: { apiKey: "fail-rep" } })).rejects.toThrow("boom");
    expect((await rbf.vGet(o1.id))?.apiKey).toBe("synthetic-test-api-secret");

    const sf = connFx();
    await sf.vault.set("durable-secret:t", { value: "s-set" });
    await sf.vault.set("memory-service:t", { apiKey: "s-mem", origin: "https://mem.test" });
    await sf.vault.set("media:t", { key: "s-med", model: "m-mod" });
    await sf.vault.set("legacy-provider-backup:t", {
      format: "legacy-provider-temp-v1", name: "cred.tmp", chunks: '["c1"]', digest: "f".repeat(64),
    });
    await sf.mgr.initialize();
    for (const s of ["s-set", "s-mem", "s-med"]) expect(sf.mgr.redact(s)).not.toContain(s);
    for (const pub of ["使用 https://mem.test 和 m-mod", "保留 legacy-provider-temp-v1 和 cred.tmp", '["c1"]', "f".repeat(64)]) {
      expect(sf.mgr.redact(pub)).toBe(pub);
    }

    const pDir = useTempDir("kulo-prov-");
    const pV = localVault(pDir, 45);
    const credPath = path.join(pDir, "credentials.json");
    const pS = new SecureCredentialStore({ vault: pV, legacyPath: credPath });
    await pS.modify("openai", async () => ({
      type: "api_key", key: "owned-prov-sec", env: { KULO_API_KEY_ORIGIN: "https://api.test" },
    }));
    const pM = new KuloConnections({ stateDir: pDir, vault: pV, executor: f.executor });
    await pM.initialize();
    await new SecureCredentialStore({ vault: pV, legacyPath: credPath, onSecrets: (v) => pM.rememberSecrets(v) }).initialize();
    expect([pM.redact("用 openai"), pM.redact("https://api.test")]).toEqual(["用 openai", "https://api.test"]);
    expect(pM.redact("owned-prov-sec")).not.toContain("owned-prov-sec");

    const symDir = useTempDir("kulo-msym-");
    const out = path.join(symDir, "outside.json");
    fs.writeFileSync(out, "untouched");
    fs.symlinkSync(out, path.join(symDir, "connections.json"));
    expect(() => new KuloConnections({ stateDir: symDir, vault: mkMemVault(), executor: f.executor })).toThrow("连接记录路径无效");
    expect(fs.readFileSync(out, "utf8")).toBe("untouched");
  });

  it("enforces task grants, parked requests, deletion aborts, async fencing & shutdown", async () => {
    const f = connFx();
    const card = await f.mgr.save(apiReq());
    const useH = (m: KuloConnections, t: string, ep: number, id = card.id, method?: "GET" | "POST", ro?: boolean) =>
      m.use(t, ep, id, { kind: "http", path: "/", ...(method ? { method } : {}) }, ro ? { readOnly: true } : undefined);
    await rej(useH(f.mgr, "T1", 1), { status: 403 });
    f.mgr.grant("T1", 1, [card.id]);
    await rej(useH(f.mgr, "T1", 2), { status: 403 });
    await rej(useH(f.mgr, "T1", 1, card.id, "POST", true), "connection_read_only");
    f.executor.execute = vi.fn(async () => ({ kind: "http" as const, status: 200, output: "echo synthetic-test-api-secret" }));
    expect((await useH(f.mgr, "T1", 1, card.id, "GET", true)).output).not.toContain("synthetic-test-api-secret");

    const req = f.mgr.requestAccess({
      ticketId: "Tp", conversationId: 5, runEpoch: 1, connectionId: card.id, reason: "查", requestId: "c1",
    });
    f.mgr.revoke("Tp");
    expect(f.mgr.getRequest(req.id)?.status).toBe("pending");
    const re = f.reopen();
    expect(re.getRequest(req.id)?.status).toBe("pending");
    expect([re.decide(req.id, true).status, re.hasGrant("Tp", 1, card.id)]).toEqual(["approved", true]);

    let aborted = false;
    const armAbort = (g: ReturnType<typeof mkGate>) => {
      aborted = false;
      f.executor.execute = vi.fn(async (_r, _s, _o, sig) => new Promise<ConnectionUseResult>((_res, reject) => {
        sig!.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
        g.entered();
      }));
    };
    const g1 = mkGate();
    re.grant("T2", 1, [card.id]);
    const req2 = re.requestAccess({
      ticketId: "T3", conversationId: 6, runEpoch: 1, connectionId: card.id, reason: "查", requestId: "c2",
    });
    armAbort(g1);
    const inUse = useH(re, "T2", 1);
    await g1.started;
    re.revoke("T2");
    await expect(inUse).rejects.toThrow();

    const g2 = mkGate();
    armAbort(g2);
    const inTest = re.test(card.id);
    await g2.started;
    await re.remove(card.id);
    await expect(inTest).rejects.toThrow();
    expect([aborted, re.getRequest(req2.id)?.status]).toEqual([true, "revoked"]);
    await rej(useH(re, "Tp", 1), { status: 403 });
    expect([await f.vGet(card.id), (await f.reopen().snapshot()).connections]).toEqual([undefined, []]);

    const ff = connFx();
    const fc = await ff.mgr.save(apiReq());
    const snapRev = { [fc.id]: fc.revision };
    const v2 = await upd(ff.mgr, fc, { name: "改" });
    expect(() => ff.mgr.grant("T1", 1, [fc.id], snapRev)).toThrow("连接已被修改");

    const fenceUse = async (
      stage: "vault" | "assert",
      onEnter: (fx: ReturnType<typeof connFx>, c: ConnectionRecordView) => Promise<void> | void,
      code: string,
    ) => {
      const fx = connFx();
      const c = await fx.mgr.save(apiReq());
      fx.mgr.grant("T1", 1, [c.id], { [c.id]: c.revision });
      const g = mkGate();
      const oGet = fx.vault.get.bind(fx.vault);
      if (stage === "vault") {
        fx.vault.get = vi.fn(async (ref) => {
          const hit = await oGet(ref);
          g.entered();
          await g.wait;
          return hit;
        });
      }
      const p = fx.mgr.use("T1", 1, c.id, { kind: "http", path: "/" }, {
        assertActive: async () => {
          if (stage !== "assert") return;
          g.entered();
          await g.wait;
        },
      });
      await g.started;
      fx.vault.get = oGet;
      await onEnter(fx, c);
      g.unblock();
      await rej(p, code);
      expect(fx.executor.execute).not.toHaveBeenCalled();
    };
    await fenceUse("vault", (fx, c) => upd(fx.mgr, c, { name: "改" }).then(() => undefined), "connection_access_revoked");
    await fenceUse("vault", (fx, c) => {
      fx.mgr.cancelRequests("T1");
      fx.mgr.grant("T1", 1, [c.id]);
    }, "connection_access_revoked");
    await fenceUse("assert", (fx, c) => {
      fx.mgr.cancelRequests("T1");
      fx.mgr.grant("T1", 1, [c.id], { [c.id]: c.revision });
    }, "connection_access_revoked");
    await fenceUse("assert", (fx, c) => {
      fx.mgr.close();
      expect(() => fx.mgr.grant("T1", 1, [c.id])).toThrow("连接服务已关闭");
    }, "connection_manager_closed");
    ff.mgr.close();
    await rej(ff.mgr.test(v2.id), "connection_manager_closed");
    await rej(useH(ff.mgr, "Tc", 1, v2.id), "connection_manager_closed");
  });

  it("enforces SSH trust, CRLF key normalization, failover/MITM mismatch & device resolution", async () => {
    const f = connFx("darwin");
    let hasKnown = true;
    const clearTrusted = vi.fn();
    const khPath = path.join(f.stateDir, "connection-runtime", "trusted.known-hosts");
    f.executor.hasTrustedHost = vi.fn(() => hasKnown);
    f.executor.trustedHostPath = vi.fn(() => (hasKnown ? khPath : undefined));
    f.executor.clearTrustedHost = clearTrusted;
    const events: Array<{ type: string; connectionId: string }> = [];
    f.mgr.setOnSshChangedHook((e) => events.push(e));
    const card = await f.mgr.save({
      name: "LocalStation", kind: "ssh", host: "10.0.0.10", port: 22, username: "demo",
      secrets: { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\r\nZmFrZQ==\r\n-----END OPENSSH PRIVATE KEY-----\r\n" },
    });
    expect((await f.vGet(card.id))?.privateKey)
      .toBe("-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n");

    f.mgr.grant("Tssh", 1, [card.id]);
    const runSsh = () => f.mgr.use("Tssh", 1, card.id, { kind: "ssh", command: "id" });
    await expect(runSsh()).rejects.toThrow("「授权凭据」");
    await rej(runSsh(), "connection_host_untrusted");
    await rej(f.mgr.resolveSshForDevice(card.id), { code: "connection_ssh_unverified", status: 409 });

    const errObj = (code: string, status?: number) => Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
    vi.mocked(f.executor.scan).mockRejectedValueOnce(errObj("connection_local_network_blocked"));
    expect(await f.mgr.test(card.id)).toMatchObject({ connection: { status: "error" }, errorCode: "connection_local_network_blocked" });
    const s1 = await f.mgr.test(card.id);
    await rej(f.mgr.trust(card.id, "wrong-fp"), "connection_host_scan_expired");
    expect((await f.mgr.trust(card.id, s1.fingerprint!)).revision).toBe(card.revision);
    f.executor.probeSsh = vi.fn(async () => ({ exitCode: 0, stderr: "", output: "" }));
    const ver = await f.mgr.test(card.id);
    expect([ver.connection.status, events.at(-1)]).toEqual(["verified", { type: "verified", connectionId: card.id }]);
    const ren = await upd(f.mgr, ver.connection, { name: "LocalStation 主机" });
    expect(ren.status).toBe("verified");
    expect(await f.mgr.resolveSshForDevice(card.id)).toMatchObject({ knownHostsPath: khPath });

    hasKnown = false;
    await rej(f.mgr.resolveSshForDevice(card.id), { code: "connection_host_untrusted", status: 409 });
    f.mgr.grant("Tssh", 1, [card.id]);
    const rec = await f.mgr.test(card.id);
    expect([rec.hostMismatch, (await f.mgr.trust(card.id, rec.fingerprint!)).revision, f.mgr.hasGrant("Tssh", 1, card.id)])
      .toEqual([undefined, ren.revision, true]);
    vi.mocked(f.executor.scan).mockResolvedValueOnce({ fingerprint: "ssh-ed25519 SHA256:mitm", lines: ["k ssh-ed25519 AA"] });
    expect(await f.mgr.test(card.id))
      .toMatchObject({ hostMismatch: true, previousFingerprint: s1.fingerprint, errorCode: "connection_host_mismatch" });
    expect(f.mgr.hasGrant("Tssh", 1, card.id)).toBe(false);

    hasKnown = true;
    f.mgr.grant("Tssh2", 1, [card.id]);
    f.executor.probeSsh = vi.fn(async () => ({ exitCode: 255, stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!", output: "" }));
    expect(await f.mgr.test(card.id)).toMatchObject({ hostMismatch: true, errorCode: "connection_host_mismatch" });
    expect(f.mgr.hasGrant("Tssh2", 1, card.id)).toBe(false);
    vi.mocked(f.executor.scan).mockResolvedValueOnce({ fingerprint: "ssh-ed25519 SHA256:new", lines: ["k ssh-ed25519 BB"] });
    const rs = await f.mgr.test(card.id, { rescan: true });
    f.mgr.grant("Tssh3", 1, [card.id]);
    const reT = await f.mgr.trust(card.id, rs.fingerprint!);
    expect([reT.revision, f.mgr.hasGrant("Tssh3", 1, card.id)]).toEqual([ren.revision + 1, false]);

    f.mgr.setSshInUseGuard((id) => {
      if (id === card.id) throw errObj("connection_in_use_by_device", 409);
    });
    await rej(f.mgr.remove(card.id), { code: "connection_in_use_by_device", status: 409 });
    await rej(
      upd(f.mgr, reT, { kind: "account", url: "https://e.test", secrets: { password: "p" } }),
      { code: "connection_in_use_by_device", status: 409 },
    );
    f.mgr.setSshInUseGuard(undefined);
    const rot = await upd(f.mgr, reT, { secrets: { password: "pw-2" } });
    expect([rot.status, events.at(-1)]).toEqual(["saved", { type: "credentials-rotated", connectionId: card.id }]);
    expect((await f.mgr.resolveSshForDevice(card.id, { requireVerified: false })).secrets.password).toBe("pw-2");
    await rej(upd(f.mgr, rot, { host: "10.0.0.11" }), { code: "connection_ssh_secret_required_on_target_change", status: 400 });
    await upd(f.mgr, rot, { host: "10.0.0.11", secrets: { password: "pw-3" } });
    expect(clearTrusted).toHaveBeenCalledTimes(1);
    await f.mgr.remove(card.id);
    expect(clearTrusted).toHaveBeenCalledTimes(2);
  });
});

describe("custom & ordinary information cards", () => {
  it("encrypts multiline custom cards, validates schema/describe & rejects unsafe fields", async () => {
    const dir = useTempDir("kulo-cust-");
    const lv = localVault(dir, 27);
    const m = new KuloConnections({ stateDir: dir, vault: lv, executor: connFx().executor });
    const saved = await m.save(customReq());
    expect(saved).toMatchObject({ kind: "custom", status: "saved", hasCredential: true, secretFields: ["tenant", "proof"] });
    for (const fn of ["connections.json", "connection-vault.json"]) {
      expect(fs.readFileSync(path.join(dir, fn), "utf8")).not.toMatch(/opq-tenant-val|opq-proof-1/);
    }
    const rv = localVault(dir, 27);
    const rm = new KuloConnections({ stateDir: dir, vault: rv, executor: connFx().executor });
    await rm.initialize();
    const proof = customReq().secrets!.proof!;
    expect((await rv.get(`connection:${saved.id}`))?.proof).toBe(proof);
    for (const val of ["opq-tenant-val", proof, Buffer.from(proof).toString("base64")]) {
      expect(rm.redact(val)).not.toContain(val.slice(0, 14));
    }

    const f = connFx();
    const c1 = await f.mgr.save(customReq({ url: "https://one.test/v1" }));
    const c2 = await f.mgr.save({
      name: c1.name, kind: "custom", id: c1.id, expectedRevision: c1.revision,
      url: "https://one.test/v2", secrets: { tenant: "rep-ten" },
    });
    expect((await f.vGet(c1.id))?.proof).toBe(proof);
    f.mgr.grant("Tc", 1, [c1.id]);
    const desc = await f.mgr.describe({
      id: c1.id, expectedRevision: c2.revision, name: "工作", typeLabel: "签名", instructions: "发",
      credentialFields: [{ key: "proof", label: "证明" }, { key: "tenant", label: "组织" }],
    });
    expect(f.mgr.hasGrant("Tc", 1, c1.id)).toBe(false);
    await rej(f.mgr.describe({ id: c1.id, expectedRevision: c2.revision, name: "旧" }), "connection_conflict");
    f.mgr.grant("Tc", 2, [c1.id]);
    for (const op of [
      f.mgr.test(c1.id),
      f.mgr.use("Tc", 2, c1.id, { kind: "http", path: "/" }),
      f.mgr.use("Tc", 2, c1.id, { kind: "ssh", command: "exit 0" }),
    ]) await rej(op, { code: "connection_adapter_unavailable", status: 409 });

    const re = f.reopen();
    const dRe = (x: Record<string, unknown>) => re.describe({ id: c1.id, expectedRevision: desc.revision, ...x } as never);
    for (const ch of [
      { name: "rep-ten" }, { typeLabel: "rep-ten" }, { instructions: "用 rep-ten" },
      { name: JSON.stringify(proof).slice(1, -1) }, { name: encodeURIComponent(proof) },
      { name: Buffer.from(proof).toString("base64") },
      { credentialFields: [{ key: "tenant", label: "rep-ten" }, { key: "proof", label: "证明" }] },
    ]) await expect(dRe(ch)).rejects.toThrow();
    for (const sch of [
      [{ key: "tenant", label: "a" }],
      [{ key: "tenant", label: "a" }, { key: "x", label: "b" }],
      [{ key: "tenant", label: "a" }, { key: "proof", label: "b" }, { key: "e", label: "c" }],
    ]) await expect(dRe({ credentialFields: sch })).rejects.toThrow("不能增加、删除或更换");
    await expect(dRe({ secrets: { tenant: "x" } })).rejects.toThrow("只能修改");
    await expect(dRe({ credentialRef: "x" })).rejects.toThrow("只能修改");
    await expect(dRe({ credentialFields: [{ key: "tenant", label: "a", value: "x" }, { key: "proof", label: "b" }] }))
      .rejects.toThrow("字段定义无效");

    const pruned = await upd(f.mgr, desc, { credentialFields: [{ key: "tenant", label: "组织" }] });
    expect((await f.vGet(c1.id))?.proof).toBeUndefined();
    await expect(upd(f.mgr, pruned, { secrets: { proof: "no" } })).rejects.toThrow("定义不匹配");
    expect(await upd(f.mgr, pruned, { url: "https://two.test/v2" })).toMatchObject({ hasCredential: false, status: "incomplete" });
    const opq = await f.mgr.save({ name: "不预设", kind: "custom", secrets: { privateKey: "a\nb", password: "c\nd" } });
    expect(await upd(f.mgr, opq, { credentialFields: [] })).toMatchObject({ hasCredential: false, status: "incomplete" });

    const pf = connFx();
    const rawJ = '请保存这个自定义凭据：{"tenantCode":"t1","deviceProof":"p2","backupPhrase":"b3"}';
    const jr = await pf.mgr.processText(rawJ, { requestId: "cj1" });
    expect((await pf.mgr.processText(rawJ, { requestId: "cj1" })).connectionIds).toEqual(jr.connectionIds);
    expect(Object.values((await pf.vGet(jr.connectionIds[0]!))!)).toEqual(expect.arrayContaining(["t1", "p2", "b3"]));
    const brk = '请保存这段凭据：{"tenant":"opq-fb", "broken":';
    const fb = await pf.mgr.processText(brk, { requestId: "fb1" });
    expect(Object.values((await pf.vGet(fb.connectionIds[0]!))!)).toContain(brk);

    const uf = connFx();
    const saveC = (x: Partial<ConnectionSaveRequest>) => uf.mgr.save({ name: "自定义", kind: "custom", ...x });
    for (const k of ["__binding", "__proto__", "constructor", "prototype", "toString"]) {
      await expect(saveC({ secrets: Object.fromEntries([[k, "s"]]) })).rejects.toThrow("凭据字段无效");
    }
    for (const r of [
      { credentialFields: [{ key: "v", label: "a" }, { key: "v", label: "b" }], secrets: { v: "s" } },
      { secrets: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f_${i}`, `s-${i}`])) },
      { secrets: { v: "x".repeat(256 * 1024 + 1) } },
      { secrets: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f_${i}`, "x".repeat(200 * 1024)])) },
      { credentialFields: [{ key: "v", label: "opq-sec" }], secrets: { v: "opq-sec" } },
      { credentialFields: [{ key: "opqKey", label: "证明" }], secrets: { opqKey: "opqKey" } },
    ] as Array<Partial<ConnectionSaveRequest>>) await expect(saveC(r)).rejects.toThrow();
    expect(fs.existsSync(path.join(uf.stateDir, "connections.json"))).toBe(false);
  });

  it("enforces ordinary information provenance, reclassification guards & secret filtering", async () => {
    const f = connFx();
    const read = (m: KuloConnections, t: string, ep: number, id: string, readOnly?: boolean) =>
      m.use(t, ep, id, { kind: "information", action: "read" }, readOnly ? { readOnly } : undefined);
    const submit = async (prep: Parameters<KuloConnections["prepare"]>[0], body: ConnectionSaveRequest) => {
      const inp = await f.mgr.prepare(prep);
      return f.mgr.submitInput(inp.id, prep.clientId, body);
    };
    const i1 = await submit({ clientId: "hw", kind: "custom", category: "information", name: "资料" }, {
      name: "资料", kind: "custom",
      credentialFields: [{ key: "addr", label: "地址" }, { key: "pref", label: "偏好" }],
      secrets: { addr: "合成路 123 号", pref: "不放辣椒" },
    });
    const i2 = await submit(
      { clientId: "hw", connectionId: i1.id },
      { ...i1, expectedRevision: i1.revision, secrets: { pref: "少放盐" } },
    );
    expect(i2.canReadInformation).toBe(true);
    f.mgr.grant("Ti", 1, [i1.id]);
    expect((await read(f.mgr, "Ti", 1, i1.id)).output).toMatch(/合成路 123 号.*少放盐/s);
    expect(f.mgr.redact("少放盐")).toBe("少放盐");

    const prot = await f.mgr.save({ name: "受保护", kind: "custom", secrets: { proof: "opq-prot-sec" } });
    const mv = await submit(
      { clientId: "hw", connectionId: prot.id },
      { ...prot, category: "information", credentialFields: [{ key: "proof", label: "内容" }], secrets: {} },
    );
    const b64 = await submit(
      { clientId: "hw", connectionId: prot.id },
      { ...mv, secrets: { proof: Buffer.from("opq-prot-sec").toString("base64") } },
    );
    expect([mv.canReadInformation, b64.canReadInformation]).toEqual([false, false]);

    const meta = path.join(f.stateDir, "connections.json");
    const doc = JSON.parse(fs.readFileSync(meta, "utf8"));
    doc.connections[prot.id].canReadInformation = true;
    delete doc.connections[i1.id].category;
    fs.writeFileSync(meta, JSON.stringify(doc));
    const re = f.reopen();
    await re.initialize();
    const rs = (await re.snapshot()).connections;
    expect([rs.find((c) => c.id === prot.id)?.canReadInformation, rs.find((c) => c.id === i1.id)?.category])
      .toEqual([false, "credential"]);
    re.grant("Ti", 2, [prot.id]);
    await rej(read(re, "Ti", 2, prot.id), "connection_information_protected");
    await expect(re.save({
      name: "伪造", kind: "custom", category: "information", secrets: { __informationReadable: "1", content: "x" },
    })).rejects.toThrow("凭据字段无效");

    const f2 = connFx();
    const fact = "上海市合成路 123 号 8 楼";
    await f2.mgr.processText(`请记住我的办公室地址是${fact}`, { requestId: "rem1" });
    const fc = (await f2.mgr.snapshot()).connections[0]!;
    expect(fc).toMatchObject({ category: "information", name: "办公室地址", canReadInformation: true });
    expect((await f2.vGet(fc.id))?.__informationReadable).toBe("1");
    await rej(read(f2.mgr, "Tf", 1, fc.id), "connection_access_denied");
    f2.mgr.grant("Tf", 1, [fc.id]);
    expect((await read(f2.mgr, "Tf", 1, fc.id, true)).output).toContain(fact);

    const d2 = await f2.mgr.describe({
      id: fc.id, expectedRevision: fc.revision, name: "地址2", credentialFields: [{ key: "content", label: "内容" }],
    });
    const unch = await upd(f2.mgr, d2, { secrets: {} });
    const man = await upd(f2.mgr, unch, { secrets: { content: "manual-val" } });
    expect([unch.canReadInformation, man.canReadInformation]).toEqual([true, false]);
    for (const msg of [
      "请记住我的要求：把代码保存到 app.ts",
      "请记住我的设置是修改项目配置文件",
      "请把这段代码保存到 app.ts",
    ]) expect((await f2.mgr.processText(msg)).saved).toBe(false);
    f2.mgr.rememberSecrets(["opq-known-cred"]);
    const kn = await f2.mgr.processText("请记住我的备注是opq-known-cred", { requestId: "u1" });
    expect(kn.text).not.toContain("opq-known-cred");
    const lat = await f2.mgr.processText("请记住我的备注是opq-later-val", { requestId: "l1" });
    f2.mgr.grant("Tf", 2, [lat.connectionIds[0]!]);
    f2.mgr.rememberSecrets(["opq-later-val"]);
    expect((await read(f2.mgr, "Tf", 2, lat.connectionIds[0]!)).output).not.toContain("opq-later-val");
  });
});

describe("connection credential ingress & HTTP boundary", () => {
  async function ingressFx(failSaving = false, enableLocalEnv = false) {
    isolateEnv();
    const stateDir = useTempDir("kulo-ing-");
    const requests: string[] = [];
    let titles = 0;
    const provider = fauxProvider({ provider: "conn-ing", models: [{ id: "test" }] });
    provider.setResponses(Array.from({ length: 30 }, () => (t: TranscriptContext) => {
      const s = JSON.stringify(t.messages);
      requests.push(s);
      if (s.includes("Generate a concise noun-phrase title for this Kulo conversation")) {
        titles += 1;
        return fauxAssistantMessage('{"title":"连接授权设置"}');
      }
      return fauxAssistantMessage("已处理。");
    }));
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(provider));
    const keyStore = {
      getOrCreateKey: async () => {
        if (failSaving) throw new ConnectionVaultError("connection_vault_locked");
        return Buffer.alloc(32, 7);
      },
    };
    const vault = new LocalConnectionVault({ stateDir, keyStore });
    const mgr = new KuloConnections({ stateDir, vault });
    const f = await createHubFixture({
      prefix: "kulo-ing-", provider: "conn-ing", modelId: "test", models, enableLocalEnv,
      config: { stateDir, workerEnvIds: ["offline-node"], envTokens: { "offline-node": "node-tok" } },
      hubInit: { connectionManager: mgr },
    });
    return { ...f, stateDir, mgr, vault, keyStore, provider, models, requests, titles: () => titles };
  }

  it.skipIf(process.platform !== "darwin")("blocks generic read on app-private store in sandboxed mode and allows in trusted mode", async () => {
    const f = await ingressFx(false, true);
    const setMode = async (executionTrustMode: "sandboxed" | "trusted") => {
      const sv = f.hub.getSettingsView();
      await f.hub.updateSettingsBlock("executor", sv.blocks.executor.revision, { ...sv.blocks.executor.value, executionTrustMode }, BG);
    };
    await setMode("sandboxed");
    const home = path.join(f.stateDir, "home");
    const file = path.join(home, "Library/Mail/private.emlx");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic-mail-broker-only");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const seen: string[] = [];
    const readTurn = (reply: string) => [
      () => fauxAssistantMessage([fauxToolCall("read", { path: file })], { stopReason: "toolUse" }),
      (t: TranscriptContext) => {
        seen.push(JSON.stringify(t.messages.filter((m) => m.role === "toolResult")));
        return fauxAssistantMessage(reply);
      },
    ];
    f.provider.setResponses([...readTurn("需连接"), ...readTurn("已读")]);
    await (await f.hub.sendUserMessage("读取文件", { requestId: "p1" })).wait(BG);
    expect([seen[0]?.includes("通过已授权"), seen[0]?.includes("synthetic-mail-broker-only")]).toEqual([true, false]);
    await setMode("trusted");
    await (await f.hub.sendUserMessage("再读", { requestId: "p2" })).wait(BG);
    expect(seen[1]).toContain("synthetic-mail-broker-only");
  });

  it("admits chat/settings/worker credentials without leakage and fails closed when locked", async () => {
    const pw = "ing-pw-57218";
    const f = await ingressFx();
    const sendWait = async (text: string, opts: { topicId?: string; requestId: string }) => {
      await (await f.hub.sendUserMessage(text, opts)).wait(BG);
    };
    const vals = ["ing-t1", "ing-s2", "ing-k3"];
    const cMsg = `请保存这组「星云网关」凭据：\n凭据类型：自定义签名\n租户代号=${vals[0]}\n签名种子=${vals[1]}\n交换票据=${vals[2]}`;
    await sendWait(cMsg, { requestId: "sc1" });
    await f.hub.sendUserMessage(cMsg, { requestId: "sc1" });
    const c1 = (await f.mgr.snapshot()).connections[0]!;
    expect(c1).toMatchObject({ kind: "custom", source: "chat", status: "saved" });
    expect(await f.hub.connections.describe(
      { kind: "orchestrator", conversationId: Number(f.hub.rootConversation.id) },
      { id: c1.id, expectedRevision: c1.revision, name: "生产星云", typeLabel: "自定义签名", instructions: "签", credentialFields: c1.credentialFields },
      BG,
    )).toMatchObject({ name: "生产星云" });

    const events: string[] = [];
    f.hub.subscribe({ onTopicView: (_id, messages, live) => { events.push(JSON.stringify({ messages, live })); } });
    const topic = await f.hub.createTopic();
    const sshMsg = `保存服务器连接，名称：验收机，ssh deploy@s.example.test -p 2222，密码：${pw}`;
    await sendWait(sshMsg, { topicId: topic.id, requestId: "ss1" });
    await f.hub.sendUserMessage(sshMsg, { topicId: topic.id, requestId: "ss1" });
    await vi.waitFor(() => expect(f.titles()).toBe(1), { timeout: 8_000 });
    expect((await f.mgr.snapshot()).connections.find((c) => c.kind === "ssh")).toMatchObject({ host: "s.example.test", port: 2222 });
    expect(JSON.stringify(await f.hub.getTopicView(topic.id))).toMatch(/已隐藏/);
    const ak = "sk-proj-ingress-dummy-key-abcdefghijklmnopqrstuvwxyz";
    await sendWait(`不要保存：API_KEY=${ak}`, { requestId: "ns1" });
    expect((await f.mgr.snapshot()).connections).toHaveLength(2);

    const ctx: SettingsAssistantContext = { module: "connections", hasUnsavedChanges: false, appearance: "dark", clientId: "sa1" };
    const sendSA = async (text: string, id: string) => {
      await f.hub.settingsAssistant.send(text, ctx, id);
      await vi.waitFor(async () => expect((await f.hub.settingsAssistant.getSnapshot()).live.busy).toBe(false), { timeout: 8_000 });
    };
    const saVals = ["sa-s1", "sa-p2"];
    await sendSA(`请保存星云会话凭据：\n会话票据=${saVals[0]}\n校验材料=${saVals[1]}`, "sac");
    const saC = (await f.mgr.snapshot()).connections.find((c) => c.id !== c1.id && c.kind === "custom")!;
    const saD = await f.hub.settingsAssistant.describeConnection({
      id: saC.id, expectedRevision: saC.revision, name: "星云会话", typeLabel: "会话", credentialFields: saC.credentialFields,
    });
    await sendSA(`请记住账号：demo@example.test，密码：${pw}，网站 https://example.test/login`, "saa");
    expect((await f.mgr.snapshot()).connections.some((c) => c.kind === "account")).toBe(true);
    f.hub.settingsAssistant.updateContext({ ...ctx, hasUnsavedChanges: true });
    await expect(f.hub.settingsAssistant.describeConnection({ id: saC.id, expectedRevision: saD.revision, name: "x" })).rejects.toThrow("未保存");
    f.hub.settingsAssistant.forgetContext(ctx.clientId);
    await expect(f.hub.settingsAssistant.describeConnection({ id: saC.id, expectedRevision: saD.revision, name: "x" })).rejects.toThrow("断开");

    const worker = await f.hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const tkt: TicketRecord = {
      id: "T-99", commandId: "s", title: "部", goal: "部", scope: "目", role: "coder", status: "blocked",
      envId: "offline-node", workspaceDir: "/app", workerConversationId: Number(worker.id),
      runEpoch: 1, createdAt: 1, updatedAt: 1,
    };
    await f.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets[tkt.id] = tkt;
      s.conversationToTicket[String(worker.id)] = tkt.id;
    }, BG);
    await f.hub.steerTicket({ ticketId: tkt.id, commandId: "st1", text: `保存服务器连接，ssh deploy@s2.test，密码：${pw}` });
    expect((await f.hub.harness.snapshot(KuloStateDoc, BG))!.tickets[tkt.id]?.resumePrompt).toMatch(/已隐藏/);

    const secrets = [...vals, ...saVals, pw, ak];
    const blobs = [
      ...f.requests, ...events, JSON.stringify(await f.hub.getTopicView("root")),
      JSON.stringify(await f.hub.getTopicView(topic.id)),
      JSON.stringify(await f.hub.settingsAssistant.getSnapshot()),
      JSON.stringify(await f.hub.harness.snapshot(KuloStateDoc, BG)),
    ];
    for (const s of secrets) for (const b of blobs) expect(b).not.toContain(s);
    await f.close();
    for (const buf of scanFiles(f.stateDir)) for (const s of secrets) expect(buf.includes(Buffer.from(s))).toBe(false);

    const rM = new KuloConnections({ stateDir: f.stateDir, vault: localVault(f.stateDir) });
    await rM.initialize();
    for (const s of vals) expect(rM.redact(`x ${s}`)).not.toContain(s);
    const reHub = await createHubFixture({
      prefix: "kulo-ing-re-", models: f.models, provider: "conn-ing", modelId: "test",
      config: { stateDir: f.stateDir }, hubInit: { connectionManager: rM },
    });
    expect(JSON.stringify(await reHub.hub.getTopicView(topic.id))).not.toContain(pw);

    const lf = await ingressFx(true);
    await expect(lf.hub.sendUserMessage(`保存账号：demo，密码：${pw}`, { requestId: "fs1" })).rejects.toThrow("系统密钥库");
    expect([(await lf.hub.getTopicView("root")).messages, await lf.hub.hasSubmittedRequest("root", "fs1"), lf.requests])
      .toEqual([[], false, []]);
    await lf.close();
    for (const buf of scanFiles(lf.stateDir)) expect(buf.includes(Buffer.from(pw))).toBe(false);
  });

  it("enforces HTTP auth, window forms, 2x140KB bundle, origin edit, SSH trust & permission settings", async () => {
    isolateEnv();
    const stateDir = useTempDir("kulo-chttp-");
    const nodeTok = "http-node-tok";
    const key = "http-conn-sec-18274";
    const executor: ConnectionExecutionBackend = {
      scan: vi.fn(async () => ({ fingerprint: "SHA256:fp", lines: ["h.test ssh-ed25519 AA"] })),
      trust: vi.fn(async () => {}),
      execute: vi.fn(async (_c, _s, op) =>
        op.kind === "ssh" ? { kind: "ssh" as const, output: "ok", exitCode: 0 } : { kind: "http" as const, output: "ok", status: 200 },
      ),
    };
    const apps: ConnectionApplicationBackend = {
      probe: vi.fn(async () => ({ username: "u" })),
      execute: vi.fn(async () => ({ kind: "app" as const, output: "ok" })),
    };
    const mgr = new KuloConnections({ stateDir, vault: localVault(stateDir), executor, applications: apps, platform: "darwin" });
    const openPerm = vi.fn(async () => {});
    const f = await createHubFixture({
      prefix: "kulo-chttp-", provider: "chttp", modelId: "test",
      config: { stateDir, envTokens: { n: nodeTok }, workerEnvIds: ["n"] },
      hubInit: { connectionManager: mgr }, http: { openNativePermissionSettings: openPerm },
    });
    const api = f.api!;
    const cp = "/api/connections";
    const cPost = <T = Record<string, unknown>>(sub: string, b?: unknown, h?: Record<string, string>) =>
      api.post<T>(`${cp}${sub}`, b, h ? { headers: h } : undefined);
    const prep = (b: unknown) => cPost<ConnectionSetupInput>("/prepare", b);
    const sub = (id: string, b: unknown) => cPost<{ connection: ConnectionRecordView }>(`/inputs/${id}/submit`, b);

    for (const tok of [null, nodeTok]) {
      for (const [m, p] of [["GET", ""], ["POST", ""], ["POST", "/prepare"], ["POST", "/c/test"], ["POST", "/c/trust"], ["DELETE", "/c"]]) {
        const r = await api.request(m!, `${cp}${p!}`, { token: tok, body: m === "POST" ? {} : undefined });
        expect(r).toMatchObject({ status: 401, data: { error: "Unauthorized" } });
      }
    }
    const base = await api.get<ConnectionWorkspaceSnapshot>(cp);
    expect([base.status, base.headers.get("cache-control"), base.data.localHost]).toEqual([200, "no-store", true]);
    const xff = { "x-forwarded-for": "198.51.100.10" };
    expect((await api.get<ConnectionWorkspaceSnapshot>(cp, { headers: xff })).data.localHost).toBe(false);

    const pApp = (await prep({ clientId: "a", category: "app", appId: "messages" })).data;
    const appB = { name: "消息", kind: "app", category: "app", appId: "messages" };
    expect((await sub(pApp.id, { ...appB, clientId: "b" })).status).toBe(403);
    vi.mocked(apps.probe).mockRejectedValueOnce(Object.assign(new Error("无法读取"), { code: "connection_messages_full_disk_access_required", status: 409 }));
    expect(await sub(pApp.id, { ...appB, clientId: "a" }))
      .toMatchObject({ status: 409, data: { code: "connection_messages_full_disk_access_required" } });
    const aOk = await sub(pApp.id, { ...appB, clientId: "a" });
    expect(aOk).toMatchObject({ status: 200, data: { connection: { appId: "messages", status: "verified" } } });
    expect((await api.del(`${cp}/${aOk.data.connection.id}`)).status).toBe(200);

    const pKey = (await prep({ clientId: "t1", name: "API", kind: "api-key", url: "https://api.test/v1" })).data;
    const kB = { name: "API", kind: "api-key", url: "https://api.test/v1", secrets: { apiKey: key } };
    expect((await sub(pKey.id, { ...kB, clientId: "t2" })).status).toBe(403);
    const k1 = await sub(pKey.id, { ...kB, clientId: "t1" });
    const k2 = await sub(pKey.id, { ...kB, clientId: "t1" });
    expect([k1.status, k2.data.connection.id, JSON.stringify(k1.data).includes(key)]).toEqual([200, k1.data.connection.id, false]);
    expect(await cPost("", {
      id: k1.data.connection.id, expectedRevision: k1.data.connection.revision,
      name: "API", kind: "api-key", url: "https://other.test/v1",
    })).toMatchObject({ status: 201, data: { connection: { status: "incomplete", hasCredential: false } } });
    expect((await api.del(`${cp}/${k1.data.connection.id}`)).status).toBe(200);

    const pend = (await prep({ clientId: "t1", kind: "account", name: "x" })).data;
    expect((await cPost(`/inputs/${pend.id}/cancel`, { clientId: "t2" })).status).toBe(403);
    expect((await cPost(`/inputs/${pend.id}/cancel`, { clientId: "t1" })).status).toBe(200);
    expect((await sub(pend.id, { clientId: "t1", ...kB })).status).toBe(409);

    const big = await cPost<{ connection: ConnectionRecordView }>("", {
      name: "证书", kind: "custom", typeLabel: "证书",
      credentialFields: [{ key: "a", label: "a" }, { key: "b", label: "b" }],
      secrets: { a: `c-${"a".repeat(140_000)}`, b: `b-${"b".repeat(140_000)}` },
    });
    expect([big.status, JSON.stringify(big.data).length < 2_000, (await cPost(`/${big.data.connection.id}/test`)).status])
      .toEqual([201, true, 409]);

    const ssh = (await cPost<{ connection: ConnectionRecordView }>("", {
      name: "SSH", kind: "ssh", host: "h.test", username: "d", secrets: { password: key },
    })).data.connection;
    const sc = await cPost<{ fingerprint: string; requiresTrust: boolean }>(`/${ssh.id}/test`);
    expect(sc.data.requiresTrust).toBe(true);
    expect((await cPost(`/${ssh.id}/trust`, { fingerprint: "SHA256:bad" })).status).toBe(409);
    expect((await cPost(`/${ssh.id}/trust`, { fingerprint: sc.data.fingerprint })).status).toBe(200);
    expect((await cPost<{ connection: ConnectionRecordView }>(`/${ssh.id}/test`)).data.connection.status).toBe("verified");
    expect((await cPost(`/${ssh.id}/test`, { rescan: "yes" })).status).toBe(400);
    expect((await cPost(`/${ssh.id}/test`, { extra: true })).status).toBe(400);
    expect((await cPost<{ requiresTrust: boolean }>(`/${ssh.id}/test`, { rescan: true })).data.requiresTrust).toBe(true);

    const permChecks: Array<[string, unknown, { token?: string | null; headers?: Record<string, string> }, number]> = [
      ["POST", { kind: "full-disk-access" }, { token: null }, 401],
      ["GET", undefined, {}, 405],
      ["POST", { kind: "full-disk-access" }, { headers: { Origin: "https://evil.example" } }, 403],
      ["POST", { kind: "full-disk-access" }, { headers: xff }, 403],
      ["POST", { kind: "microphone" }, {}, 400],
      ["POST", { kind: "automation", extra: true }, {}, 400],
    ];
    for (const [m, b, o, st] of permChecks) {
      expect((await api.request(m, `${cp}/permission-settings`, { ...o, body: b })).status).toBe(st);
    }
    expect(openPerm).not.toHaveBeenCalled();
    for (const kind of ["full-disk-access", "automation", "local-network"]) {
      expect((await cPost("/permission-settings", { kind }, { Origin: f.server!.url })).status).toBe(200);
    }
    expect(openPerm.mock.calls).toEqual([["full-disk-access"], ["automation"], ["local-network"]]);
  });
});
