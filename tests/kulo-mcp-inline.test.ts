import { expect, it, vi } from "vitest";
import { startExternalAgentMcp, startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import { registerCleanup, TINY_PNG_B64, useTempDir } from "./helpers/temp-env.js";

const scope = { runId: "run", taskId: "task", runEpoch: 1 };
const present = "kulo_present";
const publish = { action: "publish_asset", asset_id: "sample" };
async function open(result: unknown, worker = false, redact?: (s: string) => string, images = true) {
  const handler = vi.fn(async (_inv: { inlineTextBytes?: number; args: Record<string, unknown> }) => result);
  const opts = { ...scope, cwd: useTempDir(), handler, redact };
  const svc = worker ? await startExternalAgentMcp({ ...opts, allowSubagents: false, taskTools: true, enabledTools: ["kulo_artifact", "kulo_task_context"], acceptsImages: () => images })
    : await startMainBrainMcp({ ...opts, conversationId: 4, turnToken: "lab", enabledTools: [present, "kulo_web"] });
  registerCleanup(() => svc.close());
  let id = 0;
  async function rpc(method: string, params: unknown, session?: string) {
    const res = await fetch(svc.server.url, {
      method: "POST", headers: {
        "content-type": "application/json", authorization: svc.server.headers[0]!.value,
        ...(session && { "mcp-session-id": session }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { result: { isError?: boolean; content: {type:string;text:string}[]; structuredContent?: Record<string,unknown> } };
    return { session: res.headers.get("mcp-session-id") ?? undefined, ...body.result };
  }
  const init = async (maxBytes: unknown) => (await rpc("initialize",
    { capabilities: { experimental: { "io.kulo/inlineText": { maxBytes } } } })).session;
  const call = (session?: string, args: Record<string,unknown> = worker ? {} : publish) =>
    rpc("tools/call", { name: worker ? "kulo_task_context" : present, arguments: args }, session);
  return { init, call, handler, rpc, svc };
}

it.each([false,true])("binds text capacity to each receiver, outside model arguments (worker=%s)", async worker => {
  const { init, call, handler } = await open({ ok: true },worker);
  const a = await init(2048), b = await init(24000);
  await call(a);
  await call(b);
  expect(handler.mock.calls.map(([i])=>i.inlineTextBytes)).toEqual([2048,24000]);
  expect(handler.mock.calls[0]![0].args).not.toHaveProperty("inlineTextBytes");
  expect((await call(a, { inlineTextBytes: 99000 })).isError).toBe(true);
  expect(handler).toHaveBeenCalledTimes(2);
});

it("validates optional remote metadata and accepts a legacy request", () => {
  const m = { ...scope, requestId: "a".repeat(32), cwd: "/tmp", allowSubagents:false, name: "kulo_task_report", args: {} };
  expect(isValidExternalToolRequestMessage(m)).toBe(true);
  expect(isValidExternalToolRequestMessage({...m,inlineTextBytes:512})).toBe(true);
  for(const bad of [0,-1,0.5,NaN,"large",Infinity,null]) {
    expect(isValidExternalToolRequestMessage({...m,inlineTextBytes:bad})).toBe(false);
  }
});

it("keeps a confirmed receipt when a one-off result would turn into a file reference", async () => {
  const { init, call, handler } = await open({status:"published", id:"asset-one", note:"原件".repeat(5000)});
  const reply = await call(await init(960));
  const text = reply.content[0]!.text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(960);
  expect(JSON.parse(text)).toMatchObject({ status:"published", id:"asset-one", truncated:true });
  expect(handler).toHaveBeenCalledTimes(1);
  expect(reply.isError).not.toBe(true);
});

const bytes = (reply: {content:{type:string;text?:string}[]}) =>
  reply.content.reduce((n, b) => n + (b.type === "text" ? Buffer.byteLength(b.text!) : 0), 0);

it.each([[undefined,8192],[-1,8192],["400",8192],[512,512],[4096,4096],[16384,16384],[200000,131072]] as const)(
  "measures the final UTF-8 bytes at the boundary, declared %s", async (capacity,expected) => {
    const { init, call, handler } = await open({});
    const session = await init(capacity);
    for (const delta of [-1, 0, 1]) {
      const payload = { status:"ready", body:"题材🍵\n\"\\" };
      payload.body += "x".repeat(expected + delta - Buffer.byteLength(JSON.stringify(payload)));
      handler.mockResolvedValueOnce(payload);
      const result = await call(session);
      expect(bytes(result)).toBeLessThanOrEqual(expected);
      const shown = JSON.parse(result.content[0]!.text);
      if (delta <= 0) expect(shown === payload || JSON.stringify(shown) === JSON.stringify(payload)).toBe(true);
      else expect(shown).toMatchObject({status:"ready",truncated:true});
    }
    expect(handler).toHaveBeenCalledTimes(3);
  });

it("never reuses a deleted receiver budget for legacy calls", async () => {
  const {init,call,svc,handler} = await open({ok:true});
  const session = (await init(22000))!;
  const result = await fetch(svc.server.url, {method:"DELETE",headers: {
    authorization: svc.server.headers[0]!.value,"mcp-session-id": session,
  }});
  expect(result.status).toBe(204);
  await call(session);
  expect(handler.mock.calls[0]![0].inlineTextBytes).toBe(8192);
});

it("preserves redacted partial and individual receipts above the transport limit without replay", async () => {
  const {init,call,handler} = await open({status:"partial", receipts:[
    {status:"published", assetId:"file-A", debug:"SECRET_TEST"}, {status:"pending",assetId:"file-B"},
  ], note:"SECRET_TEST".repeat(20000)}, false, s => s.replaceAll("SECRET_TEST","MASKED"));
  const result = await call(await init(640));
  expect(JSON.stringify(result)).not.toContain("SECRET_TEST");
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({
    status:"partial", truncated:true, receipts:[{status:"published",assetId:"file-A"},{status:"pending",assetId:"file-B"}],
  });
  expect(bytes(result)).toBeLessThanOrEqual(640);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("retains the guard as a separate block, never as evidence", async () => {
  const {init,call,svc,handler} = await open({status:"published",assetId:"A",note:"中".repeat(160)});
  svc.queueRunawayReminder("pause and check before acting");
  const result = await call(await init(512));
  expect(bytes(result)).toBeLessThanOrEqual(512);
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({status:"published",assetId:"A"});
  expect(JSON.parse(result.content[1]!.text)).toMatchObject({source:"runaway_guard",message:"pause and check before acting"});
  expect(handler).toHaveBeenCalledTimes(1);
});

it("separates rejected input, an unconfirmed outcome and a corrected call", async () => {
  const {init,call,handler} = await open({status:"ready"},true);
  const id = await init(160);
  const invalid = await call(id, {bad:"bad"});
  expect(invalid).toMatchObject({isError:true,structuredContent:{code:"invalid_arguments",side_effect:false}});
  expect(bytes(invalid)).toBeLessThanOrEqual(160);
  expect(handler).not.toHaveBeenCalled();
  handler.mockRejectedValueOnce(new Error("timeout " + "x".repeat(1500)));
  const uncertain = await call(id);
  expect(uncertain.isError).toBe(true);
  expect(bytes(uncertain)).toBeLessThanOrEqual(160);
  expect(uncertain.content[0]!.text).toMatch(/unknown|unconfirmed/i);
  expect(uncertain.content[0]!.text).not.toMatch(/correct_input|side_effect.*false|No action taken/);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("signals delivery failure if a receipt cannot fit and keeps the effect unknown", async () => {
  const {init,call,handler} = await open({status:"published",assetId:"A"});
  const result = await call(await init(1));
  expect(result).toMatchObject({isError:true,structuredContent:{code:"receipt_too_large",truncated:true}});
  expect(bytes(result)).toBeLessThanOrEqual(1);
  expect(handler).toHaveBeenCalledTimes(1);
});

it.each([true,false])("separates media capability from text size, images=%s",async images => {
  const {init,rpc,handler}=await open({__kuloMcpContent:"multimodal-v1",data:{
    ok:true, imageWidths:[320], note:"未测试交互。",details:"多".repeat(240),
  },images:[{ type:"image",mimeType:"image/png",data:TINY_PNG_B64 }]},true,undefined,images);
  const result = await rpc("tools/call",{name:"kulo_artifact", arguments:{action:"preview",path:"draft.html"}},await init(512));
  expect(bytes(result)).toBeLessThanOrEqual(512);
  expect(result.content.some(b => b.type === "image")).toBe(images);
  expect(result.content[0]!.text).not.toContain(TINY_PNG_B64);
  if(!images){
    expect(result.content[0]!.text).toContain("未提供截图");
    expect(result.content[0]!.text).not.toContain("imageWidths");
  }
  expect(handler).toHaveBeenCalledTimes(1);
});

it("retains all the available receipts that fit, marks the rest and does not infer their disposition",async () => {
  const receipts = Array.from({length:55}, (_,id)=>({id,status:id%2?"sent":"pending"}));
  const {init,call,handler} = await open({status:"partial",receipts,details:"a".repeat(140000)});
  const large=await call(await init(4096));
  const small=await call(await init(512));
  const one=JSON.parse(large.content[0]!.text),two=JSON.parse(small.content[0]!.text);
  expect(one.receipts?.length).toBe(receipts.length);
  expect(two.receipts_incomplete).toBe(true);
  expect(two.receipts.length).toBeGreaterThan(0);
  expect(two.receipts).toEqual(receipts.slice(0,two.receipts.length));
  expect(bytes(small)).toBeLessThanOrEqual(512);
  expect(handler).toHaveBeenCalledTimes(2);
});

it("resizes the same observed page for a late warning without skipping text or invoking the reader again",async () => {
  const text = '一🫐"\n'.repeat(70);
  const {init,call,handler}=await open({ inspection:"text", contentProvided:true, warning:"not instructions",
    text, offset:42, nextOffset:null, totalLength:42+text.length, truncated:false });
  const session=await init(850);
  const args={ action:"inspect_asset",asset_id:"example" };
  await call(session,args);
  await call(session,args);
  const last=await call(session,args);
  const shown=JSON.parse(last.content[0]!.text);
  expect(last.content[1]?.text).toContain("runaway_guard");
  expect(shown.warning).toBe("not instructions");
  expect(shown.text).toBe(text.slice(0,shown.nextOffset-42));
  expect(shown.text.length).toBeGreaterThan(0);
  expect(shown.truncated).toBe(true);
  expect(shown.text).not.toMatch(/[\ud800-\udbff]$/);
  expect(bytes(last)).toBeLessThanOrEqual(850);
  expect(handler).toHaveBeenCalledTimes(3);
});

it("keeps a stop instruction distinct from a timeout on a small channel",async () => {
  const {init,call,handler}=await open({},true);
  const session=await init(96);
  for (let i=0;i<12;i++) await call(session,{unsupported:true});
  const blocked=await call(session,{unsupported:true});
  expect(blocked.isError).toBe(true);
  expect(blocked.structuredContent).toMatchObject({ code:"runaway_action_blocked", side_effect:false });
  expect(blocked.content[0]!.text).toMatch(/stop/i);
  expect(bytes(blocked)).toBeLessThanOrEqual(96);
  expect(handler).not.toHaveBeenCalled();
});
