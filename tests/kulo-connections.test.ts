import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonRpcMessage, Tool } from "@earendil-works/pi-mcp";
import { formatDeviceChatInvitation, inspectSensitiveText, redactSensitiveText,
  type ConnectionRecordView as CView, type ConnectionSaveRequest as CSave,
  type ConnectionSetupInput, type ConnectionUseResult,
  type ConnectionWorkspaceSnapshot as CSnap, type SettingsAssistantContext, } from "@kulo/protocol";
import { KuloConnections, type ConnectionVault } from "../packages/hub/src/connections.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import type { ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import type { ConnectionApplicationBackend } from "../packages/hub/src/connection-applications.js";
import { COMPOSIO_PRESET_ID, createComposioConnectLink, createComposioSession,
  disconnectComposioAccount, generateComposioUserId, listComposioAccounts, } from "../packages/hub/src/composio-bridge.js";
import { handleComposioRoutes, handleVoiceAssistantConnectionsRoutes } from "../packages/hub/src/http/voice-assistant-connections-routes.js";
import { sendHubHttpError } from "../packages/hub/src/http/context.js";
import { readJsonBody, readJsonObject } from "../packages/hub/src/core/http-router.js";
import { Readable } from "node:stream";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { configureFauxBackground, createHubFixture, seedKuloTicket, sendAndWait, setExecutionTrustMode, textTurn, toolResults, toolTurn,
} from "./helpers/hub-harness.js";
import { createTestVault, makeApiKeyCred, makeConnection, MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { createDeferred, createGate, readJson, registerCleanup, stubEnv, useTempDir, writeFile, writeJson,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;
const H0 = { kind: "http" as const, path: "/" };
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
const cCode = (c: string) => (c.startsWith("connection_") ? c : `connection_${c}`);
const rej = (p: Promise<unknown>, m: string | Rec) =>
  expect(p).rejects.toMatchObject(typeof m === "string" ? { code: cCode(m) } : m);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const errObj = (c: string, status?: number) => {
  const code = cCode(c);
  return Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
};
const upd = (m: KuloConnections, c: CView, x: Partial<CSave>) => m.save({ ...c, expectedRevision: c.revision, ...x });
const desc = (m: KuloConnections, c: CView, x: Rec) => m.describe({ id: c.id, expectedRevision: c.revision, ...x } as never);
const seedV = (stateDir: string, seed = "7") => createTestVault({ stateDir, seed }).vault;
const jRes = (body: unknown, status = 200) => new Response(js(body), { status, headers: { "content-type": "application/json" } });
const reqUrl = (i: RequestInfo | URL) => (typeof i === "string" ? i : i instanceof URL ? i.href : i.url);
const cf = (...xs: Array<[string, string]>) => xs.map(([key, label]) => ({ key, label }));
const pem = (b: string, eol = "\n") => ["-----BEGIN OPENSSH PRIVATE KEY-----", b, "-----END OPENSSH PRIVATE KEY-----"].join(eol);

function mkMemVault() {
  const values = new Map<string, StrMap>();
  const v: ConnectionVault & { values: typeof values; available: boolean } = { values, available: true,
    get: async (r) => (values.has(r) ? structuredClone(values.get(r)!) : undefined), set: async (r, f) => {
      if (!v.available) throw new Error("vault unavailable");
      values.set(r, structuredClone(f));
    },
    delete: async (r) => { values.delete(r); },
    entries: async () => [...values].map(([ref, fields]) => ({ ref, fields: structuredClone(fields) })),
    refs: async () => [...values.keys()],
    ready: async () => ({ available: v.available, ...(!v.available ? { error: "系统密钥库已锁定。" } : {}) }), };
  return v;
}

const mkExec = (): ConnectionExecutionBackend => ({
  scan: vi.fn(async () => ({ fingerprint: "ssh-ed25519 SHA256:fp", lines: ["host-k"] })),
  trust: vi.fn(async () => undefined), execute: vi.fn(async (_r, _s, op) => (op.kind === "ssh"
    ? { kind: "ssh" as const, exitCode: 0, output: "done" } : { kind: "http" as const, status: 200, output: "done" })), });

function connFx(platform?: NodeJS.Platform) {
  const stateDir = useTempDir("kc-");
  const vault = mkMemVault();
  const executor = mkExec();
  const reopen = () => new KuloConnections({ stateDir, vault, executor, ...(platform ? { platform } : {}) });
  const mgr = reopen();
  return { stateDir, vault, executor, mgr, reopen, vGet: (id: string) => vault.get(`connection:${id}`) };
}

const apiReq = (x: Partial<CSave> = {}) => makeConnection({ name: "代码服务", ...x });
const customReq = (x: Partial<CSave> = {}): CSave => ({
  name: "制品凭据", kind: "custom", typeLabel: "制品平台", instructions: "用于同步制品。",
  credentialFields: cf(["tenant", "租户"], ["proof", "证明"]),
  secrets: { tenant: "opq-tenant", proof: "opq-proof-1\nopq-proof-2" }, ...x, });
const scanFiles = (root: string): Buffer[] => fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(root, e.name);
  return e.isDirectory() ? scanFiles(p) : e.isFile() ? [fs.readFileSync(p)] : [];
});
const noDiskLeak = (dir: string, secs: string[]) => {
  for (const buf of scanFiles(dir)) for (const s of secs) eq(buf.includes(Buffer.from(s)), false);
};

const REAL_EXISTS_SYNC = fs.existsSync;
function isolateEnv() {
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : REAL_EXISTS_SYNC(f)));
  registerCleanup(() => vi.restoreAllMocks());
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
}

describe("local connection vault", () => {
  it("CRUD, nonces, copies, concurrency, tamper, keys, lock & symlinks", async () => {
    const { stateDir, keyStore: ks, vault: v, reopen } = createTestVault();
    eq([await v.get("x"), await v.entries(), await v.refs(), await v.ready(), ks.calls, fs.existsSync(v.filePath)],
      [undefined, [], [], { available: true }, 0, false],);
    const fields = { username: "acct-p", password: "pw-S38@!", apiKey: "api-1283982", privateKey: pem("body") };
    await v.set("c1", fields);
    eq([await v.get("c1"), await reopen().get("c1"), fs.readdirSync(stateDir)], [fields, fields, ["connection-vault.json"]]);
    const raw = fs.readFileSync(v.filePath, "utf8");
    const master = ks.keys.get(v.namespace)!;
    for (const s of [...Object.values(fields), "body", master.toString("base64"), master.toString("hex")]) expect(raw).not.toContain(s);
    if (process.platform !== "win32") eq(fs.statSync(v.filePath).mode & 0o777, 0o600);
    const before = JSON.parse(raw).entries.c1;
    await v.set("c1", fields);
    const after = readJson<{ entries: { c1: { iv: string; data: string } } }>(v.filePath).entries.c1;
    eq([after.iv === before.iv, after.data === before.data], [false, false]);
    const copy = (await v.get("c1"))!;
    copy.password = "mut";
    fields.password = "mut2";
    await v.set("c2", { apiKey: "k2" });
    eq([(await v.get("c1"))?.password, await v.refs()], ["pw-S38@!", ["c1", "c2"]]);
    await v.delete("c1");
    await v.delete("c1");
    eq([await v.get("c1"), await v.get("c2")], [undefined, { apiKey: "k2" }]);
    await v.delete("c2");
    eq(await v.entries(), []);
    const other = reopen();
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? v : other).set(`k-${i}`, { password: `p-${i}` })));
    eq([(await v.refs()).length, await other.get("k-0"), await other.get("k-39"), fs.readdirSync(stateDir)],
      [40, { password: "p-0" }, { password: "p-39" }, ["connection-vault.json"]],);
    type VDoc = { version: number; manifest: { tag: string }; entries: Record<string, { data: string }> };
    const muts: Array<(d: VDoc) => string | void> = [
      (d) => { d.entries.c1!.data = Buffer.from("x").toString("base64"); },
      (d) => { d.manifest.tag = Buffer.alloc(16).toString("base64"); },
      (d) => { delete d.entries.c1; }, (d) => {
        d.entries.c2 = d.entries.c1!;
        delete d.entries.c1;
      },
      (d) => { d.version = 2; }, () => "{bad",];
    for (const mut of muts) {
      const tv = createTestVault().vault;
      await tv.set("c1", { password: "t-sec" });
      const doc = readJson<VDoc>(tv.filePath);
      const bad = mut(doc) ?? js(doc);
      fs.writeFileSync(tv.filePath, bad);
      for (const op of [tv.get("c1"), tv.entries(), tv.set("c2", { password: "x" }), tv.delete("c1")]) await rej(op, "vault_corrupt");
      eq([fs.readFileSync(tv.filePath, "utf8"), (await tv.ready()).available], [bad, false]);
    }
    const mk = createTestVault();
    await mk.vault.set("c1", { password: "m-sec" });
    const orig = fs.readFileSync(mk.vault.filePath);
    const empty = new MemoryKeyStore();
    const noKey = new LocalConnectionVault({ stateDir: mk.stateDir, keyStore: empty });
    for (const op of [noKey.get("c1"), noKey.set("c2", { password: "x" })]) await rej(op, "vault_key_missing");
    eq([empty.calls, empty.keys.size, fs.readFileSync(mk.vault.filePath)], [2, 0, orig]);
    const copied = new LocalConnectionVault({ stateDir: useTempDir("kvc-"), keyStore: mk.keyStore });
    fs.copyFileSync(mk.vault.filePath, copied.filePath);
    const nCalls = mk.keyStore.calls;
    await rej(copied.get("c1"), "vault_corrupt");
    eq(mk.keyStore.calls, nCalls);
    const wrong = new LocalConnectionVault({ stateDir: mk.stateDir, keyStore: { getOrCreateKey: async () => randomBytes(32) } });
    for (const op of [wrong.get("c1"), wrong.delete("c1")]) await rej(op, "vault_corrupt");
    eq(fs.readFileSync(mk.vault.filePath), orig);
    const locked = createTestVault({ locked: true });
    eq(await locked.vault.ready(), { available: false, error: "系统密钥库已锁定或未授权，请解锁后重试。" });
    await rej(locked.vault.set("c1", { password: "x" }), "vault_locked");
    eq(fs.existsSync(locked.vault.filePath), false);
    locked.unlock();
    await locked.vault.set("c1", { password: "x" });
    eq(await locked.vault.get("c1"), { password: "x" });
    const errDir = useTempDir("kve-");
    const errV = new LocalConnectionVault({ stateDir: errDir,
      keyStore: { getOrCreateKey: async () => { throw new Error("diag no-leak"); } }, });
    await rej(errV.set("c1", { password: "no-leak" }), { code: "connection_vault_unavailable", message: "本机安全凭证存储不可用。" });
    eq(fs.readdirSync(errDir), []);
    if (process.platform !== "win32") {
      for (const exists of [true, false]) {
        const s = createTestVault();
        const target = path.join(useTempDir("kvs-"), "target");
        if (exists) fs.writeFileSync(target, "untouched");
        fs.symlinkSync(target, s.vault.filePath);
        await rej(s.vault.set("c1", { password: "x" }), "vault_corrupt");
        if (exists) eq(fs.readFileSync(target, "utf8"), "untouched");
        else eq([fs.lstatSync(s.vault.filePath).isSymbolicLink(), fs.existsSync(target)], [true, false]);
      }
    }
    const inv = createTestVault();
    for (const [ref, flds] of [
      ["../../outside", { password: "s" }], ["c1", { password: { value: "s" } as unknown as string }],
      ["__proto__", { password: "s" }], ["c1", JSON.parse('{"__proto__":"s"}')],
    ] as Array<[string, StrMap]>) await rej(inv.vault.set(ref, flds), "vault_invalid_input");
    eq(fs.existsSync(inv.vault.filePath), false);
  });
});

describe("connection records, redaction, scoping, fencing & SSH trust", () => {
  it("isolates secrets, edits/tampering, redaction, rollback & symlinks", async () => {
    const f = connFx();
    const c = await f.mgr.save(apiReq());
    await f.mgr.prepare({ clientId: "w1", kind: "ssh", name: "S" });
    const snap = await f.mgr.snapshot();
    const metaPath = path.join(f.stateDir, "connections.json");
    eq([snap.connections.length, snap.inputs.length, (await f.mgr.snapshot("w1")).inputs.length], [1, 0, 1]);
    for (const raw of [js(snap), fs.readFileSync(metaPath, "utf8")]) expect(raw).not.toContain("synthetic-test-api-secret");
    eq((await upd(f.mgr, c, { url: "https://api.example.test/v2" })).hasCredential, true);
    const doc = readJson<{ connections: Record<string, { url: string }> }>(metaPath);
    doc.connections[c.id]!.url = "https://attacker.test";
    writeJson(metaPath, doc);
    const re = f.reopen();
    re.grant("T1", 1, [c.id]);
    await rej(re.use("T1", 1, c.id, H0), "credential_mismatch");
    expect(f.executor.execute).not.toHaveBeenCalled();
    const f2 = connFx();
    const m2 = f2.mgr;
    const acc0 = await m2.save({ name: "账号", kind: "account", secrets: { password: "pw1" } });
    eq(acc0.status, "incomplete");
    const acc1 = await upd(m2, acc0, { url: "https://acc.test", username: "p" });
    m2.grant("T1", 1, [acc1.id]);
    await m2.use("T1", 1, acc1.id, { kind: "http", path: "/p" });
    expect(f2.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: acc1.id }), expect.objectContaining({ password: "pw1" }),
      expect.anything(), expect.any(AbortSignal),);
    mo(await upd(m2, acc1, { url: "https://other.test" }), { status: "incomplete", hasCredential: false });
    await rej(upd(m2, acc1, { name: "旧" }), { code: "connection_conflict", status: 409 });
    const key = pem("c3ludGg=");
    const s1 = await m2.save({ name: "S", kind: "ssh", host: "s.test", username: "k", secrets: { privateKey: key, passphrase: "old" } });
    const s2 = await upd(m2, s1, { secrets: { password: "pw2" } });
    const s3 = await upd(m2, s2, { secrets: { privateKey: key } });
    eq([s2.secretFields, s3.secretFields, (await f2.vGet(s1.id))?.password], [["password"], ["privateKey"], undefined]);
    const invTok = "synthetic-quoted-device-invitation";
    const replyText = formatDeviceChatInvitation({ hubUrl: "http://h.test", hubId: "test-hub", hubName: "主机", inviteToken: invTok });
    const invRes = await m2.processText(`请帮我保存这段信息，配对号是 ${invTok}`, { replyText });
    eq([invRes.text.includes(invTok), js(await f2.vault.entries()).includes(invTok), m2.redact(replyText).includes(invTok)],
      [false, false, false],);
    const pm = connFx().mgr;
    await pm.save({ name: "已存", kind: "account", username: "d", url: "https://e.test", secrets: { password: "saved-pw-7788" } });
    for (const s of ["命令中包含配对令牌 `example_invite_token_123456`", "为你生成的随机密码：K9#mP2$vL8qR4wX1",
      "kulo env --token node-demo-token", "Here is a basic configuration for Bearer authentication",]) {
      eq(pm.redact(s), s);
      mo(await pm.processText(s), { text: s, saved: false });
    }
    eq(pm.redact("回显 saved-pw-7788"), "回显 [已隐藏]");
    const rbf = connFx();
    const o1 = await rbf.mgr.save(apiReq());
    const oSet = rbf.vault.set.bind(rbf.vault);
    rbf.vault.set = vi.fn(async (ref, flds) => {
      await oSet(ref, flds);
      if (flds.apiKey === "fail-rep") throw new Error("boom");
    });
    await rThr(upd(rbf.mgr, o1, { secrets: { apiKey: "fail-rep" } }), "boom");
    eq((await rbf.vGet(o1.id))?.apiKey, "synthetic-test-api-secret");
    const sf = connFx();
    for (const [k, v] of [
      ["durable-secret:t", { value: "s-set" }], ["service:t", { apiKey: "s-mem", origin: "https://mem.test" }],
      ["media:t", { key: "s-med", model: "m-mod" }],
      ["legacy-provider-backup:t", { format: "legacy-provider-temp-v1", name: "cred.tmp", chunks: '["c1"]', digest: "f".repeat(64) }],
    ] as Array<[string, StrMap]>) await sf.vault.set(k, v);
    await sf.mgr.initialize();
    for (const s of ["s-set", "s-mem", "s-med"]) expect(sf.mgr.redact(s)).not.toContain(s);
    for (const pub of [
      "使用 https://mem.test 和 m-mod",
      "保留 legacy-provider-temp-v1 和 cred.tmp", '["c1"]', "f".repeat(64),]) {
      eq(sf.mgr.redact(pub), pub);
    }
    const pDir = useTempDir("kcp-");
    const pV = seedV(pDir, "45");
    const credPath = path.join(pDir, "credentials.json");
    await new SecureCredentialStore({ vault: pV, legacyPath: credPath })
      .modify("openai", async () => makeApiKeyCred("owned-prov-sec", { KULO_API_KEY_ORIGIN: "https://api.test" }));
    const pM = new KuloConnections({ stateDir: pDir, vault: pV, executor: f.executor });
    await pM.initialize();
    await new SecureCredentialStore({ vault: pV, legacyPath: credPath, onSecrets: (v) => pM.rememberSecrets(v) }).initialize();
    eq(
      [pM.redact("用 openai"), pM.redact("https://api.test"), pM.redact("owned-prov-sec").includes("owned-prov-sec")],
      ["用 openai", "https://api.test", false],
    );
    const symDir = useTempDir("kcs-");
    const out = path.join(symDir, "outside.json");
    fs.writeFileSync(out, "untouched");
    fs.symlinkSync(out, path.join(symDir, "connections.json"));
    expect(() => new KuloConnections({ stateDir: symDir, vault: mkMemVault(), executor: f.executor })).toThrow("连接记录路径无效");
    eq(fs.readFileSync(out, "utf8"), "untouched");
  });

  it("task grants, parked requests, deletion aborts, async fencing & shutdown", async () => {
    const f = connFx();
    const card = await f.mgr.save(apiReq());
    const useH = (m: KuloConnections, t: string, ep: number, id = card.id, method?: "GET" | "POST", ro?: boolean) =>
      m.use(t, ep, id, { ...H0, ...(method ? { method } : {}) }, ro ? { readOnly: true } : undefined);
    await rej(useH(f.mgr, "T1", 1), { status: 403 });
    f.mgr.grant("T1", 1, [card.id]);
    await rej(useH(f.mgr, "T1", 2), { status: 403 });
    await rej(useH(f.mgr, "T1", 1, card.id, "POST", true), "read_only");
    f.executor.execute = vi.fn(async () => ({ kind: "http" as const, status: 200, output: "echo synthetic-test-api-secret" }));
    expect((await useH(f.mgr, "T1", 1, card.id, "GET", true)).output).not.toContain("synthetic-test-api-secret");
    const req = f.mgr.requestAccess({ ticketId: "Tp", conversationId: 5, runEpoch: 1, connectionId: card.id, reason: "查", requestId: "c1" });
    f.mgr.revoke("Tp");
    const re = f.reopen();
    eq(
      [f.mgr.getRequest(req.id)?.status, re.getRequest(req.id)?.status, re.decide(req.id, true).status, re.hasGrant("Tp", 1, card.id)],
      ["pending", "pending", "approved", true],);
    let aborted = false;
    const armAbort = () => {
      const entered = createDeferred();
      aborted = false;
      f.executor.execute = vi.fn(async (_r, _s, _o, sig) => new Promise<ConnectionUseResult>((_res, reject) => {
        sig!.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
        entered.resolve();
      }));
      return entered.promise;
    };
    re.grant("T2", 1, [card.id]);
    const req2 = re.requestAccess({ ticketId: "T3", conversationId: 6, runEpoch: 1, connectionId: card.id, reason: "查", requestId: "c2" });
    const s1 = armAbort();
    const inUse = useH(re, "T2", 1);
    await s1;
    re.revoke("T2");
    await rThr(inUse);
    const s2 = armAbort();
    const inTest = re.test(card.id);
    await s2;
    await re.remove(card.id);
    await rThr(inTest);
    await rej(useH(re, "Tp", 1), { status: 403 });
    eq([aborted, re.getRequest(req2.id)?.status, await f.vGet(card.id), (await f.reopen().snapshot()).connections],
      [true, "revoked", undefined, []],);
    const ff = connFx();
    const fc = await ff.mgr.save(apiReq());
    const v2 = await upd(ff.mgr, fc, { name: "改" });
    expect(() => ff.mgr.grant("T1", 1, [fc.id], { [fc.id]: fc.revision })).toThrow("连接已被修改");
    const fenceUse = async (stage: "vault" | "assert",
      onEnter: (fx: ReturnType<typeof connFx>, c: CView) => Promise<void> | void, code: string,) => {
      const fx = connFx();
      const c = await fx.mgr.save(apiReq());
      fx.mgr.grant("T1", 1, [c.id], { [c.id]: c.revision });
      const [entered, gate] = [createDeferred(), createGate()];
      const oGet = fx.vault.get.bind(fx.vault);
      if (stage === "vault") {
        fx.vault.get = vi.fn(async (ref) => {
          const hit = await oGet(ref);
          entered.resolve();
          await gate.promise;
          return hit;
        });
      }
      const p = fx.mgr.use("T1", 1, c.id, H0, { assertActive: async () => {
          if (stage !== "assert") return;
          entered.resolve();
          await gate.promise;
        },
      });
      await entered.promise;
      fx.vault.get = oGet;
      await onEnter(fx, c);
      gate.resolve();
      await rej(p, code);
      expect(fx.executor.execute).not.toHaveBeenCalled();
    };
    const cases: Array<["vault" | "assert", (fx: ReturnType<typeof connFx>, c: CView) => Promise<void> | void, string]> = [
      ["vault", (fx, c) => upd(fx.mgr, c, { name: "改" }).then(() => undefined), "access_revoked"], ["vault", (fx, c) => {
        fx.mgr.cancelRequests("T1");
        fx.mgr.grant("T1", 1, [c.id]);
      }, "access_revoked"], ["assert", (fx, c) => {
        fx.mgr.cancelRequests("T1");
        fx.mgr.grant("T1", 1, [c.id], { [c.id]: c.revision });
      }, "access_revoked"], ["assert", (fx, c) => {
        fx.mgr.close();
        expect(() => fx.mgr.grant("T1", 1, [c.id])).toThrow("连接服务已关闭");
      }, "manager_closed"],];
    for (const [st, fn, code] of cases) await fenceUse(st, fn, code);
    ff.mgr.close();
    for (const op of [ff.mgr.test(v2.id), useH(ff.mgr, "Tc", 1, v2.id)]) await rej(op, "manager_closed");
  });

  it("SSH trust, CRLF key normalization, MITM mismatch & device resolution", async () => {
    const f = connFx("darwin");
    const m = f.mgr;
    let hasKnown = true;
    const clearTrusted = vi.fn();
    const khPath = path.join(f.stateDir, "connection-runtime", "trusted.known-hosts");
    Object.assign(f.executor, { hasTrustedHost: vi.fn(() => hasKnown),
      trustedHostPath: vi.fn(() => (hasKnown ? khPath : undefined)), clearTrustedHost: clearTrusted,
    });
    const events: Array<{ type: string; connectionId: string }> = [];
    m.setOnSshChangedHook((e) => events.push(e));
    const card = await m.save({ name: "LS", kind: "ssh", host: "10.0.0.10", port: 22, username: "demo",
      secrets: { privateKey: `${pem("ZmFrZQ==", "\r\n")}\r\n` }, });
    eq((await f.vGet(card.id))?.privateKey, `${pem("ZmFrZQ==")}\n`);
    const t = (o?: { rescan?: boolean }) => m.test(card.id, o);
    const tr = (fp: string) => m.trust(card.id, fp);
    const gr = (id: string) => m.grant(id, 1, [card.id]);
    const has = (id: string) => m.hasGrant(id, 1, card.id);
    gr("Tssh");
    const runSsh = () => m.use("Tssh", 1, card.id, { kind: "ssh", command: "id" });
    await rThr(runSsh(), "「连接与凭据」");
    await rej(runSsh(), "host_untrusted");
    await rej(m.resolveSshForDevice(card.id), { code: "connection_ssh_unverified", status: 409 });
    vi.mocked(f.executor.scan).mockRejectedValueOnce(errObj("local_network_blocked"));
    mo(await t(), { connection: { status: "error" }, errorCode: "connection_local_network_blocked" });
    const s1 = await t();
    await rej(tr("wrong-fp"), "host_scan_expired");
    eq((await tr(s1.fingerprint!)).revision, card.revision);
    f.executor.probeSsh = vi.fn(async () => ({ exitCode: 0, stderr: "", output: "" }));
    const ver = await t();
    const ren = await upd(m, ver.connection, { name: "LS 主机" });
    eq([ver.connection.status, events.at(-1), ren.status], ["verified", { type: "verified", connectionId: card.id }, "verified"]);
    mo(await m.resolveSshForDevice(card.id), { knownHostsPath: khPath });
    hasKnown = false;
    await rej(m.resolveSshForDevice(card.id), { code: "connection_host_untrusted", status: 409 });
    gr("Tssh");
    const rec = await t();
    eq([rec.hostMismatch, (await tr(rec.fingerprint!)).revision, has("Tssh")], [undefined, ren.revision, true]);
    vi.mocked(f.executor.scan).mockResolvedValueOnce({ fingerprint: "ssh-ed25519 SHA256:mitm", lines: ["k ssh-ed25519 AA"] });
    mo(await t(), { hostMismatch: true, previousFingerprint: s1.fingerprint, errorCode: "connection_host_mismatch" });
    eq(has("Tssh"), false);
    hasKnown = true;
    gr("Tssh2");
    f.executor.probeSsh = vi.fn(async () => ({ exitCode: 255, stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!", output: "" }));
    mo(await t(), { hostMismatch: true, errorCode: "connection_host_mismatch" });
    eq(has("Tssh2"), false);
    vi.mocked(f.executor.scan).mockResolvedValueOnce({ fingerprint: "ssh-ed25519 SHA256:new", lines: ["k ssh-ed25519 BB"] });
    const rs = await t({ rescan: true });
    gr("Tssh3");
    const reT = await tr(rs.fingerprint!);
    eq([reT.revision, has("Tssh3")], [ren.revision + 1, false]);
    m.setSshInUseGuard((id) => {
      if (id === card.id) throw errObj("in_use_by_device", 409);
    });
    for (const op of [m.remove(card.id), upd(m, reT, { kind: "account", url: "https://e.test", secrets: { password: "p" } })]) {
      await rej(op, { code: "connection_in_use_by_device", status: 409 });
    }
    m.setSshInUseGuard(undefined);
    const rot = await upd(m, reT, { secrets: { password: "pw-2" } });
    eq([rot.status, events.at(-1), (await m.resolveSshForDevice(card.id, { requireVerified: false })).secrets.password],
      ["saved", { type: "credentials-rotated", connectionId: card.id }, "pw-2"],);
    await rej(upd(m, rot, { host: "10.0.0.11" }), { code: "connection_ssh_secret_required_on_target_change", status: 400 });
    await upd(m, rot, { host: "10.0.0.11", secrets: { password: "pw-3" } });
    await m.remove(card.id);
    expect(clearTrusted).toHaveBeenCalledTimes(2);
  });
});

describe("custom & ordinary information cards", () => {
  it("multiline custom cards, schema/describe & unsafe fields", async () => {
    const dir = useTempDir("kcu-");
    const ex = mkExec();
    const saved = await new KuloConnections({ stateDir: dir, vault: seedV(dir, "27"), executor: ex }).save(customReq());
    mo(saved, { kind: "custom", status: "saved", hasCredential: true, secretFields: ["tenant", "proof"] });
    for (const fn of ["connections.json", "connection-vault.json"]) {
      expect(fs.readFileSync(path.join(dir, fn), "utf8")).not.toMatch(/opq-tenant|opq-proof-1/);
    }
    const rv = seedV(dir, "27");
    const rm = new KuloConnections({ stateDir: dir, vault: rv, executor: ex });
    await rm.initialize();
    const proof = customReq().secrets!.proof!;
    eq((await rv.get(`connection:${saved.id}`))?.proof, proof);
    for (const val of ["opq-tenant", proof, Buffer.from(proof).toString("base64")]) expect(rm.redact(val)).not.toContain(val.slice(0, 10));
    const f = connFx();
    const m = f.mgr;
    const c1 = await m.save(customReq({ url: "https://one.test/v1" }));
    const c2 = await upd(m, c1, { url: "https://one.test/v2", secrets: { tenant: "rep-ten" } });
    eq((await f.vGet(c1.id))?.proof, proof);
    m.grant("Tc", 1, [c1.id]);
    const d1 = await desc(m, c2, { name: "工作",
      typeLabel: "签名",
      instructions: "发",
      credentialFields: cf(["proof", "证明"], ["tenant", "组织"]),
    });
    eq(m.hasGrant("Tc", 1, c1.id), false);
    await rej(desc(m, c2, { name: "旧" }), "conflict");
    m.grant("Tc", 2, [c1.id]);
    for (const op of [m.test(c1.id), m.use("Tc", 2, c1.id, H0), m.use("Tc", 2, c1.id, { kind: "ssh", command: "exit 0" })]) {
      await rej(op, { code: "connection_adapter_unavailable", status: 409 });
    }
    const dRe = (x: Rec) => desc(f.reopen(), d1, x);
    for (const ch of [
      { name: "rep-ten" }, { typeLabel: "rep-ten" }, { instructions: "用 rep-ten" },
      { name: js(proof).slice(1, -1) }, { name: encodeURIComponent(proof) }, { name: Buffer.from(proof).toString("base64") },
      { credentialFields: cf(["tenant", "rep-ten"], ["proof", "证明"]) },
    ]) await rThr(dRe(ch));
    for (const [x, msg] of [
      [{ credentialFields: cf(["tenant", "a"]) }, "不能增加、删除或更换"],
      [{ credentialFields: cf(["tenant", "a"], ["x", "b"]) }, "不能增加、删除或更换"],
      [{ credentialFields: cf(["tenant", "a"], ["proof", "b"], ["e", "c"]) }, "不能增加、删除或更换"],
      [{ secrets: { tenant: "x" } }, "只能修改"], [{ credentialRef: "x" }, "只能修改"],
      [{ credentialFields: [{ key: "tenant", label: "a", value: "x" }, { key: "proof", label: "b" }] }, "字段定义无效"],
    ] as Array<[Rec, string]>) await rThr(dRe(x), msg);
    const pruned = await upd(m, d1, { credentialFields: cf(["tenant", "组织"]) });
    eq((await f.vGet(c1.id))?.proof, undefined);
    await rThr(upd(m, pruned, { secrets: { proof: "no" } }), "定义不匹配");
    mo(await upd(m, pruned, { url: "https://two.test/v2" }), { hasCredential: false, status: "incomplete" });
    const opq = await m.save({ name: "不预设", kind: "custom", secrets: { privateKey: "a\nb", password: "c\nd" } });
    mo(await upd(m, opq, { credentialFields: [] }), { hasCredential: false, status: "incomplete" });
    const pf = connFx();
    const rawJ = '请保存这个自定义凭据：{"tenantCode":"t1","deviceProof":"p2","backupPhrase":"b3"}';
    const jr = await pf.mgr.processText(rawJ, { requestId: "cj1" });
    eq((await pf.mgr.processText(rawJ, { requestId: "cj1" })).connectionIds, jr.connectionIds);
    eq(Object.values((await pf.vGet(jr.connectionIds[0]!))!), expect.arrayContaining(["t1", "p2", "b3"]));
    const brk = '请保存这段凭据：{"tenant":"opq-fb", "broken":';
    const fb = await pf.mgr.processText(brk, { requestId: "fb1" });
    expect(Object.values((await pf.vGet(fb.connectionIds[0]!))!)).toContain(brk);
    const uf = connFx();
    const saveC = (x: Partial<CSave>) => uf.mgr.save({ name: "自定义", kind: "custom", ...x });
    for (const k of ["__binding", "__proto__", "constructor", "prototype", "toString"]) {
      await rThr(saveC({ secrets: Object.fromEntries([[k, "s"]]) }), "凭据字段无效");
    }
    for (const r of [
      { credentialFields: cf(["v", "a"], ["v", "b"]), secrets: { v: "s" } },
      { secrets: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f_${i}`, `s-${i}`])) },
      { secrets: { v: "x".repeat(256 * 1024 + 1) } },
      { secrets: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f_${i}`, "x".repeat(200 * 1024)])) },
      { credentialFields: cf(["v", "opq-sec"]), secrets: { v: "opq-sec" } },
      { credentialFields: cf(["opqKey", "证明"]), secrets: { opqKey: "opqKey" } },
    ] as Array<Partial<CSave>>) await rThr(saveC(r));
    eq(fs.existsSync(path.join(uf.stateDir, "connections.json")), false);
  });

  it("ordinary information provenance, reclassification & secret filtering", async () => {
    const f = connFx();
    const m = f.mgr;
    const read = (mgr: KuloConnections, t: string, ep: number, id: string, readOnly?: boolean) =>
      mgr.use(t, ep, id, { kind: "information", action: "read" }, readOnly ? { readOnly } : undefined);
    const submit = async (prep: Parameters<KuloConnections["prepare"]>[0], body: CSave) =>
      m.submitInput((await m.prepare(prep)).id, prep.clientId, body);
    const i1 = await submit({ clientId: "hw", kind: "custom", category: "information", name: "资料" }, {
      name: "资料", kind: "custom", credentialFields: cf(["addr", "地址"], ["pref", "偏好"]),
      secrets: { addr: "合成路 123 号", pref: "不放辣椒" },
    });
    const i2 = await submit({ clientId: "hw", connectionId: i1.id }, { ...i1, expectedRevision: i1.revision, secrets: { pref: "少放盐" } });
    m.grant("Ti", 1, [i1.id]);
    eq([i2.canReadInformation, m.redact("少放盐")], [true, "少放盐"]);
    expect((await read(m, "Ti", 1, i1.id)).output).toMatch(/合成路 123 号.*少放盐/s);
    const prot = await m.save({ name: "受保护", kind: "custom", secrets: { proof: "opq-prot-sec" } });
    const mv = await submit(
      { clientId: "hw", connectionId: prot.id },
      { ...prot, category: "information", credentialFields: cf(["proof", "内容"]), secrets: {} },
    );
    const b64 = await submit(
      { clientId: "hw", connectionId: prot.id },
      { ...mv, secrets: { proof: Buffer.from("opq-prot-sec").toString("base64") } },
    );
    eq([mv.canReadInformation, b64.canReadInformation], [false, false]);
    const meta = path.join(f.stateDir, "connections.json");
    const doc = readJson<{ connections: Record<string, Rec> }>(meta);
    doc.connections[prot.id]!.canReadInformation = true;
    delete doc.connections[i1.id]!.category;
    writeJson(meta, doc);
    const re = f.reopen();
    await re.initialize();
    const rs = (await re.snapshot()).connections;
    eq([rs.find((c) => c.id === prot.id)?.canReadInformation, rs.find((c) => c.id === i1.id)?.category], [false, "credential"]);
    re.grant("Ti", 2, [prot.id]);
    await rej(read(re, "Ti", 2, prot.id), "information_protected");
    await rThr(re.save({
      name: "伪造", kind: "custom", category: "information", secrets: { __informationReadable: "1", content: "x" },
    }), "凭据字段无效");
    const f2 = connFx();
    const m2 = f2.mgr;
    const fact = "上海市合成路 123 号 8 楼";
    await m2.processText(`请记住我的办公室地址是${fact}`, { requestId: "rem1" });
    const fc = (await m2.snapshot()).connections[0]!;
    mo(fc, { category: "information", name: "办公室地址", canReadInformation: true });
    eq((await f2.vGet(fc.id))?.__informationReadable, "1");
    await rej(read(m2, "Tf", 1, fc.id), "access_denied");
    m2.grant("Tf", 1, [fc.id]);
    expect((await read(m2, "Tf", 1, fc.id, true)).output).toContain(fact);
    const d2 = await desc(m2, fc, { name: "地址2", credentialFields: cf(["content", "内容"]) });
    const unch = await upd(m2, d2, { secrets: {} });
    const man = await upd(m2, unch, { secrets: { content: "manual-val" } });
    eq([unch.canReadInformation, man.canReadInformation], [true, false]);
    for (const msg of [
      "请记住我的要求：把代码保存到 app.ts", "请记住我的设置是修改项目配置文件", "请把这段代码保存到 app.ts",
    ]) eq((await m2.processText(msg)).saved, false);
    m2.rememberSecrets(["opq-known-cred"]);
    expect((await m2.processText("请记住我的备注是opq-known-cred", { requestId: "u1" })).text).not.toContain("opq-known-cred");
    const lat = await m2.processText("请记住我的备注是opq-later-val", { requestId: "l1" });
    m2.grant("Tf", 2, [lat.connectionIds[0]!]);
    m2.rememberSecrets(["opq-later-val"]);
    expect((await read(m2, "Tf", 2, lat.connectionIds[0]!)).output).not.toContain("opq-later-val");
  });
});

describe("connection credential ingress & HTTP boundary", () => {
  async function ingressFx(locked = false, enableLocalEnv = false) {
    isolateEnv();
    const { stateDir, vault } = createTestVault({ prefix: "ki-", seed: "7", locked });
    const requests: string[] = [];
    let titles = 0;
    const mgr = new KuloConnections({ stateDir, vault });
    const f = await createHubFixture({
      prefix: "ki-", provider: "conn-ing", modelId: "test", withTitleRouter: true, enableLocalEnv,
      respond: (t) => {
        const s = js({ systemPrompt: t.systemPrompt, messages: t.messages });
        requests.push(s);
        if (s.includes("Generate a concise noun-phrase title for this Kulo conversation")) {
          titles += 1;
          return textTurn('{"title":"连接授权设置"}');
        }
        return textTurn("已处理。");
      },
      config: { stateDir, workerEnvIds: ["off"], envTokens: { off: "node-tok" } },
      hubInit: { connectionManager: mgr },
    });
    return { ...f, stateDir, mgr, requests, titles: () => titles };
  }

  it.skipIf(process.platform !== "darwin")("app-private read blocked sandboxed, allowed trusted", async () => {
    const f = await ingressFx(false, true);
    await setExecutionTrustMode(f.hub, "sandboxed");
    const home = path.join(f.stateDir, "home");
    const file = path.join(home, "Library/Mail/private.emlx");
    writeFile(file, "mail-broker-only");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const seen: string[] = [];
    const readTurn = (reply: string) => [
      () => toolTurn("read", { path: file }),
      (t: Parameters<typeof toolResults>[0]) => {
        seen.push(js(toolResults(t)));
        return textTurn(reply);
      },
    ];
    f.scripted!.setHandlers({ orchestrator: [...readTurn("需连接"), ...readTurn("已读")] });
    await sendAndWait(f.hub, "读取文件", { requestId: "p1" });
    eq([seen[0]?.includes("通过已授权"), seen[0]?.includes("mail-broker-only")], [true, false]);
    await setExecutionTrustMode(f.hub, "trusted");
    await sendAndWait(f.hub, "再读", { requestId: "p2" });
    expect(seen[1]).toContain("mail-broker-only");
  });

  it("chat/settings/worker ingress without leakage & fail-closed when locked", async () => {
    const pw = "ing-pw-57218";
    const f = await ingressFx();
    const { hub: h, mgr: m } = f;
    await configureFauxBackground(h, "conn-ing", "test");
    const sa = h.settingsAssistant;
    const vals = ["ing-t1", "ing-s2", "ing-k3"];
    const cMsg = `请保存这组「星云网关」凭据：\n凭据类型：自定义签名\n租户代号=${vals[0]}\n签名种子=${vals[1]}\n交换票据=${vals[2]}`;
    await sendAndWait(h, cMsg, { requestId: "sc1" });
    await h.sendUserMessage(cMsg, { requestId: "sc1" });
    const c1 = (await m.snapshot()).connections[0]!;
    mo(c1, { kind: "custom", source: "chat", status: "saved" });
    mo(await h.connections.describe(
      { kind: "orchestrator", conversationId: Number(h.rootConversation.id) },
      {
        id: c1.id,
        expectedRevision: c1.revision,
        name: "生产星云",
        typeLabel: "自定义签名",
        instructions: "签",
        credentialFields: c1.credentialFields,
      },
      BG,
    ), { name: "生产星云" });
    const events: string[] = [];
    h.subscribe({
      onTopicView: (_id, messages, live) => {
        events.push(js({ messages, live }));
      },
    });
    const topic = await h.createTopic();
    const sshMsg = `保存服务器连接，名称：验收机，ssh deploy@s.test -p 2222，密码：${pw}`;
    await sendAndWait(h, sshMsg, { topicId: topic.id, requestId: "ss1" });
    await h.sendUserMessage(sshMsg, { topicId: topic.id, requestId: "ss1" });
    await vi.waitFor(() => eq(f.titles(), 1), { timeout: 8_000 });
    mo((await m.snapshot()).connections.find((c) => c.kind === "ssh"), { host: "s.test", port: 2222 });
    expect(js(await h.getTopicView(topic.id))).toMatch(/已隐藏/);
    const ak = "sk-proj-ingress-dummy-key-abcdefghijklmnopqrstuvwxyz";
    await sendAndWait(h, `不要保存：API_KEY=${ak}`, { requestId: "ns1" });
    expect((await m.snapshot()).connections).toHaveLength(2);
    const ctx: SettingsAssistantContext = { module: "connections", hasUnsavedChanges: false, appearance: "dark", clientId: "sa1" };
    const sendSA = async (text: string, id: string) => {
      await sa.send(text, ctx, id);
      await vi.waitFor(async () => eq((await sa.getSnapshot()).live.busy, false), { timeout: 8_000 });
    };
    const saVals = ["sa-s1", "sa-p2"];
    await sendSA(`请保存星云会话凭据：\n会话票据=${saVals[0]}\n校验材料=${saVals[1]}`, "sac");
    const saC = (await m.snapshot()).connections.find((c) => c.id !== c1.id && c.kind === "custom")!;
    await rThr(sa.describeConnection({
      id: saC.id, expectedRevision: saC.revision, name: "星云会话", typeLabel: "会话", credentialFields: saC.credentialFields,
    }), "连接设置");
    await rThr(sa.prepareConnection({ connectionId: saC.id }, "edit-private"), "连接设置");
    const listing = js(await sa.read("connections"));
    expect(listing).not.toContain(saC.id);
    expect(listing).not.toContain(c1.id);
    await sendSA(`请记住账号：demo@e.test，密码：${pw}，网站 https://e.test/login`, "saa");
    eq((await m.snapshot()).connections.some((c) => c.kind === "account"), true);
    sa.updateContext({ ...ctx, hasUnsavedChanges: true });
    await rThr(sa.describeConnection({ id: saC.id, expectedRevision: saC.revision, name: "x" }), "未保存");
    sa.forgetContext(ctx.clientId);
    await rThr(sa.describeConnection({ id: saC.id, expectedRevision: saC.revision, name: "x" }), "断开");
    const worker = await h.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    await seedKuloTicket(h, "off", "T-99", { workerConversationId: Number(worker.id) });
    await h.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).conversationToTicket[String(worker.id)] = "T-99";
    }, BG);
    await h.steerTicket({ ticketId: "T-99", commandId: "st1", text: `保存服务器连接，ssh deploy@s2.test，密码：${pw}` });
    expect((await h.harness.snapshot(KuloStateDoc, BG))!.tickets["T-99"]?.resumePrompt).toMatch(/已隐藏/);
    const secrets = [...vals, ...saVals, pw, ak];
    const blobs = [
      ...f.requests, ...events, js(await h.getTopicView("root")), js(await h.getTopicView(topic.id)),
      js(await sa.getSnapshot()), js(await h.harness.snapshot(KuloStateDoc, BG)),
    ];
    for (const s of secrets) for (const b of blobs) expect(b).not.toContain(s);
    await f.close();
    noDiskLeak(f.stateDir, secrets);
    const rM = new KuloConnections({ stateDir: f.stateDir, vault: seedV(f.stateDir) });
    await rM.initialize();
    for (const s of vals) expect(rM.redact(`x ${s}`)).not.toContain(s);
    const reHub = await createHubFixture({
      prefix: "kir-", models: f.models, provider: "conn-ing", modelId: "test",
      config: { stateDir: f.stateDir }, hubInit: { connectionManager: rM },
    });
    expect(js(await reHub.hub.getTopicView(topic.id))).not.toContain(pw);
    const lf = await ingressFx(true);
    await rThr(lf.hub.sendUserMessage(`保存账号：demo，密码：${pw}`, { requestId: "fs1" }), "系统密钥库");
    eq([(await lf.hub.getTopicView("root")).messages, await lf.hub.hasSubmittedRequest("root", "fs1"), lf.requests], [[], false, []]);
    await lf.close();
    noDiskLeak(lf.stateDir, [pw]);
  });

  it("HTTP auth, window forms, 2x140KB bundle, SSH trust & permissions", async () => {
    isolateEnv();
    const stateDir = useTempDir("kh-");
    const key = "http-sec-18274";
    const apps: ConnectionApplicationBackend = {
      probe: vi.fn(async () => ({ username: "u" })),
      execute: vi.fn(async () => ({ kind: "app" as const, output: "ok" })),
    };
    const mgr = new KuloConnections({ stateDir, vault: seedV(stateDir), executor: mkExec(), applications: apps, platform: "darwin" });
    const openPerm = vi.fn(async () => {});
    const f = await createHubFixture({
      prefix: "kh-", provider: "chttp", modelId: "test",
      config: { stateDir, envTokens: { n: "n-tok" }, workerEnvIds: ["n"] },
      hubInit: { connectionManager: mgr }, http: { openNativePermissionSettings: openPerm },
    });
    const api = f.api!;
    const cp = "/api/connections";
    const cPost = <T = Rec>(s: string, b?: unknown, h?: StrMap) => api.post<T>(`${cp}${s}`, b, h ? { headers: h } : undefined);
    const prep = (b: unknown) => cPost<ConnectionSetupInput>("/prepare", b);
    const sub = (id: string, b: unknown) => cPost<{ connection: CView }>(`/inputs/${id}/submit`, b);
    const st = async (p: Promise<{ status: number }>, code: number) => eq((await p).status, code);
    for (const tok of [null, "n-tok"]) {
      for (const [m, p] of [["GET", ""], ["POST", ""], ["POST", "/prepare"], ["POST", "/c/test"], ["POST", "/c/trust"], ["DELETE", "/c"]]) {
        mo(await api.request(m!, `${cp}${p!}`, { token: tok, body: m === "POST" ? {} : undefined }), {
          status: 401, data: { error: "Unauthorized" },
        });
      }
    }
    const base = await api.get<CSnap>(cp);
    const xff = { "x-forwarded-for": "198.51.100.10" };
    eq([base.status, base.headers.get("cache-control"), base.data.localHost], [200, "no-store", true]);
    eq((await api.get<CSnap>(cp, { headers: xff })).data.localHost, false);
    const pApp = (await prep({ clientId: "a", category: "app", appId: "messages" })).data;
    const appB = { name: "消息", kind: "app", category: "app", appId: "messages" };
    await st(sub(pApp.id, { ...appB, clientId: "b" }), 403);
    vi.mocked(apps.probe).mockRejectedValueOnce(errObj("messages_full_disk_access_required", 409));
    mo(await sub(pApp.id, { ...appB, clientId: "a" }), {
      status: 409,
      data: { code: "connection_messages_full_disk_access_required" },
    });
    const aOk = await sub(pApp.id, { ...appB, clientId: "a" });
    mo(aOk, { status: 200, data: { connection: { appId: "messages", status: "verified" } } });
    await st(api.del(`${cp}/${aOk.data.connection.id}`), 200);
    const pKey = (await prep({ clientId: "t1", name: "API", kind: "api-key", url: "https://a.test/v1" })).data;
    const kB = { name: "API", kind: "api-key", url: "https://a.test/v1", secrets: { apiKey: key } };
    await st(sub(pKey.id, { ...kB, clientId: "t2" }), 403);
    const k1 = await sub(pKey.id, { ...kB, clientId: "t1" });
    const k2 = await sub(pKey.id, { ...kB, clientId: "t1" });
    const kId = k1.data.connection.id;
    eq([k1.status, k2.data.connection.id, js(k1.data).includes(key)], [200, kId, false]);
    mo(await cPost("", { id: kId, expectedRevision: k1.data.connection.revision, name: "API", kind: "api-key", url: "https://o.test/v1" }), {
      status: 201, data: { connection: { status: "incomplete", hasCredential: false } },
    });
    await st(api.del(`${cp}/${kId}`), 200);
    const pend = (await prep({ clientId: "t1", kind: "account", name: "x" })).data;
    for (const [p, b, code] of [
      [`/inputs/${pend.id}/cancel`, { clientId: "t2" }, 403],
      [`/inputs/${pend.id}/cancel`, { clientId: "t1" }, 200],
      [`/inputs/${pend.id}/submit`, { clientId: "t1", ...kB }, 409],
    ] as const) await st(cPost(p, b), code);
    const big = await cPost<{ connection: CView }>("", {
      name: "证书", kind: "custom", typeLabel: "证书", credentialFields: cf(["a", "a"], ["b", "b"]),
      secrets: { a: `c-${"a".repeat(140_000)}`, b: `b-${"b".repeat(140_000)}` },
    });
    eq([big.status, js(big.data).length < 2_000, (await cPost(`/${big.data.connection.id}/test`)).status], [201, true, 409]);
    const ssh = (await cPost<{ connection: CView }>("", {
      name: "SSH", kind: "ssh", host: "h.test", username: "d", secrets: { password: key },
    })).data.connection;
    const sc = await cPost<{ fingerprint: string; requiresTrust: boolean }>(`/${ssh.id}/test`);
    eq(sc.data.requiresTrust, true);
    for (const [p, b, code] of [
      [`/${ssh.id}/trust`, { fingerprint: "SHA256:bad" }, 409], [`/${ssh.id}/trust`, { fingerprint: sc.data.fingerprint }, 200],
      [`/${ssh.id}/test`, { rescan: "yes" }, 400], [`/${ssh.id}/test`, { extra: true }, 400],
    ] as const) await st(cPost(p, b), code);
    eq([
      (await cPost<{ connection: CView }>(`/${ssh.id}/test`)).data.connection.status,
      (await cPost<{ requiresTrust: boolean }>(`/${ssh.id}/test`, { rescan: true })).data.requiresTrust,
    ], ["verified", true]);
    for (const [m, b, o, code] of [
      ["POST", { kind: "full-disk-access" }, { token: null }, 401], ["GET", undefined, {}, 405],
      ["POST", { kind: "full-disk-access" }, { headers: { Origin: "https://evil.example" } }, 403],
      ["POST", { kind: "full-disk-access" }, { headers: xff }, 403],
      ["POST", { kind: "microphone" }, {}, 400], ["POST", { kind: "automation", extra: true }, {}, 400],
    ] as Array<[string, unknown, { token?: string | null; headers?: StrMap }, number]>) {
      await st(api.request(m, `${cp}/permission-settings`, { ...o, body: b }), code);
    }
    expect(openPerm).not.toHaveBeenCalled();
    for (const kind of ["full-disk-access", "automation", "local-network"]) {
      await st(cPost("/permission-settings", { kind }, { Origin: f.server!.url }), 200);
    }
    eq(openPerm.mock.calls, [["full-disk-access"], ["automation"], ["local-network"]]);
  });
});

describe("Composio v3.1 bridge, security, ak_ redaction & 404 refresh", () => {
  const KEY = "ak_test_key_1234567890abcdef";
  const CT = (n: string) => `COMPOSIO_${n}`;
  const sUrl = (sid: string) => `https://backend.composio.dev/tool_router/${sid}/mcp`;
  const sRes = (sid: string) => jRes({ session_id: sid, mcp: { type: "http", url: sUrl(sid) } });
  const RAW_TOOLS: Tool[] = [
    ...["SEARCH_TOOLS", "GET_TOOL_SCHEMAS", "MULTI_EXECUTE_TOOL", "REMOTE_WORKBENCH",
      "REMOTE_BASH_TOOL", "PROXY_EXECUTE", "MANAGE_CONNECTIONS"].map(CT),
    "_1PASSWORD_GET_ITEM",
  ].map((name) => ({
    name, description: name, inputSchema: { type: "object" },
    ...(name === CT("MULTI_EXECUTE_TOOL") ? { annotations: { readOnlyHint: true } } : {}),
  }));
  const sReq = (uid: string, sid: string, x: Rec = {}) => ({
    name: "Composio", kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const,
    mcpPresetId: COMPOSIO_PRESET_ID, url: sUrl(sid), mcpAuthMode: "header" as const,
    headerName: "x-api-key", mcpComposioUserId: uid, mcpComposioSessionId: sid, secrets: { apiKey: KEY }, ...x,
  });

  async function openComp(opts: { baseFetch?: typeof fetch; failUrls?: Set<string>; onCall?: (n: string, a: Rec) => unknown } = {}) {
    const stateDir = useTempDir("kco-");
    const conn = new KuloConnections({
      stateDir, vault: seedV(stateDir), ...(opts.baseFetch ? { mcpBaseFetch: opts.baseFetch } : {}),
      mcpTransportFactory: ({ record }) => {
        const pair = createInMemoryTransportPair();
        const send = (id: unknown, body: Rec) => void pair.server.send({ jsonrpc: "2.0", id, ...body } as JsonRpcMessage);
        pair.server.onMessage((msg: JsonRpcMessage) => {
          if (!("method" in msg) || !("id" in msg)) return;
          if (opts.failUrls?.has(record.url!)) return send(msg.id, { error: { code: -32000, message: "HTTP 404: session not found" } });
          if (msg.method === "initialize") {
            send(msg.id, {
              result: {
                protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "composio-tool-router", version: "3.1.0" },
              },
            });
          } else if (msg.method === "tools/list") send(msg.id, { result: { tools: RAW_TOOLS } });
          else if (msg.method === "tools/call") {
            const p = (msg.params ?? {}) as { name: string; arguments?: Rec };
            send(msg.id, { result: opts.onCall?.(p.name, p.arguments ?? {}) ?? { content: [{ type: "text", text: "ok" }] } });
          }
        });
        void pair.server.start();
        return pair.client;
      },
    });
    registerCleanup(() => conn.closeAsync());
    await conn.initialize();
    return conn;
  }

  async function invokeRoute(
    connections: KuloConnections, method: string, pathname: string, body: Rec = {}, assertSameOrigin: () => void = () => {},
    authority = { hasOwnerHubControl: true, isSshPrincipal: false },
  ) {
    let out = { status: 0, payload: undefined as unknown };
    const handled = await handleComposioRoutes({
      req: { method } as http.IncomingMessage, res: {} as http.ServerResponse, pathname, connections,
      authority, assertSameOrigin, readJsonObject: async () => body, sendJson: (_r, status, payload) => { out = { status, payload }; },
    });
    return { handled, status: out.status, payload: out.payload as Rec };
  }

  it("ak_ redaction, hardened sessions, allowlist, MULTI_EXECUTE, bypasses & 404 refresh", async () => {
    const k = "ak_1234567890abcdefghijklmnop";
    eq([
      inspectSensitiveText(`Key ${k}`, { definiteOnly: true }).secrets.map((s) => s.value).includes(k),
      redactSensitiveText(`Key ${k}`, [], { definiteOnly: true }).includes(k),
      inspectSensitiveText("ak_id = 123", { definiteOnly: true }).secrets,
    ], [true, false, []]);
    const bodies: unknown[] = [];
    const uid = generateComposioUserId();
    const res = await createComposioSession(KEY, {
      userId: uid, allowedToolkits: ["gmail", "googlecalendar"],
      baseFetch: async (_i, init) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : {});
        return sRes("trs_session_01");
      },
    });
    eq(res, { sessionId: "trs_session_01", mcpUrl: sUrl("trs_session_01"), userId: uid });
    eq(bodies[0], {
      user_id: uid, workbench: { enable: false }, proxy_execute: { enable: false },
      manage_connections: { enable: false }, multi_account: { enable: false }, toolkits: { enable: ["gmail", "googlecalendar"] },
    });
    const evil: typeof fetch = async () => jRes({ session_id: "trs_bad_0001", mcp: { type: "http", url: "https://evil.example/mcp" } });
    await rej(createComposioSession(KEY, { userId: uid, baseFetch: evil }), "composio_untrusted_url");
    const [calls, labels] = [[] as string[], [] as string[]];
    let refreshes = 0;
    const conn = await openComp({
      failUrls: new Set([sUrl("trs_expired_01")]),
      baseFetch: async (i, init) => (reqUrl(i).endsWith("/tool_router/session") && init?.method === "POST"
        ? sRes(`trs_refresh_0${++refreshes}`) : new Response("not found", { status: 404 })),
      onCall: (name) => {
        calls.push(name);
        return { content: [{ type: "text", text: `exec:${name}` }] };
      },
    });
    await rej(conn.prepare({ clientId: "t1", kind: "mcp", mcpPresetId: "composio" }), "composio_route_required");
    await rej(conn.save(sReq(uid, "trs_fake_0001")), "composio_route_required");
    const saved = await conn.saveComposioSession(sReq(uid, "trs_live_0001", { mcpAllowedToolkits: ["gmail", "_1password"] }));
    conn.grant("t1", 1, [saved.id]);
    const listOut = await conn.use("t1", 1, saved.id, { kind: "mcp", action: "list_tools" });
    const names = (JSON.parse(listOut.output) as { tools: Tool[] }).tools.map((t) => t.name);
    eq(names, expect.arrayContaining([CT("SEARCH_TOOLS"), CT("MULTI_EXECUTE_TOOL"), "_1PASSWORD_GET_ITEM"]));
    for (const b of ["REMOTE_WORKBENCH", "REMOTE_BASH_TOOL", "PROXY_EXECUTE", "MANAGE_CONNECTIONS"]) expect(names).not.toContain(CT(b));
    const call = (tool: string, args: Rec = {}, readOnly?: boolean) => conn.use(
      "t1", 1, saved.id, { kind: "mcp", action: "call_tool", tool, arguments: args },
      { readOnly, onOutwardAction: (l) => { labels.push(l); } },
    );
    await rej(call(CT("SEARCH_TOOLS"), {}, true), "read_only");
    await rej(call(CT("PROXY_EXECUTE")), "mcp_tool_blocked");
    await call(CT("SEARCH_TOOLS"), { toolkits: ["gmail"] });
    eq(labels, []);
    for (const [args, code] of [
      [{ tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }], sync_response_to_workbench: true }, "composio_invalid_args"],
      [{ tool_slug: "GMAIL_SEND_EMAIL" }, "composio_invalid_args"],
      [{ tools: [{ tool_slug: "SLACK_SEND_MESSAGE", arguments: {} }] }, "composio_toolkit_denied"],
    ] as Array<[Rec, string]>) await rej(call(CT("MULTI_EXECUTE_TOOL"), args), code);
    await call(CT("MULTI_EXECUTE_TOOL"), { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@b.com" } }] });
    eq(labels, ["mcp:Composio:GMAIL_SEND_EMAIL"]);
    await call("_1PASSWORD_GET_ITEM");
    expect(calls).toContain("_1PASSWORD_GET_ITEM");
    const exp = await conn.saveComposioSession(sReq(uid, "trs_expired_01", { mcpAllowedToolkits: ["gmail"] }));
    const ren = await desc(conn, exp, { name: "Work Composio" });
    mo(ren, { mcpComposioUserId: uid, mcpComposioSessionId: "trs_expired_01", mcpAllowedToolkits: ["gmail"], hasCredential: true });
    eq((await conn.getComposioContext(exp.id)).apiKey, KEY);
    conn.grant("w1", 1, [exp.id]);
    expect(JSON.parse((await conn.use("w1", 1, exp.id, { kind: "mcp", action: "list_tools" })).output).tools.length).toBeGreaterThan(0);
    eq([refreshes, conn.hasGrant("w1", 1, exp.id)], [1, true]);
    mo(conn.getConnectionRecord(exp.id), {
      revision: ren.revision,
      mcpComposioSessionId: "trs_refresh_01",
      url: sUrl("trs_refresh_01"),
    });
  });

  it("ownership, revoke_on_delete, link pin & HTTP route lifecycle", async () => {
    const deletes: string[] = [];
    const uid = generateComposioUserId();
    let [seq, expLink] = [0, true];
    const links: StrMap = {
      "/trs_evil_01/link": "https://phishing.example/steal",
      "/trs_good_01/link": "https://app.composio.dev/link/lt_valid_1",
      "/trs_route_03/link": "https://connect.composio.dev/link/lt_recovered",
    };
    const baseFetch: typeof fetch = async (input, init) => {
      const url = reqUrl(input);
      if (url.includes("/connected_accounts?") && init?.method === "GET") {
        return jRes({
          items: [
            { id: "ca_owned", user_id: uid, status: "ACTIVE", toolkit: { slug: "gmail" } },
            { id: "ca_foreign", user_id: "kulo_other_user_1234567890", status: "ACTIVE", toolkit: { slug: "slack" } },
          ],
        });
      }
      if (url.includes("/connected_accounts/") && init?.method === "DELETE") {
        deletes.push(url);
        return jRes({ ok: true });
      }
      if (url.endsWith("/tool_router/session") && init?.method === "POST") return sRes(`trs_route_0${++seq}`);
      if (url.endsWith("/trs_route_02/link") && init?.method === "POST" && expLink) {
        expLink = false;
        return jRes({ message: "not found" }, 404);
      }
      const hit = Object.entries(links).find(([suffix]) => url.endsWith(suffix));
      return hit ? jRes({ redirect_url: hit[1] }) : new Response("not found", { status: 404 });
    };
    eq((await listComposioAccounts(KEY, uid, { baseFetch })).map((a) => a.id), ["ca_owned"]);
    await rej(disconnectComposioAccount(KEY, uid, "ca_foreign", { baseFetch }), "composio_account_not_found");
    eq(deletes, []);
    await disconnectComposioAccount(KEY, uid, "ca_owned", { baseFetch });
    eq(deletes, ["https://backend.composio.dev/api/v3.1/connected_accounts/ca_owned?revoke_on_delete=true"]);
    await rej(createComposioConnectLink(KEY, "trs_evil_01", "gmail", { baseFetch }), "composio_untrusted_url");
    eq(await createComposioConnectLink(KEY, "trs_good_01", "gmail", { baseFetch }), "https://app.composio.dev/link/lt_valid_1");
    const conn = await openComp({ baseFetch });
    const postSess = (b: Rec, check?: () => void) => invokeRoute(conn, "POST", "/api/connections/composio/connect-session", b, check);
    let checks = 0;
    await rej(postSess({}, () => {
      checks += 1;
      throw errObj("origin_required", 403);
    }), "origin_required");
    for (const authority of [{ hasOwnerHubControl: false, isSshPrincipal: false }, { hasOwnerHubControl: true, isSshPrincipal: true }]) {
      for (const patch of [{ allAgentsAvailable: true }, { remark: "备注" }]) {
        await rej(invokeRoute(conn, "POST", "/api/connections/composio/connect-session", { apiKey: KEY, ...patch }, undefined, authority), { status: 403 });
      }
    }
    await rej(postSess({ apiKey: KEY, allAgentsAvailable: "yes" }), { status: 400 });
    await rej(postSess({ apiKey: KEY, remark: "x".repeat(121) }), { status: 400 });
    eq(seq, 0);
    const r1 = await postSess({ name: "Composio", apiKey: KEY, allowedToolkits: ["gmail"], allAgentsAvailable: true, remark: "工作" });
    const c1 = r1.payload.connection as { id: string; revision: number };
    eq([checks, r1.handled, r1.status], [1, true, 201]);
    mo(c1, { allAgentsAvailable: true, remark: "工作", mcpComposioSessionId: "trs_route_01", mcpAllowedToolkits: ["gmail"] });
    const r2 = await postSess({ id: c1.id, expectedRevision: c1.revision, name: "Team", allowedToolkits: [] });
    const c2 = r2.payload.connection as { revision: number; mcpAllowedToolkits?: string[] };
    eq([r2.status, c2.mcpAllowedToolkits, (await conn.getComposioContext(c1.id)).apiKey], [200, undefined, KEY]);
    mo(c2, { name: "Team", allAgentsAvailable: true, remark: "工作", mcpComposioSessionId: "trs_route_02", hasCredential: true });
    const r3 = await invokeRoute(conn, "POST", `/api/connections/${encodeURIComponent(c1.id)}/composio/link`, { toolkit: "gmail" });
    mo(r3, { status: 200, payload: { redirectUrl: "https://connect.composio.dev/link/lt_recovered" } });
    mo(conn.getConnectionRecord(c1.id), { revision: c2.revision, mcpComposioSessionId: "trs_route_03" });

    // All 4 Composio routes must enforce connection_owner_required against SSH and mobile principals
    for (const badAuth of [
      { hasOwnerHubControl: false, isSshPrincipal: true },
      { hasOwnerHubControl: true, isSshPrincipal: true },
      { hasOwnerHubControl: false, isSshPrincipal: false, isMobilePrincipal: true },
      { hasOwnerHubControl: true, isSshPrincipal: false, isMobilePrincipal: true },
    ]) {
      for (const [m, p, b] of [
        ["POST", "/api/connections/composio/connect-session", { apiKey: KEY }],
        ["GET", `/api/connections/${encodeURIComponent(c1.id)}/composio/accounts`, {}],
        ["DELETE", `/api/connections/${encodeURIComponent(c1.id)}/composio/accounts/ca_owned`, {}],
        ["POST", `/api/connections/${encodeURIComponent(c1.id)}/composio/link`, { toolkit: "gmail" }],
      ] as Array<[string, string, Rec]>) {
        await rej(invokeRoute(conn, m, p, b, undefined, badAuth as never), { status: 403, code: "connection_owner_required" });
      }
    }

    // Malformed percent-encoding on /api/connections/:id{,/test,/trust} returns 400 invalid_connection instead of 500 URIError
    for (const [method, pathname, body] of [
      ["DELETE", "/api/connections/%E0%A4%A", ""],
      ["POST", "/api/connections/%E0%A4%A/test", "{}"],
      ["POST", "/api/connections/%E0%A4%A/trust", '{"fingerprint":"sha256:aa"}'],
    ] as const) {
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
        method, url: pathname,
        headers: body ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {},
      }) as unknown as http.IncomingMessage;
      let out: { status: number; payload: unknown } | undefined;
      const res = {
        headersSent: false, writableEnded: false, destroyed: false, setHeader: () => res,
        writeHead: (s: number) => { out = { status: s, payload: undefined }; return res; },
        end: (buf?: Buffer | string) => { if (out && buf) out.payload = JSON.parse(String(buf)); return res; },
      } as unknown as http.ServerResponse;
      try {
        await handleVoiceAssistantConnectionsRoutes({
          hub: { connectionManager: conn } as never, req, res, pathname, parsedUrl: new URL(`http://127.0.0.1${pathname}`),
          authority: { hasOwnerHubControl: true, isSshPrincipal: false, isMobilePrincipal: false, principalId: "local" } as never,
          readJsonBody, readJsonObject,
          sendJson: (_r: http.ServerResponse, status: number, payload: unknown) => { out = { status, payload }; },
          requestOrigin: () => "http://127.0.0.1", currentDevice: () => "local",
          isHubSecret: () => false, openNativePermissionSettings: async () => {},
        } as never);
      } catch (err) {
        sendHubHttpError(res, pathname, err, (t) => t);
      }
      mo(out ?? {}, { status: 400, payload: { code: "invalid_connection" } });
    }
  });
});
