import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Spinner, toast } from "@heroui/react";
import { QRCodeSVG } from "qrcode.react";
import { CONNECTION_ROUTE_PRIORITY } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { usePolling } from "../../lib/async-hooks";
import { deviceApi, errText, isIgnorableCancel, isPrimaryDevice, mobileDeviceApi, validUntil, type MobileHostConnection } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { PublicAccessModal } from "./public-access-modal";
import { actionBtn, focusLater } from "./settings-shared-utils";

const hasRelay = (cs: P.MobileConnectionCandidate[], id: string) => cs.some((c) => c.route === "relay" && c.relayNodeId === id);
function includesRelay(inv: P.MobileInvitation, id: string): boolean {
  try {
    const data = new URL(inv.qrValue).searchParams.get("data");
    const p = data && JSON.parse(atob(data.replaceAll("-", "+").replaceAll("_", "/")));
    return Array.isArray(p?.candidates) && hasRelay(p.candidates, id);
  } catch { return false; }
}
export class MobileInvitationCleanupError extends Error {
  constructor() { super(t("取消手机配对失败，请稍后重试。", "Failed to cancel phone pairing. Try again later.")); }
}
export class MobileInvitationSession {
  #cur?: P.MobileInvitation;
  #dead = false;
  #pending?: Promise<P.MobileInvitation | undefined>;
  constructor(private readonly api: { create(): Promise<P.MobileInvitation>; cancel(id: string): Promise<void> }) {}
  async #revoke() {
    const cur = this.#cur;
    if (!cur) return;
    try { await this.api.cancel(cur.id); }
    catch (e) { if (!isIgnorableCancel(e)) throw new MobileInvitationCleanupError(); }
    if (this.#cur?.id === cur.id) this.#cur = undefined;
  }
  generate(relayId?: string): Promise<P.MobileInvitation | undefined> {
    if (this.#pending) return this.#pending;
    const p = this.#run(relayId).finally(() => { if (this.#pending === p) this.#pending = undefined; });
    return (this.#pending = p);
  }
  async #run(relayId?: string) {
    await this.#revoke();
    if (this.#dead) return;
    const next = (this.#cur = await this.api.create());
    if (this.#dead || (relayId && !includesRelay(next, relayId))) {
      await this.#revoke();
      if (!this.#dead) throw new Error(t("新二维码未包含该中继，请重试。", "The new code does not include this relay. Try again."));
      return;
    }
    return next;
  }
  async dispose() {
    this.#dead = true;
    await this.#revoke();
  }
}
export function validatedTailscaleLoginURL(raw: string): string {
  let u: URL;
  try { u = new URL(raw); }
  catch { throw new Error(t("主机尚未准备好 Tailscale 登录，请重试。", "The host is not ready for Tailscale sign-in. Try again.")); }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !/(?:^|\.)tailscale\.com$/.test(u.hostname)) {
    throw new Error(t("Tailscale 登录地址无效。", "Invalid Tailscale sign-in URL."));
  }
  return u.href;
}
const TS_MAP: Record<string, readonly [string, string]> = {
  NeedsLogin: ["主机需要登录 Tailscale", "Host Tailscale sign-in required"],
  NeedsMachineAuth: ["等待批准主机 Tailscale 节点", "Waiting for host Tailscale node approval"],
  Starting: ["正在准备主机 Tailscale", "Preparing host Tailscale"],
  NoState: ["正在准备主机 Tailscale", "Preparing host Tailscale"],
};
function tsLabel({ tailscale: { state, mode } }: MobileHostConnection) {
  if (state === "Running") {
    return mode === "system"
      ? t("已复用主机 Tailscale", "Using the host's existing Tailscale connection")
      : t("主机 Tailscale 在线", "Host Tailscale is online");
  }
  return TS_MAP[state] ? t(...TS_MAP[state]) : t("主机远程连接尚未就绪", "Host remote connection is not ready");
}
function routeSummary(conn: MobileHostConnection, view: P.DeviceInterconnectionView): string {
  const names = { lan: t("局域网", "LAN"), public: t("公网直连", "Public direct"), p2p: t("P2P 直连", "P2P direct"), tailscale: "Tailscale" };
  const routes = conn.candidates.map((c) => {
    if (c.route !== "relay") return { route: c.route, label: names[c.route] };
    const name = c.relayNodeName || view.devices.find((d) => d.id === c.relayNodeId)?.name;
    return { route: "relay" as const, label: name ? t(`公网中继（${name}）`, `Public relay (${name})`) : t("公网中继", "Public relay") };
  });
  if (conn.cloudP2PPolicy?.enabled && !routes.some((r) => r.route === "p2p")) routes.push({ route: "p2p", label: names.p2p });
  return [...new Set(routes.sort((a, b) => CONNECTION_ROUTE_PRIORITY[a.route] - CONNECTION_ROUTE_PRIORITY[b.route]).map((r) => r.label))].join(" · ");
}
const STATUS_CLS = "flex flex-wrap items-center justify-center gap-2 text-xs text-muted";
const ROW_CLS = "flex flex-wrap justify-center gap-2";
const QR_CLS = "flex w-[min(100%,280px)] justify-center self-center overflow-hidden rounded-xl border border-border bg-white [&_svg]:block [&_svg]:h-auto [&_svg]:w-full";
const statusLine = (label: string, extra?: ReactNode) => <div className={STATUS_CLS} role="status"><Spinner size="sm" />{label}{extra}</div>;
const secBtn = (label: ReactNode, onPress: () => void, o?: { isDisabled?: boolean; isPending?: boolean }) => actionBtn(label, onPress, { variant: "secondary", ...o });

export function MobilePairingPanel({ view, onInvitation, onRefresh, refreshTrigger = 0 }: {
  view: P.DeviceInterconnectionView; onInvitation: (id: string) => void; onRefresh: () => Promise<void>; refreshTrigger?: number;
}) {
  useI18n();
  const [st, setSt] = useState<{
    conn?: MobileHostConnection; inv?: P.MobileInvitation; edit?: { id: string; cand?: P.DiscoverableRelayCandidate };
    reqRelay?: string; busy: boolean; enablingRelay: boolean; loginBusy: boolean; err?: string; pollErr?: string;
  }>({ busy: true, enablingRelay: false, loginBusy: false });
  const [now, setNow] = useState(Date.now());
  const { conn, inv, edit, reqRelay, busy, enablingRelay, loginBusy, err, pollErr } = st;
  const upd = (p: Partial<typeof st>) => setSt((c) => ({ ...c, ...p }));
  const routeEl = useRef<HTMLSpanElement>(null);
  const findDev = (id?: string) => view.devices.find((d) => d.id === id);
  const target = findDev(inv?.deviceId);
  const paired = Boolean(target && target.status !== "pending");
  const expired = Boolean(inv) && now >= inv!.expiresAt && !paired;
  const owner = Boolean(view.canManagePublicAccess || (view.canManageHub ?? view.role === "hub"));
  const r = useRef({
    active: false, session: null as MobileInvitationSession | null, statusAc: null as AbortController | null,
    loginAc: null as AbortController | null, appliedRev: refreshTrigger, onInvitation, onRefresh, paired,
  }).current;
  Object.assign(r, { onInvitation, onRefresh, paired });
  const isLive = (cur: MobileInvitationSession | null) => Boolean(cur && r.active && r.session === cur);

  const hasRemoteRoute = Boolean(
    conn?.cloudP2PPolicy?.enabled
    || conn?.candidates.some((c) => c.route === "public" || c.route === "relay" || c.route === "p2p"),
  );
  const discoverable = conn?.discoverableRelays?.length ? conn.discoverableRelays : view.discoverableRelays;
  const relay = Boolean(view.canManagePublicAccess) && !hasRemoteRoute && discoverable?.find((c) => view.devices.some((d) =>
    d.id === c.deviceId && !isPrimaryDevice(d) && deviceDisplayKind(d) === "computer" && !d.publicAccess?.enabled,
  ));
  const editDev = findDev(edit?.id);
  const relaySt = findDev(reqRelay)?.publicAccessStatus;
  const unreachable = relaySt?.state === "unreachable";
  const summary = conn && routeSummary(conn, view);

  const generate = async (relayId?: string) => {
    const cur = r.session;
    if (!isLive(cur)) return;
    upd({ busy: true, err: undefined, ...(!relayId && { inv: undefined }) });
    try {
      r.statusAc?.abort();
      const ctrl = (r.statusAc = new AbortController());
      const alive = () => isLive(cur) && !ctrl.signal.aborted;
      if (relayId) await r.onRefresh();
      if (!alive()) return;
      const nextConn = await mobileDeviceApi.connection(ctrl.signal);
      if (!alive()) return;
      upd({ conn: nextConn, pollErr: undefined });
      if (relayId && (r.paired || !hasRelay(nextConn.candidates, relayId))) return;
      const next = await cur!.generate(relayId);
      if (!next || !isLive(cur)) return;
      upd({ inv: next, reqRelay: undefined });
      setNow(Date.now());
      r.onInvitation(next.deviceId);
      await r.onRefresh();
    } catch (c) {
      if (isLive(cur)) upd({ err: errText(c, t("准备手机配对失败。", "Failed to prepare phone pairing.")) });
      else if (c instanceof MobileInvitationCleanupError) toast.danger(c.message);
    } finally { if (isLive(cur)) upd({ busy: false }); }
  };

  useEffect(() => {
    if (!owner) return upd({ busy: false });
    r.active = true;
    const cur = (r.session = new MobileInvitationSession({ create: mobileDeviceApi.invite, cancel: mobileDeviceApi.cancelInvite }));
    void generate(reqRelay);
    return () => {
      r.active = false;
      r.statusAc?.abort();
      r.loginAc?.abort();
      void cur.dispose().catch((c: unknown) => toast.danger(errText(c, t("取消手机配对失败。", "Failed to cancel phone pairing."))));
    };
  }, [owner]);
  useEffect(() => {
    if (!owner || busy || r.paired || refreshTrigger === r.appliedRev) return;
    const timer = window.setTimeout(() => {
      if (!r.active || r.paired) return;
      r.appliedRev = refreshTrigger;
      void generate(reqRelay);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [owner, busy, refreshTrigger, reqRelay]);

  usePolling(async () => {
    const cur = r.session;
    if (!isLive(cur)) return;
    try {
      const nextConn = await mobileDeviceApi.connection();
      if (!isLive(cur)) return;
      upd({ conn: nextConn, pollErr: undefined });
      if (reqRelay && !r.paired && !err && hasRelay(nextConn.candidates, reqRelay)) void generate(reqRelay);
    } catch (c) {
      if (isLive(cur)) upd({ pollErr: errText(c, t("读取主机连接状态失败。", "Failed to load host connection status.")) });
    }
  }, 3_000, { enabled: owner && !busy, pauseWhenHidden: false });
  usePolling(() => setNow(Date.now()), 1_000, { pauseWhenHidden: false });

  const enableRelayQuick = async (cand: P.DiscoverableRelayCandidate) => {
    if (busy || enablingRelay) return;
    upd({ enablingRelay: true, err: undefined });
    try {
      const next = await deviceApi.setPublicAccess(cand.deviceId, { enabled: true, port: cand.defaultPort, allowRelay: true });
      if (!r.active) return;
      const cfg = next.devices.find((d) => d.id === cand.deviceId)?.publicAccess;
      const claimed = next.devices.some((d) => d.id === inv?.deviceId && d.status !== "pending");
      if (cfg?.enabled && cfg.allowRelay !== false && !claimed) {
        focusLater(() => routeEl.current?.focus({ preventScroll: true }));
        upd({ reqRelay: cand.deviceId });
        void generate(cand.deviceId);
      } else await r.onRefresh();
    } catch (c) {
      if (r.active) upd({ err: errText(c, t("启用公网中继失败。", "Failed to enable public relay.")) });
    } finally { if (r.active) upd({ enablingRelay: false }); }
  };
  const login = async () => {
    if (loginBusy) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) return upd({ err: t("请允许浏览器弹出登录窗口后重试。", "Allow the sign-in popup in your browser, then try again.") });
    popup.opener = null;
    upd({ loginBusy: true, err: undefined });
    const ctrl = (r.loginAc = new AbortController());
    try {
      const { authURL } = await mobileDeviceApi.login(ctrl.signal);
      if (!r.active || ctrl.signal.aborted) return popup.close();
      popup.location.replace(validatedTailscaleLoginURL(authURL));
    } catch (c) {
      popup.close();
      if (r.active && !ctrl.signal.aborted) upd({ err: errText(c, t("打开 Tailscale 登录失败。", "Failed to open Tailscale sign-in.")) });
    } finally { if (r.active) upd({ loginBusy: false }); }
  };
  if (!owner) return <StatusAlert status="warning" title={t("请在主机上添加手机", "Add a phone from the host device")} />;
  const copyQr = () => void copyDeviceText(inv!.qrValue).then(
    () => toast.success(t("配对链接已复制", "Pairing link copied")),
    (c) => upd({ err: errText(c, t("复制配对链接失败。", "Failed to copy pairing link.")) }),
  );
  const needGen = expired || !inv;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {(err || pollErr) && (
        <StatusAlert
          status="danger" title={err ?? pollErr}
          action={<Button variant="tertiary" size="sm" isDisabled={busy} onPress={() => void generate(reqRelay)}>{t("重试", "Retry")}</Button>}
        />
      )}
      {busy && statusLine(t("正在准备手机配对", "Preparing phone pairing"))}
      {!busy && inv && !reqRelay && !expired && !paired && (
        <>
          <div className={QR_CLS} role="img" aria-label={t("用 Kulo 手机 App 扫描配对二维码", "Scan the pairing code with the Kulo mobile app")}>
            <QRCodeSVG value={inv.qrValue} size={280} level="M" marginSize={4} title={t("Kulo 手机配对二维码", "Kulo phone pairing QR code")} />
          </div>
          {statusLine(t("等待手机扫码", "Waiting for phone to scan"), <span className="whitespace-nowrap">{validUntil(inv.expiresAt)}</span>)}
        </>
      )}
      {paired && statusLine(t("已配对，等待手机连接", "Paired; waiting for phone connection"))}
      {expired && !reqRelay && <StatusAlert status="warning" title={t("二维码已过期", "QR code expired")} />}
      {reqRelay && !paired && !busy && (
        <>
          {unreachable ? <StatusAlert status="warning" title={t("公网不可达", "Public access unreachable")}>{relaySt?.error}</StatusAlert>
            : !err && <div role="status" className={STATUS_CLS}>{t("等待公网中继就绪", "Waiting for the public relay")}</div>}
          <div className={ROW_CLS}>
            {unreachable && view.canManagePublicAccess && secBtn(t("修改公网设置", "Edit public access settings"), () => upd({ edit: { id: reqRelay } }))}
            {secBtn(unreachable ? t("继续生成二维码", "Generate QR code anyway") : t("直接生成二维码", "Generate QR code now"), () => {
              upd({ reqRelay: undefined });
              void generate(undefined);
            })}
          </div>
        </>
      )}
      {(conn || relay) && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          {conn && <span ref={routeEl} role="status" tabIndex={-1}>{summary || tsLabel(conn)}</span>}
          {summary && conn?.tailscale.state === "NeedsMachineAuth" && <span>{tsLabel(conn)}</span>}
          {relay && !paired && !reqRelay && secBtn(
            t(`启用「${relay.name}」公网中继`, `Enable public relay on ${relay.name}`),
            () => void enableRelayQuick(relay), { isDisabled: busy || enablingRelay, isPending: enablingRelay },
          )}
          {conn && (conn.tailscale.loginAvailable || conn.tailscale.state === "NeedsLogin") && secBtn(
            t("登录 Tailscale", "Sign in to Tailscale"), () => void login(), { isPending: loginBusy, isDisabled: busy || loginBusy },
          )}
        </div>
      )}
      {view.canManagePublicAccess && edit && editDev && (
        <PublicAccessModal
          device={editDev} view={view} candidate={edit.cand} onClose={() => upd({ edit: undefined })}
          onSaved={(next) => {
            const cfg = next.devices.find((d) => d.id === edit.id)?.publicAccess;
            const claimed = next.devices.some((d) => d.id === inv?.deviceId && d.status !== "pending");
            if (cfg?.enabled && cfg.allowRelay !== false && !claimed) {
              focusLater(() => routeEl.current?.focus({ preventScroll: true }));
              upd({ reqRelay: edit.id });
              void generate(edit.id);
            } else void r.onRefresh().catch((c) => upd({ pollErr: errText(c, t("读取设备失败", "Failed to load devices")) }));
          }}
        />
      )}
      {!busy && !paired && !reqRelay && (
        <div className={ROW_CLS}>
          <Button size="sm" variant={needGen ? "primary" : "tertiary"} onPress={() => void generate()}>
            <KuloIcon name="refresh" size={14} />{needGen ? t("生成二维码", "Generate QR code") : t("刷新二维码", "Refresh QR code")}
          </Button>
          {inv && !expired && secBtn(<><KuloIcon name="copy" size={14} />{t("复制配对链接", "Copy pairing link")}</>, copyQr)}
        </div>
      )}
    </div>
  );
}
