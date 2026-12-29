import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "vitest";
import { digest, inventory, planSourceCandidate } from "../scripts/evolver/source-candidate.mjs";

const MARKER = "private-fixture-marker";
const ENGINE = 'export const render = (u: string): string => `你好，${u} · 酷乐`;\n';
const ENGINE2 = 'export const render = (u: string): string => `欢迎，${u} 🚀`;\n';
const CONFIG = 'export const label = "基准版本";\n';
const CONFIG2 = 'export const label = "候选版本 · café";\n';
const CAFE = 'export const menu = ["浓缩", "拿铁"];\n';
const JUDGE = "export const judge = (ok: boolean): number => (ok ? 1 : 0);\n";
const LOGO = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80];
const sha = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");
const change = (path: string, old: string, text: string) => ({ path, before: sha(old), text });
const buf = (m: ReadonlyMap<string, unknown>, k: string): Buffer => { const v = m.get(k); if (!Buffer.isBuffer(v)) assert.fail(k); return v; };
const makeFiles = (): Map<string, Buffer> => new Map<string, Buffer>([
  ["src/engine.ts", Buffer.from(ENGINE)], ["src/config.ts", Buffer.from(CONFIG)],
  ["src/café.ts", Buffer.from(CAFE)], ["tests/judge.test.ts", Buffer.from(JUDGE)], ["assets/logo.bin", Buffer.from(LOGO)],
]);
const assertRejected = (fn: () => unknown, secret?: string): void => assert.throws(fn, (err: unknown): boolean => {
  if (!(err instanceof Error)) assert.fail("expected Error");
  assert.match(err.message, /[\u4e00-\u9fff]/u);
  if (secret !== undefined) assert.ok(!err.message.includes(secret));
  return true;
});

describe("kulo source-candidate", () => {
  it("hashes digests and inventories and plans exact frozen candidate edits preserving binary files", () => {
    const files = makeFiles();
    assert.equal(digest(ENGINE2), sha(ENGINE2));
    assert.equal(digest(Buffer.from(LOGO)), sha(Buffer.from(LOGO)));
    const pairs = [...files.entries()].map(([p, b]: [string, Buffer]): [string, string] => [p, sha(b)]).sort();
    assert.equal(inventory(files), sha(JSON.stringify(pairs)));
    assert.equal(inventory([...files.entries()].reverse()), sha(JSON.stringify(pairs)));
    const allowed = ["src/café.ts", "src/engine.ts", "src/config.ts"];
    const plan = planSourceCandidate({ files, allowed, changes: [change("src/engine.ts", ENGINE, ENGINE2), change("src/config.ts", CONFIG, CONFIG2)] });
    const want = new Map<string, Buffer>([...makeFiles(), ["src/engine.ts", Buffer.from(ENGINE2)], ["src/config.ts", Buffer.from(CONFIG2)]]);
    assert.deepEqual(plan.original, makeFiles());
    assert.deepEqual(plan.candidate, want);
    assert.ok(Object.isFrozen(plan.bindings) && Object.isFrozen(plan.review));
    assert.deepEqual(Object.keys(plan.bindings).sort(), ["candidateHash", "parentHash", "sourceHash"]);
    assert.equal(plan.bindings.sourceHash, inventory(plan.original));
    assert.notEqual(plan.bindings.parentHash, plan.bindings.candidateHash);
    assert.deepEqual(plan.review, [{ path: "src/config.ts", before: sha(CONFIG), after: sha(CONFIG2) }, { path: "src/engine.ts", before: sha(ENGINE), after: sha(ENGINE2) }]);
    for (const item of plan.review) assert.ok(Object.isFrozen(item));
    assert.ok(!JSON.stringify(plan.review).includes("候选版本") && !JSON.stringify(plan.review).includes("欢迎"));
    const back = planSourceCandidate({ files: plan.candidate, allowed: [...allowed].reverse(), changes: [change("src/config.ts", CONFIG2, CONFIG), change("src/engine.ts", ENGINE2, ENGINE)] });
    assert.equal(back.bindings.parentHash, plan.bindings.candidateHash);
    assert.equal(back.bindings.candidateHash, plan.bindings.parentHash);
  });

  it("isolates snapshots from post-call input and cross-map mutations", () => {
    const files = makeFiles(), allowed = ["src/café.ts", "src/config.ts"], edit = change("src/config.ts", CONFIG, CONFIG2), changes = [edit];
    const plan = planSourceCandidate({ files, allowed, changes });
    buf(files, "assets/logo.bin").writeUInt8(0x00, 0);
    buf(files, "src/config.ts").writeUInt8(0x58, 0);
    files.set("src/extra.ts", Buffer.from("export const extra = 1;\n"));
    files.delete("src/café.ts");
    allowed.push("tests/judge.test.ts");
    edit.text = "tampered";
    changes.length = 0;
    assert.deepEqual(plan.original, makeFiles());
    assert.deepEqual(plan.candidate.get("src/config.ts"), Buffer.from(CONFIG2));
    assert.equal(plan.candidate.size, 5);
    assert.notEqual(buf(plan.original, "assets/logo.bin"), buf(plan.candidate, "assets/logo.bin"));
    buf(plan.original, "assets/logo.bin").writeUInt8(0xaa, 0);
    assert.deepEqual(buf(plan.candidate, "assets/logo.bin"), Buffer.from(LOGO));
  });

  it("keeps bindings deterministic across order and sensitive to scope or base changes", () => {
    const base = makeFiles(), full = ["src/café.ts", "src/engine.ts", "src/config.ts"], edits = [change("src/engine.ts", ENGINE, ENGINE2), change("src/config.ts", CONFIG, CONFIG2)];
    const a = planSourceCandidate({ files: base, allowed: full, changes: edits });
    const b = planSourceCandidate({ files: new Map<string, Buffer>([...base].reverse()), allowed: [...full].reverse(), changes: [...edits].reverse() });
    assert.deepEqual(a.bindings, b.bindings);
    assert.deepEqual(a.review, b.review);
    const narrow = planSourceCandidate({ files: base, allowed: ["src/config.ts", "src/engine.ts"], changes: edits });
    assert.equal(narrow.bindings.sourceHash, a.bindings.sourceHash);
    assert.ok(narrow.bindings.parentHash !== a.bindings.parentHash && narrow.bindings.candidateHash !== a.bindings.candidateHash);
    const c = planSourceCandidate({ files: new Map<string, Buffer>([...makeFiles(), ["assets/logo.bin", Buffer.from([1, 2, 3])]]), allowed: full, changes: edits });
    for (const key of ["sourceHash", "parentHash", "candidateHash"] as const) assert.notEqual(c.bindings[key], a.bindings[key]);
  });

  it("rejects wrong parent without partial edits, unapproved paths, aliases, and bad paths", () => {
    const files = makeFiles(), allowed = ["src/café.ts", "src/config.ts", "src/engine.ts"], secret = `export const v = "${MARKER}";\n`;
    assertRejected(() => planSourceCandidate({ files, allowed, changes: [change("src/config.ts", CONFIG, CONFIG2), { path: "src/engine.ts", before: "0".repeat(64), text: secret }] }), MARKER);
    assert.deepEqual(files, makeFiles());
    for (const changes of [
      [{ path: "src/config.ts", before: sha(CONFIG).toUpperCase(), text: secret }], [change("tests/judge.test.ts", JUDGE, secret)],
      [change("src/config.ts", CONFIG, CONFIG2), change("src/config.ts", CONFIG, secret)], [change("src/Config.ts", CONFIG, secret)],
      [change("src/cafe\u0301.ts", CAFE, secret)], [change("./src/config.ts", CONFIG, secret)], [change("src\\config.ts", CONFIG, secret)],
    ])
      assertRejected(() => planSourceCandidate({ files, allowed, changes }), MARKER);
    const clash = new Map<string, Buffer>([...makeFiles(), ["src/Config.ts", Buffer.from(CONFIG)]]);
    for (const [f, a] of [[files, ["src/config.ts", "src/missing.ts"]], [files, ["src/config.ts", "src/config.ts"]], [clash, ["src/config.ts"]]] as const)
      assertRejected(() => planSourceCandidate({ files: f, allowed: [...a], changes: [change("src/config.ts", CONFIG, CONFIG2)] }));
    for (const bad of ["", "/src/a.ts", "./src/a.ts", "src/../a.ts", "src//a.ts", "src\\a.ts", "src/a:b.ts", "src/a\u0007.ts", "src/cafe\u0301.ts"])
      assertRejected(() => planSourceCandidate({ files: new Map<string, Buffer>([[bad, Buffer.from("const a = 1;\n")]]), allowed: [bad], changes: [change(bad, "const a = 1;\n", secret)] }), MARKER);
  });

  it("rejects extra fields, empty inputs, invalid text, and byte limits", () => {
    const files = makeFiles(), allowed = ["src/config.ts"], valid = change("src/config.ts", CONFIG, CONFIG2);
    for (const extra of [{ ...valid, command: MARKER }, { ...valid, extra: undefined }])
      assertRejected(() => planSourceCandidate({ files, allowed, changes: [extra] }), MARKER);
    for (const empty of [{ files: new Map<string, Buffer>(), allowed, changes: [valid] }, { files, allowed: [], changes: [valid] }, { files, allowed, changes: [] }])
      assertRejected(() => planSourceCandidate(empty));
    for (const badText of [CONFIG, `export const n = "${MARKER}\0";\n`, `export const u = "${MARKER}\uD800";\n`, `// ${MARKER}\n${"中".repeat(349_526)}`])
      assertRejected(() => planSourceCandidate({ files, allowed, changes: [change("src/config.ts", CONFIG, badText)] }), badText === CONFIG ? undefined : MARKER);
    assertRejected(() => planSourceCandidate({ files, allowed, changes: [valid], execute: true }));
    const bulk = new Map<string, Buffer>(Array.from({ length: 5 }, (_: unknown, i: number): [string, Buffer] => [`src/f${i}.ts`, Buffer.from(`// ${i}\n`)]));
    const bulkAllowed = [...bulk.keys()], fourMib = bulkAllowed.slice(0, 4).map((p: string, i: number) => change(p, `// ${i}\n`, "a".repeat(1024 * 1024)));
    assert.equal(planSourceCandidate({ files: bulk, allowed: bulkAllowed, changes: fourMib }).review.length, 4);
    assertRejected(() => planSourceCandidate({ files: bulk, allowed: bulkAllowed, changes: [...fourMib, change("src/f4.ts", "// 4\n", "x")] }));
  });
});
