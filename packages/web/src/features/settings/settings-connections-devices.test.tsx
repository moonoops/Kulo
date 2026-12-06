import { afterEach, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { asyncNoop, makeConnection, makeConnectionWorkspace, noop } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { expectContains, renderHtml as htmlOf } from "../../../test/helpers/ssr-harness";
import { KuloApiError, kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { ClusterStatusBanner } from "../cluster/cluster-status-banner";
import type { ClusterFailoverController } from "../cluster/use-cluster-failover";
import { classifySshCredentialsForDevice } from "./add-device-modal";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import { ConnectionFollowupActions, ConnectionFollowupBody, CredentialConfigModal, checkConnectionFollowup,
  connectionFollowupResult, } from "./connection-followup";
import { ConnectionIcon } from "./connection-icon";
import { ConnectionSetupForm, CredentialFormFields, clearConnectionDraftSecrets, connectionSaveRequest,
  createConnectionDraft, isSshTargetChanged, nativePermissionKindForError, resolveNativePermissionPrompt,
  safeConnectionInputError, visibleConnectionInputs, type DraftOps, } from "./connection-setup-inputs";
import { ConnectionsModule, applicationStatusLabel, connectionAddress, connectionCategory, connectionStatusLabel,
  mcpConnectionStatus, } from "./connections-module";
import { buildDeviceSshAddRequest, deviceAddresses, isShareableHubUrl } from "./device-api";
import { copyDeviceTextWhenReady } from "./device-clipboard";
import { AddAppModal } from "./mcp-add-modal";
import { McpCustomForm } from "./mcp-custom-form";
import { MobileInvitationCleanupError, MobileInvitationSession, validatedTailscaleLoginURL } from "./mobile-pairing-panel";
import { getSettingsAssistantShortcuts } from "./settings-assistant-actions";
import { clearSettingsAssistantDraftStorage, readSettingsAssistantDraft } from "./use-settings-assistant";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("connections, credentials, MCP, and Composio", () => {
  const mkIn = (o?: Partial<P.ConnectionSetupInput>): P.ConnectionSetupInput => ({ id: "input-1", clientId: "tab-a",
    kind: "ssh", name: "部署服务器", host: "server.example", username: "deploy", status: "pending", createdAt: 1, ...o,
  });
  const sshIn = mkIn();
  const sshConn = makeConnection({ id: "conn-1", name: "部署服务器", kind: "ssh", host: "server.example",
    port: 22, username: "deploy", secretFields: ["privateKey"], revision: 2,
  });
  const snap = (o?: Partial<P.ConnectionWorkspaceSnapshot>) => makeConnectionWorkspace({ connections: [sshConn], ...o });
  const nativeApp: P.ConnectionApplicationView = { id: "messages", name: "消息", description: "消息", authentication: "macos",
    instructions: ["授予权限。"], status: "disconnected", actions: [{ id: "list", label: "读取", readOnly: true }],
  };
  const tokenApp: P.ConnectionApplicationView = { id: "github", name: "GitHub", description: "议题", authentication: "token",
    instructions: ["创建 Token。"], helpUrl: "https://docs.github.com/authentication",
    status: "disconnected", actions: [{ id: "issues", label: "议题", readOnly: true }],
  };
  const noopOps: DraftOps = {
    setDraft: noop, change: noop, changeField: noop, addField: noop, removeField: noop, addFieldRef: { current: null }, };
  const modHtml = (s: P.ConnectionWorkspaceSnapshot | null, extra?: Partial<Parameters<typeof ConnectionsModule>[0]>) =>
    htmlOf(<ConnectionsModule snapshot={s} loading={false} error={null} connected onPrepare={asyncNoop} onRefresh={noop} {...extra} />);
  const formHtml = (input: P.ConnectionSetupInput, extra?: Partial<Parameters<typeof ConnectionSetupForm>[0]>) =>
    htmlOf(<ConnectionSetupForm input={input} clientId="tab-a" connected available onChanged={noop} {...extra} />);

  it("keeps shortcuts independent and renders secret-free edit drafts", () => {
    expect(getSettingsAssistantShortcuts("connections", false, "light")).toEqual([]);
    expect(getSettingsAssistantShortcuts("connections", true, "dark")).toEqual([]);
    expectContains(formHtml(sshIn), "部署服务器", 'autoComplete="new-password"');

    const editIn = mkIn({ id: "i2", connectionId: sshConn.id, expectedRevision: 2 });
    expect(createConnectionDraft(editIn, sshConn)).toMatchObject({ sshAuth: "private-key", password: "", privateKey: "", passphrase: ""});
    const editHtml = formHtml(editIn, { existing: sshConn });
    expectContains(editHtml, "已保存，留空保留", "[-webkit-text-security:disc]");
    expect(editHtml).not.toContain("BEGIN OPENSSH");
  });

  it("isolates SSH auth, scopes inputs, validates URLs/ports, and redacts errors", () => {
    const base = createConnectionDraft(sshIn);
    expect(connectionSaveRequest({ ...base, sshAuth: "password", password: "  pw!  ", privateKey: "x" }, sshIn))
      .toMatchObject({ kind: "ssh", host: "server.example", port: 22, secrets: { password: "  pw!  " } });
    expect(connectionSaveRequest({ ...base, sshAuth: "private-key", password: "x", privateKey: "KEY", passphrase: "p" }, sshIn).secrets).toEqual({ privateKey: "KEY", passphrase: "p" });
    expect(
      visibleConnectionInputs([sshIn, mkIn({ id: "i2", clientId: "tab-b" }), mkIn({ id: "i3", status: "completed" })], "tab-a").map((x) => x.id),
    ).toEqual(["input-1"]);

    const acct = mkIn({ id: "a", kind: "account", name: "平台" });
    const acctD = createConnectionDraft(acct);
    expect(
      connectionSaveRequest({ ...acctD, url: "https://app.example", username: "u", password: " a b " }, acct).secrets?.password,
    ).toBe(" a b ");
    for (const bad of [
      () => connectionSaveRequest({ ...acctD, url: "http://app.example" }, acct),
      () => connectionSaveRequest({ ...acctD, url: "https://u:p@app.example" }, acct),
      () => connectionSaveRequest({ ...base, host: "" }, sshIn),
      () => connectionSaveRequest({ ...base, port: "70000" }, sshIn),]) expect(bad).toThrow();

    const leaked = { ...base, password: "pw-secret-999", apiKey: "ak-secret-888" };
    const safe = safeConnectionInputError(new Error("pw-secret-999 ak-secret-888"), leaked);
    expect(safe).not.toContain("pw-secret-999");
    expect(safe).not.toContain("ak-secret-888");
    expect(clearConnectionDraftSecrets(leaked)).toMatchObject({ password: "", apiKey: "" });
  });

  it("handles custom credential schemas, multiline fields, removals, limits, and redaction", () => {
    const customIn = mkIn({ id: "in-c", kind: "custom", category: "credential", name: "证书包", typeLabel: "TLS 证书",
      instructions: "网关", credentialFields: [{ key: "cert", label: "证书" }, { key: "key", label: "私钥" }],
    });
    const d = createConnectionDraft(customIn);
    expect(d.credentialFields).toEqual([{ key: "cert", label: "证书", value: "" }, { key: "key", label: "私钥", value: "" }]);
    expect(connectionSaveRequest(
        { ...d, credentialFields: [{ key: "cert", label: "证书", value: "L1\nL2\n" }, { key: "key", label: "私钥", value: "" }] },
        { ...customIn, connectionId: "c-1", expectedRevision: 3 },),
    ).toMatchObject({ id: "c-1", expectedRevision: 3, typeLabel: "TLS 证书", secrets: { cert: "L1\nL2\n" } });
    expect(connectionSaveRequest({ ...d, credentialFields: [{ key: "cert", label: "证书", value: "" }] }, customIn))
      .not.toHaveProperty("secrets");

    const many = Array.from({ length: 33 }, (_, i) => ({ key: `f${i}`, label: `字段${i}`, value: "" }));
    for (const patch of [{ typeLabel: "" }, { credentialFields: many },
      { credentialFields: [{ key: "__proto__", label: "x", value: "v" }] },
      { credentialFields: [{ key: "k", label: "x", value: "a\0b" }] },
      { credentialFields: [{ key: "k", label: "x", value: "x".repeat(256 * 1024 + 1) }] },
    ]) expect(() => connectionSaveRequest({ ...d, ...patch }, customIn)).toThrow();
    const err = safeConnectionInputError(new Error("secret-custom-val"),
      { ...d, credentialFields: [{ key: "k", label: "x", value: "secret-custom-val" }] },);
    expect(err).not.toContain("secret-custom-val");
    expectContains(formHtml(customIn), "TLS 证书", "添加字段", "[-webkit-text-security:disc]");
  });

  it("renders 3 content-sized tabs, vault lock, categories, and loading/error states", () => {
    const info = makeConnection({ id: "i1", name: "Wi-Fi", kind: "custom", category: "information", secretFields: ["credential"]});
    const legacy = makeConnection({ id: "l1", name: "旧自定义", kind: "custom", status: "incomplete", hasCredential: false, secretFields: []});
    const html = modHtml(snap({ connections: [sshConn, info, legacy], applications: [nativeApp, tokenApp] }));
    expectContains(html, "w-fit max-w-full min-w-0 shrink-0", "data-[inert=true]:hidden", "部署服务器", "Wi-Fi");
    expect(html.match(/<table\b/g)).toHaveLength(3);
    expect([connectionCategory(legacy), connectionCategory(info), connectionStatusLabel(legacy)])
      .toEqual(["credential", "information", "待补全"]);
    expect(connectionAddress(makeConnection({ kind: "ssh", host: "h.local", port: 2222 }))).toBe("h.local:2222");
    expect(connectionAddress(makeConnection({ kind: "account", username: "alice", url: "https://ex.com" }))).toBe("alice");
    expect(connectionAddress(makeConnection({ kind: "api-key", url: "https://api.ex.com/v1" }))).toBe("api.ex.com");
    expect(connectionAddress(info)).toBe("");

    const locked = modHtml(snap({ applications: [nativeApp, tokenApp], vault: { available: false, error: "locked" } }));
    expectContains(locked, "本地凭据库不可用", 'aria-label="移除部署服务器"', 'aria-label="连接消息"');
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
    expect(await resolveNativePermissionPrompt(fdaErr, { appName: "消息", localHost: true, openSettings: async () => "opened"})).toMatchObject({ kind: "full-disk-access", opened: true, remote: false });
    const remoteP = await resolveNativePermissionPrompt(fdaErr, { appName: "消息", localHost: false, openSettings: async () => "remote"});
    expect(remoteP?.remote).toBe(true);
    expect(remoteP?.message).toContain("主脑的 Mac");

    const tokIn = mkIn({ id: "a2", kind: "app", category: "app", appId: "github", name: "GitHub" });
    expect(formHtml(tokIn, { application: tokenApp })).toContain("官方指南");
    expect(connectionSaveRequest({ ...createConnectionDraft(tokIn), apiKey: "ghp_demo" }, tokIn).secrets) .toEqual({ apiKey: "ghp_demo" });
    expect(applicationStatusLabel({ ...nativeApp, status: "connected" })).toBe("已连接");
  });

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

    const mismatch = connectionFollowupResult({ connection: { ...sshConn, status: "error", error: "Host key changed" },
      requiresTrust: true, fingerprint: "SHA256:new", hostMismatch: true, previousFingerprint: "SHA256:old",
    });
    expectContains(htmlOf(<ConnectionFollowupBody state={mismatch} statusRef={{ current: null }} />), "SHA256:old", "SHA256:new");
    const act = (s: typeof mismatch, localHost = false) => htmlOf(<ConnectionFollowupActions state={s} connected available
          localHost={localHost} openingSettings={false} onClose={noop} onCheck={noop} onOpenLocalNetwork={noop} />,);
    expect(act(mismatch)).toContain("信任新指纹并连接");

    const blocked = connectionFollowupResult({ connection: { ...sshConn, status: "error", error: "EHOSTUNREACH" },
      requiresTrust: false, errorCode: "connection_local_network_blocked",
    });
    expect(act(blocked, true)).toContain("打开系统设置");
    expect(act(blocked, false)).not.toContain("打开系统设置");

    let stored: string | null = "密码：legacy-password-123，请保存";
    const storage = { getItem: () => stored, removeItem: () => {
        stored = null;
      }, setItem: vi.fn(),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    expect(readSettingsAssistantDraft()).not.toContain("legacy-password-123");
    expect(stored).toBeNull();
    stored = "legacy draft";
    clearSettingsAssistantDraftStorage();
    expect(stored).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("renders ambient awareness controls for FDA, Spark, HA, Lark, Health, and muted apps", () => {
    const src = (envId: string, envName: string) => ({
      driverId: "macos-notifications" as const, envId, envName, platform: "darwin",
      enabled: true, mutedApps: [], permission: "full_disk_access_required" as const,
    });
    const assistant: AssistantWorkspaceView = { revision: 2, digestCount24h: 4,
      backgroundModel: { mode: "auto", running: false, revision: 1 }, enabled: true, localHost: true, canManageHub: true,
      mutedApps: ["com.tinyspeck.slackmacgap"], sources: [src("local", "This Mac"), src("remote-1", "Office Mac")],
      spark: { enabled: true, available: false, accountCount: 0, error: "CLI missing" },
      homeAssistant: { enabled: true, connected: false, hasToken: false, curatedEntities: 0, error: "HA down" }, lark: {
        enabled: true, cliAvailable: true, selectedProfiles: ["work"],
        profiles: [{ name: "work", ready: true, im: { status: "ok", coverage: "partial" } }], }, };
    expectContains(modHtml(snap(), { assistant, localEnvId: "local" }),
      "实时感知", "Office Mac", "打开系统设置", "Spark Mail", "重新检测",
      "米家 / Home Assistant", "检查配置", "飞书 (lark-cli)", "已连接 · 部分会话", "Apple 健康", "slackmacgap",);
  });

  it("renders MCP/Composio rows, validates drafts, renders 18 brand SVGs, and renders modals", () => {
    const mcpOAuth = makeConnection({ id: "m1", name: "Linear", kind: "mcp", category: "app", mcpTransport: "http",
      mcpPresetId: "linear", mcpAuthMode: "oauth", mcpOAuthAuthorized: false, url: "https://mcp.linear.app/mcp",
    });
    const composio = makeConnection({ id: "m2", name: "Composio", kind: "mcp", category: "app", mcpTransport: "http",
      mcpPresetId: "composio", mcpAuthMode: "header", headerName: "x-api-key",
      url: "https://backend.composio.dev/mcp", mcpAllowedToolkits: ["gmail", "googlecalendar"],
      status: "verified", mcpTools: [{ name: "SEARCH", readOnly: true }],
    });
    const html = modHtml(snap({ connections: [mcpOAuth, composio] }));
    expect(html.match(/<table\b/g)).toHaveLength(3);
    expectContains(html, "待授权", 'aria-label="管理Composio应用"', "gmail, googlecalendar");
    expect(mcpConnectionStatus(composio)).toEqual({ color: "success", label: "已连接 · 1 项工具" });
    expect(mcpConnectionStatus(mcpOAuth)).toEqual({ color: "warning", label: "待授权" });

    const mcpIn = mkIn({ id: "m-in", kind: "mcp", category: "app", mcpTransport: "http", mcpAuthMode: "oauth" });
    const httpD = { ...createConnectionDraft(mcpIn), name: "Local",
      url: "http://127.0.0.1:8080/mcp",
      mcpOAuthCallbackPort: "8787", mcpAppsEnabled: true,
    };
    expect(connectionSaveRequest(httpD, mcpIn))
      .toMatchObject({ url: "http://127.0.0.1:8080/mcp", mcpOAuthCallbackPort: 8787, mcpAppsEnabled: true });
    expect(() => connectionSaveRequest({ ...httpD, url: "http://remote.example/mcp" }, mcpIn)).toThrow();
    expect(
      connectionSaveRequest({ ...httpD, url: "https://backend.composio.dev/mcp", mcpAppsEnabled: true }, mcpIn).mcpAppsEnabled,
    ).toBeUndefined();
    const stdioD = { ...createConnectionDraft(mcpIn), name: "FS", mcpTransport: "stdio" as const, mcpCommand: "npx",
      mcpArgsText: "-y\npkg", credentialFields: [{ key: "e1", label: "api_key", value: "k" }],
    };
    expect(connectionSaveRequest(stdioD, mcpIn)) .toMatchObject({ mcpCommand: "npx", mcpArgs: ["-y", "pkg"], secrets: { API_KEY: "k" } });
    expect(() => connectionSaveRequest({ ...stdioD, mcpCommand: "../bad" }, mcpIn)).toThrow();

    const customForm = htmlOf(<McpCustomForm mode="custom" selectedPreset={null} draft={httpD}
        authModes={["oauth", "bearer", "header", "none"]} busy={false} localHost onChange={noop} onUpdateDraft={noop}
        onClearError={noop} onSubmit={noop} />,);
    expect(customForm).not.toContain('role="alert"');
    expect(customForm).not.toContain("第三方托管");

    const brands = ["zapier", "composio", "linear", "notion", "atlassian", "sentry", "supabase", "vercel",
      "cloudflare", "stripe", "context7", "github-mcp:github", "figma-mcp:figma", "slack",
      "exa", "deepwiki", "tavily", "posthog",];
    for (const pair of brands) {
      const [id, cls = id] = pair.split(":");
      expectContains(htmlOf(<ConnectionIcon kind="mcp" mcpPresetId={id} mcpTransport="http" />), `kulo-connection-icon--${cls}`, "<svg");
    }
    expect(htmlOf(<ConnectionIcon kind="mcp" mcpTransport="http" />)).toContain("<svg");

    const exSsh: P.ConnectionRecordView = { ...sshConn, status: "verified", hostFingerprint: "ssh-ed25519 SHA256:demo" };
    const baseD = createConnectionDraft(sshIn, exSsh);
    expect([isSshTargetChanged(baseD, exSsh), isSshTargetChanged({ ...baseD, port: "2222" }, exSsh),
      isSshTargetChanged({ ...baseD, host: "192.168.1.51" }, exSsh),]).toEqual([false, true, true]);
    expect(htmlOf(<CredentialFormFields draft={baseD} existing={exSsh} disabled={false} fieldVariant="secondary" ops={noopOps} />))
      .toContain("已保存，留空保留");
    expect(htmlOf(<CredentialFormFields draft={{ ...baseD, host: "192.168.1.51", sshAuth: "password" }} existing={exSsh}
          disabled={false} fieldVariant="secondary" ops={noopOps} />,),).toContain("地址或账号已修改，请重新输入");

    for (const node of [
      <AddAppModal
        open applications={[nativeApp]} presets={[]} existingConnections={[]}
        connected vaultAvailable localHost
        onSelectApplication={noop} onSavedMcp={noop} onStartOAuth={noop} onClose={noop}
      />,
      <McpOAuthModal open connection={mcpOAuth} clientId="tab-a" onCompleted={noop} onClose={noop} />,
      <ComposioConfigModal open existing={composio} connected vaultAvailable onSaved={noop} onClose={noop} />,
      <ComposioAppsModal open connection={composio} connected onClose={noop} />,
      <CredentialConfigModal open mode="edit" existing={exSsh} connected available localHost onSaved={noop} onClose={noop} />,
      <HomeAssistantConfigModal
        open snapshot={{ enabled: true, connected: false, hasToken: false, curatedEntities: 0 }}
        connected localHost onClose={noop}
      />,
    ]) expect(() => htmlOf(node)).not.toThrow();
  });
});

describe("ClusterStatusBanner", () => {
  const baseController = (overrides: Partial<ClusterFailoverController> = {}): ClusterFailoverController => ({
    status: null,
    busy: false,
    hasFailoverOffer: false,
    hasFailbackOffer: false,
    hasConflictNotice: false,
    hasBanner: false,
    confirm: null,
    confirmError: null,
    requestPromote: noop,
    requestHandover: noop,
    executeConfirm: asyncNoop,
    cancelConfirm: noop,
    dismissFailback: noop,
    dismissConflictNotice: asyncNoop,
    refresh: asyncNoop,
    ...overrides,
  });

  it("renders nothing when healthy and restrained failover/failback banners when needed", () => {
    expect(htmlOf(<ClusterStatusBanner controller={baseController()} />)).toBe("");

    const failover = htmlOf(
      <ClusterStatusBanner
        controller={baseController({
          hasFailoverOffer: true,
          hasBanner: true,
          status: {
            enabled: true, hubId: "hub-1", nodeId: "node-b", role: "standby", epoch: 1,
            primaryNodeId: "node-a", preferredPrimaryNodeId: "node-a", primaryOnline: false, primaryName: "Mac mini",
            failoverOffer: {
              offlinePrimaryNodeId: "node-a",
              offlinePrimaryName: "Mac mini",
              offlineSince: Date.now() - 20_000,
              candidates: [{
                nodeId: "node-b", name: "MacBook Pro", urls: ["http://192.168.1.20:7788"],
                reachable: true, isSelf: true, canPromote: true,
              }],
            },
          },
        })}
      />,
    );
    expectContains(failover, "Mac mini", "切至备用主机");
    expect(failover).not.toMatch(/epoch|WAL|X25519|generation/i);

    const failback = htmlOf(
      <ClusterStatusBanner
        controller={baseController({
          hasFailbackOffer: true,
          hasBanner: true,
          status: {
            enabled: true, hubId: "hub-1", nodeId: "node-b", role: "primary", epoch: 2,
            primaryNodeId: "node-b", preferredPrimaryNodeId: "node-a", primaryOnline: true, primaryName: "MacBook Pro",
            failbackOffer: { preferredPrimaryNodeId: "node-a", preferredPrimaryName: "Mac mini", syncedAt: Date.now(), ready: true},
          },
        })}
      />,
    );
    expectContains(failback, "Mac mini", "切回主机", "暂不");
  });
});

describe("device origins, SSH device add, clipboard, and mobile invitations", () => {
  it.each([
    "http://192.168.1.10:7788",
    "https://kulo.example.com",
    "http://mac-mini.tailnet.ts.net:7788/",
    "http://[fd7a:115c:a1e0::1]:7788",
  ])("accepts shareable origin %s", (url) => {
    expect(isShareableHubUrl(url)).toBe(true);
  });

  it.each([
    "http://localhost:7788", "http://localhost.:7788", "http://peer.localhost:7788",
    "http://127.0.0.1:7788", "http://127.10.1.2:7788", "http://2130706433:7788",
    "http://0.0.0.0:7788", "http://[::]:7788", "http://[::1]:7788",
    "http://[::ffff:127.0.0.1]:7788", "http://device:0", "ws://device:7788",
    "file:///tmp/kulo", "http://device:7788/path", "http://user:password@device:7788",
    "http://device:7788/?token=credential", "http://device:7788/#credential", "", "device:7788",
  ])("rejects unsafe invitation origin %s", (url) => {
    expect(isShareableHubUrl(url)).toBe(false);
  });

  it("prioritizes LAN addresses, filters verified unbound SSH credentials, and copies clipboard text", async () => {
    const ips = ["fe80::1", "198.18.0.1", "2001:db8::1", "100.100.1.10", "10.0.0.10", "192.168.1.2", "10.0.0.10"];
    const res = deviceAddresses(ips);
    expect([res.preview, res.ipv4, res.ipv6]).toEqual([
      ["10.0.0.10", "192.168.1.2"],
      ["10.0.0.10", "192.168.1.2", "100.100.1.10", "198.18.0.1"],
      ["2001:db8::1", "fe80::1"],
    ]);
    expect(new Set(res.all)).toEqual(new Set(ips));
    const v6 = deviceAddresses(["fe80::2", "fd7a:115c::1", "::1", "unknown-interface"]);
    expect([v6.preview, v6.other, deviceAddresses([]).preview]).toEqual([["fd7a:115c::1", "fe80::2"], ["unknown-interface"], []]);

    const [verifiedId, unverifiedId, boundId] = [
      "connection-11111111-2222-3333-4444-555555555555",
      "connection-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "connection-99999999-8888-7777-6666-555555555555",
    ];
    expect(buildDeviceSshAddRequest({ connectionId: ` ${verifiedId} `, name: " Workstation ", rootDir: " ~/Kulo " }))
      .toEqual({ connectionId: verifiedId, name: "Workstation", rootDir: "~/Kulo" });
    for (const bad of ["", "bad-id"]) {
      expect(() => buildDeviceSshAddRequest({ connectionId: bad, name: "", rootDir: "" })).toThrow("已验证的 SSH 凭据");
    }
    const sshBase: Partial<P.ConnectionRecordView> = {
      kind: "ssh", category: "credential", host: "192.0.2.50", port: 22,
      username: "demo", secretFields: ["password"], hostFingerprint: "ssh-ed25519 SHA256:abc",
    };
    const classified = classifySshCredentialsForDevice(
      [
        makeConnection({ ...sshBase, id: verifiedId, name: "Verified", status: "verified" }),
        makeConnection({ ...sshBase, id: unverifiedId, name: "Saved Only", status: "saved" }),
        makeConnection({ ...sshBase, id: boundId, name: "Already Bound", status: "verified" }),
        makeConnection({ ...sshBase, id: "connection-00000000-0000-0000-0000-000000000000", name: "Not SSH", kind: "account", status: "verified" }),
      ],
      new Set([boundId]),
    );
    expect([classified.all.map((i) => i.id), classified.eligible.map((i) => i.id), classified.disabledKeys, classified.unverifiedCount])
      .toEqual([[verifiedId, unverifiedId, boundId], [verifiedId], [unverifiedId, boundId], 1]);

    const pending = deferred<string>();
    class Item {
      constructor(readonly types: Record<string, Promise<Blob>>) {}
    }
    const write = vi.fn(async ([item]: Item[]) => {
      expect(await (await item!.types["text/plain"]!).text()).toBe("test instruction");
    });
    vi.stubGlobal("ClipboardItem", Item);
    vi.stubGlobal("navigator", { clipboard: { write } });
    const copied = copyDeviceTextWhenReady(pending.promise);
    expect(write).toHaveBeenCalledOnce();
    pending.resolve("test instruction");
    await copied;

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", class {});
    vi.stubGlobal("navigator", { clipboard: { write: vi.fn().mockRejectedValue(new Error("Unsupported")), writeText } });
    await copyDeviceTextWhenReady(Promise.resolve("test instruction"));
    expect(writeText).toHaveBeenCalledWith("test instruction");
    await expect(copyDeviceTextWhenReady(Promise.reject(new Error("Expired")))).rejects.toThrow("Expired");
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("revokes late mobile invitations, shares in-flight creates, handles 410 expiry, and validates Tailscale URLs", async () => {
    const invite = (id: string): P.MobileInvitation => ({
      id, deviceId: `device-${id}`, expiresAt: 1_900_000_000_000, qrValue: `kulo://pair?data=${id}`,
    });

    const late = deferred<P.MobileInvitation>();
    const cancelLate = vi.fn(async () => undefined);
    const s1 = new MobileInvitationSession({ create: () => late.promise, cancel: cancelLate });
    const req = s1.generate();
    await Promise.resolve();
    await s1.dispose();
    late.resolve(invite("late"));
    expect(await req).toBeUndefined();
    expect(cancelLate).toHaveBeenCalledExactlyOnceWith("late");

    const shared = deferred<P.MobileInvitation>();
    const create = vi.fn().mockReturnValueOnce(shared.promise).mockResolvedValueOnce(invite("new"));
    const cancel = vi.fn(async () => undefined);
    const s2 = new MobileInvitationSession({ create, cancel });
    const [a, b] = [s2.generate(), s2.generate()];
    shared.resolve(invite("old"));
    expect(await Promise.all([a, b])).toEqual([invite("old"), invite("old")]);
    expect(create).toHaveBeenCalledTimes(1);
    await s2.generate();
    expect(cancel).toHaveBeenCalledExactlyOnceWith("old");
    await s2.dispose();
    expect(cancel).toHaveBeenLastCalledWith("new");

    const createFail = vi.fn(async () => invite("keep"));
    const cancelFail = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const s3 = new MobileInvitationSession({ create: createFail, cancel: cancelFail });
    await s3.generate();
    await expect(s3.generate()).rejects.toBeInstanceOf(MobileInvitationCleanupError);
    expect(createFail).toHaveBeenCalledTimes(1);
    await s3.dispose();
    expect(cancelFail).toHaveBeenCalledTimes(2);

    const s4 = new MobileInvitationSession({
      create: async () => invite("expired"),
      cancel: async () => {
        throw new KuloApiError(410, "Expired");
      },
    });
    await s4.generate();
    await expect(s4.dispose()).resolves.toBeUndefined();

    expect(validatedTailscaleLoginURL("https://login.tailscale.com/a/private"))
      .toBe("https://login.tailscale.com/a/private");
    for (const bad of [
      "javascript:alert(1)",
      "http://tailscale.com/a/private",
      "https://tailscale.com.evil.test/a/private",
      "https://user@tailscale.com/a/private",
      "https://tailscale.com:9443/a/private",
      "not a URL",
    ]) {
      expect(() => validatedTailscaleLoginURL(bad)).toThrow();
    }
  });
});
