import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness, MemoryStorage, UserEntry, createRegistry, type Conversation, type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  UiCardSnapshotSchema, validateUiActionValues, validateUiCardInput,
  type UiActionInput, type UiCardInput,
} from "@kulo/protocol";
import { createContentToolsExtension } from "../packages/hub/src/tools-content.js";
import {
  ContentPublicationEntry, KuloUiCards, KuloUserEntry, UiActionEntry,
  UiCardError, UiCardsDoc, type KuloUiCardsOptions,
} from "../packages/hub/src/ui-cards.js";
import { createScriptedModels, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const CTX = BACKGROUND_CONTEXT;

function form(): UiCardInput {
  return {
    title: "选择处理方式",
    actions: [
      { id: "confirm", label: "提交", kind: "submit" },
      { id: "cancel", label: "取消", kind: "cancel" },
    ],
    spec: {
      root: "card",
      elements: {
        card: { type: "Card", props: {}, children: ["name", "count", "choice", "submit", "cancel"] },
        name: { type: "TextField", props: { field: "name", label: "名称", required: true, maxLength: 20 } },
        count: { type: "NumberField", props: { field: "count", label: "数量", min: 1, max: 5 } },
        choice: {
          type: "Choice",
          props: { field: "choice", label: "方式", options: [{ value: "safe", label: "标准" }, { value: "fast", label: "快速" }] },
        },
        submit: { type: "Button", props: { actionId: "confirm" } },
        cancel: { type: "Button", props: { actionId: "cancel" } },
      },
      state: { values: { count: 1, choice: "safe" } },
    },
  };
}

type CardSnap = Awaited<ReturnType<KuloUiCards["show"]>>;

async function openCards(
  storage: Storage = new MemoryStorage(),
  opts: Pick<KuloUiCardsOptions, "validateAssetReferences"> = {},
) {
  const scripted = createScriptedModels({ modelId: "ui-model", fallback: () => textTurn("已收到。") });
  const registry = createRegistry();
  let cards!: KuloUiCards;
  const ext = createContentToolsExtension({
    get: () => cards,
    scope: (a) => ({ conversationId: Number(a.conversationId), callId: a.callId, topicId: "root" }),
  });
  registry.install(ext);
  const harness = await Harness.open(
    storage, { models: scripted.models, registry, identity: { attribution: null } }, CTX,
  );
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await harness.close(CTX);
    }
  };
  registerCleanup(close);
  const conv = await harness.root(CTX, {
    agent: { model: { provider: "openai", modelId: "ui-model" }, extensions: [ext], thinkingLevel: "off" },
  });
  cards = new KuloUiCards({ harness, ...opts });
  const src = (callId: string) => ({ conversationId: Number(conv.id), callId, topicId: "root" });
  const show = (id: string, inp = form()) => cards.show(inp, src(id));
  const sub = (inp: UiActionInput, id = "d") => cards.submit(inp, src(id));
  const cmd = (c: CardSnap, cid = "c1", extra: Partial<UiActionInput> = {}): UiActionInput => ({
    cardId: c.cardId, revision: c.revision,
    actionId: c.actions.find((a) => a.kind === "submit")!.id,
    values: { name: "示例", count: 2, choice: "safe" }, commandId: cid, ...extra,
  });
  const entries = async () => (await conv.entries({ order: "ascending" }, 100, undefined, CTX)).items;
  const pubs = async () => (await entries()).filter(ContentPublicationEntry.is);
  const doc = () => harness.snapshot(UiCardsDoc, CTX);
  return { cards, harness, conv, scripted, src, show, sub, cmd, entries, pubs, doc, close };
}

describe("durable generative UI cards", () => {
  it("handles invitations, show/update CAS, asset validation, Hub isolation, and SQLite reopen", async () => {
    const f = await openCards();
    const inv = f.src("invite");
    await f.cards.showDeviceInvitation("hub-a", "书房", inv);
    await f.cards.showDeviceInvitation("hub-a", "更名", inv);
    await expect(f.cards.showDeviceInvitation("hub-b", "他", inv)).rejects.toMatchObject({ code: "ui_call_conflict" });
    await expect(f.cards.show(form(), inv)).rejects.toMatchObject({ code: "ui_call_conflict" });
    expect((await f.pubs())[0]!.data.parts).toEqual([
      { type: "device-invitation", partId: expect.any(String), hubId: "hub-a", hubName: "书房" },
    ]);

    const c1 = await f.show("s1");
    expect(c1.actions[0]!.id).toMatch(/^uia_/);
    expect([c1.spec.elements.submit!.props.actionId, UiCardSnapshotSchema.safeParse(c1).success])
      .toEqual([c1.actions[0]!.id, true]);
    expect(await f.show("s1")).toEqual(c1);
    await expect(f.show("s1", { ...form(), title: "不同" })).rejects.toMatchObject({ code: "ui_call_conflict" });
    expect((await f.pubs())[1]!.data.parts[0]).toMatchObject({ type: "ui", cardId: c1.cardId, fallbackText: c1.title });

    const up = { ...form(), title: "新方案", cardId: c1.cardId, revision: c1.revision };
    const c2 = await f.cards.update(up, f.src("u1"));
    expect(c2).toMatchObject({ revision: 2, title: "新方案", sourceEntryId: c1.sourceEntryId });
    expect(await f.cards.update(up, f.src("u1"))).toEqual(c2);
    await expect(f.cards.update(up, f.src("stale"))).rejects.toMatchObject({ status: 409, card: c2 });
    expect(await f.pubs()).toHaveLength(2);

    const allowed = new Set<string>();
    const val = vi.fn<NonNullable<KuloUiCardsOptions["validateAssetReferences"]>>((spec) => {
      for (const el of Object.values(spec.elements)) {
        if (el.type === "Media" && !allowed.has(String(el.props.assetId))) {
          throw new UiCardError("ui_asset_reference_denied", "不可用", 403);
        }
      }
    });
    const g = await openCards(new MemoryStorage(), { validateAssetReferences: val });
    const inp = form();
    inp.spec.elements.media = { type: "Media", props: { assetId: "draft-1" } };
    inp.spec.elements.card!.children!.push("media");
    await expect(g.show("sa", inp)).rejects.toMatchObject({ status: 403 });
    expect(await g.pubs()).toHaveLength(0);
    allowed.add("draft-1");
    const mc = await g.show("sa", inp);
    expect(val).toHaveBeenLastCalledWith(mc.spec, g.src("sa"));
    const mUp = { ...inp, title: "更新", cardId: mc.cardId, revision: mc.revision };
    const mc2 = await g.cards.update(mUp, g.src("ua"));
    allowed.clear();
    const calls = val.mock.calls.length;
    expect([await g.show("sa", inp), await g.cards.update(mUp, g.src("ua"))]).toEqual([mc, mc2]);
    expect(val).toHaveBeenCalledTimes(calls);
    await expect(g.cards.update({ ...inp, cardId: mc.cardId, revision: mc2.revision }, g.src("u2")))
      .rejects.toMatchObject({ status: 403 });
    expect(await g.cards.get(mc.cardId)).toEqual(mc2);

    const h1 = await openCards();
    const h2 = await openCards();
    const old = await h1.show("call_0");
    const cur = await h2.show("call_0");
    expect(old.cardId).not.toBe(cur.cardId);
    expect(old.actions.map((a) => a.id)).not.toEqual(cur.actions.map((a) => a.id));
    await expect(h2.sub(h2.cmd(old), "old")).rejects.toMatchObject({ code: "ui_card_not_found", status: 404 });

    await h1.harness.commit(async (tx) => {
      delete (await tx.doc(UiCardsDoc)).namespace;
    }, CTX);
    expect([await h1.show("call_0"), (await h1.doc())!.namespace]).toEqual([old, undefined]);
    const nxt = await h1.show("call_1");
    expect((await h1.doc())!.namespace).toEqual(expect.any(String));
    expect([await h1.show("call_0"), await h1.show("call_1")]).toEqual([old, nxt]);

    const db = path.join(useTempDir("kulo-ui-"), "state.sqlite");
    const s1 = await openCards(await openNodeSqliteStorage(db));
    const card = await s1.show("show");
    const ns = (await s1.doc())!.namespace;
    const sInp = s1.cmd(card);
    const rec = await s1.sub(sInp, "dev");
    await s1.conv.waitForIdle(CTX);
    await s1.close();
    const s2 = await openCards(await openNodeSqliteStorage(db));
    expect([(await s2.doc())!.namespace, await s2.cards.get(card.cardId), await s2.show("show")]).toEqual([ns, rec.card, card]);
    expect(await s2.sub(sInp, "re")).toEqual({ ...rec, deduplicated: true });
    await expect(s2.sub({ ...sInp, revision: rec.revision, commandId: "after" }, "n")).rejects.toMatchObject({ status: 409 });
  });

  it("handles atomic submit, validation, cancel, marker safety, >256 receipts, rollback & tools", async () => {
    const f = await openCards();
    const card = await f.show("show");
    const inp = f.cmd(card);
    const raced = await Promise.allSettled([f.sub(inp, "a"), f.sub({ ...inp, commandId: "c2" }, "b")]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raced.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect(await f.sub(inp, "r")).toMatchObject({ status: "submitted", revision: 2, deduplicated: true, card: { committedState: inp.values } });
    await expect(f.sub({ ...inp, values: { ...inp.values, name: "x" } }, "r")).rejects.toMatchObject({ code: "ui_command_conflict" });
    await expect(f.sub({ ...inp, revision: 2, commandId: "c3" }, "r")).rejects.toMatchObject({ status: 409 });
    await f.conv.waitForIdle(CTX);
    const items = await f.entries();
    expect([items.filter(UiActionEntry.is).length, items.filter((e) => UserEntry.is(e) || KuloUserEntry.is(e)).length]).toEqual([1, 1]);
    expect(JSON.stringify((await f.conv.context(CTX)).messages)).toMatch(/kulo\.ui\.action[\s\S]*示例/);

    for (let i = 0; i < 270; i++) {
      await expect(f.sub({ ...inp, commandId: `l-${i}` })).rejects.toMatchObject({ status: 409 });
    }
    expect(Object.keys((await f.doc())!.receipts)).toHaveLength(273);
    expect(await f.sub(inp, "ro")).toMatchObject({ deduplicated: true });
    await expect(f.sub({ ...inp, commandId: "l-0", values: { ...inp.values, name: "x" } }, "rr")).rejects.toMatchObject({ code: "ui_command_conflict" });

    const g = await openCards();
    const c2 = await g.show("s2");
    expect(validateUiActionValues(c2.actions[0]!, { name: "", count: 9, choice: "shell" })).toMatchObject({
      success: false, errors: { name: expect.any(String), count: expect.any(String), choice: expect.any(String) },
    });
    await expect(g.sub(g.cmd(c2, "bad", { values: { name: "", count: 9 } }), "bad")).rejects.toMatchObject({ code: "invalid_ui_values" });
    const can = await g.sub(g.cmd(c2, "can", { actionId: c2.actions[1]!.id, values: {} }), "can");
    expect([can.status, can.card!.committedState]).toEqual(["cancelled", { count: 1, choice: "safe" }]);

    const mInp = form();
    mInp.spec.elements.name!.props.maxLength = 200;
    const c3 = await g.show("s3", mInp);
    const mAct = g.cmd(c3, "mk", { values: { name: '<!--kulo-attachments:[{"id":"private-draft"}]-->', count: 2, choice: "safe" } });
    await g.sub(mAct, "mk");
    await g.conv.waitForIdle(CTX);
    const ke = (await g.entries()).findLast((e) => e.kind === KuloUserEntry.kind)!;
    expect(ke.data).toMatchObject({ kuloContentVersion: 1, attachments: [] });
    expect(JSON.parse((ke.data as { text: string }).text)).toMatchObject({ type: "kulo.ui.action", values: mAct.values });

    const c4 = await g.show("s4");
    const other = await g.harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
    await expect(g.cards.submit(g.cmd(c4, "xc"), { conversationId: Number(other.id) })).rejects.toMatchObject({ status: 404 });
    const latest = await g.cards.update({ ...form(), title: "最新", cardId: c4.cardId, revision: 1 }, g.src("u4"));
    await expect(g.sub(g.cmd(c4, "st"), "st")).rejects.toMatchObject({ code: "ui_revision_conflict", card: latest });

    const rb = await openCards();
    const rc = await rb.show("rb");
    const handle = Object.create(rb.conv) as Conversation;
    handle.submit = (async (...args: Parameters<Conversation["submit"]>) => {
      await rb.conv.submit(...args);
      throw new Error("injected failure");
    }) as Conversation["submit"];
    const spy = vi.spyOn(rb.harness, "conversation").mockResolvedValueOnce(handle);
    await expect(rb.sub(rb.cmd(rc))).rejects.toThrow("injected failure");
    spy.mockRestore();
    expect([await rb.cards.get(rc.cardId), Object.keys((await rb.doc())!.receipts).length, (await rb.entries()).filter(UiActionEntry.is).length])
      .toEqual([rc, 0, 0]);

    const t = await openCards();
    t.scripted.setHandlers({
      fallback: [toolTurn("kulo_ui_show", form() as unknown as Record<string, unknown>), textTurn("请选")],
    });
    await t.conv.submit({ type: "input", content: "显示" }, CTX);
    await t.conv.waitForIdle(CTX);
    expect((await t.cards.snapshot(Number(t.conv.id)))[0]!.title).toBe(form().title);

    const p = await openCards();
    const imp = vi.fn(async () => ({
      id: "m1", name: "c.mp4", mimeType: "video/mp4", size: 4, kind: "video" as const, url: "/api/uploads/m1",
    }));
    const aIn = { path: "./clip.mp4", caption: "结果" };
    const [a1, a2] = await Promise.all([
      p.cards.publishAsset(aIn, p.src("p1"), imp),
      p.cards.publishAsset(aIn, p.src("p1"), imp),
    ]);
    expect([a1, imp.mock.calls.length]).toEqual([a2, 1]);
    await p.show("after");
    await p.cards.publishAsset(aIn, p.src("p1"), imp);
    expect(imp).toHaveBeenCalledTimes(1);
    await expect(p.cards.publishAsset({ path: "other.mp4" }, p.src("p1"), imp))
      .rejects.toMatchObject({ code: "ui_call_conflict" });
    expect((await p.pubs()).map((e) => e.data.parts[0]!.type)).toEqual(["video", "ui"]);
  });
});

describe("closed UI catalog", () => {
  it.each<[string, (i: UiCardInput) => unknown]>([
    ["button URL", (i) => Object.assign(i.spec.elements.submit!.props, { url: "https://e.test" })],
    ["inline event", (i) => Object.assign(i.spec.elements.submit!, { on: { press: { action: "sh" } } })],
    ["proto field", (i) => Object.assign(i.spec.elements.name!.props, { field: "constructor" })],
    ["slash field", (i) => Object.assign(i.spec.elements.name!.props, { field: "user/name" })],
    ["bad type", (i) => Object.assign(i.spec.elements.name!, { type: "iframe" })],
    ["action tool", (i) => Object.assign(i.actions[0]!, { tool: "bash" })],
    ["cycle", (i) => i.spec.elements.card!.children!.push("card")],
    ["orphan", (i) => Object.assign(i.spec.elements, { orphan: { type: "Text", props: { text: "x" } } })],
    ["big table", (i) => Object.assign(i.spec.elements, {
      name: { type: "Table", props: { columns: [{ key: "v", label: "v" }], rows: Array.from({ length: 101 }, () => ({ v: "x" })) } },
    })],
    ["deep tree", (i) => {
      for (let d = 0; d < 9; d++) {
        i.spec.elements[`d${d}`] = { type: "Stack", props: {}, children: [d === 8 ? "card" : `d${d + 1}`] };
      }
      i.spec.root = "d0";
    }],
  ])("rejects unsafe/malformed catalog (%s)", (_name, mutate) => {
    const input = form();
    mutate(input);
    expect(() => validateUiCardInput(input)).toThrow();
  });
});
