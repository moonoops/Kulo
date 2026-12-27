import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { Button, Card, Link } from "@heroui/react";
import { isValidMcpEnvKey, redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { FoldSection, FormField, SecretField, SelectField, StatusAlert, SwitchRow, type FormFieldProps, type SecretFieldProps } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId, useKeyedAction } from "../../lib/async-hooks";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import { ConnectionAccessFields, initialAccess } from "./connection-access";
import { guardImeEnter } from "./device-api";
import { isLoopbackHostname } from "./mcp-paste-parser";
import { biOpts, focusLater, Note, onSubmitForm } from "./settings-shared-utils";

const KINDS: Record<P.ConnectionKind, readonly [string, string]> = {
  connector: ["连接器", "Connector"], ssh: ["SSH 服务器", "SSH server"], account: ["账号", "Account"], "api-key": ["API Key", "API Key"],
  custom: ["自定义凭据", "Custom credentials"], app: ["预置应用", "Built-in app"], mcp: ["MCP 应用", "MCP app"],
};
const CRED_KINDS: readonly P.ConnectionKind[] = ["account", "ssh", "api-key", "custom"];
const AUTH_MODES: readonly P.McpAuthMode[] = ["oauth", "bearer", "header", "none"];
const RESERVED = new Set("__binding __proto__ constructor prototype toString valueOf hasOwnProperty isPrototypeOf propertyIsEnumerable toLocaleString".split(" "));
const AGGREGATORS = new Set(["composio", "zapier"]);

export const connectionKindLabel = (k: P.ConnectionKind) => t(KINDS[k][0], KINDS[k][1]);
export const mcpAuthModeLabel = (m: P.McpAuthMode): string => ({
  oauth: "OAuth 2.1", bearer: "Bearer Token", header: t("自定义请求头", "Custom header"), none: t("无认证", "No auth"),
})[m];

export interface ConnectionCredentialDraft extends P.ConnectionCredentialField { value: string }
export interface ConnectionDraft {
  kind: P.ConnectionKind; category: P.ConnectionCategory; appId?: P.ConnectionApplicationId;
  name: string; host: string; port: string; username: string; sshDeviceId: string; sshConfigHost: string; url: string;
  authType: P.ConnectionAuthType; headerName: string; sshAuth: "password" | "private-key";
  password: string; privateKey: string; passphrase: string; apiKey: string; clientSecret: string;
  typeLabel: string; instructions: string; credentialFields: ConnectionCredentialDraft[];
  mcpTransport: P.McpTransportKind; mcpPresetId?: string; mcpAuthMode: P.McpAuthMode;
  mcpOAuthClientId: string; mcpOAuthScope: string; mcpOAuthCallbackPort: string;
  mcpCommand: string; mcpArgsText: string; mcpCwd: string; mcpAppsEnabled: boolean;
}
type StrKey = NonNullable<{ [K in keyof ConnectionDraft]: ConnectionDraft[K] extends string ? K : never }[keyof ConnectionDraft]>;

export interface DraftOps {
  setDraft: (fn: (cur: ConnectionDraft) => ConnectionDraft) => void;
  change: <K extends keyof ConnectionDraft>(key: K, val: ConnectionDraft[K]) => void;
  changeField: (key: string, patch: Partial<Pick<ConnectionCredentialDraft, "label" | "value">>) => void;
  addField: () => void; removeField: (key: string) => void;
  formRef?: RefObject<HTMLFormElement | null>; addFieldRef?: RefObject<HTMLButtonElement | null>;
}

export const switchDraftKind = (cur: ConnectionDraft, kind: P.ConnectionKind): ConnectionDraft =>
  clearConnectionDraftSecrets({
    ...cur, kind, sshDeviceId: "", sshConfigHost: "",
    typeLabel: kind === "custom" && !cur.typeLabel ? t("自定义凭据", "Custom credentials") : cur.typeLabel,
    credentialFields: kind === "custom" && !cur.credentialFields.length
      ? [{ key: "credential", label: t("凭据", "Credentials"), value: "" }] : cur.credentialFields,
  });

export function isSshTargetChanged(d: ConnectionDraft, ex?: P.ConnectionRecordView): boolean {
  if (d.kind !== "ssh" || ex?.kind !== "ssh" || !ex.hasCredential) return false;
  const port = Number(d.port);
  return (Boolean(ex.host) && d.host.trim() !== ex.host)
    || (Boolean(ex.username) && d.username.trim() !== ex.username)
    || (Boolean(ex.host) && Number.isInteger(port) && port !== (ex.port ?? 22));
}

export function isAggregatorMcpDraft(d: Pick<ConnectionDraft, "mcpPresetId" | "url">): boolean {
  if (d.mcpPresetId && AGGREGATORS.has(d.mcpPresetId)) return true;
  const h = d.url.trim() ? URL.parse(d.url.trim())?.hostname.toLowerCase() : undefined;
  return Boolean(h && (h === "backend.composio.dev" || h.endsWith(".composio.dev") || h === "mcp.zapier.com" || h.endsWith(".zapier.com")));
}

export function createConnectionDraft(input: P.ConnectionSetupInput, ex?: P.ConnectionRecordView): ConnectionDraft {
  const kind = input.kind ?? ex?.kind ?? "ssh";
  const category = input.category ?? ex?.category ?? (kind === "app" || kind === "mcp" || kind === "connector" ? "app" : "credential");
  const mcpTransport: P.McpTransportKind = input.mcpTransport ?? ex?.mcpTransport ?? (input.mcpCommand || ex?.mcpCommand ? "stdio" : "http");
  const fromSec = ex?.secretFields.length ? ex.secretFields.map((key) => ({ key, label: key })) : null;
  const schema = input.credentialFields ?? ex?.credentialFields ?? (
    kind === "custom"
      ? (fromSec ?? [{ key: "credential", label: t("凭据", "Credentials") }])
      : kind === "mcp" && mcpTransport === "stdio" ? (fromSec ?? []) : []
  );
  const str = <K extends keyof P.ConnectionSetupInput & keyof P.ConnectionRecordView>(k: K, d = "") => (input[k] ?? ex?.[k] ?? d) as string;
  const cb = input.mcpOAuthCallbackPort ?? ex?.mcpOAuthCallbackPort;
  const defType = kind === "custom" ? t("自定义凭据", "Custom credentials") : "";
  return {
    kind, category, appId: input.appId ?? ex?.appId, name: str("name"), host: str("host"),
    port: String(input.port ?? ex?.port ?? 22), username: str("username"),
    sshDeviceId: str("sshDeviceId"), sshConfigHost: str("sshConfigHost"), url: str("url"),
    authType: input.authType ?? ex?.authType ?? "bearer", headerName: str("headerName", "X-API-Key"),
    sshAuth: ex?.secretFields.includes("privateKey") ? "private-key" : "password",
    password: "", privateKey: "", passphrase: "", apiKey: "", clientSecret: "",
    typeLabel: str("typeLabel", defType), instructions: str("instructions"),
    credentialFields: schema.map(({ key, label }) => ({ key, label, value: "" })),
    mcpTransport, mcpPresetId: input.mcpPresetId ?? ex?.mcpPresetId,
    mcpAuthMode: input.mcpAuthMode ?? ex?.mcpAuthMode ?? "oauth",
    mcpOAuthClientId: str("mcpOAuthClientId"), mcpOAuthScope: str("mcpOAuthScope"),
    mcpOAuthCallbackPort: cb !== undefined ? String(cb) : "", mcpCommand: str("mcpCommand"),
    mcpArgsText: (input.mcpArgs ?? ex?.mcpArgs ?? []).join("\n"), mcpCwd: str("mcpCwd"),
    mcpAppsEnabled: Boolean(input.mcpAppsEnabled ?? ex?.mcpAppsEnabled),
  };
}

export const clearConnectionDraftSecrets = (d: ConnectionDraft): ConnectionDraft => ({
  ...d, password: "", privateKey: "", passphrase: "", apiKey: "", clientSecret: "",
  credentialFields: d.credentialFields.map((f) => ({ ...f, value: "" })),
});

class ConnectionFormError extends Error {}
const need = (ok: unknown, zh: string, en: string) => { if (!ok) throw new ConnectionFormError(t(zh, en)); };

function checkUrl(raw: string, mcp: boolean): URL {
  const u = URL.parse(raw);
  need(u, mcp ? "无效的 MCP 地址。" : "无效的网址。", mcp ? "Invalid MCP URL." : "Invalid URL.");
  if (mcp) {
    need(!u!.username && !u!.password && !u!.search && !u!.hash, "MCP 地址不能含凭证或参数。", "MCP URL cannot include credentials or queries.");
    need(u!.protocol === "http:" ? isLoopbackHostname(u!.hostname) : u!.protocol === "https:", "远程 MCP 须使用 HTTPS。", "Remote MCP must use HTTPS.");
  } else {
    need(u!.protocol === "https:" && !u!.username && !u!.password, "须使用 HTTPS 且不含账号密码。", "Use HTTPS without embedded credentials.");
  }
  return u!;
}

function collectFields(fields: readonly ConnectionCredentialDraft[], isEnv: boolean) {
  need(fields.length <= 32, isEnv ? "最多 32 个环境变量。" : "最多 32 个凭据字段。", isEnv ? "Max 32 env vars." : "Max 32 fields.");
  const seen = new Set<string>();
  const enc = new TextEncoder();
  const schema: P.ConnectionCredentialField[] = [];
  const secrets: Record<string, string> = {};
  for (const f of fields) {
    const k = isEnv ? f.label.trim().toUpperCase() : f.key;
    const lbl = isEnv ? k : f.label.trim();
    if (isEnv) {
      need(isValidMcpEnvKey(k) && !seen.has(k), "环境变量名无效或重复。", "Env var names must be unique uppercase.");
    } else {
      need(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(k) && !RESERVED.has(k) && !seen.has(k), "凭据字段无效。", "Invalid credential field.");
      need(lbl && lbl.length <= 120, "字段名称须 1–120 字。", "Field name must be 1–120 chars.");
    }
    seen.add(k);
    schema.push({ key: k, label: lbl });
    if (f.value !== "") {
      if (!isEnv) need(enc.encode(f.value).byteLength <= 256 * 1024 && !f.value.includes("\0"), "凭据内容过长或无效。", "Value too long or invalid.");
      secrets[k] = f.value;
    }
  }
  const hasSec = Object.keys(secrets).length > 0;
  if (!isEnv && hasSec) need(enc.encode(JSON.stringify(secrets)).byteLength <= 768 * 1024, "凭据总大小不能超过 768 KiB。", "Max total size 768 KiB.");
  return { schema, secrets: hasSec ? secrets : undefined };
}

export function connectionSaveRequest(d: ConnectionDraft, input: P.ConnectionSetupInput): P.ConnectionSaveRequest {
  const name = d.name.trim();
  const typeLabel = d.typeLabel.trim();
  const instructions = d.instructions.trim();
  need(name, "请输入连接名称。", "Enter a connection name.");
  need(typeLabel.length <= 120, "凭据类型最多 120 字。", "Type label max 120 chars.");
  need(instructions.length <= 8000, "用途最多 8000 字。", "Purpose max 8,000 chars.");
  const req: P.ConnectionSaveRequest = {
    name, kind: d.kind, category: d.category,
    ...(input.connectionId ? { id: input.connectionId, expectedRevision: input.expectedRevision } : {}),
    ...(typeLabel ? { typeLabel } : {}),
    ...(d.kind === "custom" || input.connectionId || d.instructions || input.instructions !== undefined ? { instructions } : {}),
  };

  if (d.kind === "app") {
    need(d.appId, "请选择预置应用。", "Select an app.");
    req.category = "app";
    req.appId = d.appId;
    if (d.apiKey) req.secrets = { apiKey: d.apiKey };
  } else if (d.kind === "mcp") {
    req.category = "app";
    req.mcpTransport = d.mcpTransport;
    if (d.mcpTransport === "http") {
      need(d.url.trim(), "请输入 MCP 服务地址。", "Enter MCP server URL.");
      req.url = checkUrl(d.url.trim(), true).href;
      req.mcpAuthMode = d.mcpAuthMode;
      if (d.mcpPresetId) req.mcpPresetId = d.mcpPresetId;
      if (d.mcpAuthMode === "header") req.headerName = d.headerName.trim() || "X-API-Key";
      if ((d.mcpAuthMode === "bearer" || d.mcpAuthMode === "header") && d.apiKey) req.secrets = { apiKey: d.apiKey };
      else if (d.mcpAuthMode === "oauth") {
        const cid = d.mcpOAuthClientId.trim();
        const scope = d.mcpOAuthScope.trim();
        const pr = d.mcpOAuthCallbackPort.trim();
        if (cid) req.mcpOAuthClientId = cid;
        if (scope) req.mcpOAuthScope = scope;
        if (pr) {
          const port = Number(pr);
          need(Number.isInteger(port) && port >= 1024 && port <= 65535, "回调端口须 1024–65535。", "Port must be 1024–65535.");
          req.mcpOAuthCallbackPort = port;
        }
        if (cid && d.clientSecret) req.secrets = { clientSecret: d.clientSecret };
      }
    } else {
      const cmd = d.mcpCommand.trim();
      need(cmd, "请填写启动命令。", "Enter local MCP command.");
      need(!/^\.\.?\//.test(cmd) && !cmd.includes(".."), "不能使用相对路径。", "Relative paths not allowed.");
      req.mcpCommand = cmd;
      const args = d.mcpArgsText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      need(args.length <= 64, "参数最多 64 项。", "Max 64 arguments.");
      if (args.length) req.mcpArgs = args;
      if (d.mcpCwd.trim()) req.mcpCwd = d.mcpCwd.trim();
      const { schema, secrets } = collectFields(d.credentialFields, true);
      if (schema.length || input.connectionId) req.credentialFields = schema;
      if (secrets) req.secrets = secrets;
    }
    if (d.mcpAppsEnabled && !isAggregatorMcpDraft(d)) req.mcpAppsEnabled = true;
  } else if (d.kind === "custom") {
    need(typeLabel, "请输入凭据类型。", "Enter credential type.");
    const { schema, secrets } = collectFields(d.credentialFields, false);
    req.credentialFields = schema;
    if (secrets) req.secrets = secrets;
  } else if (d.kind === "ssh") {
    const sshDeviceId = d.sshDeviceId.trim();
    const sshConfigHost = d.sshConfigHost.trim();
    const port = Number(d.port);
    need(Number.isInteger(port) && port >= 1 && port <= 65535, "端口须 1–65535。", "Port must be 1–65535.");
    if (sshDeviceId && sshConfigHost) {
      req.sshDeviceId = sshDeviceId;
      req.sshConfigHost = sshConfigHost;
      if (d.host.trim()) req.host = d.host.trim();
      req.port = port;
      if (d.username.trim()) req.username = d.username.trim();
    } else {
      need(d.host.trim(), "请输入服务器地址。", "Enter server address.");
      req.host = d.host.trim();
      req.port = port;
      req.username = d.username.trim();
      if (d.sshAuth === "private-key") {
        if (d.privateKey.trim() || d.passphrase) {
          req.secrets = { ...(d.privateKey.trim() ? { privateKey: d.privateKey } : {}), ...(d.passphrase ? { passphrase: d.passphrase } : {}) };
        }
      } else if (d.password) req.secrets = { password: d.password };
    }
  } else {
    req.url = d.url.trim();
    if (req.url) checkUrl(req.url, false);
    if (d.kind === "account" || d.authType === "basic") {
      req.username = d.username.trim();
      req.authType = "basic";
      if (d.password) req.secrets = { password: d.password };
    } else {
      req.authType = d.authType;
      if (d.authType === "header") req.headerName = d.headerName.trim();
      if (d.apiKey) req.secrets = { apiKey: d.apiKey };
    }
  }
  return req;
}

export function buildCheckedSaveRequest(d: ConnectionDraft, input: P.ConnectionSetupInput, ex?: P.ConnectionRecordView) {
  const payload = connectionSaveRequest(d, input);
  need(!(isSshTargetChanged(d, ex) && !payload.secrets?.password && !payload.secrets?.privateKey),
    "修改 SSH 地址、端口或用户名时请重新输入密码或私钥。", "Re-enter password or private key when changing SSH target.");
  return payload;
}

export function safeConnectionInputError(err: unknown, d?: ConnectionDraft): string {
  if (err instanceof ConnectionFormError) return redactSensitiveText(err.message,
    d ? [d.password, d.privateKey, d.passphrase, d.apiKey, d.clientSecret, ...d.credentialFields.map((f) => f.value)].filter(Boolean) : []);
  if (err instanceof KuloApiError) {
    if (err.code === "connection_conflict" || err.code === "connection_input_expired") return t("连接已变更，请重新打开。", "The connection changed. Reopen it and try again.");
    if (err.code === "connection_ssh_host_exists") return t("该设备上的此 SSH 主机已添加。", "This SSH host on that device is already added.");
    if (err.code === "connection_device_offline") return t("所在设备当前离线，请联网后重试。", "The device is offline. Reconnect and try again.");
    if (err.code === "connection_device_unsupported") return t("所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。", "Update Kulo on this device to use its ~/.ssh config.");
    if (err.code === "connection_vault_unavailable") return t("请先解锁主机凭据库。", "Unlock the host vault first.");
    if (err.status === 403) return t("请在有管理权限的电脑上操作。", "Use an authorized computer.");
    if (err.status === 400) return t("请检查填写内容。", "Check the form values.");
  }
  return t("操作失败，请检查连接后重试。", "Check the connection and try again.");
}

export interface NativePermissionPrompt { kind: P.NativeAppPermissionKind; opened: boolean; remote: boolean; message: string }

export function nativePermissionKindForError(err: unknown): P.NativeAppPermissionKind | null {
  const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  return code === "connection_messages_full_disk_access_required" ? "full-disk-access"
    : code === "connection_app_automation_required" ? "automation" : null;
}

export function nativePermissionPromptMessage(kind: P.NativeAppPermissionKind, state: "opened" | "remote" | "manual", appName: string, fallback?: string): string {
  if (state === "manual" && fallback) return fallback;
  const [zhP, enP, zhA, enA] = kind === "full-disk-access"
    ? ["完全磁盘访问权限", "Full Disk Access", "开启并重启 Kulo 后重新检查。", "Allow Kulo, restart, then check again."]
    : kind === "local-network"
      ? ["本地网络", "Local Network", "允许 Kulo 后重试连接。", "Allow Kulo, then retry."]
      : ["自动化", "Automation", `允许 Kulo 控制${appName}后重新检查。`, `Allow Kulo to control ${appName}, then check again.`];
  if (state === "opened") return t(`已打开系统设置的「${zhP}」。${zhA}`, `Opened ${enP} in System Settings. ${enA}`);
  if (state === "remote") return t(`请在运行 Kulo 主脑的 Mac 上打开「系统设置 → 隐私与安全性 → ${zhP}」，${zhA}`, `On the hub Mac, open System Settings → Privacy & Security → ${enP}. ${enA}`);
  return t(`请在系统设置的「${zhP}」中授权，${zhA}`, `Grant permission in System Settings → ${enP}. ${enA}`);
}

export async function resolveNativePermissionPrompt(
  error: unknown,
  opts: { appName: string; localHost?: boolean; openSettings?: (k: P.NativeAppPermissionKind, o?: { localHost?: boolean }) => Promise<"opened" | "remote"> },
): Promise<NativePermissionPrompt | null> {
  const kind = nativePermissionKindForError(error);
  if (!kind) return null;
  try {
    const out = await (opts.openSettings ?? openNativeAppPermissionSettings)(kind, { localHost: opts.localHost });
    return { kind, opened: out === "opened", remote: out === "remote", message: nativePermissionPromptMessage(kind, out, opts.appName) };
  } catch {
    return { kind, opened: false, remote: false, message: nativePermissionPromptMessage(kind, "manual", opts.appName) };
  }
}

export const visibleConnectionInputs = (inputs: P.ConnectionSetupInput[], clientId: string) =>
  inputs.filter((i) => i.status === "pending" && i.clientId === clientId);

export function useDraftFields(setDraft: Dispatch<SetStateAction<ConnectionDraft>>, draft: ConnectionDraft, onClear?: () => void): DraftOps {
  const formRef = useRef<HTMLFormElement>(null);
  const addFieldRef = useRef<HTMLButtonElement>(null);
  const focus = (key?: string) => focusLater(() => {
    const els = [...(formRef.current?.querySelectorAll<HTMLInputElement>("[data-credential-field-name]") ?? [])];
    (els.find((n) => n.dataset.credentialFieldName === key) ?? addFieldRef.current)?.focus();
  });
  return {
    formRef, addFieldRef, setDraft,
    change: (key, val) => {
      onClear?.();
      setDraft((c) => ({ ...c, [key]: val }));
    },
    changeField: (key, patch) => {
      onClear?.();
      setDraft((c) => ({ ...c, credentialFields: c.credentialFields.map((f) => f.key === key ? { ...f, ...patch } : f) }));
    },
    addField: () => {
      const key = generateClientId("field").replaceAll("-", "_");
      setDraft((c) => c.credentialFields.length >= 32 ? c : { ...c, credentialFields: [...c.credentialFields, { key, label: "", value: "" }] });
      focus(key);
    },
    removeField: (key) => {
      const i = draft.credentialFields.findIndex((f) => f.key === key);
      setDraft((c) => ({ ...c, credentialFields: c.credentialFields.filter((f) => f.key !== key) }));
      focus(draft.credentialFields[i + 1]?.key ?? draft.credentialFields[i - 1]?.key);
    },
  };
}

const makeBinders = (d: ConnectionDraft, v: "primary" | "secondary", off: boolean, ops: DraftOps) => ({
  fld: (label: string, key: StrKey, extra?: Partial<FormFieldProps>) => (
    <FormField label={label} variant={v} isDisabled={off} value={d[key]} onChange={(val) => ops.change(key, val)} spellCheck={false} {...extra} />
  ),
  sec: (label: string, key: StrKey, extra?: Partial<SecretFieldProps>) => (
    <SecretField label={label} variant={v} autoComplete="new-password" isDisabled={off} value={d[key]} onChange={(val) => ops.change(key, val)} {...extra} />
  ),
  sel: <T extends string>(label: string, value: T, options: readonly { value: T; label: string }[], onChange: (val: T) => void) => (
    <SelectField<T> label={label} variant={v} value={value} isDisabled={off} options={options} onChange={onChange} />
  ),
});

function DynamicSecretFields(p: { draft: ConnectionDraft; variant: "primary" | "secondary"; disabled: boolean; existing?: P.ConnectionRecordView; ops: DraftOps }) {
  const isEnv = p.draft.kind === "mcp";
  const fields = p.draft.credentialFields;
  return (
    <>
      {fields.map((f, idx) => {
        const i = idx + 1;
        const noun = f.label.trim() || (isEnv ? t(`环境变量 ${i}`, `Env var ${i}`) : t(`字段 ${i}`, `Field ${i}`));
        return (
          <div key={f.key} role="group" aria-label={noun} className="kulo-form-stack rounded-xl border border-border p-3">
            <div className="kulo-field-action-row">
              <FormField
                label={isEnv ? t(`环境变量 ${i}`, `Env var ${i}`) : t(`字段 ${i} 名称`, `Field ${i} name`)}
                variant={p.variant} flex actionInput mono={isEnv} dataName={f.key} maxLength={isEnv ? 64 : 120}
                spellCheck={isEnv ? false : undefined} placeholder={isEnv ? "API_TOKEN" : undefined}
                value={f.label} onChange={(label) => p.ops.changeField(f.key, { label })} isRequired isDisabled={p.disabled}
              />
              <Button size="sm" variant="ghost" className="kulo-field-action-button" aria-label={t(`移除${noun}`, `Remove ${noun}`)} isDisabled={p.disabled} onPress={() => p.ops.removeField(f.key)}>
                {t("移除", "Remove")}
              </Button>
            </div>
            <SecretField
              label={isEnv ? t("变量值", "Value") : (f.label.trim() || t(`字段 ${i} 内容`, `Field ${i} content`))}
              variant={p.variant} multiline={!isEnv} rows={3} autoComplete={isEnv ? "new-password" : "off"}
              value={f.value} onChange={(value) => p.ops.changeField(f.key, { value })} isDisabled={p.disabled}
              hasSaved={Boolean(p.existing?.secretFields.includes(isEnv ? f.label.trim().toUpperCase() : f.key))}
              placeholder={isEnv ? undefined : t("填写凭据", "Enter credentials")}
            />
          </div>
        );
      })}
      <Button ref={p.ops.addFieldRef} size="sm" variant="secondary" isDisabled={p.disabled || fields.length >= 32} onPress={p.ops.addField}>
        {isEnv ? t("添加环境变量", "Add env var") : t("添加字段", "Add field")}
      </Button>
    </>
  );
}

export function CredentialFormFields(p: { draft: ConnectionDraft; existing?: P.ConnectionRecordView; disabled: boolean; fieldVariant: "primary" | "secondary"; ops: DraftOps }) {
  useI18n();
  const { draft: d, existing: ex, disabled: off, fieldVariant: v, ops } = p;
  const { fld, sec, sel } = makeBinders(d, v, off, ops);
  const changed = isSshTargetChanged(d, ex);
  const hasSaved = Boolean(ex?.hasCredential);
  const savedPlaceholder = changed ? t("地址或账号已修改，请重新输入", "Target changed; enter again") : undefined;
  const isPass = d.kind === "account" || (d.kind === "ssh" && d.sshAuth === "password") || (d.kind === "api-key" && d.authType === "basic");
  return (
    <>
      {d.kind === "custom" ? <DynamicSecretFields draft={d} variant={v} disabled={off} existing={ex} ops={ops} />
        : d.kind === "ssh" ? (
          <>
            {fld(t("服务器地址", "Server address"), "host", { placeholder: t("服务器 IP 或域名", "Server IP or domain"), isRequired: true })}
            <div className="kulo-form-grid kulo-form-grid--port">
              {fld(t("用户名", "Username"), "username", { isRequired: true })}
              {fld(t("端口", "Port"), "port", { inputMode: "numeric", isRequired: true, spellCheck: undefined })}
            </div>
            {sel(t("认证方式", "Authentication"), d.sshAuth, biOpts([["password", "密码", "Password"], ["private-key", "SSH 私钥", "SSH private key"]] as const), (sshAuth) => ops.setDraft((c) => clearConnectionDraftSecrets({ ...c, sshAuth })))}
            {d.sshAuth === "private-key" && (
              <>
                {sec(t("SSH 私钥", "SSH private key"), "privateKey", {
                  multiline: true, rows: 4, autoComplete: "off", hasSaved, savedPlaceholder,
                  placeholder: t("粘贴 SSH 私钥", "Paste SSH private key"), isRequired: changed || !hasSaved,
                })}
                {sec(t("私钥口令", "Key passphrase"), "passphrase", { hasSaved: !changed && hasSaved })}
              </>
            )}
          </>
        ) : (
          <>
            {fld(d.kind === "account" ? t("网站地址", "Website URL") : t("API 地址", "API URL"), "url", { type: "url", placeholder: "https://" })}
            {d.kind === "api-key" && sel<P.ConnectionAuthType>(t("认证方式", "Authentication"), d.authType, biOpts([["bearer", "Bearer Token"], ["header", "API Key 请求头", "API key header"], ["basic", "HTTP Basic"]] as const), (authType) => ops.setDraft((c) => clearConnectionDraftSecrets({ ...c, authType })))}
            {d.kind === "api-key" && d.authType === "header" && fld(t("请求头名称", "Header name"), "headerName")}
            {isPass ? fld(t("账号", "Account"), "username") : sec("API Key", "apiKey", { hasSaved })}
          </>
        )}
      {isPass && sec(t("密码", "Password"), "password", { hasSaved, savedPlaceholder, isRequired: d.kind === "ssh" && (changed || !hasSaved) })}
    </>
  );
}

export function McpTransportFields(p: {
  draft: ConnectionDraft; existing?: P.ConnectionRecordView; variant: "primary" | "secondary";
  disabled: boolean; authModes: readonly P.McpAuthMode[]; showTransportSelect?: boolean;
  localHost?: boolean; urlReadOnly?: boolean; urlPlaceholder?: string; argsPlaceholder?: string;
  requireClientId?: boolean; hideAppsToggle?: boolean; ops: DraftOps; onClearError?: () => void;
}) {
  useI18n();
  const { draft: d, variant: v, disabled: off, ops } = p;
  const { fld, sec, sel } = makeBinders(d, v, off, ops);
  const reset = (patch: Partial<ConnectionDraft>) => {
    ops.setDraft((c) => clearConnectionDraftSecrets({ ...c, ...patch }));
    p.onClearError?.();
  };
  return (
    <>
      {p.showTransportSelect && sel<P.McpTransportKind>(
        t("接入方式", "Transport"), d.mcpTransport,
        biOpts([["http", "远程服务 (HTTP)", "Remote server (HTTP)"], ...(p.localHost ? [["stdio", "本机命令 (Stdio)", "Local command (Stdio)"]] as const : [])] as const),
        (mcpTransport) => reset({ mcpTransport, credentialFields: mcpTransport === "stdio" ? d.credentialFields : [] }),
      )}
      {d.mcpTransport === "http" ? (
        <>
          {fld(t("服务地址", "Server URL"), "url", { type: "url", placeholder: p.urlPlaceholder ?? "https://", isRequired: true, isReadOnly: p.urlReadOnly })}
          {p.authModes.length > 1 && sel<P.McpAuthMode>(t("认证方式", "Authentication"), d.mcpAuthMode, p.authModes.map((m) => ({ value: m, label: mcpAuthModeLabel(m) })), (mcpAuthMode) => reset({ mcpAuthMode }))}
          {d.mcpAuthMode === "header" && fld(t("请求头名称", "Header name"), "headerName")}
          {(d.mcpAuthMode === "bearer" || d.mcpAuthMode === "header") && sec("Token", "apiKey", { hasSaved: Boolean(p.existing?.hasCredential), placeholder: t("粘贴 Token", "Paste token") })}
          {d.mcpAuthMode === "oauth" && (p.requireClientId ? (
            <>{fld("Client ID", "mcpOAuthClientId", { isRequired: true })}{sec("Client Secret", "clientSecret")}</>
          ) : (
            <FoldSection title={t("高级 OAuth 选项", "Advanced OAuth options")} defaultExpanded={Boolean(d.mcpOAuthClientId || d.mcpOAuthScope || d.mcpOAuthCallbackPort)}>
              {fld("Client ID", "mcpOAuthClientId")}
              {Boolean(d.mcpOAuthClientId.trim()) && sec("Client Secret", "clientSecret", { hasSaved: Boolean(p.existing?.secretFields.includes("clientSecret")) })}
              {fld("Scope", "mcpOAuthScope")}
              {fld(t("回调端口", "Callback port"), "mcpOAuthCallbackPort", { inputMode: "numeric", placeholder: t("默认自动分配", "Auto"), spellCheck: undefined })}
            </FoldSection>
          ))}
        </>
      ) : (
        <>
          {fld(t("启动命令", "Command"), "mcpCommand", { placeholder: "npx", isRequired: true })}
          {fld(t("启动参数（每行一项）", "Arguments (one per line)"), "mcpArgsText", { multiline: true, rows: 3, mono: true, placeholder: p.argsPlaceholder })}
          {fld(t("工作目录", "Working directory"), "mcpCwd", { placeholder: t("可选绝对路径", "Optional absolute path") })}
          <DynamicSecretFields draft={d} variant={v} disabled={off} existing={p.existing} ops={ops} />
        </>
      )}
      {!p.hideAppsToggle && !isAggregatorMcpDraft(d) && (
        <SwitchRow layout="settings" isSelected={d.mcpAppsEnabled} isDisabled={off} label={t("允许内联 MCP App（只读原型）", "Allow inline MCP App (read-only prototype)")} onChange={(on) => ops.change("mcpAppsEnabled", on)} />
      )}
    </>
  );
}

export function ConnectionSetupForm(p: {
  input: P.ConnectionSetupInput; existing?: P.ConnectionRecordView; application?: P.ConnectionApplicationView;
  clientId: string; connected: boolean; available: boolean; localHost?: boolean; canManageHub?: boolean;
  initialPermissionPrompt?: NativePermissionPrompt | null;
  onChanged: () => void; onCompleted?: (c: P.ConnectionRecordView) => void; onCancelled?: () => void;
}) {
  useI18n();
  const [draft, setDraft] = useState(() => createConnectionDraft(p.input, p.existing));
  const [access, setAccess] = useState(() => initialAccess(p.existing));
  const allowAccessChange = Boolean(p.canManageHub ?? p.localHost);
  const [prompt, setPrompt] = useState<NativePermissionPrompt | null>(p.initialPermissionPrompt ?? null);
  const [done, setDone] = useState(false);
  const act = useKeyedAction();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const ops = useDraftFields(setDraft, draft);
  const isApp = draft.kind === "app";
  const isMcp = draft.kind === "mcp";
  const nativeApp = isApp && p.application?.authentication === "macos";
  const appName = p.application?.name ?? draft.name;
  const maySave = p.available || nativeApp;
  const off = !p.connected || !maySave || Boolean(act.busy) || done || (isApp && !p.application);

  useEffect(() => { if (!p.connected || !p.available) setDraft(clearConnectionDraftSecrets); }, [p.connected, p.available]);
  useEffect(() => {
    if (!nativeApp) return;
    const f = requestAnimationFrame(() => headingRef.current?.focus());
    return () => cancelAnimationFrame(f);
  }, [nativeApp, p.input.id]);

  const openPerm = (kind: P.NativeAppPermissionKind) => {
    if (done) return;
    void act.run("perm", async () => {
      const out = await openNativeAppPermissionSettings(kind, { localHost: p.localHost });
      if (act.mounted.current) setPrompt({ kind, opened: out === "opened", remote: out === "remote", message: nativePermissionPromptMessage(kind, out, appName) });
    }, { onError: () => act.setError(nativePermissionPromptMessage(kind, "manual", appName)) });
  };

  const submit = (cancel = false) => {
    if (!p.connected || done) return;
    if (p.input.clientId !== p.clientId || p.input.status !== "pending") {
      act.setError(t("请在发起配置的窗口继续。", "Continue in the window where you started setup."));
      return;
    }
    if (cancel) setPrompt(null);
    void act.run("submit", async () => {
      if (cancel) {
        await kuloRest.cancelConnectionInput(p.input.id, p.clientId);
        p.onCancelled?.();
      } else {
        need(maySave, "本地凭据库暂不可用。", "The local credential vault is unavailable.");
        const payload = buildCheckedSaveRequest(draft, p.input, p.existing);
        if (allowAccessChange) {
          payload.allAgentsAvailable = access.allAgentsAvailable;
          if (draft.category === "app") payload.remark = access.remark.trim();
        }
        p.onCompleted?.((await kuloRest.submitConnectionInput(p.input.id, { ...payload, clientId: p.clientId })).connection);
      }
      if (!act.mounted.current) return;
      setPrompt(null);
      setDone(true);
      p.onChanged();
    }, {
      onError: (_, c) => {
        void (async () => {
          if (!cancel && nativeApp) {
            const next = await resolveNativePermissionPrompt(c, { appName, localHost: p.localHost });
            if (!act.mounted.current) return;
            if (next) {
              setPrompt(next);
              return;
            }
          }
          setPrompt(null);
          act.setError(safeConnectionInputError(c, draft));
        })();
      },
      onFinally: () => { if (act.mounted.current) setDraft(clearConnectionDraftSecrets); },
    });
  };

  if (done) return null;
  const edit = Boolean(p.input.connectionId);
  const { fld, sec, sel } = makeBinders(draft, "primary", off, ops);
  const title = isApp ? t(`连接${appName}`, `Connect ${appName}`)
    : isMcp ? (edit ? t("编辑 MCP 应用", "Edit MCP app") : t("连接 MCP 应用", "Connect MCP app"))
      : (edit ? t("编辑登录凭据", "Edit login credentials") : t("添加登录凭据", "Add login credentials"));
  const submitLabel = nativeApp ? (prompt ? t("重新检查", "Check again") : t("授权并连接", "Authorize and connect"))
    : isApp ? t("连接应用", "Connect app")
      : isMcp ? (edit ? t("保存修改", "Save changes") : t("保存连接", "Save connection"))
        : draft.kind === "ssh" ? t("保存并连接", "Save and connect") : t("保存凭据", "Save credentials");
  const permTitle = prompt && ({
    "full-disk-access": t("需要完全磁盘访问权限", "Full Disk Access required"),
    "local-network": t("需要本地网络权限", "Local Network permission required"),
    automation: t("需要自动化权限", "Automation permission required"),
  })[prompt.kind];

  return (
    <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-3" aria-label={edit ? t("编辑连接授权", "Edit credentials & access") : t("添加连接授权", "Add credentials & access")}>
      <Card.Header><Card.Title ref={headingRef} tabIndex={nativeApp ? -1 : undefined} className="rounded-sm text-sm outline-offset-4">{title}</Card.Title></Card.Header>
      <form onKeyDown={guardImeEnter} ref={ops.formRef} autoComplete="off" onSubmit={onSubmitForm(() => submit())}>
        <Card.Content className="kulo-form-stack">
          {isApp ? (
            <>
              {p.application?.instructions.length
                ? <ol className="list-decimal space-y-2 pl-4 text-xs text-muted">{p.application.instructions.map((s, i) => <li key={i}>{s}</li>)}</ol>
                : !p.application && <Note tone="danger" alert>{t("应用信息不可用，请重新打开。", "App information is unavailable. Open it again.")}</Note>}
              {p.application?.helpUrl && <Link className="self-start text-xs" href={p.application.helpUrl} target="_blank" rel="noopener noreferrer">{t("官方指南", "Official guide")}<Link.Icon /></Link>}
              {p.application?.authentication === "token" && sec("Token", "apiKey", { hasSaved: Boolean(p.existing?.hasCredential), placeholder: t("粘贴 Token", "Paste token") })}
            </>
          ) : (
            <>
              {fld(t("连接名称", "Connection name"), "name", { autoFocus: true, maxLength: 120, isRequired: true, spellCheck: undefined })}
              {!edit && !isMcp && (
                <FoldSection title={connectionKindLabel(draft.kind)}>
                  {sel<P.ConnectionKind>(t("登录方式", "Sign-in method"), draft.kind, CRED_KINDS.map((id) => ({ value: id, label: connectionKindLabel(id) })), (k) => setDraft((c) => switchDraftKind(c, k)))}
                </FoldSection>
              )}
              {draft.kind === "custom" && fld(t("凭据类型", "Credential type"), "typeLabel", { maxLength: 120, isRequired: true, spellCheck: undefined })}
              {!isMcp && fld(t("用途", "Purpose"), "instructions", { multiline: true, rows: 2, maxLength: 8000, spellCheck: undefined })}
              {isMcp ? (
                <McpTransportFields draft={draft} existing={p.existing} variant="primary" disabled={off} authModes={AUTH_MODES} showTransportSelect={!edit && Boolean(p.canManageHub ?? p.localHost)} localHost={Boolean(p.canManageHub ?? p.localHost)} ops={ops} />
              ) : <CredentialFormFields draft={draft} existing={p.existing} disabled={off} fieldVariant="primary" ops={ops} />}
            </>
          )}
          {allowAccessChange && <ConnectionAccessFields value={access} onChange={setAccess} disabled={off} sharingOnly={draft.category !== "app"} />}
          {prompt && <StatusAlert status="warning" role="status" title={permTitle}><span className="break-words">{prompt.message}</span></StatusAlert>}
          {act.error && <Note tone="danger" alert>{act.error}</Note>}
        </Card.Content>
        <Card.Footer className="mt-3 flex-wrap justify-end gap-2">
          <Button size="sm" variant="tertiary" isDisabled={!p.connected || Boolean(act.busy)} onPress={() => submit(true)}>{t("取消", "Cancel")}</Button>
          {prompt && !prompt.remote && <Button size="sm" variant="secondary" isPending={act.busy === "perm"} isDisabled={!p.connected || Boolean(act.busy) || done} onPress={() => openPerm(prompt.kind)}>{t("打开系统设置", "Open System Settings")}</Button>}
          <Button size="sm" type="submit" variant="secondary" isPending={act.busy === "submit"} isDisabled={off}>{submitLabel}</Button>
        </Card.Footer>
      </form>
    </Card>
  );
}

export function ConnectionSetupInputs({ inputs, connections, applications, clientId, ...rest }: {
  inputs: P.ConnectionSetupInput[]; connections: P.ConnectionRecordView[]; applications?: P.ConnectionApplicationView[];
  clientId: string; connected: boolean; available: boolean; localHost?: boolean; canManageHub?: boolean;
  onChanged: () => void; onCompleted?: (c: P.ConnectionRecordView) => void; onCancelled?: () => void;
}) {
  useI18n();
  return (
    <>
      {visibleConnectionInputs(inputs, clientId).map((input) => (
        <ConnectionSetupForm
          key={`${input.id}:${input.connectionId ?? ""}:${input.appId ?? ""}`} input={input} clientId={clientId}
          existing={input.connectionId ? connections.find((c) => c.id === input.connectionId) : undefined}
          application={input.appId ? applications?.find((a) => a.id === input.appId) : undefined} {...rest}
        />
      ))}
    </>
  );
}
