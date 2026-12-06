import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import * as proto from "@kulo/protocol";
import { makeDeviceView } from "../../../test/helpers/fixtures";
import { KuloApiError as Err } from "../../kulo-api";
import { KuloComposer } from "../../kulo-composer";
import { deviceApi } from "../settings/device-api";
import { legacyInvitationCode as LEG_CODE, migrateOutboxInvitation as mig } from "./reliable-outbox";
import { createMemoryOutboxStorage as memStore, ReliableOutbox, type ReliableOutboxRecord as Rec } from "./reliable-outbox";
import { replyPreview } from "./message-actions";
import * as dj from "./use-chat-submission";

type DV = proto.DeviceInterconnectionView;
type V = Partial<DV>;
const [U, tok] = ["https://studio.example.test", "test-only-invitation-token-1234"];
const [HU, HUB] = [{ hubUrls: [U] }, { role: "hub" as const }];
const inv = { hubUrl: U, hubId: "studio", hubName: "工作室", inviteToken: tok };
const [input, legacy] = [proto.formatDeviceChatInvitation(inv), proto.formatDeviceInstallerInstructions(inv).agentInstructions];
const local = makeDeviceView([], {
  role: "joined",
  hubId: "home",
  hubName: "家里的 Kulo",
  hubUrls: ["https://home.example.test"],
  currentDeviceId: "laptop",
  canSwitchRole: true,
  currentDeviceKnown: true,
});
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const noop = () => {};
const has = (h: string, ys: string[], ns: string[] = []) => {
  ys.forEach((s) => expect(h).toContain(s));
  ns.forEach((s) => expect(h).not.toContain(s));
};
const vw = (x: V = {}) => ({ ...local, ...x });
const pv = (l: V = {}, i: Partial<typeof inv> = {}) => dj.previewChatDeviceJoin({ ...inv, ...i }, vw(l));
const sw = (l: V = {}, p?: DV) => dj.requiresNewSwitchPreview(inv, vw(l), p);
const hasTok = (v: unknown) => JSON.stringify(v).includes(tok);
const raw = (rawUserText: string) => ({ rawUserText });
const comp = (phase: dj.ComposerDeviceJoin["phase"]) => ssr(
  <KuloComposer
    draftText={legacy} onDraftTextChange={noop} attachments={[]} connected={false} canQueueMessages={false} busy onAbort={noop} onConfigure={noop}
    allowAttachments={false} onEnqueueFiles={noop} onRemoveAttachment={noop} onSubmit={noop}
    deviceJoin={{ preview: pv().text, phase, submit: noop, confirmStop: noop, cancel: noop, message: phase === "conflict" ? "未完成任务" : undefined }}
  />,
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("previews, switches, composer, errors, acks", async () => {
  const [s, same] = [pv({}, { hubId: local.hubId }), pv({ hubName: "已知工作室", ...HU }, { hubName: "不可信" })];
  eq([s.kind, same.kind], ["switch", "same"]);
  has(s.text, ["从 家里的 Kulo 切换到 工作室（studio.example.test）"]);
  has(same.text, ["已连接到 已知工作室"], ["不可信"]);
  eq([pv(HUB).kind, pv({ ...HU, hubError: "offline" }).kind, pv({ ...HUB, ...HU }).kind, pv({ ...HUB, ...HU, currentDeviceKnown: false }).kind], ["join", "reconnect", "self", "join"]);
  eq([sw(HUB), sw(), sw({}, local), sw({}, vw({ hubId: "changed" })), sw(HU)], [false, true, false, true, false]);
  const jBtn = (h: string) => h.match(/<button[^>]*aria-label="接入主 Kulo"[^>]*>/u)?.[0] ?? "";
  const [pHtml, cHtml] = [comp("preview"), comp("conflict")];
  has(pHtml, ["工作室（studio.example.test）", 'data-composer-action="join"'], [tok, "curl -fsSL", "连接模型", "停止任务并接入"]);
  has(jBtn(pHtml), [], ["disabled"]);
  has(cHtml, ["停止任务并接入", ">取消<"]);
  has(jBtn(cHtml), ["disabled"]);
  has(comp("joining"), ['aria-label="正在接入"']);
  const fb = dj.deviceJoinFeedback;
  const errs: Array<[number, string | undefined, object, string?]> = [
    [403, "device_invitation_invalid", { phase: "blocked" }],
    [503, "device_host_unreachable", { phase: "retry" }],
    [409, "local_tasks_running", { phase: "conflict" }],
    [404, "role_transition_unconfirmed", { phase: "retry", unconfirmed: true }],
    [429, undefined, { phase: "retry", message: "配额已满" }, "配额已满"],
  ];
  for (const [st, c, w, m = "e"] of errs) mo(fb(new Err(st, m, c)), w);
  has(fb(new Error(`fail ${tok}`), tok).message ?? "", [], [tok]);
  const id = "op-1";
  const fSpy = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new TypeError("r"))
    .mockResolvedValueOnce(Response.json({ id, targetRole: "joined", status: "ready" }));
  vi.stubGlobal("fetch", fSpy);
  await deviceApi.join(input, false, undefined, undefined, id);
  const c = fSpy.mock.calls;
  eq(
    [c.map(([p]) => p), c[0]?.[1]?.headers, c[0]?.[1]?.redirect, c[1]?.[1]?.body],
    [
      ["/api/devices/join", `/api/devices/role-transition?id=${id}`],
      expect.objectContaining({ "X-Kulo-Transition-Id": id }),
      "error",
      undefined,
    ],
  );
});

it("redacts outbox and migrates legacy invitations", async () => {
  const storage = memStore();
  const outbox = new ReliableOutbox({ scope: "old", storage, transmit: async () => ({}), isTransient: () => false });
  const replyTo = { messageId: 1, role: "user" as const, text: `引用 ${tok}` };
  await outbox.enqueue({ type: "chat.send", topicId: "root", content: `解释 ${input}`, replyTo }, raw(tok));
  await outbox.enqueue({ type: "ticket.steer", ticketId: "w", text: tok, replyTo: { ...replyTo, text: input } }, raw(legacy));
  const [recs, empty] = [await storage.list("old"), await storage.list("new")];
  outbox.dispose();
  eq([recs.length, hasTok(recs), recs[0]?.metadata?.rawUserText, replyPreview({ ...replyTo, text: input }).includes(tok), empty], [2, false, "[已隐藏]", false, []]);
  const env = { type: "chat.send" as const, requestId: "old", topicId: "root", content: legacy };
  const rec: Rec = { id: "old", scope: "old", sequence: 5, createdAt: 1, state: "queued", attempt: 1, nextAttemptAt: 0, envelope: env, metadata: raw(legacy) };
  const [m, disc] = [mig(rec), mig({ ...rec, envelope: { ...env, content: `讨论 ${legacy}` } })];
  mo(m, { state: "failed", id: "old", sequence: 5, errorCode: LEG_CODE });
  eq([hasTok(m), mig(m) === m, disc.state, hasTok(disc)], [false, true, "queued", false]);
  mo(mig({ ...rec, state: "accepted", ack: { submissionId: 42 } }), { state: "accepted", ack: { submissionId: 42 } });
});
