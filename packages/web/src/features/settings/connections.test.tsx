import { renderToStaticMarkup as htmlOf } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { makeConnection, makeConnectionWorkspace } from "../../../test/helpers/fixtures";
import { kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import {
  ConnectionFollowupActions, ConnectionFollowupBody, CredentialConfigModal,
  checkConnectionFollowup, connectionFollowupResult,
} from "./connection-followup";
import { ConnectionIcon } from "./connection-icon";
import {
  ConnectionSetupForm, CredentialFormFields, clearConnectionDraftSecrets, connectionSaveRequest,
  createConnectionDraft, isSshTargetChanged, nativePermissionKindForError,
  resolveNativePermissionPrompt, safeConnectionInputError, visibleConnectionInputs, type DraftOps,
} from "./connection-setup-inputs";
import {
  ConnectionsModule, applicationStatusLabel, connectionAddress,
  connectionCategory, connectionStatusLabel, mcpConnectionStatus,
} from "./connections-module";
import { AddAppModal } from "./mcp-add-modal";
import { McpCustomForm } from "./mcp-custom-form";
import { getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { clearSettingsAssistantDraftStorage, readSettingsAssistantDraft } from "./use-settings-assistant";

const noop = () => {}, noopAsync = async () => {};
const mkIn = (o?: Partial<P.ConnectionSetupInput>): P.ConnectionSetupInput => ({
  id: "input-1", clientId: "tab-a", kind: "ssh", name: "部署服务器",
  host: "server.example", username: "deploy", status: "pending", createdAt: 1, ...o,
});
const sshIn = mkIn();
const sshConn = makeConnection({
  id: "conn-1", name: "部署服务器", kind: "ssh", host: "server.example",
  port: 22, username: "deploy", secretFields: ["privateKey"], revision: 2,
});
const snap = (o?: Partial<P.ConnectionWorkspaceSnapshot>) => makeConnectionWorkspace({ connections: [sshConn], ...o });
const nativeApp: P.ConnectionApplicationView = {
  id: "messages", name: "消息", description: "消息", authentication: "macos",
  instructions: ["授予权限。"], status: "disconnected", actions: [{ id: "list", label: "读取", readOnly: true }],
};
const tokenApp: P.ConnectionApplicationView = {
  id: "github", name: "GitHub", description: "议题", authentication: "token",
  instructions: ["创建 Token。"], helpUrl: "https://docs.github.com/authentication",
  status: "disconnected", actions: [{ id: "issues", label: "议题", readOnly: true }],
};
const noopOps: DraftOps = { setDraft: noop, change: noop, changeField: noop, addField: noop, removeField: noop, addFieldRef: { current: null } };
const modHtml = (s: P.ConnectionWorkspaceSnapshot | null, extra?: Partial<Parameters<typeof ConnectionsModule>[0]>) =>
  htmlOf(<ConnectionsModule snapshot={s} loading={false} error={null} connected onPrepare={noopAsync} onRefresh={noop} {...extra} />);
const formHtml = (input: P.ConnectionSetupInput, extra?: Partial<Parameters<typeof ConnectionSetupForm>[0]>) =>
  htmlOf(<ConnectionSetupForm input={input} clientId="tab-a" connected available onChanged={noop} {...extra} />);
const hasAll = (text: string, parts: readonly string[]) => { for (const s of parts) expect(text).toContain(s); };

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("connection authorization setup", () => {
  it("keeps shortcuts independent and renders secret-free edit drafts", () => {
    expect(getSettingsAssistantShortcuts("connections", false, "light")).toEqual([]);
    expect(getSettingsAssistantShortcuts("connections", true, "dark")).toEqual([]);
    hasAll(formHtml(sshIn), ["部署服务器", 'autoComplete="new-password"']);

    const editIn = mkIn({ id: "i2", connectionId: sshConn.id, expectedRevision: 2 });
    expect(createConnectionDraft(editIn, sshConn)).toMatchObject({
      sshAuth: "private-key", password: "", privateKey: "", passphrase: "",
    });
    const editHtml = formHtml(editIn, { existing: sshConn });
    hasAll(editHtml, ["已保存，留空保留", "[-webkit-text-security:disc]"]);
    expect(editHtml).not.toContain("BEGIN OPENSSH");
  });

  it("isolates SSH auth, scopes inputs, validates URLs/ports, and redacts errors", () => {
    const base = createConnectionDraft(sshIn);
    expect(connectionSaveRequest({ ...base, sshAuth: "password", password: "  pw!  ", privateKey: "x" }, sshIn))
      .toMatchObject({ kind: "ssh", host: "server.example", port: 22, secrets: { password: "  pw!  " } });
    expect(connectionSaveRequest(
      { ...base, sshAuth: "private-key", password: "x", privateKey: "KEY", passphrase: "p" },
      sshIn,
    ).secrets).toEqual({ privateKey: "KEY", passphrase: "p" });
    expect(visibleConnectionInputs(
      [sshIn, mkIn({ id: "i2", clientId: "tab-b" }), mkIn({ id: "i3", status: "completed" })],
      "tab-a",
    ).map((x) => x.id)).toEqual(["input-1"]);

    const acct = mkIn({ id: "a", kind: "account", name: "平台" });
    const acctD = createConnectionDraft(acct);
    expect(connectionSaveRequest(
      { ...acctD, url: "https://app.example", username: "u", password: " a b " },
      acct,
    ).secrets?.password).toBe(" a b ");
    for (const bad of [
      () => connectionSaveRequest({ ...acctD, url: "http://app.example" }, acct),
      () => connectionSaveRequest({ ...acctD, url: "https://u:p@app.example" }, acct),
      () => connectionSaveRequest({ ...base, host: "" }, sshIn),
      () => connectionSaveRequest({ ...base, port: "70000" }, sshIn),
    ]) expect(bad).toThrow();

    const leaked = { ...base, password: "pw-secret-999", apiKey: "ak-secret-888" };
    const safe = safeConnectionInputError(new Error("pw-secret-999 ak-secret-888"), leaked);
    expect(safe).not.toContain("pw-secret-999");
    expect(safe).not.toContain("ak-secret-888");
    expect(clearConnectionDraftSecrets(leaked)).toMatchObject({ password: "", apiKey: "" });
  });
});

describe("custom credential schemas", () => {
  const customIn = mkIn({
    id: "in-c", kind: "custom", category: "credential", name: "证书包", typeLabel: "TLS 证书",
    instructions: "网关", credentialFields: [{ key: "cert", label: "证书" }, { key: "key", label: "私钥" }],
  });

  it("handles multiline fields, removals, limits, and redaction", () => {
    const d = createConnectionDraft(customIn);
    expect(d.credentialFields).toEqual([
      { key: "cert", label: "证书", value: "" },
      { key: "key", label: "私钥", value: "" },
    ]);
    expect(connectionSaveRequest(
      { ...d, credentialFields: [{ key: "cert", label: "证书", value: "L1\nL2\n" }, { key: "key", label: "私钥", value: "" }] },
      { ...customIn, connectionId: "c-1", expectedRevision: 3 },
    )).toMatchObject({ id: "c-1", expectedRevision: 3, typeLabel: "TLS 证书", secrets: { cert: "L1\nL2\n" } });
    expect(connectionSaveRequest({ ...d, credentialFields: [{ key: "cert", label: "证书", value: "" }] }, customIn)).not.toHaveProperty("secrets");

    const many = Array.from({ length: 33 }, (_, i) => ({ key: `f${i}`, label: `字段${i}`, value: "" }));
    for (const patch of [
      { typeLabel: "" }, { credentialFields: many },
      { credentialFields: [{ key: "__proto__", label: "x", value: "v" }] },
      { credentialFields: [{ key: "k", label: "x", value: "a\0b" }] },
      { credentialFields: [{ key: "k", label: "x", value: "x".repeat(256 * 1024 + 1) }] },
    ]) expect(() => connectionSaveRequest({ ...d, ...patch }, customIn)).toThrow();
    const err = safeConnectionInputError(
      new Error("secret-custom-val"),
      { ...d, credentialFields: [{ key: "k", label: "x", value: "secret-custom-val" }] },
    );
    expect(err).not.toContain("secret-custom-val");
    hasAll(formHtml(customIn), ["TLS 证书", "添加字段", "[-webkit-text-security:disc]"]);
  });
});

describe("connection tabs & preset apps", () => {
  it("renders 3 content-sized tabs, vault lock, categories, and loading/error states", () => {
    const info = makeConnection({
      id: "i1", name: "Wi-Fi", kind: "custom", category: "information", secretFields: ["credential"],
    });
    const legacy = makeConnection({
      id: "l1", name: "旧自定义", kind: "custom", status: "incomplete", hasCredential: false, secretFields: [],
    });
    const html = modHtml(snap({ connections: [sshConn, info, legacy], applications: [nativeApp, tokenApp] }));
    hasAll(html, ["w-fit max-w-full min-w-0 shrink-0", "data-[inert=true]:hidden", "部署服务器", "Wi-Fi"]);
    expect(html.match(/<table\b/g)).toHaveLength(3);
    expect([connectionCategory(legacy), connectionCategory(info), connectionStatusLabel(legacy)])
      .toEqual(["credential", "information", "待补全"]);
    expect(connectionAddress(makeConnection({ kind: "ssh", host: "h.local", port: 2222 }))).toBe("h.local:2222");
    expect(connectionAddress(makeConnection({ kind: "account", username: "alice", url: "https://ex.com" }))).toBe("alice");
    expect(connectionAddress(makeConnection({ kind: "api-key", url: "https://api.ex.com/v1" }))).toBe("api.ex.com");
    expect(connectionAddress(info)).toBe("");

    const locked = modHtml(snap({ applications: [nativeApp, tokenApp], vault: { available: false, error: "locked" } }));
    hasAll(locked, ["本地凭据库不可用", 'aria-label="移除部署服务器"', 'aria-label="连接消息"']);
    expect(modHtml(null, { loading: true })).toContain("加载中");
    expect(modHtml(snap(), { error: "network_err" })).toContain("network_err");
    expect(modHtml(snap({ connections: [], applications: [] }))).toContain("暂无可连接应用");
  });

  it("handles native macOS apps, guided permissions (local & remote), and token apps", async () => {
    const appIn = mkIn({ id: "a1", kind: "app", category: "app", appId: "messages", name: "消息" });
    expect(connectionSaveRequest(createConnectionDraft(appIn), appIn))
      .toEqual({ name: "消息", kind: "app", category: "app", appId: "messages" });
    const appHtml = formHtml(appIn, { application: nativeApp, available: false });
    expect(appHtml).toContain("授权并连接");
    expect(appHtml).not.toContain('type="password"');

    const fdaErr = Object.assign(new Error("fda"), { code: "connection_messages_full_disk_access_required" });
    const autoErr = Object.assign(new Error("a"), { code: "connection_app_automation_required" });
    expect(nativePermissionKindForError(fdaErr)).toBe("full-disk-access");
    expect(nativePermissionKindForError(autoErr)).toBe("automation");
    expect(await resolveNativePermissionPrompt(fdaErr, {
      appName: "消息", localHost: true, openSettings: async () => "opened",
    })).toMatchObject({ kind: "full-disk-access", opened: true, remote: false });
    const remoteP = await resolveNativePermissionPrompt(fdaErr, {
      appName: "消息", localHost: false, openSettings: async () => "remote",
    });
    expect(remoteP?.remote).toBe(true);
    expect(remoteP?.message).toContain("主脑的 Mac");

    const tokIn = mkIn({ id: "a2", kind: "app", category: "app", appId: "github", name: "GitHub" });
    expect(formHtml(tokIn, { application: tokenApp })).toContain("官方指南");
    expect(connectionSaveRequest({ ...createConnectionDraft(tokIn), apiKey: "ghp_demo" }, tokIn).secrets)
      .toEqual({ apiKey: "ghp_demo" });
    expect(applicationStatusLabel({ ...nativeApp, status: "connected" })).toBe("已连接");
  });
});

describe("SSH followup & settings draft privacy", () => {
  it("trusts before testing, handles hostMismatch/local-network, and cleans draft storage", async () => {
    const order: string[] = [];
    vi.spyOn(kuloRest, "trustConnection").mockImplementation(async () => {
      order.push("trust");
      return { connection: sshConn };
    });
    vi.spyOn(kuloRest, "testConnection").mockImplementation(async (_id, o) => {
      order.push(o?.rescan ? "rescan" : "test");
      return { connection: { ...sshConn, status: "verified" }, requiresTrust: false };
    });
    expect(await checkConnectionFollowup(sshConn.id, "SHA256:abc")).toEqual({ phase: "ready" });
    await checkConnectionFollowup(sshConn.id, { rescan: true });
    expect(order).toEqual(["trust", "test", "rescan"]);

    const mismatch = connectionFollowupResult({
      connection: { ...sshConn, status: "error", error: "Host key changed" }, requiresTrust: true,
      fingerprint: "SHA256:new", hostMismatch: true, previousFingerprint: "SHA256:old",
    });
    hasAll(htmlOf(<ConnectionFollowupBody state={mismatch} statusRef={{ current: null }} />), [
      "SHA256:old", "SHA256:new",
    ]);
    const act = (s: typeof mismatch, localHost = false) => htmlOf(
      <ConnectionFollowupActions
        state={s} connected available localHost={localHost}
        openingSettings={false} onClose={noop} onCheck={noop} onOpenLocalNetwork={noop}
      />,
    );
    expect(act(mismatch)).toContain("信任新指纹并连接");

    const blocked = connectionFollowupResult({
      connection: { ...sshConn, status: "error", error: "EHOSTUNREACH" },
      requiresTrust: false, errorCode: "connection_local_network_blocked",
    });
    expect(act(blocked, true)).toContain("打开系统设置");
    expect(act(blocked, false)).not.toContain("打开系统设置");

    let stored: string | null = "密码：legacy-password-123，请保存";
    const storage = { getItem: () => stored, removeItem: () => { stored = null; }, setItem: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    expect(readSettingsAssistantDraft()).not.toContain("legacy-password-123");
    expect(stored).toBeNull();
    stored = "legacy draft";
    clearSettingsAssistantDraftStorage();
    expect(stored).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});

describe("awareness, MCP, Composio, icons, and CredentialConfigModal", () => {
  it("renders ambient awareness controls for FDA, Spark, HA, Lark, Health, and muted apps", () => {
    const src = (envId: string, envName: string) => ({
      driverId: "macos-notifications" as const, envId, envName, platform: "darwin",
      enabled: true, mutedApps: [], permission: "full_disk_access_required" as const,
    });
    const assistant: AssistantWorkspaceView = {
      revision: 2, digestCount24h: 4, backgroundModel: { mode: "auto", running: false, revision: 1 },
      enabled: true, localHost: true, canManageHub: true, mutedApps: ["com.tinyspeck.slackmacgap"],
      sources: [src("local", "This Mac"), src("remote-1", "Office Mac")],
      spark: { enabled: true, available: false, accountCount: 0, error: "CLI missing" },
      homeAssistant: { enabled: true, connected: false, hasToken: false, curatedEntities: 0, error: "HA down" },
      lark: {
        enabled: true, cliAvailable: true, selectedProfiles: ["work"],
        profiles: [{ name: "work", ready: true, im: { status: "ok", coverage: "partial" } }],
      },
    };
    hasAll(modHtml(snap(), { assistant, localEnvId: "local" }), [
      "实时感知", "Office Mac", "打开系统设置", "Spark Mail", "重新检测",
      "米家 / Home Assistant", "检查配置", "飞书 (lark-cli)", "已连接 · 部分会话", "Apple 健康", "slackmacgap",
    ]);
  });

  it("renders MCP/Composio rows, validates drafts, renders 18 brand SVGs, and enforces M10", () => {
    const mcpOAuth = makeConnection({
      id: "m1", name: "Linear", kind: "mcp", category: "app", mcpTransport: "http",
      mcpPresetId: "linear", mcpAuthMode: "oauth", mcpOAuthAuthorized: false, url: "https://mcp.linear.app/mcp",
    });
    const composio = makeConnection({
      id: "m2", name: "Composio", kind: "mcp", category: "app", mcpTransport: "http",
      mcpPresetId: "composio", mcpAuthMode: "header", headerName: "x-api-key",
      url: "https://backend.composio.dev/mcp", mcpAllowedToolkits: ["gmail", "googlecalendar"],
      status: "verified", mcpTools: [{ name: "SEARCH", readOnly: true }],
    });
    const html = modHtml(snap({ connections: [mcpOAuth, composio] }));
    expect(html.match(/<table\b/g)).toHaveLength(3);
    hasAll(html, ["待授权", 'aria-label="管理Composio应用"', "gmail, googlecalendar"]);
    expect(mcpConnectionStatus(composio)).toEqual({ color: "success", label: "已连接 · 1 项工具" });
    expect(mcpConnectionStatus(mcpOAuth)).toEqual({ color: "warning", label: "待授权" });

    const mcpIn = mkIn({ id: "m-in", kind: "mcp", category: "app", mcpTransport: "http", mcpAuthMode: "oauth" });
    const httpD = {
      ...createConnectionDraft(mcpIn), name: "Local",
      url: "http://127.0.0.1:8080/mcp", mcpOAuthCallbackPort: "8787", mcpAppsEnabled: true,
    };
    expect(connectionSaveRequest(httpD, mcpIn))
      .toMatchObject({ url: "http://127.0.0.1:8080/mcp", mcpOAuthCallbackPort: 8787, mcpAppsEnabled: true });
    expect(() => connectionSaveRequest({ ...httpD, url: "http://remote.example/mcp" }, mcpIn)).toThrow();
    expect(connectionSaveRequest({
      ...httpD, url: "https://backend.composio.dev/mcp", mcpAppsEnabled: true,
    }, mcpIn).mcpAppsEnabled).toBeUndefined();
    const stdioD = {
      ...createConnectionDraft(mcpIn), name: "FS", mcpTransport: "stdio" as const,
      mcpCommand: "npx", mcpArgsText: "-y\npkg",
      credentialFields: [{ key: "e1", label: "api_key", value: "k" }],
    };
    expect(connectionSaveRequest(stdioD, mcpIn))
      .toMatchObject({ mcpCommand: "npx", mcpArgs: ["-y", "pkg"], secrets: { API_KEY: "k" } });
    expect(() => connectionSaveRequest({ ...stdioD, mcpCommand: "../bad" }, mcpIn)).toThrow();

    const customForm = htmlOf(
      <McpCustomForm
        mode="custom" selectedPreset={null} draft={httpD}
        authModes={["oauth", "bearer", "header", "none"]} busy={false} localHost
        onChange={noop} onUpdateDraft={noop} onClearError={noop} onSubmit={noop}
      />,
    );
    expect(customForm).not.toContain('role="alert"');
    expect(customForm).not.toContain("第三方托管");

    const brands = "zapier composio linear notion atlassian sentry supabase vercel cloudflare stripe context7 github-mcp:github figma-mcp:figma slack exa deepwiki tavily posthog".split(" ");
    for (const pair of brands) {
      const [id, cls = id] = pair.split(":");
      hasAll(htmlOf(<ConnectionIcon kind="mcp" mcpPresetId={id} mcpTransport="http" />), [
        `kulo-connection-icon--${cls}`, "<svg",
      ]);
    }
    expect(htmlOf(<ConnectionIcon kind="mcp" mcpTransport="http" />)).toContain("<svg");

    const exSsh: P.ConnectionRecordView = { ...sshConn, status: "verified", hostFingerprint: "ssh-ed25519 SHA256:demo" };
    const baseD = createConnectionDraft(sshIn, exSsh);
    expect([
      isSshTargetChanged(baseD, exSsh),
      isSshTargetChanged({ ...baseD, port: "2222" }, exSsh),
      isSshTargetChanged({ ...baseD, host: "192.168.1.51" }, exSsh),
    ]).toEqual([false, true, true]);
    expect(htmlOf(<CredentialFormFields draft={baseD} existing={exSsh} disabled={false} fieldVariant="secondary" ops={noopOps} />))
      .toContain("已保存，留空保留");
    expect(htmlOf(
      <CredentialFormFields
        draft={{ ...baseD, host: "192.168.1.51", sshAuth: "password" }}
        existing={exSsh} disabled={false} fieldVariant="secondary" ops={noopOps}
      />,
    )).toContain("地址或账号已修改，请重新输入");

    for (const node of [
      <AddAppModal open applications={[nativeApp]} presets={[]} existingConnections={[]} connected vaultAvailable localHost onSelectApplication={noop} onSavedMcp={noop} onStartOAuth={noop} onClose={noop} />,
      <McpOAuthModal open connection={mcpOAuth} clientId="tab-a" onCompleted={noop} onClose={noop} />,
      <ComposioConfigModal open existing={composio} connected vaultAvailable onSaved={noop} onClose={noop} />,
      <ComposioAppsModal open connection={composio} connected onClose={noop} />,
      <CredentialConfigModal open mode="edit" existing={exSsh} connected available localHost onSaved={noop} onClose={noop} />,
      <HomeAssistantConfigModal open snapshot={{ enabled: true, connected: false, hasToken: false, curatedEntities: 0 }} connected localHost onClose={noop} />,
    ]) expect(() => htmlOf(node)).not.toThrow();
  });
});
