import { useId, useState, type ReactNode } from "react";
import { Button, CheckboxGroup, Disclosure, Label } from "@heroui/react";
import * as P from "@kulo/protocol";
import { z } from "zod";
import { AppModal, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { rest } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { previewOptions, vaultHandoverError } from "./apns-push-section";
import { guardImeEnter } from "./device-api";
import { checkItem, FormField, modalFooter, onSubmitForm, useKeyedAction } from "./settings-shared-utils";

type Pair = readonly [string, string];
type Action = "save" | "test" | "rotate";
type AuthType = P.NtfyPushChannelAuth["type"] | "none";
type Policy = Pick<P.PushChannelView, "name" | "triggerMode" | "contentPreview" | "categories">;
type Creds = { barkEncryptKey?: string | null; auth?: P.NtfyPushChannelAuth | null; authHeader?: string | null };
const tr = (p: Pair) => t(p[0], p[1]);
const BASE = "/api/push/channels";
const nr = { redirect: "error" as const };
const url = (id: string, sub = "") => `${BASE}/${encodeURIComponent(id)}${sub}`;
const obj = z.strictObject;
const chRes = obj({ channel: P.PushChannelViewSchema });
const listSchema = obj({ canManagePushCredentials: z.boolean(), vaultAvailable: z.boolean(), channels: z.array(P.PushChannelViewSchema) });
const sec = z.string().min(1);
const parse = <S extends z.ZodTypeAny>(s: S, p: Promise<unknown>): Promise<z.infer<S>> => p.then((d) => s.parse(d));
const pReq = (path: string, body?: unknown) => rest.post(path, body, nr);
const pTest = (path: string, body?: unknown) => parse(P.PushChannelTestResponseSchema, pReq(path, body));

export const pushChannelsApi = {
  list: (signal?: AbortSignal) => parse(listSchema, rest.get(BASE, { signal, ...nr })),
  create: (b: P.PushChannelCreateRequest) => parse(chRes.extend({ signingSecret: sec.optional() }), pReq(BASE, b)),
  update: (id: string, b: P.PushChannelUpdateRequest) => parse(chRes, rest.patch(url(id), b, nr)),
  del: (id: string) => parse(obj({ ok: z.literal(true) }), rest.del(url(id), undefined, nr)),
  test: (id: string) => pTest(url(id, "/test")),
  testPreview: (b: P.PushChannelCreateRequest) => pTest(`${BASE}/test-preview`, b),
  rotateSecret: (id: string) => parse(chRes.extend({ signingSecret: sec }), pReq(url(id, "/rotate-secret"))),
};

const CATS = P.ApnsPushCategorySchema.options;
const TYPE_OPTS = [{ value: "bark", label: "Bark" }, { value: "ntfy", label: "ntfy" }, { value: "webhook", label: "Webhook" }] as const;
const CAT_LABELS: Record<P.ApnsPushCategory, Pair> = {
  reply_completed: ["回复完成", "Reply ready"],
  attention_required: ["请求待确认", "Request needs attention"],
  run_failed: ["运行失败", "Run failed"],
  assistant_alert: ["助手提醒", "Assistant alert"],
  ticket_attention: ["任务待确认", "Task needs attention"],
  ticket_failed: ["任务失败", "Task failed"],
  proactive_topic: ["主动话题", "Assistant started a topic"],
};
const INPUT_ERRS: Record<string, Pair> = {
  outbound_blocked: [
    "推送地址已被安全策略拦截，请检查主机地址或端口。",
    "This push URL is blocked by the outbound safety policy. Check the host or port.",
  ],
  invalid_target: ["推送地址无效，请检查后重试。", "The push URL is invalid. Check it and try again."],
  invalid_push_channel: ["推送通道参数无效，请检查填写内容。", "Push channel settings are invalid. Check your input."],
};
const SECRET_SPEC = {
  bark: [
    "barkEncryptKey", P.BarkPushChannelConfigSchema.shape.barkEncryptKey,
    ["加密密钥（可选）", "Encryption key (optional)"], ["32 个 UTF-8 字节（可选）", "32 UTF-8 bytes (optional)"],
    ["清除已保存的加密密钥", "Clear saved encryption key"],
    ["Bark 加密密钥必须是 32 个 UTF-8 字节。", "The Bark encryption key must be 32 UTF-8 bytes."],
    ["本次测试未使用已保存的加密密钥。", "This test did not use the saved encryption key."],
  ] as const,
  webhook: [
    "authHeader", P.WebhookPushChannelConfigSchema.shape.authHeader,
    ["Authorization 请求头（可选）", "Authorization header (optional)"], ["可选", "Optional"],
    ["清除已保存的请求头", "Clear saved authorization header"],
    ["请输入有效的 Authorization 请求头值。", "Enter a valid Authorization header value."],
    ["本次测试未使用已保存的请求头。", "This test did not use the saved authorization header."],
  ] as const,
};
const initDraft = (ch?: P.PushChannelView) => ({
  address: "", type: undefined as P.PushChannelType | undefined, name: ch?.name, always: ch?.triggerMode === "always_offline",
  preview: (ch?.contentPreview ?? null) as P.ApnsContentPreviewMode | null, categories: ch?.categories ?? CATS,
  secret: "", authType: (ch?.type === "ntfy" ? ch.authType : "none") as AuthType, token: "", username: "", password: "", clear: false,
});
type Draft = ReturnType<typeof initDraft>;
class InvalidDraft extends Error { constructor(msg: string, readonly advanced = false) { super(msg); } }

function buildCreds(type: P.PushChannelType, d: Draft, ch?: P.PushChannelView): Creds {
  if (type !== "ntfy") {
    const [field, schema, , , , err] = SECRET_SPEC[type];
    if (d.clear) return { [field]: null };
    if (!d.secret) return {};
    if (!schema.safeParse(d.secret).success) throw new InvalidDraft(tr(err), true);
    return { [field]: d.secret };
  }
  const saved = ch?.type === "ntfy" ? ch.authType : "none";
  if (d.authType === "none") return saved === "none" ? {} : { auth: null };
  const isBearer = d.authType === "bearer";
  if ((isBearer ? !d.token : !d.username && !d.password) && saved === d.authType && !d.address.trim()) return {};
  const body = isBearer ? { type: "bearer", token: d.token } : { type: "basic", username: d.username, password: d.password };
  const res = P.NtfyPushChannelAuthSchema.safeParse(body);
  if (!res.success) {
    throw new InvalidDraft(isBearer
      ? t("请输入有效的 Bearer 令牌。", "Enter a valid bearer token.")
      : t("请输入有效的用户名和密码。", "Enter both a valid username and password."), true);
  }
  return { auth: res.data };
}
export const pushChannelManagementError = (code: string | undefined) =>
  vaultHandoverError(code) ?? (code === "push_channel_not_found"
    ? t("该推送通道已不存在，请刷新列表。", "This push channel no longer exists. Refresh the list.") : undefined);
export const pushChannelInputError = (code: string | undefined) => (code && INPUT_ERRS[code] ? tr(INPUT_ERRS[code]) : undefined);
export function formatPushTestMessage(r: P.PushChannelTestResponse, saved = false, note = "", sep = ", ") {
  const label = `${saved ? t("已保存配置测试", "Saved configuration test ") : t("测试", "Test ")}${r.ok ? t("成功", "succeeded") : t("失败", "failed")}`;
  const info = [r.ok ? null : r.code, r.status && `HTTP ${r.status}`].filter(Boolean).join(sep);
  return [t(`${label}（${info}）。`, `${label} (${info}).`), r.ok ? undefined : pushChannelInputError(r.code), note].filter(Boolean).join(" ");
}
function actionErr(err: unknown, action: Action) {
  if (err instanceof InvalidDraft) return err.message;
  if (err instanceof KuloApiError) {
    const known = pushChannelManagementError(err.code) ?? pushChannelInputError(err.code);
    if (known) return known;
    if (err.status === 403) return t("请通过主机或安全连接管理推送通道。", "Use the host or a secure connection to manage push channels.");
    if (err.code === "push_channels_limit_reached") return t("最多可添加 32 个推送通道。", "You can add up to 32 push channels.");
  }
  const fb: Record<Action, Pair> = {
    save: ["保存失败，请重试。", "Could not save. Try again."],
    test: ["测试失败，请重试。", "Could not send the test. Try again."],
    rotate: ["轮换密钥失败，请重试。", "Could not rotate the secret. Try again."],
  };
  return tr(fb[action]);
}
const mustParse = <T,>(r: { success: boolean; data?: T }) => {
  if (!r.success) throw new InvalidDraft(t("请检查通道名称和设置。", "Check the channel name and settings."));
  return r.data!;
};

export function PushChannelModal({ channel, onClose, onSaved, onSecretRotated, signingSecretPanel, onAccessDenied }: {
  channel?: P.PushChannelView; onClose: () => void; onSaved: (ch: P.PushChannelView, secret?: string) => void;
  onSecretRotated?: (ch: P.PushChannelView, secret: string) => void; signingSecretPanel?: ReactNode; onAccessDenied?: (c: unknown) => boolean;
}) {
  useI18n();
  const formId = useId();
  const initAuth: AuthType = channel?.type === "ntfy" ? channel.authType : "none";
  const [d, setD] = useState<Draft>(() => initDraft(channel));
  const [adv, setAdv] = useState(false);
  const [fb, setFb] = useState<{ ok: boolean; text: string }>();
  const act = useKeyedAction();
  const busy = Boolean(act.busy);
  const parsed = P.parsePushChannelTargetInput(d.address, channel?.type ?? d.type);
  const type = channel?.type ?? d.type ?? (parsed.ok ? parsed.target.type : "bark");
  const spec = type === "ntfy" ? undefined : SECRET_SPEC[type];
  const defName = parsed.ok ? parsed.defaultName : (channel ? new URL(channel.endpointSummary).hostname : "");
  const name = d.name ?? defName;
  const policy: Policy = {
    name: name.trim() || defName, triggerMode: d.always ? "always_offline" : "fallback_when_no_apns",
    contentPreview: d.preview, categories: d.categories.length === CATS.length ? null : d.categories,
  };
  const prevCats = channel?.categories ?? CATS;
  const nextCats = policy.categories ?? CATS;
  const changes: Partial<Policy> = channel ? {
    ...Object.fromEntries((["name", "triggerMode", "contentPreview"] as const).filter((k) => policy[k] !== channel[k]).map((k) => [k, policy[k]])),
    ...((prevCats.length !== nextCats.length || nextCats.some((i) => !prevCats.includes(i))) && { categories: policy.categories }),
  } : {};
  const policyDirty = Object.keys(changes).length > 0;
  const hasAddr = Boolean(d.address.trim());
  const hasSaved = (channel?.type === "bark" && channel.hasBarkEncryptKey) || (channel?.type === "webhook" && channel.hasAuthHeader);
  const savedPh = hasAddr ? t("更改地址时重新输入", "Re-enter when changing the URL") : t("留空保留已保存的值", "Leave blank to keep the saved value");
  const isDirty = Boolean(
    hasAddr || d.secret || d.token || d.username || d.password || d.clear || d.authType !== initAuth
    || (channel ? policyDirty : d.name?.trim() || d.type || d.always || d.preview !== null || d.categories.length !== CATS.length),
  );
  const chg = (p: Partial<Draft>) => {
    setD((c) => ({ ...c, ...p }));
    setFb(undefined);
  };
  const ifOk = (fn: () => void) => { if (act.mounted.current) fn(); };
  const api = pushChannelsApi;
  const run = (next: Action) => {
    setFb(undefined);
    void act.run(next, async () => {
      if (next === "rotate") {
        if (channel?.type !== "webhook") return;
        const dirty = Boolean(d.address || d.secret || d.clear || name !== channel.name || policyDirty);
        const res = await api.rotateSecret(channel.id);
        return ifOk(() => (dirty && onSecretRotated ? onSecretRotated : onSaved)(res.channel, res.signingSecret));
      }
      if (next === "test" && channel && !hasAddr) {
        const res = await api.test(channel.id);
        return ifOk(() => setFb({ ok: res.ok, text: formatPushTestMessage(res, true) }));
      }
      if (!parsed.ok && (hasAddr || !channel)) throw new InvalidDraft(t("请输入有效的推送地址或 Bark 设备密钥。", "Enter a valid push URL or Bark device key."));
      if (!d.categories.length) throw new InvalidDraft(t("请至少选择一种通知类型。", "Select at least one notification type."), true);
      const creds = buildCreds(type, d, channel);
      if (channel && next === "save") {
        const tg = parsed.ok ? parsed.target : undefined;
        const dest = !tg ? {} : tg.type === "webhook" ? { url: tg.url } : {
          ...(tg.serverOrigin !== channel.endpointSummary && { serverOrigin: tg.serverOrigin }),
          ...(tg.type === "bark" ? { deviceKey: tg.deviceKey } : { topic: tg.topic }),
        };
        const mat = { ...dest, ...creds };
        const patch = Object.keys(mat).length ? { ...changes, type: channel.type, ...mat } : changes;
        const updated = Object.keys(patch).length
          ? (await api.update(channel.id, mustParse(P.PushChannelUpdateRequestSchema.safeParse(patch)))).channel : channel;
        return ifOk(() => onSaved(updated));
      }
      if (!parsed.ok) return;
      const supplied = Object.fromEntries(Object.entries(creds).filter(([, v]) => v !== null));
      const payload = mustParse(P.PushChannelCreateRequestSchema.safeParse({ ...parsed.target, ...policy, ...supplied }));
      if (next === "test") {
        const res = await api.testPreview(payload);
        const note = [
          type === "webhook" && t("本次测试使用临时签名密钥。", "This test used a temporary signing key."),
          spec && hasSaved && !d.clear && !d.secret && tr(spec[6]),
        ].filter(Boolean).join(" ");
        return ifOk(() => setFb({ ok: res.ok, text: formatPushTestMessage(res, false, note) }));
      }
      const res = await api.create(payload);
      ifOk(() => onSaved(res.channel, res.signingSecret));
    }, {
      onError: (_m, err) => {
        if (onAccessDenied?.(err)) return;
        if (err instanceof InvalidDraft && err.advanced) setAdv(true);
        setFb({ ok: false, text: actionErr(err, next) });
      },
    });
  };
  const tf = (key: keyof Draft, label: string, o?: { req?: boolean; secret?: boolean; ph?: string; dis?: boolean; url?: boolean; val?: string }) => (
    <FormField
      label={label} value={o?.val ?? String(d[key] ?? "")} onChange={(v) => chg({ [key]: v })}
      isDisabled={busy || o?.dis} isRequired={o?.req} placeholder={o?.ph} spellCheck={false}
      type={o?.secret ? "password" : "text"} autoComplete={o?.secret ? "new-password" : "off"} inputMode={o?.url ? "url" : undefined}
    />
  );
  const sel = <T extends string>(label: string, value: T, options: readonly { value: T; label: string }[], onChange: (v: T) => void, dis = false) => (
    <SelectField label={label} value={value} options={options} onChange={onChange} isDisabled={busy || dis} />
  );
  const ntfyPh = (m: "bearer" | "basic") => (channel?.type === "ntfy" && channel.authType === m ? savedPh : undefined);
  const authOpts = [
    { value: "none" as const, label: t("无", "None") },
    { value: "bearer" as const, label: "Bearer Token" },
    { value: "basic" as const, label: t("用户名和密码", "Username and password") },
  ];
  const prevOpts = [{ value: "inherit" as const, label: t("跟随全局", "Follow global") }, ...previewOptions()];
  const urlPh = channel ? t("留空保留已存地址", "Leave blank to keep saved URL") : "https://api.day.app/... | https://ntfy.sh/... | https://...";
  return (
    <AppModal
      open onClose={onClose} busy={busy} isDirty={isDirty} confirmDiscardWhenDirty size="md"
      title={channel ? t("编辑推送通道", "Edit push channel") : t("添加推送通道", "Add push channel")} bodyClassName="kulo-form-stack scrollbar"
      footer={
        <>
          <Button type="button" variant="secondary" isDisabled={busy} isPending={act.busy === "test"} onPress={() => run("test")}>
            {t("测试", "Test")}
          </Button>
          {modalFooter({ formId, confirmLabel: t("保存", "Save"), busy, pending: act.busy === "save", onCancel: onClose })}
        </>
      }
    >
      <form id={formId} className="kulo-form-stack" autoComplete="off" noValidate onSubmit={onSubmitForm(() => run("save"))} onKeyDown={guardImeEnter}>
        {tf("address", t("推送地址", "Push URL"), { url: true, req: !channel, ph: urlPh })}
        {sel(t("类型", "Type"), type, TYPE_OPTS, (v) => chg({ type: v, secret: "" }), Boolean(channel))}
        {tf("name", t("名称", "Name"), { val: name, ph: defName || t("默认使用主机名", "Defaults to hostname") })}
        <Disclosure isExpanded={adv} onExpandedChange={setAdv}>
          <Disclosure.Heading>
            <Disclosure.Trigger className="inline-flex min-h-(--kulo-control-height-compact) items-center gap-2">
              {t("高级选项", "Advanced options")}<Disclosure.Indicator />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content><Disclosure.Body className="kulo-form-stack pt-4">
            <SwitchRow
              layout="form" label={t("有原生推送时也发送", "Also send when native push is available")}
              isSelected={d.always} onChange={(always) => chg({ always })} isDisabled={busy}
            />
            {sel(t("锁屏通知预览", "Lock screen preview"), d.preview ?? "inherit", prevOpts, (v) => chg({ preview: v === "inherit" ? null : v }))}
            {spec && tf("secret", tr(spec[2]), { secret: true, dis: d.clear, ph: hasSaved ? savedPh : tr(spec[3]) })}
            {type === "ntfy" && (
              <>
                {sel(t("认证方式", "Authentication"), d.authType, authOpts, (authType) => chg({ authType }))}
                {d.authType === "bearer" && tf("token", "Token", { secret: true, ph: ntfyPh("bearer") })}
                {d.authType === "basic" && (
                  <div className="kulo-form-grid">
                    {tf("username", t("用户名", "Username"), { ph: ntfyPh("basic") })}
                    {tf("password", t("密码", "Password"), { secret: true, ph: ntfyPh("basic") })}
                  </div>
                )}
              </>
            )}
            {spec && hasSaved && checkItem({
              className: "kulo-form-field", isSelected: d.clear, isDisabled: busy,
              onChange: (clear) => chg({ clear }), children: tr(spec[4]),
            })}
            {channel?.type === "webhook" && (
              <Button
                className="self-start" type="button" size="sm" variant="secondary"
                isDisabled={busy} isPending={act.busy === "rotate"} onPress={() => run("rotate")}
              >
                {t("轮换签名密钥", "Rotate signing secret")}
              </Button>
            )}
            <CheckboxGroup
              className="kulo-form-field" variant="secondary" value={d.categories} isDisabled={busy}
              onChange={(vals) => chg({ categories: CATS.filter((i) => vals.includes(i)) })}
            >
              <Label>{t("通知类型", "Notification types")}</Label>
              {CATS.map((k) => checkItem({ key: k, value: k, children: tr(CAT_LABELS[k]) }))}
            </CheckboxGroup>
          </Disclosure.Body></Disclosure.Content>
        </Disclosure>
        {fb && <StatusAlert role={fb.ok ? "status" : "alert"} status={fb.ok ? "success" : "danger"}>{fb.text}</StatusAlert>}
      </form>
      {signingSecretPanel}
    </AppModal>
  );
}
