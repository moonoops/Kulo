import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Checkbox, CheckboxGroup, Disclosure, Input, Label, ListBox, Modal, Select, Switch, TextField } from "@heroui/react";
import {
  ApnsPushCategorySchema, BarkPushChannelConfigSchema, NtfyPushChannelAuthSchema, PushChannelCreateRequestSchema,
  PushChannelUpdateRequestSchema, WebhookPushChannelConfigSchema, parsePushChannelTargetInput,
  type ApnsContentPreviewMode, type ApnsPushCategory, type NtfyPushChannelAuth, type PushChannelTarget,
  type PushChannelTestResponse, type PushChannelType, type PushChannelView,
} from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { createPushChannel, rotateWebhookSecret, testPushChannel, testPushChannelPreview, updatePushChannel } from "./push-channels-api";

const categories = ApnsPushCategorySchema.options;
const typeLabels = { bark: "Bark", ntfy: "ntfy", webhook: "Webhook" };
const categoryLabels = () => ({
  reply_completed: t("回复完成", "Reply ready"), attention_required: t("请求待确认", "Request needs attention"),
  run_failed: t("运行失败", "Run failed"), assistant_alert: t("助手提醒", "Assistant alert"),
  ticket_attention: t("任务待确认", "Task needs attention"), ticket_failed: t("任务失败", "Task failed"),
  proactive_topic: t("主动话题", "Assistant started a topic"),
});
type AuthType = NtfyPushChannelAuth["type"] | "none";
type Credentials = { barkEncryptKey?: string | null; auth?: NtfyPushChannelAuth | null; authHeader?: string | null };
type Draft = {
  address: string; manualType?: PushChannelType; manualName?: string;
  always: boolean; preview: ApnsContentPreviewMode | null; categories: ApnsPushCategory[];
  barkKey: string; authType: AuthType; token: string; username: string; password: string; header: string; clearSecret: boolean;
};
type Action = "save" | "test" | "rotate";
type Feedback = { ok: boolean; text: string };
class InvalidDraft extends Error {
  constructor(message: string, readonly advanced = false) { super(message); }
}

function credentialsFor(type: PushChannelType, draft: Draft, channel: PushChannelView | undefined): Credentials {
  if (type === "bark") {
    if (draft.clearSecret) return { barkEncryptKey: null };
    if (!draft.barkKey) return {};
    if (!BarkPushChannelConfigSchema.shape.barkEncryptKey.safeParse(draft.barkKey).success)
      throw new InvalidDraft(t("Bark 加密密钥必须是 32 个 UTF-8 字节。", "The Bark encryption key must be 32 UTF-8 bytes."), true);
    return { barkEncryptKey: draft.barkKey };
  }
  if (type === "webhook") {
    if (draft.clearSecret) return { authHeader: null };
    if (!draft.header) return {};
    if (!WebhookPushChannelConfigSchema.shape.authHeader.safeParse(draft.header).success)
      throw new InvalidDraft(t("请输入有效的 Authorization 请求头值。", "Enter a valid Authorization header value."), true);
    return { authHeader: draft.header };
  }
  const savedAuth = channel?.type === "ntfy" ? channel.authType : "none";
  if (draft.authType === "none") return savedAuth === "none" ? {} : { auth: null };
  const blank = draft.authType === "bearer" ? !draft.token : !draft.username && !draft.password;
  if (blank && savedAuth === draft.authType && !draft.address.trim()) return {};
  const auth = NtfyPushChannelAuthSchema.safeParse(draft.authType === "bearer"
    ? { type: "bearer", token: draft.token } : { type: "basic", username: draft.username, password: draft.password });
  if (!auth.success) throw new InvalidDraft(draft.authType === "bearer" ? t("请输入有效的 Bearer 令牌。", "Enter a valid bearer token.")
    : t("请输入有效的用户名和密码。", "Enter both a valid username and password."), true);
  return { auth: auth.data };
}

type Policy = Pick<PushChannelView, "name" | "triggerMode" | "contentPreview" | "categories">;
function changedPolicy(channel: PushChannelView, policy: Policy): Partial<Policy> {
  const oldCategories = channel.categories ?? categories, nextCategories = policy.categories ?? categories;
  const changes: Partial<Policy> = {};
  if (policy.name !== channel.name) changes.name = policy.name;
  if (policy.triggerMode !== channel.triggerMode) changes.triggerMode = policy.triggerMode;
  if (policy.contentPreview !== channel.contentPreview) changes.contentPreview = policy.contentPreview;
  if (oldCategories.length !== nextCategories.length || nextCategories.some(item => !oldCategories.includes(item)))
    changes.categories = policy.categories;
  return changes;
}

function channelPatch(channel: PushChannelView, changes: Partial<Policy>, target: PushChannelTarget | undefined, credentials: Credentials) {
  // Reads expose only the origin. A pasted key, topic or webhook path is an explicit replacement.
  const destination = !target ? {} : target.type === "webhook" ? { url: target.url } : {
    ...(target.serverOrigin !== channel.endpointSummary && { serverOrigin: target.serverOrigin }),
    ...(target.type === "bark" ? { deviceKey: target.deviceKey } : { topic: target.topic }),
  };
  const material = { ...destination, ...credentials };
  const patch = Object.keys(material).length ? { ...changes, type: channel.type, ...material } : changes;
  if (!Object.keys(patch).length) return undefined;
  const checked = PushChannelUpdateRequestSchema.safeParse(patch);
  if (!checked.success) throw new InvalidDraft(t("请检查通道名称和设置。", "Check the channel name and settings."));
  return checked.data;
}

export function pushChannelManagementError(code: string | undefined) {
  if (code?.startsWith("connection_vault_")) return t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again.");
  switch (code) {
    case "cluster_handover_in_progress": return t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly.");
    case "push_channel_not_found": return t("该推送通道已不存在，请刷新列表。", "This push channel no longer exists. Refresh the list.");
  }
}

export function pushChannelInputError(code: string | undefined) {
  switch (code) {
    case "outbound_blocked": return t("推送地址已被安全策略拦截，请检查主机地址或端口。", "This push URL is blocked by the outbound safety policy. Check the host or port.");
    case "invalid_target": return t("推送地址无效，请检查后重试。", "The push URL is invalid. Check it and try again.");
    case "invalid_push_channel": return t("推送通道参数无效，请检查填写内容。", "Push channel settings are invalid. Check your input.");
  }
}

function testFeedback(result: PushChannelTestResponse, saved: boolean, note = ""): Feedback {
  const label = result.ok
    ? (saved ? t("已保存配置测试成功", "Saved configuration test succeeded") : t("测试成功", "Test succeeded"))
    : (saved ? t("已保存配置测试失败", "Saved configuration test failed") : t("测试失败", "Test failed"));
  const details = [result.ok ? null : result.code, result.status && `HTTP ${result.status}`].filter(Boolean).join(", ");
  const guidance = result.ok ? undefined : pushChannelInputError(result.code);
  return { ok: result.ok, text: [t(`${label}（${details}）。`, `${label} (${details}).`), guidance, note].filter(Boolean).join(" ") };
}

function actionError(error: unknown, action: Action) {
  if (error instanceof InvalidDraft) return error.message;
  if (error instanceof KuloApiError) {
    const message = pushChannelManagementError(error.code) ?? pushChannelInputError(error.code);
    if (message) return message;
    if (error.status === 403) return t("请通过主机或安全连接管理推送通道。", "Use the host or a secure connection to manage push channels.");
    if (error.code === "push_channels_limit_reached") return t("最多可添加 32 个推送通道。", "You can add up to 32 push channels.");
  }
  return { save: t("保存失败，请重试。", "Could not save. Try again."), test: t("测试失败，请重试。", "Could not send the test. Try again."),
    rotate: t("轮换密钥失败，请重试。", "Could not rotate the secret. Try again.") }[action];
}

function ChannelText({ label, value, onChange, disabled, required, secret, placeholder, address }: {
  label: string; value: string; onChange: (value: string) => void; disabled?: boolean; required?: boolean;
  secret?: boolean; placeholder?: string; address?: boolean;
}) {
  return <TextField className="kulo-form-field" variant="secondary" value={value} onChange={onChange}
    isDisabled={disabled} isRequired={required} type={secret ? "password" : "text"} validationBehavior="aria">
    <Label>{label}</Label><Input variant="secondary" placeholder={placeholder} autoComplete={secret ? "new-password" : "off"}
      inputMode={address ? "url" : undefined} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
  </TextField>;
}

function ChannelSelect<K extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: K; options: Record<K, string>; onChange: (key: K) => void; disabled: boolean;
}) {
  return <Select className="kulo-form-field" variant="secondary" value={value} isDisabled={disabled}
    onChange={key => { if (typeof key === "string" && Object.hasOwn(options, key)) onChange(key as K); }}>
    <Label>{label}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
    <Select.Popover><ListBox>{Object.entries<string>(options).map(([id, text]) =>
      <ListBox.Item key={id} id={id} textValue={text}>{text}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></Select.Popover>
  </Select>;
}

export function PushChannelModal({ channel, onClose, onSaved, onSecretRotated, signingSecretPanel, onAccessDenied }: {
  channel?: PushChannelView; onClose: () => void; onSaved: (channel: PushChannelView, signingSecret?: string) => void;
  onSecretRotated?: (channel: PushChannelView, signingSecret: string) => void; signingSecretPanel?: ReactNode;
  onAccessDenied?: (cause: unknown) => boolean;
}) {
  useI18n();
  const formId = useId();
  const host = channel && new URL(channel.endpointSummary).hostname;
  const [draft, setDraft] = useState<Draft>(() => ({
    address: "", manualName: channel?.name,
    always: channel?.triggerMode === "always_offline", preview: channel?.contentPreview ?? null,
    categories: channel?.categories ?? categories, barkKey: "", authType: channel?.type === "ntfy" ? channel.authType : "none",
    token: "", username: "", password: "", header: "", clearSecret: false,
  }));
  const [advanced, setAdvanced] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const [action, setAction] = useState<Action>();
  const inFlight = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const busy = Boolean(action);
  const parsed = parsePushChannelTargetInput(draft.address, channel?.type ?? draft.manualType);
  const type = channel?.type ?? draft.manualType ?? (parsed.ok ? parsed.target.type : "bark");
  const defaultName = parsed.ok ? parsed.defaultName : host ?? "";
  const name = draft.manualName ?? defaultName;
  const policy: Policy = { name: name.trim() || defaultName, triggerMode: draft.always ? "always_offline" : "fallback_when_no_apns",
    contentPreview: draft.preview, categories: draft.categories.length === categories.length ? null : draft.categories };
  const changes = channel ? changedPolicy(channel, policy) : {};
  const hasAddress = Boolean(draft.address.trim());
  const hasSavedKey = channel?.type === "bark" && channel.hasBarkEncryptKey;
  const hasSavedHeader = channel?.type === "webhook" && channel.hasAuthHeader;
  const savedPlaceholder = hasAddress ? t("更改地址时重新输入", "Re-enter when changing the URL")
    : t("留空保留已保存的值", "Leave blank to keep the saved value");
  const labels = categoryLabels();
  const change = (patch: Partial<Draft>) => { setDraft(current => ({ ...current, ...patch })); setFeedback(undefined); };
  const changeOpen = (open: boolean) => { if (!open && !inFlight.current) onClose(); };

  async function run(next: Action) {
    if (inFlight.current) return;
    inFlight.current = true; setAction(next); setFeedback(undefined);
    try {
      if (next === "rotate") {
        if (channel?.type !== "webhook") return;
        const dirty = Boolean(draft.address || draft.header || draft.clearSecret || name !== channel.name || Object.keys(changes).length);
        const result = await rotateWebhookSecret(channel.id);
        if (mounted.current) (dirty && onSecretRotated ? onSecretRotated : onSaved)(result.channel, result.signingSecret);
        return;
      }
      if (next === "test" && channel && !hasAddress) {
        const result = await testPushChannel(channel.id);
        if (mounted.current) setFeedback(testFeedback(result, true));
        return;
      }
      if (!parsed.ok && (hasAddress || !channel))
        throw new InvalidDraft(t("请输入有效的推送地址或 Bark 设备密钥。", "Enter a valid push URL or Bark device key."));
      if (!draft.categories.length) throw new InvalidDraft(t("请至少选择一种通知类型。", "Select at least one notification type."), true);
      const credentials = credentialsFor(type, draft, channel);
      if (channel && next === "save") {
        const patch = channelPatch(channel, changes, parsed.ok ? parsed.target : undefined, credentials);
        const updated = patch ? (await updatePushChannel(channel.id, patch)).channel : channel;
        if (mounted.current) onSaved(updated);
        return;
      }
      if (!parsed.ok) return;
      const supplied = Object.fromEntries(Object.entries(credentials).filter(([, value]) => value !== null));
      const payload = PushChannelCreateRequestSchema.safeParse({ ...parsed.target, ...policy, ...supplied });
      if (!payload.success) throw new InvalidDraft(t("请检查通道名称和设置。", "Check the channel name and settings."));
      if (next === "test") {
        const result = await testPushChannelPreview(payload.data);
        const notes: string[] = [];
        if (type === "webhook") notes.push(t("本次测试使用临时签名密钥。", "This test used a temporary signing key."));
        if (hasSavedHeader && !draft.clearSecret && !draft.header) notes.push(t("本次测试未使用已保存的请求头。", "This test did not use the saved authorization header."));
        if (hasSavedKey && !draft.clearSecret && !draft.barkKey) notes.push(t("本次测试未使用已保存的加密密钥。", "This test did not use the saved encryption key."));
        if (mounted.current) setFeedback(testFeedback(result, false, notes.join(" ")));
      } else {
        const result = await createPushChannel(payload.data);
        if (mounted.current) onSaved(result.channel, result.signingSecret);
      }
    } catch (error) {
      if (mounted.current) {
        if (onAccessDenied?.(error)) return;
        if (error instanceof InvalidDraft && error.advanced) setAdvanced(true);
        setFeedback({ ok: false, text: actionError(error, next) });
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setAction(undefined);
    }
  }

  return <Modal isOpen onOpenChange={changeOpen}>
    <Modal.Backdrop isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy} onOpenChange={changeOpen}>
      <Modal.Container placement="center" size="md" scroll="inside"><Modal.Dialog>
        <Modal.Header><Modal.Heading>{channel ? t("编辑推送通道", "Edit push channel") : t("添加推送通道", "Add push channel")}</Modal.Heading></Modal.Header>
        <Modal.Body className="kulo-form-stack scrollbar">
          <form id={formId} className="kulo-form-stack" autoComplete="off" noValidate
            onSubmit={event => { event.preventDefault(); void run("save"); }}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }}>
            <ChannelText label={t("推送地址", "Push URL")} address value={draft.address} required={!channel} disabled={busy}
              onChange={address => change({ address })} placeholder={channel ? t("留空保留已存地址", "Leave blank to keep saved URL")
                : "https://api.day.app/... | https://ntfy.sh/... | https://..."} />
            <ChannelSelect label={t("类型", "Type")} options={typeLabels} value={type} disabled={busy || Boolean(channel)} onChange={manualType => change({ manualType })} />
            <ChannelText label={t("名称", "Name")} value={name} placeholder={defaultName || t("默认使用主机名", "Defaults to hostname")} disabled={busy} onChange={manualName => change({ manualName })} />
            <Disclosure isExpanded={advanced} onExpandedChange={setAdvanced}>
              <Disclosure.Heading><Disclosure.Trigger className="inline-flex min-h-(--kulo-control-height-compact) items-center gap-2">
                {t("高级选项", "Advanced options")}<Disclosure.Indicator />
              </Disclosure.Trigger></Disclosure.Heading>
              <Disclosure.Content><Disclosure.Body className="kulo-form-stack pt-4">
                <Switch className="kulo-form-field" isSelected={draft.always} onChange={always => change({ always })} isDisabled={busy}>
                  <Switch.Content className="kulo-form-toggle"><Label>{t("有原生推送时也发送", "Also send when native push is available")}</Label><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
                <ChannelSelect label={t("锁屏通知预览", "Lock screen preview")} disabled={busy} value={draft.preview ?? "inherit"}
                  options={{ inherit: t("跟随全局", "Follow global"), none: t("通用通知", "Generic notification"), title: t("仅标题", "Title only"), full: t("标题和摘要", "Title and summary") }}
                  onChange={value => change({ preview: value === "inherit" ? null : value })} />
                {type === "bark" && <ChannelText label={t("加密密钥（可选）", "Encryption key (optional)")} secret value={draft.barkKey}
                  placeholder={hasSavedKey ? savedPlaceholder : t("32 个 UTF-8 字节（可选）", "32 UTF-8 bytes (optional)")} disabled={busy || draft.clearSecret} onChange={barkKey => change({ barkKey })} />}
                {type === "ntfy" && <>
                  <ChannelSelect label={t("认证方式", "Authentication")} disabled={busy} value={draft.authType} options={{ none: t("无", "None"), bearer: "Bearer Token", basic: t("用户名和密码", "Username and password") }}
                    onChange={authType => change({ authType })} />
                  {draft.authType === "bearer" && <ChannelText label="Token" secret value={draft.token} disabled={busy}
                    placeholder={channel?.type === "ntfy" && channel.authType === "bearer" ? savedPlaceholder : undefined} onChange={token => change({ token })} />}
                  {draft.authType === "basic" && <div className="kulo-form-grid">
                    <ChannelText label={t("用户名", "Username")} value={draft.username} disabled={busy}
                      placeholder={channel?.type === "ntfy" && channel.authType === "basic" ? savedPlaceholder : undefined} onChange={username => change({ username })} />
                    <ChannelText label={t("密码", "Password")} secret value={draft.password} disabled={busy}
                      placeholder={channel?.type === "ntfy" && channel.authType === "basic" ? savedPlaceholder : undefined} onChange={password => change({ password })} />
                  </div>}
                </>}
                {type === "webhook" && <ChannelText label={t("Authorization 请求头（可选）", "Authorization header (optional)")} secret value={draft.header} disabled={busy || draft.clearSecret}
                  placeholder={hasSavedHeader ? savedPlaceholder : t("可选", "Optional")} onChange={header => change({ header })} />}
                {(hasSavedKey || hasSavedHeader) && <Checkbox className="kulo-form-field" variant="secondary" isSelected={draft.clearSecret} isDisabled={busy}
                  onChange={clearSecret => change({ clearSecret })}><Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>
                    {hasSavedKey ? t("清除已保存的加密密钥", "Clear saved encryption key") : t("清除已保存的请求头", "Clear saved authorization header")}
                  </Checkbox.Content></Checkbox>}
                {channel?.type === "webhook" && <Button className="self-start" type="button" size="sm" variant="secondary" isDisabled={busy} isPending={action === "rotate"}
                  onPress={() => void run("rotate")}>{t("轮换签名密钥", "Rotate signing secret")}</Button>}
                <CheckboxGroup className="kulo-form-field" variant="secondary" value={draft.categories} isDisabled={busy}
                  onChange={values => change({ categories: categories.filter(item => values.includes(item)) })}>
                  <Label>{t("通知类型", "Notification types")}</Label>
                  {categories.map(item => <Checkbox key={item} value={item} variant="secondary">
                    <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>{labels[item]}</Checkbox.Content></Checkbox>)}
                </CheckboxGroup>
              </Disclosure.Body></Disclosure.Content>
            </Disclosure>
            {feedback && <Alert role={feedback.ok ? "status" : "alert"} status={feedback.ok ? "success" : "danger"}>
              <Alert.Indicator /><Alert.Content>{feedback.text}</Alert.Content></Alert>}
          </form>
          {signingSecretPanel}
        </Modal.Body>
        <Modal.Footer>
          <Button type="button" variant="secondary" isDisabled={busy} isPending={action === "test"} onPress={() => void run("test")}>{t("测试", "Test")}</Button>
          <Button type="button" variant="tertiary" isDisabled={busy} onPress={() => changeOpen(false)}>{t("取消", "Cancel")}</Button>
          <Button type="submit" form={formId} variant="primary" isDisabled={busy} isPending={action === "save"}>{t("保存", "Save")}</Button>
        </Modal.Footer>
      </Modal.Dialog></Modal.Container>
    </Modal.Backdrop>
  </Modal>;
}
