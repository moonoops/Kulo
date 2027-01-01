import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isBrowserBatchReadOnly, isComputerUseRequest, type ComputerUseRequest, type EnvNodeDescriptor, type LiveTaskProjection, type ExternalAgentPermission } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { resolveManagedBrowserExecutable } from "../packages/env/src/computer-browser-host.js";
import { ComputerUseService } from "../packages/env/src/computer-use.js";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { runBatchRead, runMainBrainBatch } from "../packages/hub/src/batch-read.js";
import { privateEntryIds, withoutPriorPrivateBatches } from "../packages/hub/src/builtin-memory-entries.js";
import { createCapabilityKernel } from "../packages/hub/src/capability-kernel.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { ComputerService } from "../packages/hub/src/computer/computer-service.js";
import { ComputerSurfaceRegistry } from "../packages/hub/src/computer/computer-surfaces.js";
import { handleExternalAgentPermission } from "../packages/hub/src/core/hub-confirmations.js";
import { handleLiveApproval } from "../packages/hub/src/http/push-routes.js";
import {
  PushPrivacyTracker, bindPushPrivacy, isPrivateTopicView, liveTaskPrivacy, markPushTopicPrivate,
} from "../packages/hub/src/push-privacy.js";
import { consumeApprovalRef, issueApprovalRef } from "../packages/hub/src/push-ticket-authorization.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { LiveTaskPublisher } from "../packages/hub/src/push-wiring.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { localBatchReads } from "../packages/hub/src/tools-history.js";
import { recordWorkCommitmentInTx } from "../packages/hub/src/work-continuity.js";
import { makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor, makeHealthBatch } from "./helpers/domain-fixtures.js";
import {
  allToolResults, createHubFixture, createScriptedModels, seedKuloTicket, sendAndWait, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, withSqliteDb } from "./helpers/temp-env.js";

describe("Wave 6A — guarded browser", () => {
  const query = { action:"read_all", rowRole:"listitem", fields:[{ key:"item", value:"text" }] } as const;
  const base = { tool:"browser", sessionId:"wave6", executionMode:"trusted" };
  const chrome = resolveManagedBrowserExecutable();
  it("rejects out-of-scope selectors, eval/evaluate RPCs, unbounded pages and duplicate fields", () => {
    expect(isComputerUseRequest({ ...base, ...query })).toBe(true);
    expect(isBrowserBatchReadOnly([{ ...query, fields:[...query.fields] }])).toBe(true);
    for (const bad of [
      { limit:301 }, { limit:0 }, { fields:[] }, { fields:[...query.fields,...query.fields] },
      { fields:[{ key:"x", value:"html" }] }, { fields:[{ key:"__proto__", value:"label" }] },
      { fields:[{ key:"x", role:"a[href]", value:"text" }] }, { rootRef:"#unscoped" },
      { action:"eval" }, { action:"evaluate" }, { javascript:"return 1" }, { cookie:true }, { localStorage:true },
    ]) {
      const step = { ...query, ...bad };
      expect(isComputerUseRequest({ ...base, ...step })).toBe(false);
      expect(isComputerUseRequest({ ...base, action:"batch", steps:[step] })).toBe(false);
    }
    expect(isComputerUseRequest({ ...base, action:"eval", code:"document.cookie" })).toBe(false);
    expect(isComputerUseRequest({ ...base, action:"evaluate", expression:"localStorage" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_browser", { action:"eval", code:"1+1" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_browser", { action:"evaluate", expression:"1+1" })).toBe(false);
  });

  it("passes the same fixed arguments through the unified read-only capability kernel", async () => {
    const seen: ComputerUseRequest[] = [];
    const env: EnvNodeDescriptor = makeEnvDescriptor({ id:"local", name:"Local Mac", capabilities:["agent-browser", "agent-browser-v2", "agent-desktop"] });
    const registry = new ComputerSurfaceRegistry({
      getEnvDescriptor: (id) => (id === env.id ? env : undefined),
      closeEnvSession: async () => {},
    });
    registerCleanup(() => registry.closeAll(false));
    const service = new ComputerService({
      registry, isEnabled: () => true, listEnvs: () => [env], getEnvDescriptor: (id) => (id === env.id ? env : undefined),
      localEnvId: env.id, getHubTrustMode: () => "sandboxed", getTopicTargetDeviceId: async () => undefined,
      requestComputerUse: async (_envId, req) => {
        seen.push(req);
        return { tool:"browser", action:req.action, platform:"linux", ok:true, data:{} };
      },
      markTicketDeviceStateTouched: async () => {}, redact: (s) => s,
    });
    const kernel = createCapabilityKernel({
      computer: {
        execute: (tool, args, c) => service.execute(tool, args, {
          scope: c.scope ?? "main", topicId: c.topicId ?? "root", conversationId: c.conversationId,
          readOnly: c.readOnly, actorId: "main:1",
        }),
      },
    });
    const ctx = { scope:"main" as const, conversationId:1, topicId:"root", readOnly:true };
    await kernel.browser(ctx, query);
    await kernel.browser(ctx, { action:"batch", steps:[{ ...query, rootRef:"@e1", limit:2 }] });
    expect(seen).toMatchObject([query, { action:"batch", steps:[{ ...query, rootRef:"@e1", limit:2 }] }]);
    await expect(kernel.browser(ctx, { action:"set-value", text:"x", ref:"e1" })).rejects.toMatchObject({ code:"capability_readonly" });
    await expect(kernel.browser(ctx, { action:"eval", code:"1+1" })).rejects.toMatchObject({ code:"invalid_arguments" });
    await expect(kernel.browser(ctx, { action:"evaluate", code:"1+1" })).rejects.toMatchObject({ code:"invalid_arguments" });
    expect(seen).toHaveLength(2);
  });

  const browser = async (html: (path: string) => string) => {
    const server = createServer((req,res) => {
      if (req.url === "/favicon.ico") return res.end();
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.end("<!doctype html><body>" + html(req.url!) + "</body>");
    });
    await new Promise<void>(ready => server.listen(0,"127.0.0.1",ready));
    registerCleanup(() => server.close());
    const url = "http://127.0.0.1:" + (server.address() as { port:number }).port;
    const service = new ComputerUseService({ rootDir:useTempDir(), browserEnabled:true, resolveBrowserExecutable:() => chrome });
    registerCleanup(() => service.close());
    const call = (action:string, args:object = {}) => service.request({ ...base, action, ...args } as ComputerUseRequest);
    return { call, open:(path:string) => call("open", { url:url + path }), url, service };
  };

  it.runIf(chrome.executablePath)("fills a login form with a user-provided password and scrubs the password from all results", async () => {
    const secret = "Kulo!Pass#987654";
    const { call, open } = await browser(() => `
      <form onsubmit="event.preventDefault(); const p = document.getElementById('pw').value; document.getElementById('out').textContent = 'Logged in as ' + document.getElementById('u').value + ' (' + p.length + ' chars)'; document.getElementById('echo').textContent = p;">
        <label>Username <input id="u" name="username" type="text"></label>
        <label>Password <input id="pw" name="password" type="password" autocomplete="current-password"></label>
        <button type="submit">Sign In</button>
      </form>
      <div id="out"></div>
      <div id="echo"></div>
    `);
    const opened = await open("/login");
    expect(opened.ok).toBe(true);
    const snapText = (opened.data as { snapshot:string }).snapshot;
    const refs = [...snapText.matchAll(/textbox .*?\[ref=(e\d+)\]/g)].map(m => m[1]!);
    expect(refs.length).toBeGreaterThanOrEqual(2);
    const userRef = refs[0]!;
    const passRef = refs[1]!;
    const submitRef = snapText.match(/button "Sign In" \[ref=(e\d+)\]/)![1]!;

    const filledUser = await call("fill", { ref:userRef, text:"alice" });
    expect(filledUser.ok).toBe(true);
    const snapAfterUser = await call("snapshot");
    expect(snapAfterUser.ok).toBe(true);
    const passRef2 = [...(snapAfterUser.data as { snapshot:string }).snapshot.matchAll(/textbox .*?\[ref=(e\d+)\]/g)][1]![1]!;

    const filledPass = await call("fill", { ref:passRef2, text:secret, returnSnapshot:true });
    expect(filledPass.ok).toBe(true);
    expect(JSON.stringify(filledPass)).not.toContain(secret);

    const submitRef2 = (filledPass.data as { snapshot:string }).snapshot.match(/button "Sign In" \[ref=(e\d+)\]/)?.[1] ?? submitRef;
    const submitted = await call("click", { ref:submitRef2 });
    expect(submitted.ok).toBe(true);
    expect(JSON.stringify(submitted)).not.toContain(secret);
    const bodyText = await call("get-text");
    expect(bodyText.ok).toBe(true);
    expect(JSON.stringify(bodyText)).toContain("Logged in as alice (16 chars)");
    // Batch fill + read must also scrub the secret from echoed DOM text / get-text / read_all
    const opened2 = await open("/login");
    const snap2 = (opened2.data as { snapshot:string }).snapshot;
    const [u2, p2] = [...snap2.matchAll(/textbox .*?\[ref=(e\d+)\]/g)].map(m => m[1]!);
    const s2 = snap2.match(/button "Sign In" \[ref=(e\d+)\]/)![1]!;
    const batch = await call("batch", { snapshotMode:"compact", steps:[
      { action:"fill", ref:u2!, text:"bob" },
      { action:"fill", ref:p2!, text:secret },
      { action:"click", ref:s2 },
      { action:"get-text" },
    ] });
    expect(batch.ok).toBe(true);
    expect(JSON.stringify(batch)).toContain("Logged in as [input omitted] (16 chars)");
    expect(JSON.stringify(batch)).not.toContain(secret);
    expect(JSON.stringify(batch)).toContain("[input omitted]");
    void passRef;
  }, 60_000);

  it.runIf(chrome.executablePath)("allows pages with credential fields, scopes read_all roots, and supports ordinary inputs", async () => {
    const { call, open } = await browser(path => {
      if (path === "/with-shadow-pw") {
        return `<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML='<input type="password">'</script><p>Public Info</p>`;
      }
      return `<input name="query" oninput="document.querySelector('li').textContent=this.value">
        <ul aria-label="FirstList"><li>One</li></ul><ul aria-label="SecondList"><li>Two</li></ul>`;
    });
    const shadowOpen = await open("/with-shadow-pw");
    expect(shadowOpen.ok).toBe(true);
    expect(await call("get-text")).toMatchObject({ ok:true, data:{ text:expect.stringContaining("Public Info") } });
    expect((await open("/plain")).ok).toBe(true);
    const snap = await call("snapshot", { mode:"compact" });
    const text = (snap.data as { snapshot:string }).snapshot;
    const rootRef = text.match(/list "FirstList" \[ref=(e\d+)\]/)?.[1] ?? text.match(/- list .*?\[ref=(e\d+)\]/)?.[1];
    if (rootRef) {
      expect(await call("read_all", { ...query, rootRef })).toMatchObject({ ok:true, data:{ rows:[{item:"One"}] } });
    }
    const ref = text.match(/textbox .*?\[ref=(e\d+)\]/)![1]!;
    expect((await call("batch", { steps:[{action:"set-value", ref, text:"sample"}, {action:"type", ref, text:"42"}] })).ok).toBe(true);
    expect(await call("read_all", query)).toMatchObject({ ok:true, data:{rows:[{item:"sample42"},{item:"Two"}]} });
  }, 60_000);

  it.runIf(chrome.executablePath)("self-heals stale refs with a fresh snapshot without invoking handoff", async () => {
    const { call, open } = await browser(() => `<canvas></canvas>
      <button onclick="this.textContent='Paused'">Play</button>
      <button>Bell</button><button>Fish</button><button>Hop</button>`);
    const opened = await open("/preview");
    expect(opened.ok).toBe(true);
    const ref = (result: typeof opened, role: string) =>
      (result.data as { snapshot:string }).snapshot.match(new RegExp("- " + role + " .*?\\[ref=(e[0-9]+)\\]"))![1]!;
    const first = ref(opened, "button");
    const clicked = await call("click", { ref: first });
    expect(clicked).toMatchObject({ ok:true, data:{ snapshot:expect.stringContaining("Paused") } });
    const stale = await call("click", { ref: "e999" });
    expect(stale).toMatchObject({ ok:false, error:{ code:"REF_STALE" }, data:{ refStale:true, snapshot:expect.stringContaining("Paused") } });
    expect(JSON.stringify(stale)).not.toContain("handoffRequired");
    expect(await call("get-text")).toMatchObject({ ok:true, data:{ text:expect.stringContaining("Paused") } });
  }, 60_000);

  it.runIf(chrome.executablePath)("paginates real DOM rows by bytes and count and invalidates after structure changes and navigation", async () => {
    const { call, open, url } = await browser(path => `<button onclick="document.querySelector('li').remove()">Delete</button>
      <ul>${Array.from({length:345}, (_,i) => `<li><a href="/${i}" aria-label="label${i}">${path === "/big" ? "例".repeat(250) : "v"}${i}</a></li>`).join("")}</ul>`);
    const page = async (args:object = {}) => {
      const result = await call("read_all", { ...query, ...args });
      expect(result.ok).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32 * 1024);
      return result.data as { rows:{item:string}[]; cursor?:string; truncated:boolean };
    };
    const opened = await open("/small");
    const ref = (opened.data as { snapshot:string }).snapshot.match(/button .*?\[ref=(e\d+)\]/)![1]!;
    expect((await page()).rows).toHaveLength(100);
    const full = await page({limit:300});
    expect(full.rows).toHaveLength(300);
    expect(full.truncated).toBe(true);
    const more = await page({cursor:full.cursor});
    expect(more.rows).toHaveLength(45);
    expect(more.rows[0]?.item).toBe("v300");
    expect(more.truncated).toBe(false);
    const link = { ...query, fields:[{key:"url",role:"link",value:"href"},{key:"name",role:"link",value:"label"}], limit:1 };
    const batch = await call("batch", { steps:[link], returnSnapshot:false });
    expect(batch).toMatchObject({ ok:true, data:{ steps:[{ data:{ rows:[{url:url+"/0",name:"label0"}] } }] } });
    await call("click", { ref, returnSnapshot:false });
    const stale = { ok:false, error:{code:"INVALID_CURSOR"} };
    expect(await call("read_all", {...query, cursor:full.cursor})).toMatchObject(stale);
    const another = await page();
    await open("/big");
    expect(await call("read_all", {...query, cursor:another.cursor})).toMatchObject(stale);
    const large = await page({limit:300});
    expect(large.rows.length).toBeGreaterThan(0);
    expect(large.rows.length).toBeLessThan(100);
    expect(large.rows.at(-1)?.item).toBe("例".repeat(250) + (large.rows.length - 1));
    expect((await page({ cursor:large.cursor })).rows[0]?.item).toBe("例".repeat(250) + large.rows.length);
  }, 60_000);
});

const archive6 = "kulo_tool_output_read", health6 = "kulo_apple_health";
const read6 = 'tools.kulo_tool_output_read({archive_id:"sample"})';
const batch6 = (code: string, access: Partial<Parameters<typeof runBatchRead>[1]> = {}, sources = [archive6]) =>
  runBatchRead({ code, sources }, {
    authorityStamp: "current", markPrivateHealth() {}, authorize: async () => true, redact: s => s,
    read: async () => ({ text: "safe" }), record() {}, ...access,
  });
describe("Wave 6 / local QuickJS", () => {
  it("computes on supplied values with no sources, tools or data grants", async () => {
    const authorize = vi.fn(async (name: string) => name === "kulo_batch_read");
    const read = vi.fn(), markPrivateHealth = vi.fn(), record = vi.fn();
    const result = await batch6(`
      const minutes = (a, b) => (Date.parse(b) - Date.parse(a)) / 60000;
      return [
        minutes("2026-01-10T12:54Z", "2026-01-10T13:57Z"),
        minutes("2026-01-10T23:54Z", "2026-01-11T00:07Z"),
        minutes("2026-01-10T23:54-05:00", "2026-01-11T13:07+08:00"),
        Object.keys(tools), typeof fetch, typeof process, typeof require, typeof WebSocket
      ];
    `, { authorize, read, markPrivateHealth, record }, []);
    expect(result.result).toMatchObject({ ok: true, value: [63, 13, 13, [], "undefined", "undefined", "undefined", "undefined"] });
    expect(result.privacy).toMatchObject({ privateContext: false, privateHealth: false, excludeFromMemory: false });
    expect(authorize.mock.calls.map(([name]) => name)).toEqual(["kulo_batch_read", "kulo_batch_read"]);
    expect(markPrivateHealth).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith([]);
    expect((await batch6(`return await ${read6}`, { authorize, read }, [])).result).toMatchObject({ code: "BATCH_EXECUTION_FAILED" });
    expect(read).not.toHaveBeenCalled();
    const cut = await batch6('return "界".repeat(30000)', { authorize }, []);
    expect(cut.result).toMatchObject({ ok: true, truncated: true });
    expect(Buffer.byteLength(JSON.stringify(cut.result))).toBeLessThanOrEqual(24576);
  });
  it("allows source-free ACP computation without an archive and checks the foreground grant before and after execution", async () => {
    const input = { code: "return 6 * 7", sources: [] };
    expect(validateMainBrainToolArguments("kulo_batch_read", input)).toBe(true);
    expect(validateMainBrainToolArguments("kulo_batch_read", { ...input, sources: [health6] })).toBe(false);
    const turn = { markPrivateHealth: vi.fn(), batchForeground: true, topicId: "root", conversationId: 1, envId: "local",
      inputEntryIds: [1], enabledTools: ["kulo_batch_read"], scopedTools: ["kulo_batch_read"] };
    const grant = vi.fn(async () => turn);
    const run = () => runMainBrainBatch(input, turn, grant, t => t);
    expect(await run()).toMatchObject({ ok: true, value: 42 });
    expect(grant).toHaveBeenCalledTimes(2);
    grant.mockResolvedValueOnce({ ...turn, scopedTools: [] });
    expect(await run()).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    expect(grant).toHaveBeenCalledTimes(3);
    for (const revoked of [{ enabledTools: [] }, { scopedTools: [] }, { batchForeground: false }, { inputEntryIds: [2] }]) {
      grant.mockResolvedValueOnce(turn).mockResolvedValueOnce({ ...turn, ...revoked });
      expect(await run()).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    }
    expect(await runMainBrainBatch({ code: input.code }, turn, grant, t => t)).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    expect(turn.markPrivateHealth).not.toHaveBeenCalled();
    turn.batchForeground = false;
    expect(await run()).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
  });
  it("discovers the no-source option in a foreground Durable turn and completes a calculation in one call", async () => {
    const seen: string[] = [];
    const fx = await createHubFixture({ orchestrator: (req, { index }) => {
      seen.push(toolResultText(allToolResults(req).at(-1)));
      if (!index) return toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 });
      if (index === 1) return toolTurn("kulo_batch_read", { sources: [], code: "return 13 * 60 + 57 - (12 * 60 + 54)" });
      return "63 分钟";
    } });
    await sendAndWait(fx.hub, "12:54 到 13:57 隔多久？");
    expect(seen.at(-1)).toContain('"value":63');
    expect(seen).toHaveLength(3);
    const { entries } = await fx.hub.rootConversation.context(BACKGROUND_CONTEXT);
    expect(JSON.stringify(entries)).not.toContain("local-batch");
    expect(privateEntryIds(entries).size).toBe(0);
  });
  it("projects one sanitized DTO, preserves integer precision and drops logs, thrown data and store writes", async () => {
    const code = `store("x","retained"); console.log("noisy"); text("raw"); return await ${read6}`;
    const result = await batch6(code, {
      read: async () => ({ text: "raw", id: 900719925474099312345n, counter: 2 ** 64, data: "raw", nested: { details: "hidden", structuredOutput: "leak" } }),
      redact: t => t.replaceAll("raw", "clean"),
    });
    expect(result.result).toMatchObject({ ok: true, value: { text: "clean", id: "900719925474099312345", counter: "18446744073709551616", nested: {} } });
    expect(JSON.stringify(result)).not.toMatch(/noisy|raw|retained|hidden|leak/);
    expect((await batch6('return [load("x"),typeof fetch,typeof process,typeof require,"kulo_batch_read" in tools]')).result)
      .toMatchObject({ value: [null, "undefined", "undefined", "undefined", false] });
    expect((await batch6('return await tools.kulo_batch_read({})')).result).toMatchObject({ code: "BATCH_EXECUTION_FAILED" });
    expect((await batch6('throw Error("private stack")')).result).toEqual({ ok: false, code: "BATCH_EXECUTION_FAILED" });
    expect((await batch6(' '.repeat(16381)+'//你')).result).toEqual({ ok: false, code: "BATCH_INVALID_ARGUMENTS" });
  });
  it("limits concurrent reads to two, permits a graceful break and terminates floods", async () => {
    let active = 0, peak = 0;
    const record = vi.fn(), read = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return { ok: true };
    });
    const output = await batch6(`const a=await Promise.all(Array.from({length:8},()=>${read6}));return [a.length,await ${read6}]`, { record, read });
    expect(output.result).toMatchObject({ ok: true, value: [8, { ok: false, code: "BATCH_LIMIT_EXCEEDED" }] });
    expect(peak).toBe(2);
    expect(read).toHaveBeenCalledTimes(8);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toHaveLength(8);
    expect((await batch6(`while(true) await ${read6};`)).result).toEqual({ ok: false, code: "BATCH_LIMIT_EXCEEDED" });
  });
  it("bounds both sides of the bridge and preserves complete array items", async () => {
    const bytes = [1024 * 1024, 900000, 900000, 400000];
    const r = await batch6(`const a=[]; for(let i=0;i<4;i++){let x=await ${read6};a.push(x.code || x.text.length)}return a`,
      { read: async () => ({ text: "a".repeat(bytes.shift()!) }) });
    expect(r.result).toMatchObject({ value: ["BATCH_LIMIT_EXCEEDED", 900000, 900000, "BATCH_LIMIT_EXCEEDED"] });
    const cut = await batch6('return Array.from({length:80},(_,i)=>({i,text:"界".repeat(1000)}))');
    expect(cut.result).toMatchObject({ ok: true, truncated: true, originalItems: 80, nextOffset: 8 });
    expect(Buffer.byteLength(JSON.stringify(cut.result))).toBeLessThanOrEqual(24576);
  });
  it("terminates spinning jobs, memory exhaustion and late callbacks and continues in a fresh VM", async () => {
    const started = performance.now();
    expect((await batch6("while(true){}", {}, [])).result).toMatchObject({ code: "BATCH_TIMEOUT" });
    expect(performance.now() - started).toBeLessThan(5100);
    expect((await batch6("return new ArrayBuffer(64 * 1024 * 1024)", {}, [])).result).toMatchObject({ code: "BATCH_EXECUTION_FAILED" });
    const abort = new AbortController();
    const r = await batch6(`return await ${read6}`, {
      signal: abort.signal, read: async () => { abort.abort(); return { text: "late" }; },
    });
    expect(r.result).toEqual({ ok: false, code: "BATCH_CANCELLED" });
    expect((await batch6("return 3")).result).toMatchObject({ value: 3 });
  }, 10000);
  it("taints before authorization, preserves taint on empty, denied and failed reads and rejects revoked deliveries", async () => {
    for (const mode of ["empty", "failed", "denied", "revoked"]) {
      const order: string[] = [];
      const r = await batch6('return await tools.kulo_apple_health({action:"status"})', {
        markPrivateHealth: () => { order.push("private"); },
        authorize: async () => {
          order.push("authorize");
          return mode !== "denied" && !(mode === "revoked" && order.includes("read"));
        },
        read: async () => { order.push("read"); if (mode === "failed") throw Error("private error"); return []; },
      }, [health6]);
      expect(order[0]).toBe("private");
      expect(r.privacy).toMatchObject({ privateContext: true, privateHealth: true, excludeFromMemory: true });
      if (mode === "denied" || mode === "revoked") expect(r.result).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
      expect(JSON.stringify(r)).not.toContain("private error");
    }
  });
  it("rechecks MCP scope on every read and never opens private data to ACP or background runs", async () => {
    const output = { read: vi.fn(async () => ({ text: "ok" })) };
    const turn = { output, markPrivateHealth: vi.fn(), batchForeground: true, conversationId: 1, envId: "local",
      inputEntryIds: [1], enabledTools: ["kulo_batch_read", archive6] };
    const auth = vi.fn(async () => turn);
    const run = (sources = [archive6]) => runMainBrainBatch({ sources, code: `return [await ${read6},await ${read6}]` }, turn as never, auth as never, t => t);
    expect(await run()).toMatchObject({ ok: true });
    expect(auth.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(await run([])).toMatchObject({ code: "BATCH_EXECUTION_FAILED" });
    expect(await run([health6])).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    expect(turn.markPrivateHealth).toHaveBeenCalledOnce();
    auth.mockResolvedValueOnce({ ...turn, enabledTools: ["kulo_batch_read"] });
    expect(await run()).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    turn.batchForeground = false;
    expect(await run()).toMatchObject({ code: "BATCH_ACCESS_DENIED" });
    expect(output.read).toHaveBeenCalledTimes(2);
  });
  it("charges repeated failed subcalls once per script across a single MCP turn", async () => {
    const read = vi.fn(async () => { throw new Error("private failure"); });
    const turn = {
      output: { read }, markPrivateHealth: vi.fn(), batchForeground: true, conversationId: 1, envId: "local",
      inputEntryIds: [1], enabledTools: ["kulo_batch_read", archive6],
    };
    const authorizeToolCall = vi.fn(async () => turn);
    const dispatch = createMainBrainMcpDispatcher({ authorizeToolCall, redact: (s: string) => s } as never);
    const invoke = () => dispatch({
      name: "kulo_batch_read", scopeKind: "main", conversationId: 1, envId: "local", turnToken: "foreground",
      args: { code: `await ${read6};return await ${read6}` },
    } as never);
    for (let i = 0; i < 12; ++i) expect(await invoke()).toMatchObject({ value: { code: "BATCH_READ_FAILED" } });
    expect(await invoke()).toMatchObject({ value: { code: "runaway_action_blocked" } });
    expect(read).toHaveBeenCalledTimes(24);
    authorizeToolCall.mockResolvedValueOnce({ ...turn, detached: true, relayRequestId: "kulo:relay:review:1" } as typeof turn);
    await expect(invoke()).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(24);
  });
  it("releases private results only to the current on-device Durable generation", async () => {
    const seen: string[] = [];
    let failed: boolean | undefined;
    const fx = await createHubFixture({ orchestrator: (req, { index }) => {
      seen.push(toolResultText(allToolResults(req).at(-1)));
      if (!index) return toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 });
      if (index === 1) return toolTurn("kulo_batch_read", {
        sources: ["kulo_status"], code: 'const a=await tools.kulo_status({action:"agenda"});return {sum:a.items.length,probe:"private"+"-output"}',
      });
      failed = allToolResults(req).at(-1)?.isError;
      return "finished";
    } });
    await sendAndWait(fx.hub, "Read my agenda");
    const { entries } = await fx.hub.rootConversation.context(BACKGROUND_CONTEXT);
    expect(seen.at(-1)).toContain("private-output");
    expect(failed).toBe(false);
    expect(JSON.stringify(entries)).not.toContain("private-output");
    expect(JSON.stringify(entries)).toContain("local-batch");
    expect(privateEntryIds(entries).size).toBeGreaterThan(2);
  });

  it("also protects a prior private turn when only its receipt survives projection", () => {
    const messages = [
      { role: "user", content: "ordinary", timestamp: 1 },
      { role: "user", content: "private", timestamp: 2 },
      { role: "toolResult", toolName: "kulo_batch_read", details: { privateContext: true }, content: [], toolCallId: "prior", isError: false, timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "private answer" }], timestamp: 4 },
      { role: "user", content: "current", timestamp: 5 },
    ];
    expect(withoutPriorPrivateBatches(messages as never)).toEqual([messages[0], messages[4]]);
  });
  it("keeps unrelated turns but drops private answers, scripts and subsequent tool requests", async () => {
    const requests: string[] = [];
    const fx = await createHubFixture({ orchestrator: (req, { index }) => {
      requests.push(JSON.stringify(req.messages));
      if (index === 1) return toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 });
      if (index === 2) return toolTurn("kulo_batch_read", { sources: ["kulo_status"], code: 'return "sensitive"+"-result"' });
      if (index === 3) return toolTurn("web_search", { query: "private-followup" });
      return "done";
    } });
    await sendAndWait(fx.hub, "Ordinary unrelated context");
    await sendAndWait(fx.hub, "Private agenda marker");
    expect(requests[3]).toContain("sensitive-result");
    expect(JSON.stringify((await fx.hub.rootConversation.context(BACKGROUND_CONTEXT)).entries)).not.toContain("private-followup");
    await sendAndWait(fx.hub, "Continue with ordinary context");
    expect(requests.at(-1)).toContain("Ordinary unrelated context");
    expect(requests.at(-1)).not.toMatch(/Private agenda marker|sensitive-result|private-followup/);
  });
  it("denies a private read before entering the VM on a remote Durable route", async () => {
    const seen: string[] = [];
    let failed: boolean | undefined;
    const { models } = createScriptedModels({ orchestrator: (req, { index }) => {
      seen.push(toolResultText(allToolResults(req).at(-1)));
      if (!index) return toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 });
      if (index === 1) return toolTurn("kulo_batch_read", { sources: ["kulo_status"], code: 'return "private"+"-output"' });
      failed = allToolResults(req).at(-1)?.isError;
      return "done";
    } });
    const original = models.getModel.bind(models);
    vi.spyOn(models, "getModel").mockImplementation((provider, id) => {
      const m = original(provider, id);
      return m && { ...m, baseUrl: "https://remote.invalid" };
    });
    const fx = await createHubFixture({ models });
    await sendAndWait(fx.hub, "Read my agenda");
    expect(seen.at(-1)).toContain("BATCH_ACCESS_DENIED");
    expect(failed).toBe(true);
    expect(seen.join("")).not.toContain("private-output");
  });
});

describe("Wave 6 local batch sources", () => {
  it("aggregates only granted ledger rows, confirmed items, local FTS and Health without retrieval calls, citations or access writes", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const { harness, rootConversation, assistantLedger: ledger, appleHealth: health } = hub;
    const memory = hub.memoryRuntime.builtinMemory, conversationId = Number(rootConversation.id), now = Date.now();
    const redact = (t: string) => t;
    const host = { conversationId, ctx: BACKGROUND_CONTEXT, harness, memory, ledger, health, redact, readArchive: vi.fn() };
    const read = (name: string, args: Record<string, unknown>) => localBatchReads[name]!.read(host, args);
    await harness.commit(async tx => {
      const doc = await tx.doc(AssistantDoc);
      doc.lark = { enabled: true, selectedProfiles: ["office"] };
      doc.spark = { enabled: true };
      const text = "Polaris booking at the river";
      await tx.appendEntry(KuloUserEntry, rootConversation.id, {
        data: { text, kuloContentVersion: 1, createdAt: now, attachments: [], projectScope: null },
        model: [{ role: "user", content: text, timestamp: now }],
      });
      const base = { conversationId, topicId: "root", actor: "user" as const, recordedAt: now };
      await recordWorkCommitmentInTx(tx, { ...base, epistemic: "confirmed", summary: "book" });
      await recordWorkCommitmentInTx(tx, { ...base, epistemic: "inferred", evidenceRefs: ["e"], summary: "guess" });
    }, BACKGROUND_CONTEXT);
    await health.updateConfig({ enabled: true, aiAccessEnabled: true });
    const localDate = new Date(now).toISOString().slice(0, 10);
    await health.ingest("test", makeHealthBatch({ enabledCategories: ["activity"], dailyMetrics: [{
      localDate, metric: "steps", category: "activity", unit: "count", sum: 3256, sampleCount: 1, timezone: "UTC", computedAt: now,
    }] }));
    const appId = "lark:office";
    const { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({ driverId: "lark-cli", events: [
      makeConnectorEvent({ appId, nativeEventId: "lark:cal:one", title: "Review", occurredAt: now + 3000 }),
      makeConnectorEvent({ appId: "lark:hidden", nativeEventId: "lark:cal:two", title: "Hidden" }),
      makeConnectorEvent({ appId, body: "Please review" }),
    ] }), redact);
    const mail = await ledger.ingestBatch("local", makeConnectorBatch({ driverId: "spark-mail", events: [
      makeConnectorEvent({ appId: "spark", body: "mail body", appLabel: "Spark" }),
    ] }), redact);
    for (const row of [inserted[2]!, mail.inserted[0]!]) await ledger.recordDigest({
      appId: row.appId, appLabel: row.appLabel, eventIds: [row.id], category: "work", createdAt: now,
      urgency: "normal", digest: "Review reminder", situationKey: "topic", disposition: "archive",
    }, redact);
    await memory.store.retain({ callerRole: "router", bank: "private", scopeKind: "global", source: "tool",
      sourceId: "wave6", evidenceLevel: "user_decision", category: "fact", content: "Polaris at noon" });
    await memory.history.drain();
    const noNetwork = [
      vi.spyOn(hub.larkConnector, "listChats"), vi.spyOn(hub.larkConnector, "status"), vi.spyOn(hub.larkConnector, "syncNow"),
      vi.spyOn(hub.larkConnector, "readChat"), vi.spyOn(hub.larkConnector, "searchMessages"), vi.spyOn(hub.sparkMail, "invokeRead"),
      vi.spyOn(memory.rawRag, "embedQueryForRecall"), vi.spyOn(memory.rawRag, "rerankMemoryHits"),
      vi.spyOn(memory.rawRag, "enhanceHistoryHits"), vi.spyOn(memory.history, "schedule"), vi.spyOn(memory.history.index, "link"),
    ];
    const rag = vi.spyOn(memory.rawRag, "isEnabled").mockReturnValue(true);
    const count = () => withSqliteDb(memory.store.dbPath, db => db.prepare("SELECT access_count,last_accessed_at FROM memories").all(), true);
    const before = count();
    const sources = ["kulo_apple_health", "kulo_assistant_digests", "kulo_history_search", "kulo_memory_recall", "kulo_status"];
    const result = await runBatchRead({ sources, code: `
      const calendar = await tools.kulo_assistant_digests({kind:"calendar"});
      const messages = await tools.kulo_assistant_digests({kind:"messages"});
      const mail = await tools.kulo_assistant_digests({kind:"mail"});
      const commitments = await tools.kulo_status({action:"agenda",kind:"commitments"});
      const metrics = await tools.kulo_apple_health({action:"summary",date:"${localDate}"});
      const history = await tools.kulo_history_search({query:"Polaris"});
      const memory = await tools.kulo_memory_recall({query:"Polaris"});
      return { calendar, mail, steps: metrics.dailyMetrics[0].sum, commitments: commitments.items.map(i=>i.title),
        total: messages.digests.length + history.matches.length + memory.results.length };
    ` }, { read, redact, authorize: async () => true, authorityStamp: "test", markPrivateHealth: vi.fn(), record: vi.fn() });
    rag.mockRestore();
    expect(result.result).toMatchObject({ ok: true, value: {
      steps: 3256, total: 3, commitments: ["book"],
      calendar: { coverage: "partial", events: [{ title: "Review" }], freshness: { lastSyncAt: null }, missing: expect.arrayContaining(["end_time"]) },
      mail: { coverage: "partial", digests: [{ digest: "Review reminder" }], missing: expect.arrayContaining(["full_body"]) },
    } });
    expect(JSON.stringify(result)).not.toMatch(/mail body|Hidden/);
    expect(count()).toEqual(before);
    expect(await read("kulo_assistant_event_read", { event_ids: [mail.inserted[0]!.id, inserted[2]!.id] }))
      .toMatchObject({ events: [{ excerpt: "Please review" }], missing: true });
    for (const spy of noNetwork) expect(spy).not.toHaveBeenCalled();
    await harness.commit(async tx => { (await tx.doc(AssistantDoc)).spark = { enabled: false }; }, BACKGROUND_CONTEXT);
    expect(await read("kulo_assistant_digests", { kind: "mail" })).toMatchObject({ coverage: "unavailable", digests: [] });
    expect(localBatchReads.kulo_status!.valid({ action: "write" })).toBe(false);
    expect(localBatchReads.kulo_apple_health!.valid({ action: "summary", envId: "remote" })).toBe(false);
    expect(localBatchReads.kulo_memory_recall!.valid({ query: "a", localReadOnly: false })).toBe(false);
  });
});

describe("Wave 6 approval authority", () => {
  it("rechecks the Assistant revision and recomputes the payload before the execution claim", async () => {
    const { hub } = await createHubFixture();
    const item = await hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "mail-review", sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Mail", title: "Review", summary: "Draft",
      pendingAction: { actionId: "draft-5", kind: "spark_create_draft", label: "OK", targetLabel: "example", previewText: "body",
        driverId: "spark-mail", operation: "create_draft", params: { body: "original" } },
    });
    const { actionRevision, payloadHash } = item.pendingAction!;
    const confirm = (revision = actionRevision!, hash = payloadHash!) => hub.deliverClientMessage({
      type: "assistant.item_action", action: "confirm_action", itemId: item.id, expectedRevision: item.revision,
      expected: { actionRevision: revision, payloadHash: hash },
    });
    const conflict = { code: "assistant_item_conflict" };
    await expect(confirm(actionRevision! + 1)).rejects.toMatchObject(conflict);
    await expect(confirm(actionRevision!, "0".repeat(64))).rejects.toMatchObject(conflict);
    await hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).items.find(i => i.id === item.id)!.pendingAction!.params.body = "tampered";
    }, BACKGROUND_CONTEXT);
    await expect(confirm()).rejects.toMatchObject(conflict);
  });

  async function challenge() {
    const { hub, stateDir, localEnvRoot } = await createHubFixture({ enableLocalEnv: true, orchestrator: () => "OK" });
    await sendAndWait(hub, "Review the project documentation");
    const cid = Number(hub.rootConversation.id);
    const source = (await hub.rootConversation.entries({}, 25, undefined, BACKGROUND_CONTEXT)).items.find(e => e.kind === "kulo.user")!;
    const permission: ExternalAgentPermission = {
      id: "read-1", title: "Read README.md", toolKind: "read", verifiedReadPath: "README.md", operationHash: "a".repeat(64),
      choices: [{ id: "no", label: "Decline", kind: "reject_once" }, { id: "yes", label: "Allow", kind: "allow_once" }],
    };
    const ticketId = "T-APPROVAL";
    await seedKuloTicket(hub, "local", ticketId, {
      workspaceDir: localEnvRoot, workerConversationId: 999, status: "running", startedRunningAt: Date.now() - 20_000,
      originConversationId: cid, originTopicId: "root", agentAssignment: { agentId: "worker", source: "manual", sourceEntryId: Number(source.id) },
      externalExecution: { binding: { kind: "acp", envId: "local" }, runId: "run-abc", pendingPermissions: [permission] },
    });
    await handleExternalAgentPermission(hub, { ticketId, runEpoch: 1, mode: "ask_user", permissionId: permission.id }, { conversationId: cid, callId: "ask-1" });
    const devices = { hubId: "hub", androidApprovalGeneration: () => "generation-1" };
    const privacy = new PushPrivacyTracker({ stateDir });
    const issue = () => issueApprovalRef(hub, devices, "phone", ticketId, 1, privacy);
    const ref = await issue();
    expect(ref).toBeDefined();
    const consume = (decision: "allow_once" | "reject_once" = "allow_once", who = "phone") =>
      consumeApprovalRef(hub, devices, who, ref!.id, decision, privacy);
    const change = (overrides: Partial<ExternalAgentPermission>, epoch = 1) => hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.runEpoch = epoch;
      t.externalExecution!.pendingPermissions = [{ ...permission, ...overrides }];
    }, BACKGROUND_CONTEXT);
    const request = vi.spyOn(hub.envManager, "requestExternalAgent").mockResolvedValue({
      type: "run", run: { id: "run-abc", taskId: ticketId, runEpoch: 1, kind: "acp", state: "running", text: "", events: [], permissions: [], nextSequence: 1 },
    });
    return { hub, devices, privacy, issue, ref: ref!, consume, change, request, permission, ticketId };
  }
  const stale = { code: "approval_expired" };
  it("binds the paired Android identity for 60 seconds and rejects stale or changed operations", async () => {
    const { devices, issue, ref, consume, change, request } = await challenge();
    expect(await issue()).toEqual(ref);
    await expect(consume("allow_once", "another-phone")).rejects.toMatchObject(stale);
    devices.androidApprovalGeneration = () => "rotated";
    await expect(consume()).rejects.toMatchObject(stale);
    devices.androidApprovalGeneration = () => "generation-1";
    await change({}, 2);
    await expect(consume()).rejects.toMatchObject(stale);
    await change({ operationHash: "b".repeat(64) });
    await expect(consume()).rejects.toMatchObject(stale);
    await change({});
    const clock = vi.spyOn(Date, "now").mockReturnValue(ref.expiresAt);
    try { await expect(consume()).rejects.toMatchObject(stale); } finally { clock.mockRestore(); }
    expect(request).not.toHaveBeenCalled();
  });
  it("never routes writes, grants, unknown actions or tainted tickets through the shortcut", async () => {
    const { change, consume, issue, request, privacy, ticketId, permission } = await challenge();
    for (const override of [
      { toolKind: "edit" }, { toolKind: "execute", command: "git revert HEAD" },
      { toolKind: "send_message" }, { toolKind: "other" }, { verifiedReadPath: ".env" },
      { title: "Read health" }, { choices: permission.choices.map(c => ({ ...c, kind: "allow_always" })) },
    ]) {
      await change(override);
      expect(await issue()).toBeUndefined();
      await expect(consume()).rejects.toMatchObject(stale);
    }
    await change({});
    privacy.markTicketPrivate(ticketId);
    await expect(consume("reject_once")).rejects.toMatchObject(stale);
    expect(request).not.toHaveBeenCalled();
  });
  it("accepts only the authenticated Android connector and an opaque reference plus one decision", async () => {
    const { hub, devices, privacy, ref, request } = await challenge();
    const url = new URL("https://hub.invalid/api/live/approval");
    const body = { approvalRef: ref.id, decision: "allow_once" }, sendJson = vi.fn();
    const auth = { principalId: "phone", isTrustedMobilePeer: true, isVerifiedMobileConnector: true, authSource: "bearer" };
    const post = (authority = auth, proposal = body) => handleLiveApproval({
      hub, pathname: url.pathname, parsedUrl: url, req: { method: "POST" }, res: {}, authority: auth, requestAuthority: () => authority,
      readJsonObject: async () => proposal, sendJson,
    } as never, devices as never, privacy);
    await expect(post({ ...auth, isVerifiedMobileConnector: false })).rejects.toMatchObject({ status: 403 });
    await expect(post(auth, { ...body, decision: "allow_always" })).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
    await post();
    expect(sendJson).toHaveBeenCalledWith({}, 200, { ok: true, status: "confirmed" });
    expect(request).toHaveBeenCalledWith("local", expect.objectContaining({ operation: "respond", choiceId: "yes" }));
  });
  it("settles exactly once with the protocol choice id and never replays unknown outcomes", async () => {
    const { consume, request } = await challenge();
    const replies = await Promise.all([consume("reject_once"), consume("reject_once")]);
    expect(replies.some(r => r.status === "confirmed")).toBe(true);
    expect(request.mock.calls.filter(([, op]) => op.operation === "respond")).toEqual([["local", {
      operation: "respond", runId: "run-abc", permissionId: "read-1", choiceId: "no", operationHash: "a".repeat(64),
    }]]);
    await expect(consume()).rejects.toMatchObject(stale);
    const lost = await challenge();
    lost.request.mockRejectedValueOnce(new Error("lost response"));
    expect((await lost.consume()).status).toBe("unknown");
    expect(await lost.consume()).toMatchObject({ deduplicated: true, status: "unknown" });
    expect(lost.request).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 6C foreground live task projection", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "kulo-w6-live-"));
    const tracker = new PushPrivacyTracker({ stateDir: dir });
    const ticket = {
      id: "real-ticket-id", runEpoch: 4, status: "running", title: "not for lock screen",
      workerConversationId: 2, commandId: "test", createdAt: Date.now() - 60_000, startedRunningAt: Date.now() - 14_000,
      originTopicId: "root", originConversationId: 1, agentAssignment: { sourceEntryId: 41 },
      externalExecution: { pendingPermissions: [] as { id: string }[], userPromptedPermissions: [] as string[] },
    };
    const entry = { kind: "kulo.user", id: 41, conversationId: 1, data: { text: "Review the release", requestId: "owner" } };
    const doc = {
      tickets: { [ticket.id]: ticket }, conversationToTicket: {}, conversationToTopic: { "1": "root" },
      topics: { root: { id: "root", title: "not for lock screen", conversationId: 1, origin: "user", collaboration: { kind: "direct", members: ["kulo"] } } },
      sessions: {}, revisions: { model: 1 }, model: { provider: "fixture", modelId: "fixture" },
    };
    const tx = { doc: async () => doc, entry: async () => entry };
    const harness = { commit: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
    return { tracker, harness, dir, doc, entry, ticket, tx, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("verifies foreground origin and keeps failed batch and inherited privacy scoped to the actual root turn", async () => {
    const { tracker, harness, dir, doc, entry, ticket, tx, dispose } = setup();
    const check = (extra = {}) => liveTaskPrivacy(tx as never, { ...ticket, ...extra } as never, tracker);
    try {
      expect(await check()).toBeUndefined();
      ticket.startedRunningAt -= 2_000;
      expect(await check()).toBe("public_status");
      doc.topics.root.collaboration.members = ["private-member"];
      expect(await check()).toBe("restricted");
      doc.topics.root.collaboration.members = ["kulo"];
      expect(await check({ schedule: { executeAt: 1 } })).toBeUndefined();
      expect(await check({ parentTicketId: "internal" })).toBeUndefined();
      doc.topics.root.origin = "proactive";
      expect(await check()).toBeUndefined();
      doc.topics.root.origin = "user";
      entry.data.requestId = "kulo:main-checkin:day";
      expect(await check()).toBeUndefined();
      entry.data.requestId = "owner";
      expect(await check({ userSummary: "Apple Health" })).toBe("restricted");
      expect(isPrivateTopicView([], { activeTools: [{ name: "kulo_batch_read", callId: "b" }] })).toBe(true);
      markPushTopicPrivate(harness, "root", [41]);
      const unbind = bindPushPrivacy(harness, tracker);
      expect(await check()).toBe("restricted");
      tracker.observeRootTurn([{ id: 42, role: "user", text: "new turn" }], { activeTools: [] });
      expect(tracker.isTopicPrivate("root")).toBe(false);
      expect(await check()).toBe("restricted");
      ticket.agentAssignment.sourceEntryId = entry.id = 42;
      expect(await check()).toBe("restricted"); // a tainted ticket stays private across follow-ups
      ticket.id = "different-task";
      expect(await check()).toBe("public_status");
      markPushTopicPrivate(harness, "root", [42]);
      expect(tracker.isTicketPrivate(ticket.id)).toBe(true);
      expect(await check()).toBe("restricted");
      unbind();
      tracker.reset();
      tracker.observeTicket({ ...ticket, originTopicId: "private-project" } as never);
      tracker.markTopicPrivate("private-project");
      expect(await check()).toBe("restricted");
      writeFileSync(join(dir, "push-privacy-state.json"), "broken");
      tracker.reloadFromDisk();
      expect(await check({ id: "unknown" })).toBe("restricted");
    } finally { dispose(); }
  });

  it("publishes a quiet task after the threshold, strips a tainted approval, then closes exactly once", async () => {
    vi.useFakeTimers();
    const { tracker, harness, ticket, dispose } = setup();
    const frames: LiveTaskProjection[] = [];
    const issue = vi.fn(async () => ({ id: "ephemeral", expiresAt: Date.now() + 60_000 }));
    const publisher = new LiveTaskPublisher({
      hubId: "h", harness: harness as never, isHandoverBarrierActive: () => false,
      getCurrentTicketBoard: () => ({ tickets: [ticket as never] }),
      liveTaskDelivery: { principals: () => new Set(["android"]), issue, send: (_id, task) => { frames.push(task); } },
    }, tracker);
    const refresh = async () => { publisher.refresh(); await vi.advanceTimersByTimeAsync(50); };
    try {
      await refresh();
      expect(frames).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(frames[0]).toMatchObject({ phase: "running", runEpoch: 4, privacy: "public_status" });
      ticket.externalExecution.pendingPermissions.push({ id: "ask" });
      ticket.externalExecution.userPromptedPermissions.push("ask");
      await refresh();
      expect(frames[1]).toMatchObject({ phase: "approval", approvalRef: "ephemeral" });
      tracker.markTicketPrivate(ticket.id);
      await refresh();
      expect(frames[2]).toMatchObject({ phase: "approval", privacy: "restricted" });
      expect(frames[2]).not.toHaveProperty("approvalRef");
      expect(issue).toHaveBeenCalledOnce();
      ticket.status = "ready";
      await refresh();
      await refresh();
      expect(frames).toHaveLength(4);
      expect(frames[3]).toMatchObject({ phase: "finished", privacy: "restricted" });
      expect(frames.every((t, i) => t.taskRef === frames[0]!.taskRef && t.revision > (frames[i - 1]?.revision ?? 0))).toBe(true);
      expect(JSON.stringify(frames)).not.toMatch(/real-ticket-id|not for lock screen|Review the release/);
    } finally { publisher.close(); dispose(); vi.useRealTimers(); }
  });
});
