import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { asyncNoop, eq, makeConnection, makeConnectionWorkspace, mo, noop, rej, thr } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import { KuloApiError, kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { ClusterStatusBanner } from "../cluster/cluster-status-banner";
import type { ClusterFailoverController } from "../cluster/use-cluster-failover";
import { classifySshCredentialsForDevice } from "./add-device-modal";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import * as cf from "./connection-followup";
import { ConnectionIcon } from "./connection-icon";
import * as csi from "./connection-setup-inputs";
import * as cm from "./connections-module";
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
  const mkIn = (o?: Partial<P.ConnectionSetupInput>): P.ConnectionSetupInput => ({
    id: "input-1", clientId: "tab-a", kind: "ssh", name: "部署服务器",
    host: "server.example", username: "deploy", status: "pending", createdAt: 1, ...o,
  });
  const sshIn = mkIn();
  const sshConn = makeConnection({
    id: "conn-1", name: "部署服务器", kind: "ssh", host: "server.example", port: 22,
    username: "deploy", secretFields: ["privateKey"], revision: 2,
  });
  const snap = (o?: Partial<P.ConnectionWorkspaceSnapshot>) => makeConnectionWorkspace({ connections: [sshConn], ...o });
  const app = (id: P.ConnectionApplicationId, name: string, auth: "macos" | "token", helpUrl?: string): P.ConnectionApplicationView => ({
    id, name, description: name, authentication: auth, instructions: ["授予权限。"],
    status: "disconnected", actions: [{ id: "a", label: name, readOnly: true }], ...(helpUrl ? { helpUrl } : {}),
  });
  const nativeApp = app("messages", "消息", "macos"), tokenApp = app("github", "GitHub", "token", "https://docs.github.com/authentication");
  const noopOps: csi.DraftOps = { setDraft: noop, change: noop, changeField: noop, addField: noop, removeField: noop, addFieldRef: { current: null } };
  const modHtml = (s: P.ConnectionWorkspaceSnapshot | null, extra?: Partial<Parameters<typeof cm.ConnectionsModule>[0]>) =>
    ssr(<cm.ConnectionsModule snapshot={s} loading={false} error={null} connected onPrepare={asyncNoop} onRefresh={noop} {...extra} />);
  const formHtml = (input: P.ConnectionSetupInput, extra?: Partial<Parameters<typeof csi.ConnectionSetupForm>[0]>) =>
    ssr(<csi.ConnectionSetupForm input={input} clientId="tab-a" connected available onChanged={noop} {...extra} />);

  it("keeps shortcuts independent, edits secret-free, isolates SSH/account/custom drafts", () => {
    for (const [h, th] of [[false, "light"], [true, "dark"]] as const) eq(getSettingsAssistantShortcuts("connections", h, th), []);
    has(formHtml(sshIn), ["部署服务器", 'autoComplete="new-password"']);

    const editIn = mkIn({ id: "i2", connectionId: sshConn.id, expectedRevision: 2 });
    mo(csi.createConnectionDraft(editIn, sshConn), { sshAuth: "private-key", password: "", privateKey: "", passphrase: "" });
    has(formHtml(editIn, { existing: sshConn }), ["已保存，留空保留", "[-webkit-text-security:disc]"], ["BEGIN OPENSSH"]);

    const base = csi.createConnectionDraft(sshIn);
    mo(csi.connectionSaveRequest({ ...base, sshAuth: "password", password: "  pw!  ", privateKey: "x" }, sshIn),
      { kind: "ssh", host: "server.example", port: 22, secrets: { password: "  pw!  " } });
    eq(csi.connectionSaveRequest({ ...base, sshAuth: "private-key", password: "x", privateKey: "KEY", passphrase: "p" }, sshIn).secrets,
      { privateKey: "KEY", passphrase: "p" });
    eq(csi.visibleConnectionInputs([sshIn, mkIn({ id: "i2", clientId: "tab-b" }), mkIn({ id: "i3", status: "completed" })], "tab-a").map((x) => x.id),
      ["input-1"]);

    const acct = mkIn({ id: "a", kind: "account", name: "平台" }), acctD = csi.createConnectionDraft(acct);
    expect(csi.connectionSaveRequest({ ...acctD, url: "https://app.example", username: "u", password: " a b " }, acct).secrets?.password).toBe(" a b ");
    for (const [d, inp] of [
      [{ ...acctD, url: "http://app.example" }, acct], [{ ...acctD, url: "https://u:p@app.example" }, acct],
      [{ ...base, host: "" }, sshIn], [{ ...base, port: "70000" }, sshIn],
    ] as const) thr(() => csi.connectionSaveRequest(d, inp));

    const leaked = { ...base, password: "pw-secret-999", apiKey: "ak-secret-888" };
    const safe = csi.safeConnectionInputError(new Error("pw-secret-999 ak-secret-888"), leaked);
    expect(safe).not.toContain("pw-secret-999");
    expect(safe).not.toContain("ak-secret-888");
    expect(csi.safeConnectionInputError(new KuloApiError(500, "internal-debug-stack"), leaked)).not.toContain("internal-debug-stack");
    mo(csi.clearConnectionDraftSecrets(leaked), { password: "", apiKey: "" });

    const customIn = mkIn({
      id: "in-c", kind: "custom", category: "credential", name: "证书包", typeLabel: "TLS 证书",
      instructions: "网关", credentialFields: [{ key: "cert", label: "证书" }, { key: "key", label: "私钥" }],
    });
    const d = csi.createConnectionDraft(customIn);
    eq(d.credentialFields, [{ key: "cert", label: "证书", value: "" }, { key: "key", label: "私钥", value: "" }]);
    mo(csi.connectionSaveRequest(
      { ...d, credentialFields: [{ key: "cert", label: "证书", value: "L1\nL2\n" }, { key: "key", label: "私钥", value: "" }] },
      { ...customIn, connectionId: "c-1", expectedRevision: 3 },
    ), { id: "c-1", expectedRevision: 3, typeLabel: "TLS 证书", secrets: { cert: "L1\nL2\n" } });
    expect(csi.connectionSaveRequest({ ...d, credentialFields: [{ key: "cert", label: "证书", value: "" }] }, customIn)).not.toHaveProperty("secrets");

    const many = Array.from({ length: 33 }, (_, i) => ({ key: `f${i}`, label: `字段${i}`, value: "" }));
    for (const patch of [
      { typeLabel: "" }, { credentialFields: many },
      { credentialFields: [{ key: "__proto__", label: "x", value: "v" }] },
      { credentialFields: [{ key: "k", label: "x", value: "a\0b" }] },
      { credentialFields: [{ key: "k", label: "x", value: "x".repeat(256 * 1024 + 1) }] },
    ]) thr(() => csi.connectionSaveRequest({ ...d, ...patch }, customIn));
    expect(csi.safeConnectionInputError(new Error("secret-custom-val"),
      { ...d, credentialFields: [{ key: "k", label: "x", value: "secret-custom-val" }] })).not.toContain("secret-custom-val");
    has(formHtml(customIn), ["TLS 证书", "添加字段", "[-webkit-text-security:disc]"]);
  });

  it("renders tabs, vault lock, categories, loading/error, native/token apps", async () => {
    const info = makeConnection({ id: "i1", name: "Wi-Fi", kind: "custom", category: "information", secretFields: ["credential"] });
    const legacy = makeConnection({ id: "l1", name: "旧自定义", kind: "custom", status: "incomplete", hasCredential: false, secretFields: [] });
    const html = modHtml(snap({ connections: [sshConn, info, legacy], applications: [nativeApp, tokenApp] }));
    has(html, ["w-fit max-w-full min-w-0 shrink-0", "data-[inert=true]:hidden", "连接器", "我的连接", "添加连接", "部署服务器", "所有Agent可用"], ["Wi-Fi", "实时感知", "GitHub", "添加应用"]);
    has(modHtml(snap({ connections: [info, sshConn] }), { informationOnly: true }), ["参考信息", "Wi-Fi"], ["部署服务器", "所有Agent可用"]);
    expect(html.match(/<table\b/g)).toHaveLength(1);
    eq([cm.connectionCategory(legacy), cm.connectionCategory(info), cm.connectionStatusLabel(legacy)], ["credential", "information", "待补全"]);
    eq([
      cm.connectionAddress(makeConnection({ kind: "ssh", host: "h.local", port: 2222 })),
      cm.connectionAddress(makeConnection({ kind: "account", username: "alice", url: "https://ex.com" })),
      cm.connectionAddress(makeConnection({ kind: "api-key", url: "https://api.ex.com/v1" })),
      cm.connectionAddress(info),
    ], ["h.local:2222", "alice", "api.ex.com", ""]);

    has(modHtml(snap({ applications: [nativeApp, tokenApp], vault: { available: false, error: "locked" } })),
      ["本地凭据库不可用", 'aria-label="移除部署服务器"'], ['aria-label="连接消息"']);
    expect(modHtml(null, { loading: true })).toContain("加载中");
    expect(modHtml(snap(), { error: "network_err" })).toContain("加载失败，请重试");
    expect(modHtml(snap({ connections: [], applications: [] }))).toContain("我的连接");

    const appIn = mkIn({ id: "a1", kind: "app", category: "app", appId: "messages", name: "消息" });
    eq(csi.connectionSaveRequest(csi.createConnectionDraft(appIn), appIn), { name: "消息", kind: "app", category: "app", appId: "messages" });
    has(formHtml(appIn, { application: nativeApp, available: false }), ["授权并连接"], ['type="password"']);

    const fdaErr = Object.assign(new Error("fda"), { code: "connection_messages_full_disk_access_required" });
    eq([csi.nativePermissionKindForError(fdaErr), csi.nativePermissionKindForError(Object.assign(new Error("a"), { code: "connection_app_automation_required" }))],
      ["full-disk-access", "automation"]);
    mo(await csi.resolveNativePermissionPrompt(fdaErr, { appName: "消息", localHost: true, openSettings: async () => "opened" }),
      { kind: "full-disk-access", opened: true, remote: false });
    const rem = await csi.resolveNativePermissionPrompt(fdaErr, { appName: "消息", localHost: false, openSettings: async () => "remote" });
    expect(rem?.remote).toBe(true);
    expect(rem?.message).toContain("主脑的 Mac");

    const tokIn = mkIn({ id: "a2", kind: "app", category: "app", appId: "github", name: "GitHub" });
    expect(formHtml(tokIn, { application: tokenApp })).toContain("官方指南");
    eq(csi.connectionSaveRequest({ ...csi.createConnectionDraft(tokIn), apiKey: "ghp_demo" }, tokIn).secrets, { apiKey: "ghp_demo" });
    expect(cm.applicationStatusLabel({ ...nativeApp, status: "connected" })).toBe("已连接");
  });

  it("trusts before test, handles hostMismatch/local-network, cleans storage, renders ambient", async () => {
    const order: string[] = [];
    vi.spyOn(kuloRest, "trustConnection").mockImplementation(async () => {
      order.push("trust");
      return { connection: sshConn };
    });
    vi.spyOn(kuloRest, "testConnection").mockImplementation(async (_id, o) => {
      order.push(o?.rescan ? "rescan" : "test");
      return { connection: { ...sshConn, status: "verified" }, requiresTrust: false };
    });
    eq(await cf.checkConnectionFollowup(sshConn.id, "SHA256:abc"), { phase: "ready" });
    await cf.checkConnectionFollowup(sshConn.id, { rescan: true });
    eq(order, ["trust", "test", "rescan"]);

    const mismatch = cf.connectionFollowupResult({
      connection: { ...sshConn, status: "error", error: "Host key changed" },
      requiresTrust: true, fingerprint: "SHA256:new", hostMismatch: true, previousFingerprint: "SHA256:old",
    });
    has(ssr(<cf.ConnectionFollowupBody state={mismatch} statusRef={{ current: null }} />), ["SHA256:old", "SHA256:new"]);
    const act = (s: typeof mismatch, localHost = false) => ssr(
      <cf.ConnectionFollowupActions state={s} connected available localHost={localHost}
        openingSettings={false} onClose={noop} onCheck={noop} onOpenLocalNetwork={noop} />,
    );
    expect(act(mismatch)).toContain("信任新指纹并连接");
    const blocked = cf.connectionFollowupResult({
      connection: { ...sshConn, status: "error", error: "EHOSTUNREACH" }, requiresTrust: false, errorCode: "connection_local_network_blocked",
    });
    expect(act(blocked, true)).toContain("打开系统设置");
    expect(blocked).toMatchObject({ error: "请允许 Kulo 访问本地网络。" });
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

    const src = (envId: string, envName: string) => ({
      driverId: "macos-notifications" as const, envId, envName, platform: "darwin",
      enabled: true, mutedApps: [], permission: "full_disk_access_required" as const,
    });
    const assistant: AssistantWorkspaceView = {
      revision: 2, digestCount24h: 4, backgroundModel: { mode: "off", running: false, revision: 1 },
      enabled: true, localHost: true, canManageHub: true, mutedApps: ["com.tinyspeck.slackmacgap"],
      sources: [src("local", "This Mac"), src("remote-1", "Office Mac")],
      spark: { enabled: true, available: false, accountCount: 0, error: "CLI missing" },
      homeAssistant: { enabled: true, connected: false, hasToken: false, curatedEntities: 0, error: "HA down" },
      lark: { enabled: true, cliAvailable: true, selectedProfiles: ["work"], profiles: [{ name: "work", ready: true, im: { status: "ok", coverage: "partial" } }] },
    };
    const bound = makeConnection({ id: "lark", kind: "connector", driverId: "lark-cli", deviceId: "remote-1", deviceName: "Office Mac",
      accountLabel: "Team", remark: "工作", deviceStatus: "offline", error: "internal diagnostic" });
    has(modHtml(snap({ connections: [bound] }), { assistant, localEnvId: "local" }), [
      "飞书", "Office Mac", "Team", "工作", "设备离线", "所有Agent可用",
    ], ["实时感知", "重新检测", "internal diagnostic", "Apple 健康", "slackmacgap", "Spark Mail"]);
  });

  it("renders MCP/Composio, validates drafts, renders 18 brand SVGs, smoke modals", () => {
    const mcpOAuth = makeConnection({
      id: "m1", name: "Linear", kind: "mcp", category: "app", mcpTransport: "http",
      mcpPresetId: "linear", mcpAuthMode: "oauth", mcpOAuthAuthorized: false, url: "https://mcp.linear.app/mcp",
    });
    const composio = makeConnection({
      id: "m2", name: "Composio", kind: "mcp", category: "app", mcpTransport: "http", mcpPresetId: "composio",
      mcpAuthMode: "header", headerName: "x-api-key", url: "https://backend.composio.dev/mcp",
      mcpAllowedToolkits: ["gmail", "googlecalendar"], status: "verified", mcpTools: [{ name: "SEARCH", readOnly: true }],
    });
    const html = modHtml(snap({ connections: [mcpOAuth, composio] }));
    expect(html.match(/<table\b/g)).toHaveLength(2);
    has(html, ["待授权", "管理 Composio", "管理 Linear"], ["gmail, googlecalendar", "测试", "诊断"]);
    eq(cm.mcpConnectionStatus(composio), { color: "success", label: "已连接 · 1 项工具" });
    eq(cm.mcpConnectionStatus(mcpOAuth), { color: "warning", label: "待授权" });

    const mcpIn = mkIn({ id: "m-in", kind: "mcp", category: "app", mcpTransport: "http", mcpAuthMode: "oauth" });
    const httpD = { ...csi.createConnectionDraft(mcpIn), name: "Local", url: "http://127.0.0.1:8080/mcp", mcpOAuthCallbackPort: "8787", mcpAppsEnabled: true };
    mo(csi.connectionSaveRequest(httpD, mcpIn), { url: "http://127.0.0.1:8080/mcp", mcpOAuthCallbackPort: 8787, mcpAppsEnabled: true });
    thr(() => csi.connectionSaveRequest({ ...httpD, url: "http://remote.example/mcp" }, mcpIn));
    expect(csi.connectionSaveRequest({ ...httpD, url: "https://backend.composio.dev/mcp", mcpAppsEnabled: true }, mcpIn).mcpAppsEnabled).toBeUndefined();
    const stdioD = {
      ...csi.createConnectionDraft(mcpIn), name: "FS", mcpTransport: "stdio" as const,
      mcpCommand: "npx", mcpArgsText: "-y\npkg", credentialFields: [{ key: "e1", label: "api_key", value: "k" }],
    };
    mo(csi.connectionSaveRequest(stdioD, mcpIn), { mcpCommand: "npx", mcpArgs: ["-y", "pkg"], secrets: { API_KEY: "k" } });
    thr(() => csi.connectionSaveRequest({ ...stdioD, mcpCommand: "../bad" }, mcpIn));

    has(ssr(<McpCustomForm mode="custom" selectedPreset={null} draft={httpD} authModes={["oauth", "bearer", "header", "none"]}
      busy={false} localHost onChange={noop} onUpdateDraft={noop} onClearError={noop} onSubmit={noop} />), [], ['role="alert"', "第三方托管"]);

    for (const pair of [
      "zapier", "composio", "linear", "notion", "atlassian", "sentry", "supabase", "vercel",
      "cloudflare", "stripe", "context7", "github-mcp:github", "figma-mcp:figma", "slack", "exa", "deepwiki", "tavily", "posthog",
    ]) {
      const [id, cls = id] = pair.split(":");
      has(ssr(<ConnectionIcon kind="mcp" mcpPresetId={id} mcpTransport="http" />), [`kulo-connection-icon--${cls}`, "<svg"]);
    }
    expect(ssr(<ConnectionIcon kind="mcp" mcpTransport="http" />)).toContain("<svg");

    const exSsh: P.ConnectionRecordView = { ...sshConn, status: "verified", hostFingerprint: "ssh-ed25519 SHA256:demo" };
    const baseD = csi.createConnectionDraft(sshIn, exSsh);
    eq([csi.isSshTargetChanged(baseD, exSsh), csi.isSshTargetChanged({ ...baseD, port: "2222" }, exSsh),
      csi.isSshTargetChanged({ ...baseD, host: "192.168.1.51" }, exSsh)], [false, true, true]);
    expect(ssr(<csi.CredentialFormFields draft={baseD} existing={exSsh} disabled={false} fieldVariant="secondary" ops={noopOps} />))
      .toContain("已保存，留空保留");
    expect(ssr(<csi.CredentialFormFields draft={{ ...baseD, host: "192.168.1.51", sshAuth: "password" }}
      existing={exSsh} disabled={false} fieldVariant="secondary" ops={noopOps} />)).toContain("地址或账号已修改，请重新输入");

    for (const node of [
      <AddAppModal open applications={[nativeApp]} presets={[]} existingConnections={[]} connected vaultAvailable localHost
        onSavedMcp={noop} onStartOAuth={noop} onClose={noop} />,
      <McpOAuthModal open connection={mcpOAuth} clientId="tab-a" onCompleted={noop} onClose={noop} />,
      <ComposioConfigModal open existing={composio} connected vaultAvailable onSaved={noop} onClose={noop} />,
      <ComposioAppsModal open connection={composio} connected onClose={noop} />,
      <cf.CredentialConfigModal open mode="edit" existing={exSsh} connected available localHost onSaved={noop} onClose={noop} />,
      <HomeAssistantConfigModal open snapshot={{ enabled: true, connected: false, hasToken: false, curatedEntities: 0 }}
        connected localHost onClose={noop} />,
    ]) expect(() => ssr(node)).not.toThrow();
  });
});

describe("ClusterStatusBanner, device origins, SSH add, clipboard, invitations", () => {
  const ctrl = (o: Partial<ClusterFailoverController> = {}): ClusterFailoverController => ({
    status: null, busy: false, hasFailoverOffer: false, hasFailbackOffer: false, hasConflictNotice: false, hasBanner: false,
    confirm: null, confirmError: null, requestPromote: noop, requestHandover: noop, executeConfirm: asyncNoop,
    cancelConfirm: noop, dismissFailback: noop, dismissConflictNotice: asyncNoop, refresh: asyncNoop, ...o,
  });

  it("renders ClusterStatusBanner healthy/failover/failback states cleanly", () => {
    expect(ssr(<ClusterStatusBanner controller={ctrl()} />)).toBe("");
    const baseSt = { enabled: true, hubId: "hub-1", nodeId: "node-b", primaryNodeId: "node-a", preferredPrimaryNodeId: "node-a", primaryOnline: false, primaryName: "Mac mini" };
    const failover = ssr(<ClusterStatusBanner controller={ctrl({
      hasFailoverOffer: true, hasBanner: true,
      status: {
        ...baseSt, role: "standby", epoch: 1,
        failoverOffer: {
          offlinePrimaryNodeId: "node-a", offlinePrimaryName: "Mac mini", offlineSince: Date.now() - 20_000,
          candidates: [{ nodeId: "node-b", name: "MacBook Pro", urls: ["http://192.168.1.20:7788"], reachable: true, isSelf: true, canPromote: true }],
        },
      },
    })} />);
    has(failover, ["Mac mini", "切至备用主机"]);
    expect(failover).not.toMatch(/epoch|WAL|X25519|generation/i);

    const failback = ssr(<ClusterStatusBanner controller={ctrl({
      hasFailbackOffer: true, hasBanner: true,
      status: {
        ...baseSt, role: "primary", epoch: 2, primaryNodeId: "node-b", primaryOnline: true, primaryName: "MacBook Pro",
        failbackOffer: { preferredPrimaryNodeId: "node-a", preferredPrimaryName: "Mac mini", syncedAt: Date.now(), ready: true },
      },
    })} />);
    has(failback, ["Mac mini", "切回主机", "暂不"]);
  });

  it.each([
    ["http://192.168.1.10:7788", true], ["https://kulo.example.com", true],
    ["http://mac-mini.tailnet.ts.net:7788/", true], ["http://[fd7a:115c:a1e0::1]:7788", true],
    ["http://localhost:7788", false], ["http://localhost.:7788", false], ["http://localhost..:7788", false], ["http://peer.localhost:7788", false],
    ["http://127.0.0.1:7788", false], ["http://127.10.1.2:7788", false], ["http://2130706433:7788", false],
    ["http://0.0.0.0:7788", false], ["http://0.1.2.3:7788", false], ["http://[::]:7788", false], ["http://[::1]:7788", false],
    ["http://[::ffff:127.0.0.1]:7788", false], ["http://[::ffff:0.0.0.0]:7788", false], ["http://[::ffff:0:1]:7788", false],
    ["http://[::ffff:0.1.2.3]:7788", false], ["http://[0:0:0:0:0:ffff:127.0.0.2]:7788", false], ["http://[::ffff:192.168.1.10]:7788", true],
    ["http://device:0", false], ["ws://device:7788", false],
    ["file:///tmp/kulo", false], ["http://device:7788/path", false], ["http://user:password@device:7788", false],
    ["http://device:7788/?token=credential", false], ["http://device:7788/#credential", false], ["", false], ["device:7788", false],
  ])("validates shareable origin %s -> %s", (url, want) => expect(isShareableHubUrl(url)).toBe(want));

  it("prioritizes LAN addresses, filters SSH credentials, copies clipboard", async () => {
    const ips = ["fe80::1", "198.18.0.1", "2001:db8::1", "100.100.1.10", "10.0.0.10", "192.168.1.2", "10.0.0.10"];
    const res = deviceAddresses(ips), v6 = deviceAddresses(["fe80::2", "fd7a:115c::1", "::1", "unknown-interface"]);
    eq([res.preview, res.ipv4, res.ipv6], [["10.0.0.10", "192.168.1.2"], ["10.0.0.10", "192.168.1.2", "100.100.1.10", "198.18.0.1"], ["2001:db8::1", "fe80::1"]]);
    eq(new Set(res.all), new Set(ips));
    eq([v6.preview, v6.other, deviceAddresses([]).preview], [["fd7a:115c::1", "fe80::2"], ["unknown-interface"], []]);

    const [verifiedId, unverifiedId, boundId] = [
      "connection-11111111-2222-3333-4444-555555555555",
      "connection-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "connection-99999999-8888-7777-6666-555555555555",
    ];
    eq(buildDeviceSshAddRequest({ connectionId: ` ${verifiedId} `, name: " Workstation ", rootDir: " ~/Kulo " }),
      { connectionId: verifiedId, name: "Workstation", rootDir: "~/Kulo" });
    for (const bad of ["", "bad-id"]) thr(() => buildDeviceSshAddRequest({ connectionId: bad, name: "", rootDir: "" }), "已验证的 SSH 凭据");
    const sshBase: Partial<P.ConnectionRecordView> = {
      kind: "ssh", category: "credential", host: "192.0.2.50", port: 22, username: "demo",
      secretFields: ["password"], hostFingerprint: "ssh-ed25519 SHA256:abc",
    };
    const cls = classifySshCredentialsForDevice([
      makeConnection({ ...sshBase, id: verifiedId, name: "Verified", status: "verified" }),
      makeConnection({ ...sshBase, id: unverifiedId, name: "Saved Only", status: "saved" }),
      makeConnection({ ...sshBase, id: boundId, name: "Already Bound", status: "verified" }),
      makeConnection({ ...sshBase, id: "connection-00000000-0000-0000-0000-000000000000", name: "Not SSH", kind: "account", status: "verified" }),
    ], new Set([boundId]));
    eq([cls.all.map((i) => i.id), cls.eligible.map((i) => i.id), cls.disabledKeys, cls.unverifiedCount],
      [[verifiedId, unverifiedId, boundId], [verifiedId], [unverifiedId, boundId], 1]);

    const pending = deferred<string>();
    class Item {
      constructor(readonly types: Record<string, Promise<Blob>>) {}
    }
    const write = vi.fn(async ([item]: Item[]) => expect(await (await item!.types["text/plain"]!).text()).toBe("test instruction"));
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
    await rej(copyDeviceTextWhenReady(Promise.reject(new Error("Expired"))), "Expired");
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("revokes late mobile invitations, shares creates, handles 410, validates Tailscale", async () => {
    const invite = (id: string): P.MobileInvitation => ({ id, deviceId: `device-${id}`, expiresAt: 1_900_000_000_000, qrValue: `kulo://pair?data=${id}` });
    const late = deferred<P.MobileInvitation>(), cancelLate = vi.fn(asyncNoop);
    const s1 = new MobileInvitationSession({ create: () => late.promise, cancel: cancelLate });
    const req = s1.generate();
    await Promise.resolve();
    await s1.dispose();
    late.resolve(invite("late"));
    expect(await req).toBeUndefined();
    expect(cancelLate).toHaveBeenCalledExactlyOnceWith("late");

    const shared = deferred<P.MobileInvitation>(), cancel = vi.fn(asyncNoop);
    const create = vi.fn().mockReturnValueOnce(shared.promise).mockResolvedValueOnce(invite("new"));
    const s2 = new MobileInvitationSession({ create, cancel });
    const [a, b] = [s2.generate(), s2.generate()];
    shared.resolve(invite("old"));
    eq(await Promise.all([a, b]), [invite("old"), invite("old")]);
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
      cancel: async () => { throw new KuloApiError(410, "Expired"); },
    });
    await s4.generate();
    await expect(s4.dispose()).resolves.toBeUndefined();

    expect(validatedTailscaleLoginURL("https://login.tailscale.com/a/private")).toBe("https://login.tailscale.com/a/private");
    for (const bad of [
      "javascript:alert(1)", "http://tailscale.com/a/private", "https://tailscale.com.evil.test/a/private",
      "https://user@tailscale.com/a/private", "https://tailscale.com:9443/a/private", "not a URL",
    ]) thr(() => validatedTailscaleLoginURL(bad));
  });
});
