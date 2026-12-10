import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRolePresets, inspectSensitiveText, redactSensitiveText } from "@kulo/protocol";
import { CONNECTION_APPLICATIONS } from "../packages/hub/src/connection-applications.js";
import {
  ConnectionVaultError, LocalConnectionVault, type ConnectionSecretFields, type ConnectionVaultKeyStore,
} from "../packages/hub/src/connection-vault.js";
import { buildExternalAgentPrompt, formatWorkerInitialPrompt } from "../packages/hub/src/prompts/external-agent.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import {
  createTestVault, makeApiKeyCred as ak, makeOAuthCred as oa, MemoryKeyStore as MemKeys,
} from "./helpers/domain-fixtures.js";
import { createDeferred, useTempDir } from "./helpers/temp-env.js";

const CORRUPT = { code: "connection_vault_corrupt" };
const LOCKED = { code: "connection_vault_locked" };
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const rejM = (p: Promise<unknown>, b: Record<string, unknown>) => expect(p).rejects.toMatchObject(b);
const has = (a: unknown, b: unknown) => expect(a).toContain(b);
const noHas = (a: unknown, b: unknown) => expect(a).not.toContain(b);
const hasEq = (a: unknown, b: unknown) => expect(a).toContainEqual(b);
const arrC = (a: unknown[]) => expect.arrayContaining(a);
const ex = (p: string) => fs.existsSync(p);
const jp = (s: string) => JSON.parse(s);
const js = (v: unknown) => JSON.stringify(v);
const wf = (p: string, v: unknown) => fs.writeFileSync(p, typeof v === "string" || Buffer.isBuffer(v) ? v : js(v));
const tmpOf = (leg: string, n: number) => `${leg}.${n}.170000000000${n % 10}.tmp`;
const noLeak = (t: string, ...bad: string[]) => {
  for (const s of bad) noHas(t, s);
};

function mkVault() {
  const { stateDir: dir, keyStore: ks, vault } = createTestVault({ prefix: "kulo-sp-" });
  const leg = path.join(dir, "credentials.json");
  const obs: string[] = [];
  const store = new SecureCredentialStore({ vault, legacyPath: leg, onSecrets: (v) => obs.push(...v) });
  return { dir, leg, ks, vault, store, obs };
}

function diskText(dir: string): string {
  return fs.readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? diskText(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name), "utf8")))
    .join("\n");
}

afterEach(() => vi.restoreAllMocks());

describe("Encrypted provider credential store", () => {
  it("stays lazy on fresh install, encrypts creds with origin binding, and enforces safety", async () => {
    const { store, ks, dir, leg, vault, obs } = mkVault();
    await store.initialize();
    eq([await store.list(), await store.read("none"), await store.secrets(), ks.calls, fs.readdirSync(dir)], [[], undefined, [], 0, []]);

    const cred = ak("prov-k-599", {
      KULO_API_KEY_ORIGIN: "https://t.ex", AWS_SECRET_ACCESS_KEY: "aws-s", AWS_REGION: "ap-1", X: "ok",
    });
    await store.modify("api-p", async () => cred);
    await store.modify("media:v1", async () => ak("med-k-884", { KULO_MEDIA_ORIGIN: "https://m.ex" }));
    eq(await store.read("api-p"), cred);
    eq(await store.list(), [{ providerId: "api-p", type: "api_key" }, { providerId: "media:v1", type: "api_key" }]);
    is(ex(leg), false);
    noLeak(diskText(dir), "prov-k-599", "med-k-884", "api-p", "media:v1", "https://t.ex");
    is((await vault.refs()).every((r) => /^provider:[a-f0-9]{64}$/.test(r)), true);
    eq(await store.secrets(), arrC(["prov-k-599", "aws-s"]));
    has(obs, "prov-k-599");
    noLeak(js(obs), "https://t.ex", "ap-1");
    noHas(js(await store.list()), "prov-k-599");

    const unchanged = await store.modify("api-p", async (c) => {
      if (c?.type === "api_key") c.key = "mutated";
      return undefined;
    });
    eq(unchanged, cred);
    const err = new Error("cb fail");
    await expect(store.modify("api-p", async () => {
      throw err;
    })).rejects.toBe(err);
    eq(await store.read("api-p"), cred);
    await store.delete("api-p");
    is(await store.read("api-p"), undefined);
  });

  it("migrates legacy files and guards locks, corruption, interruption, conflicts, and tmp files", async () => {
    const f1 = mkVault();
    const leg1 = {
      "kulo-gateway": ak("gw-103", { KULO_API_KEY_ORIGIN: "https://gw.ex" }),
      "openai-codex": oa("acc-558", "ref-883", 30_000, { accountId: "a1", extra: { ok: true } }),
    };
    wf(f1.leg, leg1);
    await f1.store.initialize();
    eq([ex(f1.leg), await f1.store.read("kulo-gateway"), await f1.store.read("openai-codex")], [false, leg1["kulo-gateway"], leg1["openai-codex"]]);
    noLeak(diskText(f1.dir), "gw-103", "acc-558", "ref-883");
    eq(f1.obs, arrC(["gw-103", "acc-558", "ref-883"]));
    eq(fs.readdirSync(f1.dir).filter((n) => n.includes("credentials")), []);

    const f2 = mkVault();
    wf(f2.leg, { a: ak("lk-82") });
    f2.ks.locked = true;
    await rejM(f2.store.initialize(), LOCKED);
    is(ex(f2.leg) && !ex(f2.vault.filePath), true);
    if (process.platform !== "win32") is(fs.statSync(f2.leg).mode & 0o777, 0o600);
    f2.ks.locked = false;
    await f2.store.initialize();
    eq([ex(f2.leg), (await f2.store.read("a"))?.type], [false, "api_key"]);

    for (const bad of ["{bad", "[]", '{"a":{"type":"api_key","key":1}}', '{"a":{"type":"api_key","key":"k"},"b":{"type":"x"}}']) {
      const fx = mkVault();
      wf(fx.leg, bad);
      await rejM(fx.store.initialize(), CORRUPT);
      eq([fs.readFileSync(fx.leg, "utf8"), fx.ks.calls], [bad, 0]);
    }

    const dInt = useTempDir("kulo-si-");
    const lInt = path.join(dInt, "credentials.json");
    class Fail2Vault extends LocalConnectionVault {
      n = 0;
      fail = true;
      override async set(ref: string, fields: ConnectionSecretFields): Promise<void> {
        if (++this.n === 2 && this.fail) throw new ConnectionVaultError("connection_vault_io");
        await super.set(ref, fields);
      }
    }
    const vInt = new Fail2Vault({ stateDir: dInt, keyStore: new MemKeys() });
    const sInt = new SecureCredentialStore({ vault: vInt, legacyPath: lInt });
    wf(lInt, { p1: ak("k1"), p2: ak("k2") });
    await rejM(sInt.initialize(), { code: "connection_vault_io" });
    is(ex(lInt) && (await vInt.refs()).length === 1, true);
    vInt.fail = false;
    await sInt.initialize();
    eq([ex(lInt), await sInt.read("p2")], [false, ak("k2")]);

    const fC = mkVault();
    await fC.store.modify("same", async () => ak("newer"));
    wf(fC.leg, { same: ak("stale") });
    const rawBefore = fs.readFileSync(fC.vault.filePath);
    await rejM(new SecureCredentialStore({ vault: fC.vault, legacyPath: fC.leg }).initialize(), CORRUPT);
    is(ex(fC.leg) && fs.readFileSync(fC.vault.filePath).equals(rawBefore), true);

    const fT = mkVault();
    const tmp1 = tmpOf(fT.leg, 1);
    wf(fT.leg, { same: ak("act-k") });
    wf(tmp1, { same: ak("st-k"), oa: oa("st-a", "st-r", 1) });
    await fT.store.initialize();
    eq([ex(tmp1), ex(fT.leg), await fT.store.read("same"), await fT.store.read("oa")], [false, false, ak("act-k"), undefined]);
    is((await fT.vault.refs()).some((r) => /^legacy-provider-backup:[a-f0-9]{64}$/.test(r)), true);
    noLeak(diskText(fT.dir), "act-k", "st-k", "st-a", "st-r");
    const reObs: string[] = [];
    const re = new SecureCredentialStore({
      vault: new LocalConnectionVault({ stateDir: fT.dir, keyStore: fT.ks }),
      legacyPath: fT.leg, onSecrets: (v) => reObs.push(...v) });
    await re.initialize();
    eq([reObs, await re.secrets()], [arrC(["act-k", "st-k", "st-a", "st-r"]), arrC(["st-k", "st-a", "st-r"])]);

    const fB = mkVault();
    const tmp2 = tmpOf(fB.leg, 2);
    const big = Buffer.from('{"old":{"type":"api_key","key":"part-k"},"u":"' + "x".repeat(300 * 1024));
    wf(tmp2, big);
    await fB.store.initialize();
    is(ex(tmp2), false);
    has(await fB.store.secrets(), "part-k");
    const ents = await fB.vault.entries();
    const chks = jp(ents.find((e) => e.fields.format === "legacy-provider-temp-v1")!.fields.chunks!) as string[];
    is(chks.length, 2);
    is(Buffer.concat(chks.map((r) => Buffer.from(ents.find((e) => e.ref === r)!.fields.data!, "base64"))).equals(big), true);

    for (const mode of ["locked", "missing-key"] as const) {
      const fx = mkVault();
      if (mode === "missing-key") await fx.vault.set("seed", { password: "s" });
      const ks = new MemKeys();
      ks.locked = mode === "locked";
      const t = tmpOf(fx.leg, 3);
      wf(t, { o: ak("tk") });
      wf(fx.leg, { a: ak("mk") });
      const st = new SecureCredentialStore({ vault: new LocalConnectionVault({ stateDir: fx.dir, keyStore: ks }), legacyPath: fx.leg });
      await rejM(st.initialize(), { code: mode === "locked" ? "connection_vault_locked" : "connection_vault_key_missing" });
      is(ex(t) && ex(fx.leg), true);
      if (process.platform !== "win32") is(fs.statSync(t).mode & 0o777, 0o600);
    }

    const fN = mkVault();
    const keep = [
      "credentials.json.w.1700000000000.tmp", "credentials.json.1.w.tmp",
      "credentials.json.1.1700000000000.tmp.bak", "other.json.1.1700000000000.tmp",
    ];
    for (const n of keep) wf(path.join(fN.dir, n), "ok");
    await fN.store.initialize();
    eq([fs.readdirSync(fN.dir).sort(), fN.ks.calls], [keep.sort(), 0]);

    if (process.platform !== "win32") {
      const fS = mkVault();
      const tgt = path.join(useTempDir("kulo-sym-"), "u");
      wf(tgt, "keep");
      const sym = tmpOf(fS.leg, 4);
      fs.symlinkSync(tgt, sym);
      await rejM(fS.store.initialize(), CORRUPT);
      is(fs.lstatSync(sym).isSymbolicLink() && fS.ks.calls === 0, true);
    }
    const fO = mkVault();
    const over = tmpOf(fO.leg, 5);
    wf(over, "");
    fs.truncateSync(over, 16 * 1024 * 1024 + 1);
    await rejM(fO.store.initialize(), CORRUPT);
    is(fO.ks.calls, 0);
  });

  it("handles lock races, serializes OAuth refresh in/across processes, and isolates providers", async () => {
    const fL1 = mkVault();
    const l1 = path.join(fL1.dir, ".connection-vault.lock");
    wf(l1, "");
    const t = setTimeout(() => fs.rmSync(l1, { force: true }), 50);
    try {
      await fL1.store.initialize();
    } finally {
      clearTimeout(t);
    }
    is(fL1.ks.calls, 0);

    const fL2 = mkVault();
    const l2 = path.join(fL2.dir, ".connection-vault.lock");
    wf(l2, { pid: process.pid, nonce: "n" });
    const lstat = fs.lstatSync;
    let raced = false;
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, opts?: unknown) => {
      if (String(file) === l2 && !raced) {
        raced = true;
        fs.unlinkSync(l2);
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      return lstat(file, opts as never);
    }) as typeof fs.lstatSync);
    await fL2.store.initialize();
    is(raced, true);
    vi.restoreAllMocks();

    const fP = mkVault();
    await fP.store.modify("oa", async () => oa("a0", "r0", 0, { accountId: "acc", gatewayConfig: { baseUrl: "https://gw.ex", models: [] } }));
    const other = new SecureCredentialStore({ vault: fP.vault, legacyPath: fP.leg });
    const seen: number[] = [];
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? fP.store : other).modify("oa", async (c) => {
      if (c?.type !== "oauth") throw new Error("missing");
      seen.push(c.expires);
      await new Promise((r) => setTimeout(r, 2));
      const n = c.expires + 1;
      return { ...c, expires: n, refresh: `r${n}`, access: `a${n}` };
    })));
    eq(seen, Array.from({ length: 12 }, (_, i) => i));
    mo(await fP.store.read("oa"), { expires: 12, refresh: "r12", accountId: "acc" });

    let n = 0;
    const bar = createDeferred();
    const run = (p: string) => fP.store.modify(p, async () => {
      if (++n === 2) bar.resolve();
      await bar.promise;
      return ak(`k-${p}`);
    });
    await Promise.all([run("p1"), run("p2")]);
    eq(await fP.store.read("p2"), ak("k-p2"));

    const cpDir = useTempDir("kulo-cp-");
    const cpLeg = path.join(cpDir, "credentials.json");
    const fixedKs: ConnectionVaultKeyStore = { getOrCreateKey: async () => Buffer.alloc(32, 19) };
    const cpStore = new SecureCredentialStore({ vault: new LocalConnectionVault({ stateDir: cpDir, keyStore: fixedKs }), legacyPath: cpLeg });
    await cpStore.modify("cp", async () => oa("a", "r", 0));
    const vMod = fileURLToPath(new URL("../packages/hub/src/connection-vault.ts", import.meta.url));
    const sMod = fileURLToPath(new URL("../packages/hub/src/secure-provider-credentials.ts", import.meta.url));
    const code = [
      `import { LocalConnectionVault } from ${js(vMod)}`,
      `import { SecureCredentialStore } from ${js(sMod)}`,
      `const keyStore = { getOrCreateKey: async () => Buffer.alloc(32, 19) }`,
      `const v = new LocalConnectionVault({ stateDir: ${js(cpDir)}, keyStore })`,
      `const s = new SecureCredentialStore({ vault: v, legacyPath: ${js(cpLeg)} })`,
      `for (const _ of [0, 1, 2, 3]) {`,
      `  await s.modify("cp", async (c) => {`,
      `    await new Promise((r) => setTimeout(r, 4))`,
      `    return { ...c, expires: c.expires + 1 }`,
      `  })`,
      `}`,
    ].join("\n");
    const spawn1 = () => new Promise<void>((res, rej) => {
      const ch = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      ch.stderr.on("data", (d: Buffer) => {
        err = (err + d.toString("utf8")).slice(-2048);
      });
      ch.once("error", rej);
      ch.once("close", (c) => (c === 0 ? res() : rej(new Error(`child ${c}: ${err}`))));
    });
    await Promise.all([spawn1(), spawn1(), spawn1()]);
    mo(await cpStore.read("cp"), { expires: 12 });
  }, 45_000);
});

describe("Sensitive text inspection & credential redaction", () => {
  const ins = inspectSensitiveText;
  const red = redactSensitiveText;
  const chkIns = (raw: string, val: string, kind = "password") => {
    const x = ins(raw);
    hasEq(x.secrets, { kind, value: val });
    noHas(x.text, val);
    return x;
  };
  const safeText = (t: string) => {
    eq(ins(t).secrets, []);
    is(red(t), t);
  };

  it("extracts & redacts accounts, SSH, JSON, env, vendor keys, URLs, PEM, and encodings", () => {
    const r1 = ins("请记住账号：demo@ex.test，密码：violet-123!，网站 https://ex.test/login。密码还是 violet-123!");
    mo(r1, { saveRequested: true, metadata: { username: "demo@ex.test", url: "https://ex.test/login", kind: "account" } });
    is(r1.customCredential, undefined);
    hasEq(r1.secrets, { kind: "password", value: "violet-123!" });
    noHas(r1.text, "violet-123!");
    mo(ins("账号demo-u 密码v-123! 请保存"), { saveRequested: true, metadata: { username: "demo-u" }, text: "账号demo-u 密码[已隐藏] 请保存" });

    for (const pw of ["S3cret,with,commas", "two words", "S3cret,with,commas and spaces", "ends-with-}]）"]) {
      mo(ins(`请记住账号 alice，密码是 ${pw}`), { secrets: [{ kind: "password", value: pw }], text: "请记住账号 alice，密码是 [已隐藏]" });
    }
    mo(ins("账号：alice，密码是 S3cret,with,commas and spaces，请帮我记住"), { saveRequested: true, text: "账号：alice，密码是 [已隐藏]，请帮我记住" });
    mo(ins("请保存 password=two words,with,commas, username=alice, api_key=another key value"), {
      secrets: [{ kind: "password", value: "two words,with,commas" }, { kind: "apiKey", value: "another key value" }],
      text: "请保存 password=[已隐藏], username=alice, api_key=[已隐藏]",
    });

    mo(ins("保存服务器连接，名称：测试机，ssh deploy@s.ex -p 2222，密码：p@ss!"), {
      metadata: { name: "测试机", kind: "ssh", host: "s.ex", username: "deploy", port: 2222 },
    });
    has(ins("保存 ssh://deploy:un%40pw@s.ex:2200/").text, "ssh://deploy:[已隐藏]@s.ex:2200/");
    mo(ins("保存 ssh://demo:long-pw@[2001:db8::1]:2200/").metadata, { host: "2001:db8::1", port: 2200, kind: "ssh" });
    mo(ins("保存服务器地址：s.ex:2222，用户名：demo，密码：long-pw").metadata, { host: "s.ex", port: 2222, kind: "ssh" });

    const esc = 'a\\b"c ,;=&!';
    const rJ = chkIns(`Save ${js({ username: "d", password: esc, url: "https://ex.test" })}. ${esc}`, esc);
    has(rJ.text, '"password":"[已隐藏]"');

    const envLines = [
      'export API_KEY="sec;,!&{}[]"', "export PASSWORD=ep", "OPENAI_API_KEY=k1",
      "DATABASE_PASSWORD=p1", "AWS_SECRET_ACCESS_KEY=a1", '{"openaiApiKey":"j1"}',
    ];
    const rE = ins(envLines.join("\n"));
    for (const v of ["sec;,!&{}[]", "ep", "k1", "p1", "a1", "j1"]) is(rE.secrets.some((s) => s.value === v) && !rE.text.includes(v), true);

    const pwCases = [
      ["记住账号：d，密码：安全测试123", "安全测试123"], ["password=sec123", "sec123"],
      ["密码：如何保护", "如何保护"], ["密码是：如何保护", "如何保护"],
      ['密码是 "如何保护"', "如何保护"], ["Remember account: d. My password is v-123!", "v-123!"],
    ] as const;
    for (const [raw, pw] of pwCases) chkIns(raw, pw);
    const rU = ins('保存 {"password":"p\\u0061ss-s"} raw p\\u0061ss-s dec pass-s');
    eq(rU.secrets, [{ kind: "password", value: "pass-s" }]);
    noLeak(rU.text, "pass-s", "p\\u0061ss-s");

    const pad = "a".repeat(28);
    const rB = ins(`curl -H 'Authorization: Bearer sk-proj-${pad}' https://a.ex\nghp_${pad}1234`);
    mo(rB, { saveRequested: false, metadata: { kind: "api-key" } });
    noHas(rB.text, pad);
    const saveKeys = [
      [`帮我保存 Brave key: BSA-${pad}`, `BSA-${pad}`], [`请记住 Tavily key tvly-${pad}`, `tvly-${pad}`],
      ["请保存 API credential: arb-key", "arb-key"], ["请保存 key: ven-sec", "ven-sec"],
      ["请记住凭据：cred-val", "cred-val"],
    ] as const;
    for (const [raw, key] of saveKeys) {
      const x = ins(raw);
      mo(x, { saveRequested: true, metadata: { kind: "api-key" } });
      hasEq(x.secrets, { kind: "apiKey", value: key });
    }
    for (const k of [`tvly-${pad}`, `BSA-${pad}`, `xai-${pad}`, `pplx-${pad}`, `hf_${pad}`, `sk_live_${pad}`]) {
      const x = ins(`Out: ${k}`);
      is(!x.saveRequested && x.secrets.some((s) => s.value === k) && !x.text.includes(k), true);
    }

    const rUrl = ins("请保存 https://demo:p%40ss%20w@ex.test/login?%61pi_key=hi%2Btk&refresh_token=rf%20s#p");
    eq(rUrl.secrets, arrC([{ kind: "password", value: "p@ss w" }, { kind: "apiKey", value: "hi+tk" }, { kind: "token", value: "rf s" }]));
    mo(rUrl.metadata, { username: "demo", url: "https://ex.test/login" });

    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nbW9jay1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    hasEq(ins(`保存 SSH 私钥：\n${pem}`).secrets, { kind: "privateKey", value: pem });
    is(red("-----BEGIN PRIVATE KEY-----\nunfinished"), "[已隐藏]");
    mo(ins("不要保存，账号：d，密码：tmp-1!"), { saveRequested: false });
    const rReuse = ins("保存 名称：test-pw，账号：test-pw，密码：test-pw，https://ex.test/test-pw");
    is(rReuse.metadata.name ?? rReuse.metadata.username ?? rReuse.metadata.url, undefined);

    const enc = 's p@ss+\\"&';
    const variants = [enc, encodeURIComponent(enc), encodeURIComponent(enc).replaceAll("%20", "+"), js(enc).slice(1, -1)];
    for (const v of variants) is(red(`E: ${v}`, [enc]), "E: [已隐藏]");
    const rS = ins("保存服务器：alpha.ex，账号：alpha-u，密码：a。The password is a");
    has(rS.text, "alpha.ex");
    has(rS.text, "The password is [已隐藏]");
    is(red("alpha-u and a standalone", ["a"]), "alpha-u and [已隐藏] standalone");
    const r1st = red("账号：d，密码：v-123!");
    eq([red(r1st), ins(r1st).secrets], [r1st, []]);
  });

  it("protects JSON syntax/types, custom cards, receipts, safe prose, limits, and sealed tokens", () => {
    for (const kind of ["api-key", "token", "password", "测试 api-key", "api-key "]) safeText(js({ kind, category: "credential", description: "保存草稿", revision: 2 }));
    for (const ch of [",", "(", ")", "[", "]", "{", "}", '"', "\\", "/"]) {
      const raw = js({ password: ch, echo: ch, nested: [{ value: ch }], n: [1, 2] });
      const x = ins(raw);
      eq([x.secrets, jp(x.text)], [[{ kind: "password", value: ch }], { password: "[已隐藏]", echo: "[已隐藏]", nested: [{ value: "[已隐藏]" }], n: [1, 2] }]);
      eq([red(raw, [ch]), red(x.text, [ch]), red(ch, [ch]), red(`before${ch}after`, [ch])], [x.text, x.text, "[已隐藏]", `before${ch}after`]);
    }
    for (const [raw, sec, exp] of [
      ['{"v":"\\u002c","n":[1,2]}', [","], { v: "[已隐藏]", n: [1, 2] }],
      ['{"v":"\\/","n":[1,2]}', ["/"], { v: "[已隐藏]", n: [1, 2] }],
      [js({ lit: "\\n", nl: "a\nb", q: 'a"b' }), ["\\"], { lit: "[已隐藏]n", nl: "a\nb", q: 'a"b' }],
    ] as const) eq(jp(red(raw, [...sec])), exp);
    eq(ins('请保存 密码","').secrets, [{ kind: "password", value: "," }]);

    const apps = js({ connections: [{ name: "API", kind: "api-key", category: "credential", revision: 1 }], applications: CONNECTION_APPLICATIONS });
    safeText(apps);
    safeText(js({ nodes: [{ text: "Name", password: false }, { text: "", password: true }] }));
    const mixedBool = js({
      nodes: [{ password: false, text: "ok" }, { password: true, text: "ke" }], acc: { password: "true" }, e: "true",
    });
    eq(jp(red(mixedBool, ["ke"])), {
      nodes: [{ password: false, text: "ok" }, { password: true, text: "[已隐藏]" }], acc: { password: "[已隐藏]" }, e: "[已隐藏]",
    });
    eq(jp(red(js({ password: false, value: "false" }), ["false"])), { password: false, value: "[已隐藏]" });
    for (const num of [0, 123456, -123.5, 1e20]) {
      const x = ins(js({ nodes: [{ password: false }], acc: { password: num }, after: { ok: true } }));
      hasEq(x.secrets, { kind: "password", value: String(num) });
      eq(jp(x.text), { nodes: [{ password: false }], acc: { password: "[已隐藏]" }, after: { ok: true } });
    }
    eq(jp(red(js({ password: false, text: "password=emb" }))), { password: false, text: "password=[已隐藏]" });
    eq([red("password=false"), red("password=true")], ["password=[已隐藏]", "password=[已隐藏]"]);

    const unp = "请保存 API key:\nopaque-next";
    mo(ins(unp), { text: "[凭据已隐藏]", saveRequested: true, customCredential: { fields: [{ key: "credential", value: unp }] } });
    const c1 = ins("请保存这组「星云网关」凭据：\n凭据类型：自定义签名\n租户代号=t1\n签名种子=s1\n交换票据=e1");
    mo(c1.customCredential, { name: "星云网关", typeLabel: "自定义签名" });
    eq(c1.customCredential?.fields.map((f) => f.value), ["t1", "s1", "e1"]);
    mo(ins("保存 生产数据库凭据：连接串=postgres://u:p@db/t, 签名种子=sv, 租户码=uv").customCredential, { name: "生产数据库" });
    is(ins("保存数据库凭据：地址=db.ex，用户名=r，密码=long-pw，数据库=w，url=https://db.ex?t=u1").customCredential?.fields.length, 5);
    is(new Set(ins("保存 NAS 会话 Cookie: SID=c1、票据=nt、SID=c2").customCredential?.fields.map((f) => f.key)).size, 3);
    eq(ins("请保存以下凭据：\n凭据类型=特制\n交换材料=l1\nl2\n独有标签=sp val").customCredential?.fields.map((f) => f.value), ["l1\nl2", "sp val"]);
    const jCard = ins('保存 网关凭据：{"凭据类型":"特签","租户":"tv","签名":{"材料":"a\\nb","材料":"m2"},"票据":["z0","z1"]}');
    eq(jCard.customCredential?.fields.map(({ label, value }) => [label, value]), [["租户", "tv"], ["签名.材料", "a\nb"], ["签名.材料", "m2"], ["票据.[0]", "z0"], ["票据.[1]", "z1"]]);
    eq(ins('保存自有凭据：\n{"t":"t1","a":null,"s":[],"o":{}}').customCredential?.fields.map((f) => f.value), ["t1", "null", "[]", "{}"]);
    const over33 = `保存 测试凭据：\n${Array.from({ length: 33 }, (_, i) => `材${i}=v${i}`).join("\n")}`;
    mo(ins(over33), { text: "[凭据已隐藏]", customCredential: { fields: [{ key: "credential", value: over33 }] } });
    for (const v of ["帮我存一下", "记录一下", "存好", "收好", "请保存以下"]) is(ins(`${v} 测试会话凭据：独有材料=cv`).customCredential?.fields[0]?.value, "cv");
    const tail = "\n租户代号：t7\n签名种子：op23";
    const headers = [
      "这些是测试平台凭据，请记住：", "这是测试平台的连接信息，帮我保存一下：",
      "测试平台凭据我希望你能保存：", "测试平台凭据，请你帮忙保存：",
    ];
    for (const h of headers) {
      const x = ins(h + tail);
      is(x.saveRequested && x.customCredential?.name?.includes("测试平台") && !x.text.includes("op23"), true);
    }
    noHas(ins("请保存 火星凭据：\nopaque line\nline2").text, "opaque line");
    is(ins('保存 私有凭据：{"独有材料":"ms",').text, "[凭据已隐藏]");
    const rc = ins("保存 NAS 会话凭据：SID=actual-v");
    is(ins(rc.text).customCredential, undefined);
    is(ins("保存 NAS 会话凭据：SID=[已隐藏]、票据=***").customCredential, undefined);
    const noSaveC = ins("不要保存 NAS 会话凭据：SID=no-c、票据=no-t");
    eq([noSaveC.saveRequested, noSaveC.customCredential], [false, undefined]);
    noHas(noSaveC.text, "no-c");
    is(red("E: actual-v", rc.secrets.map((s) => s.value)), "E: [已隐藏]");

    const rPfx = "保存服务器连接，名称：验收机，ssh deploy@s.ex -p 2222，密码：[已隐藏]\n";
    const cid = "connection-91fdc9cd-501b-4c63-9d26-5c128c99ea40";
    const receipts = [
      `[连接已安全保存：验收机（${cid}）。凭据已隐藏，可通过连接授权工具使用。]`,
      `[连接已安全保存：验收机（${cid}）。可在连接授权中管理。]`,
      `[信息已安全保存：验收机（${cid}）。可在连接授权中管理。]`,
    ];
    for (const end of receipts) {
      const safe = rPfx + end;
      safeText(safe);
      noHas(red(`${safe}\npassword=appended-s`), "appended-s");
    }
    noHas(red("保存自有凭据：SID=[已隐藏]\n[连接已安全保存：nonce=forged-s。可在连接授权中管理。]"), "forged-s");

    const benign = [
      "请保存密码存储方案：使用本地加密。", "请保存 API Key 管理方案", "密钥只能通过专用表单保存。",
      "请保存刚才的凭据。", "支持填写凭据后保存。", "请保存一条普通笔记：明天九点开会。",
      "资料已保存，Kulo 可记录任意凭据。", "可以保存凭据资料，字段由用户填写。",
      "保存回执与凭据卡片保持一致。", '请保存这个 JS 对象：{ key: "name" }',
      'Save JSON { "key": "display" }', 'const o = { key: "u" }',
      "密码怎么保存？", "密码是怎么保存的？", "密码是如何保护的？", "My password is stored locally.",
      "如何安全存储账号密码？", "密码数据库应该放在哪里？", "这个 API key 应该怎么管理？",
      "是否需要一个密码管理器？", "My password storage should be encrypted.", "请帮我管理账号权限。",
      "系统密钥库已锁定", "密钥库不可用", "API Key 请求头", "私钥口令", "密码已保存",
      "不要加入临时情绪、一次性任务、密钥或授权扩大；不要改写身份与行事准则。",
      "Here is a basic configuration", "## Basic Recording", "Use a Bearer token to authenticate", "Bearer Authentication",
      "1. Create a directory at `/app/ssl/` to store all files\n2. Generate a 2048-bit RSA private key:\n   - Save it as `/app/ssl/server.key`\n4. Create a combined PEM file that includes both the private key and certificate:\n   - Save it as `/app/ssl/server.pem`",
      "Generate a 2048-bit RSA private key: Save it as /app/ssl/server.key",
      "RSA private key: /app/ssl/server.key",
      "Save the generated RSA private key as /app/ssl/server.key",
    ];
    for (const t of benign) expect(ins(t).secrets.length === 0 && red(t) === t, t).toBe(true);
    const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestbody\n-----END RSA PRIVATE KEY-----";
    hasEq(ins(`Generate and save this key:\n${rsaPem}`).secrets, { kind: "privateKey", value: rsaPem });
    noHas(red(`Key:\n${rsaPem}`), "MIIEowIBAAKCAQEAtestbody");
    hasEq(ins("Please save private_key=0x4c0883a69102937d6231471b5dbb6204").secrets, {
      kind: "privateKey", value: "0x4c0883a69102937d6231471b5dbb6204",
    });
    eq([red("Authorization: Basic dXNlcjpwYXNz"), red('{"Authorization":"Bearer short1"}')], ["Authorization: Basic [已隐藏]", '{"Authorization":"Bearer [已隐藏]"}']);

    const roles = defaultRolePresets();
    for (const roleId of Object.keys(roles)) {
      const tk = {
        id: "T-1", title: "保存检查", goal: "保存结果。", scope: "保存到草稿箱。",
        envId: "local", workspaceDir: "/tmp/p", scratchDir: "/tmp/s", role: roleId,
        acceptance: "报告。", assignment: "不能获取 SSH 权限；凭据由主模型分配。",
        externalExecution: {
          binding: { kind: "codex" as const, envId: "local" },
          workspaceMode: "staged" as const,
          promptMode: "staged" as const,
          status: "starting" as const,
          startedAt: Date.now(),
        },
      };
      const built = buildExternalAgentPrompt({
        ticket: tk,
        bindingKind: "codex",
        instructions: roles[roleId]?.prompt,
        workspaceMode: roles[roleId]?.readOnly ? "read_only" : "staged",
        materialized: [],
        allowSubagents: roles[roleId]?.allowSubagents,
      });
      for (const p of [built.developerInstructions, built.userPrompt, built.combinedPrompt, formatWorkerInitialPrompt(tk)]) {
        eq([ins(p).secrets, ins(p).text], [[], p]);
      }
    }

    mo(ins(`password=${"a".repeat(1_048_576)}`), { text: "[消息过长，敏感内容已隐藏]", secrets: [] });
    mo(ins(Array.from({ length: 1_000 }, (_, i) => `password=s-${i}`).join("\n")), { text: "[敏感内容过多，请通过连接授权分别填写]", secrets: [] });

    for (const t of ["配对令牌 `example_invite_token_123456`", "随机密码：K9#mP2$vL8qR4wX1", "kulo env --token node-demo-token"]) is(red(t, [], { definiteOnly: true }), t);
    is(red("泄露 sk-proj-abcdefghijklmnopq0123456789", [], { definiteOnly: true }), "泄露 [已隐藏]");
    is(red("口令 known-s-99", ["known-s-99"], { definiteOnly: true }), "口令 [已隐藏]");

    for (const pfx of ["kpr1", "kps1", "kpp1"] as const) {
      const sealed = `${pfx}.key_2026-01.${"AbCdEf0123456789_-".repeat(2)}`;
      mo(ins(`log ${sealed} end`), { saveRequested: false, text: "log [已隐藏] end", secrets: [{ kind: "token", value: sealed }] });
      is(red(`raw ${sealed}`, [], { definiteOnly: true }), "raw [已隐藏]");
      const bad = `${pfx}.k1.short ${pfx}..${"a".repeat(24)}`;
      eq([ins(bad).secrets, red(bad, [], { definiteOnly: true })], [[], bad]);
    }
  });
});
