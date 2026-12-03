import { getLanguage, translate as t, useI18n } from "../../kulo-i18n";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, Spinner, toast } from "@heroui/react";
import { QRCodeSVG } from "qrcode.react";
import { CONNECTION_ROUTE_PRIORITY, type DeviceInterconnectionView, type DiscoverableRelayCandidate, type MobileConnectionCandidate, type MobileInvitation } from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { copyDeviceText } from "./device-clipboard";
import { mobileDeviceApi, type MobileHostConnection } from "./device-api";
import { PublicAccessModal } from "./public-access-modal";
import "./mobile-pairing-panel.css";

type InvitationApi = { create(): Promise<MobileInvitation>; cancel(id: string): Promise<void> };

function hasRelay(candidates: MobileConnectionCandidate[], id: string): boolean {
  return candidates.some(candidate => candidate.route === "relay" && candidate.relayNodeId === id);
}

// The Hub may trim candidates to fit the QR code after publishing the connection snapshot.
function invitationIncludesRelay(invitation: MobileInvitation, id: string): boolean {
  try {
    const data = new URL(invitation.qrValue).searchParams.get("data");
    if (!data) return false;
    const payload = JSON.parse(atob(data.replaceAll("-", "+").replaceAll("_", "/")));
    return Array.isArray(payload.candidates) && hasRelay(payload.candidates, id);
  } catch { return false; }
}

export class MobileInvitationCleanupError extends Error {
  constructor() { super(t("取消手机配对失败，请稍后重试。", "Failed to cancel phone pairing. Try again later.")); }
}

/** A create response can arrive after its tab closes, so it still needs revocation. */
export class MobileInvitationSession {
  #current?: MobileInvitation;
  #disposed = false;
  #pending?: Promise<MobileInvitation | undefined>;
  constructor(private readonly api: InvitationApi) {}

  async #cancel(id: string): Promise<void> {
    try { await this.api.cancel(id); }
    catch (error) {
      if (!(error instanceof KuloApiError && (error.status === 404 || error.status === 410))) {
        throw new MobileInvitationCleanupError();
      }
    }
  }

  async #revokeCurrent(): Promise<void> {
    if (!this.#current) return;
    const current = this.#current;
    await this.#cancel(current.id);
    if (this.#current?.id === current.id) this.#current = undefined;
  }

  generate(requiredRelayId?: string): Promise<MobileInvitation | undefined> {
    if (this.#pending) return this.#pending;
    const pending = this.#generate(requiredRelayId);
    this.#pending = pending;
    const clear = () => { if (this.#pending === pending) this.#pending = undefined; };
    void pending.then(clear, clear);
    return pending;
  }

  async #generate(requiredRelayId?: string): Promise<MobileInvitation | undefined> {
    await this.#revokeCurrent();
    if (this.#disposed) return;
    // Do not abort this POST: its response identifies the invitation to revoke.
    const next = await this.api.create();
    this.#current = next;
    if (this.#disposed || (requiredRelayId && !invitationIncludesRelay(next, requiredRelayId))) {
      await this.#revokeCurrent();
      if (!this.#disposed) throw new Error(t("新二维码未包含该中继，请重试。", "The new code does not include this relay. Try again."));
      return;
    }
    return next;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#revokeCurrent();
  }
}

export function validatedTailscaleLoginURL(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(t("主机尚未准备好 Tailscale 登录，请重试。", "The host is not ready for Tailscale sign-in. Try again.")); }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !(url.hostname === "tailscale.com" || url.hostname.endsWith(".tailscale.com"))) {
    throw new Error(t("Tailscale 登录地址无效。", "Invalid Tailscale sign-in URL."));
  }
  return url.href;
}

function tailscaleLabel(connection: MobileHostConnection): string {
  const { state, mode } = connection.tailscale;
  if (state === "Running") return mode === "system" ? t("已复用主机 Tailscale", "Using the host's existing Tailscale connection") : t("主机 Tailscale 在线", "Host Tailscale is online");
  if (state === "NeedsLogin") return t("主机需要登录 Tailscale", "Host Tailscale sign-in required");
  if (state === "NeedsMachineAuth") return t("等待批准主机 Tailscale 节点", "Waiting for host Tailscale node approval");
  if (state === "Starting" || state === "NoState") return t("正在准备主机 Tailscale", "Preparing host Tailscale");
  return t("主机远程连接尚未就绪", "Host remote connection is not ready");
}

function readableError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function routeSummary(connection: MobileHostConnection, view: DeviceInterconnectionView): string {
  const routes: Array<{ route: MobileConnectionCandidate["route"]; label: string }> = connection.candidates.map(candidate => {
    switch (candidate.route) {
      case "lan": return { route: "lan", label: t("局域网", "LAN") };
      case "public": return { route: "public", label: t("公网直连", "Public direct") };
      case "p2p": return { route: "p2p", label: t("P2P 直连", "P2P direct") };
      case "tailscale": return { route: "tailscale", label: "Tailscale" };
      case "relay": {
        const name = candidate.relayNodeName || view.devices.find(device => device.id === candidate.relayNodeId)?.name;
        return { route: "relay", label: name ? t(`公网中继（${name}）`, `Public relay (${name})`) : t("公网中继", "Public relay") };
      }
    }
  });
  if (connection.cloudP2PPolicy?.enabled && !routes.some(item => item.route === "p2p")) {
    routes.push({ route: "p2p", label: t("P2P 直连", "P2P direct") });
  }
  const labels = routes
    .sort((a, b) => CONNECTION_ROUTE_PRIORITY[a.route] - CONNECTION_ROUTE_PRIORITY[b.route])
    .map(item => item.label);
  return [...new Set(labels)].join(" · ");
}

export function MobilePairingPanel({ view, onInvitation, onRefresh, refreshTrigger = 0 }: {
  view: DeviceInterconnectionView;
  onInvitation: (deviceId: string) => void;
  onRefresh: () => Promise<void>;
  refreshTrigger?: number;
}) {
  useI18n();
  const [connection, setConnection] = useState<MobileHostConnection>();
  const [editingRelay, setEditingRelay] = useState<{ deviceId: string; candidate?: DiscoverableRelayCandidate }>();
  const [requiredRelayId, setRequiredRelayId] = useState<string>();
  const [invitation, setInvitation] = useState<MobileInvitation>();
  const [busy, setBusy] = useState(true);
  const [loginBusy, setLoginBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pollError, setPollError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const active = useRef(false);
  const session = useRef<MobileInvitationSession | null>(null);
  const statusAbort = useRef<AbortController | null>(null);
  const loginAbort = useRef<AbortController | null>(null);
  const routeStatus = useRef<HTMLSpanElement>(null);
  const target = view.devices.find((device) => device.id === invitation?.deviceId);
  const paired = !!target && target.status !== "pending";
  const expired = !!invitation && now >= invitation.expiresAt && !paired;
  const owner = Boolean(view.canManagePublicAccess || (view.canManageHub ?? view.role === "hub"));
  const callbacks = useRef({ onInvitation, onRefresh, paired });
  callbacks.current = { onInvitation, onRefresh, paired };
  const discoverable = connection?.discoverableRelays?.length ? connection.discoverableRelays : view.discoverableRelays;
  const relay = Boolean(view.canManagePublicAccess) && discoverable?.find(candidate => view.devices.some(device =>
    device.id === candidate.deviceId && device.kind !== "local" && device.clusterRole !== "primary" &&
    deviceDisplayKind(device) === "computer" && !device.publicAccess?.enabled));
  const editingDevice = editingRelay && view.devices.find(device => device.id === editingRelay.deviceId);
  const relayStatus = view.devices.find(device => device.id === requiredRelayId)?.publicAccessStatus;
  const unreachable = relayStatus?.state === "unreachable";
  const summary = connection && routeSummary(connection, view);
  const appliedRefreshTrigger = useRef(refreshTrigger);

  const generate = async (relayId?: string) => {
    const current = session.current;
    if (!current || !active.current) return;
    const isCurrent = () => active.current && session.current === current;
    setBusy(true);
    if (!relayId) setInvitation(undefined);
    setError(undefined);
    try {
      statusAbort.current?.abort();
      const controller = new AbortController();
      statusAbort.current = controller;
      if (relayId) await callbacks.current.onRefresh();
      if (!isCurrent() || controller.signal.aborted) return;
      const status = await mobileDeviceApi.connection(controller.signal);
      if (!isCurrent() || controller.signal.aborted) return;
      setConnection(status);
      setPollError(undefined);
      if (relayId && (callbacks.current.paired || !hasRelay(status.candidates, relayId))) return;
      const next = await current.generate(relayId);
      if (!next || !isCurrent()) return;
      setInvitation(next);
      setRequiredRelayId(undefined);
      setNow(Date.now());
      callbacks.current.onInvitation(next.deviceId);
      await callbacks.current.onRefresh();
    } catch (cause) {
      if (isCurrent()) setError(readableError(cause, t("准备手机配对失败。", "Failed to prepare phone pairing.")));
      else if (cause instanceof MobileInvitationCleanupError) toast.danger(cause.message);
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  useEffect(() => {
    if (!owner) { setBusy(false); return; }
    active.current = true;
    const current = new MobileInvitationSession({ create: mobileDeviceApi.invite, cancel: mobileDeviceApi.cancelInvite });
    session.current = current;
    void generate(requiredRelayId);
    return () => {
      active.current = false;
      statusAbort.current?.abort();
      loginAbort.current?.abort();
      void current.dispose().catch((cause: unknown) => toast.danger(readableError(cause, t("取消手机配对失败。", "Failed to cancel phone pairing."))));
    };
  }, [owner]);

  useEffect(() => {
    if (!owner || busy || callbacks.current.paired || refreshTrigger === appliedRefreshTrigger.current) return;
    const timer = window.setTimeout(() => {
      if (!active.current || callbacks.current.paired) return;
      appliedRefreshTrigger.current = refreshTrigger;
      void generate(requiredRelayId);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [owner, busy, refreshTrigger, requiredRelayId]);

  useEffect(() => {
    if (!owner || busy) return;
    let running = false;
    let pollController: AbortController | undefined;
    const current = session.current;
    const timer = window.setInterval(() => {
      if (running || !active.current) return;
      running = true;
      const controller = new AbortController();
      pollController = controller;
      void mobileDeviceApi.connection(controller.signal).then((status) => {
        if (active.current && session.current === current && !controller.signal.aborted) {
          setConnection(status);
          setPollError(undefined);
          if (requiredRelayId && !callbacks.current.paired && !error && hasRelay(status.candidates, requiredRelayId)) void generate(requiredRelayId);
        }
      }).catch((cause: unknown) => {
        if (active.current && session.current === current && !controller.signal.aborted) setPollError(readableError(cause, t("读取主机连接状态失败。", "Failed to load host connection status.")));
      }).finally(() => { running = false; });
    }, 3_000);
    return () => { window.clearInterval(timer); pollController?.abort(); };
  }, [owner, busy, requiredRelayId, error]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const login = async () => {
    if (loginBusy) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) { setError(t("请允许浏览器弹出登录窗口后重试。", "Allow the sign-in popup in your browser, then try again.")); return; }
    popup.opener = null;
    setLoginBusy(true);
    setError(undefined);
    const controller = new AbortController();
    loginAbort.current = controller;
    try {
      const result = await mobileDeviceApi.login(controller.signal);
      if (!active.current || controller.signal.aborted) { popup.close(); return; }
      popup.location.replace(validatedTailscaleLoginURL(result.authURL));
    } catch (cause) {
      popup.close();
      if (active.current && !controller.signal.aborted) setError(readableError(cause, t("打开 Tailscale 登录失败。", "Failed to open Tailscale sign-in.")));
    } finally {
      if (active.current) setLoginBusy(false);
    }
  };

  const copy = async () => {
    if (!invitation || expired || paired || requiredRelayId) return;
    try { await copyDeviceText(invitation.qrValue); toast.success(t("配对链接已复制", "Pairing link copied")); }
    catch (cause) { setError(readableError(cause, t("复制配对链接失败。", "Failed to copy pairing link."))); }
  };

  if (!owner) return <Alert status="warning"><Alert.Indicator /><Alert.Content><Alert.Title>{t("请在主机上添加手机", "Add a phone from the host device")}</Alert.Title></Alert.Content></Alert>;

  return <div className="kulo-mobile-pairing">
    {(error || pollError) && <Alert status="danger"><Alert.Indicator /><Alert.Content><Alert.Title>{error ?? pollError}</Alert.Title></Alert.Content>
      <Button variant="tertiary" size="sm" isDisabled={busy} onPress={() => void generate(requiredRelayId)}>{t("重试", "Retry")}</Button>
    </Alert>}
    {busy && <div className="kulo-mobile-pairing-status" role="status"><Spinner size="sm" />{t("正在准备手机配对", "Preparing phone pairing")}</div>}
    {!busy && invitation && !requiredRelayId && !expired && !paired && <>
      <div className="kulo-mobile-pairing-qr" role="img" aria-label={t("用 Kulo 手机 App 扫描配对二维码", "Scan the pairing code with the Kulo mobile app")}>
        <QRCodeSVG value={invitation.qrValue} size={280} level="M" marginSize={4} title={t("Kulo 手机配对二维码", "Kulo phone pairing QR code")} />
      </div>
      <div className="kulo-mobile-pairing-status" role="status"><Spinner size="sm" />{t("等待手机扫码", "Waiting for phone to scan")}<span>{t(`${new Date(invitation.expiresAt).toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit" })} 前有效`, `Valid until ${new Date(invitation.expiresAt).toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit" })}`)}</span></div>
    </>}
    {paired && <div className="kulo-mobile-pairing-status" role="status"><Spinner size="sm" />{t("已配对，等待手机连接", "Paired; waiting for phone connection")}</div>}
    {expired && !requiredRelayId && <Alert status="warning"><Alert.Indicator /><Alert.Content><Alert.Title>{t("二维码已过期", "QR code expired")}</Alert.Title></Alert.Content></Alert>}
    {requiredRelayId && !paired && !busy && <>
      {unreachable ? <Alert status="warning" role="alert"><Alert.Indicator /><Alert.Content>
        <Alert.Title>{t("公网不可达", "Public access unreachable")}</Alert.Title>
        {relayStatus.error && <Alert.Description>{relayStatus.error}</Alert.Description>}
      </Alert.Content></Alert> : !error && <div role="status" className="kulo-mobile-pairing-status">{t("等待公网中继就绪", "Waiting for the public relay")}</div>}
      <div className="kulo-mobile-pairing-actions">
        {unreachable && view.canManagePublicAccess && <Button size="sm" variant="secondary" onPress={() => setEditingRelay({ deviceId: requiredRelayId })}>
          {t("修改公网设置", "Edit public access settings")}
        </Button>}
        <Button size="sm" variant="secondary" onPress={() => { setRequiredRelayId(undefined); void generate(undefined); }}>
          {unreachable ? t("继续生成二维码", "Generate QR code anyway") : t("直接生成二维码", "Generate QR code now")}
        </Button>
      </div>
    </>}
    {(connection || relay) && <div className="kulo-mobile-pairing-network">
      {connection && <span ref={routeStatus} role="status" tabIndex={-1}>{summary || tailscaleLabel(connection)}</span>}
      {summary && connection?.tailscale.state === "NeedsMachineAuth" && <span>{tailscaleLabel(connection)}</span>}
      {relay && !paired && !requiredRelayId && <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => setEditingRelay({ deviceId: relay.deviceId, candidate: relay })}>
        {t(`启用「${relay.name}」公网中继`, `Enable public relay on ${relay.name}`)}
      </Button>}
      {connection && (connection.tailscale.loginAvailable || connection.tailscale.state === "NeedsLogin") &&
        <Button size="sm" variant="secondary" isPending={loginBusy} isDisabled={busy || loginBusy} onPress={() => void login()}>{t("登录 Tailscale", "Sign in to Tailscale")}</Button>}
    </div>}
    {view.canManagePublicAccess && editingRelay && editingDevice && <PublicAccessModal device={editingDevice} view={view} candidate={editingRelay.candidate}
      onClose={() => setEditingRelay(undefined)} onSaved={next => {
        const config = next.devices.find(device => device.id === editingRelay.deviceId)?.publicAccess;
        const claimed = next.devices.some(device => device.id === invitation?.deviceId && device.status !== "pending");
        if (config?.enabled && config.allowRelay !== false && !claimed) {
          requestAnimationFrame(() => routeStatus.current?.focus({ preventScroll: true }));
          setRequiredRelayId(editingRelay.deviceId);
          void generate(editingRelay.deviceId);
        } else {
          void callbacks.current.onRefresh().catch(cause => setPollError(readableError(cause, t("读取设备失败", "Failed to load devices"))));
        }
      }} />}
    {!busy && !paired && !requiredRelayId && <div className="kulo-mobile-pairing-actions">
      <Button size="sm" variant={expired || !invitation ? "primary" : "tertiary"} onPress={() => void generate()}><KuloIcon name="refresh" size={14} />{expired || !invitation ? t("生成二维码", "Generate QR code") : t("刷新二维码", "Refresh QR code")}</Button>
      {invitation && !expired && <Button size="sm" variant="secondary" onPress={() => void copy()}><KuloIcon name="copy" size={14} />{t("复制配对链接", "Copy pairing link")}</Button>}
    </div>}
  </div>;
}
