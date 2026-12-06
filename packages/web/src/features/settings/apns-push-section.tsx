import { useEffect, useRef, useState, type RefObject } from "react";
import { Label, Spinner, Switch, toast } from "@heroui/react";
import { CloudP2pViewSchema, type ApnsPushConfigView, type CloudP2pConfigUpdateRequest, type CloudP2pView } from "@kulo/protocol";
import { SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { rest } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { PUSH_CONFIG_UPDATED_EVENT, getApnsPushConfig, saveApnsPushConfig } from "./apns-api";
import { SettingsList, SettingsSection } from "./settings-layout";
import { actionBtn, focusLater } from "./settings-shared-utils";

export const CLOUD_P2P_UPDATED_EVENT = "kulo:cloud-p2p-updated";
const P2P_PATH = "/api/mobile/cloud/p2p/config";
const getCloudP2pConfig = async (signal?: AbortSignal): Promise<CloudP2pView> => CloudP2pViewSchema.parse(await rest.get(P2P_PATH, { signal, redirect: "error" }));
const saveCloudP2pConfig = async (body: CloudP2pConfigUpdateRequest): Promise<CloudP2pView> => CloudP2pViewSchema.parse(await rest.put(P2P_PATH, body, { redirect: "error" }));

type PendingKey = "cloudP2pEnabled" | "pushRelayEnabled" | "contentPreview";
type Chan = "push" | "p2p";
type Pair = readonly [string, string];
const CH: readonly Chan[] = ["push", "p2p"];
const SPEC: Record<Chan, {
  ev: string; load: (s: AbortSignal) => Promise<readonly [boolean, boolean]>;
  save: (v: boolean) => Promise<readonly [boolean, boolean]>; label: Pair; saveErr: Pair; ro: Pair;
}> = {
  p2p: {
    ev: CLOUD_P2P_UPDATED_EVENT,
    load: (s) => getCloudP2pConfig(s).then((c) => [c.canManageCloudP2p, c.enabled] as const),
    save: (enabled) => saveCloudP2pConfig({ enabled }).then((c) => [c.canManageCloudP2p, c.enabled] as const),
    label: ["启用远程直连（P2P）", "Enable remote direct access (P2P)"],
    saveErr: ["远程直连设置保存失败。", "Failed to save remote direct access settings."],
    ro: ["远程直连", "remote direct access"],
  },
  push: {
    ev: PUSH_CONFIG_UPDATED_EVENT,
    load: (s) => getApnsPushConfig(s).then((c) => [c.canManageApnsCredentials, c.pushRelayEnabled] as const),
    save: (pushRelayEnabled) => saveApnsPushConfig({ pushRelayEnabled }).then((c) => [c.canManageApnsCredentials, c.pushRelayEnabled] as const),
    label: ["启用离线推送", "Enable offline push"],
    saveErr: ["离线推送设置保存失败。", "Failed to save offline push settings."],
    ro: ["离线推送", "offline push"],
  },
};
export const isReadOnlyPushError = (c: unknown): c is KuloApiError =>
  c instanceof KuloApiError && c.status === 403 && (c.code === "apns_secure_transport_required" || c.code === "device_owner_control_required");
export const roNotice = (zh: string, en: string, sep = "，") =>
  t(`当前连接为只读${sep}请在主机上或通过安全的 HTTPS 连接管理${zh}。`, `This connection is read-only. Manage ${en} on the host or over a secure HTTPS connection.`);
export function vaultHandoverError(code: string | undefined) {
  if (code?.startsWith("connection_vault_")) return t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again.");
  if (code === "cluster_handover_in_progress") return t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly.");
}
export const previewOptions = () => [
  { value: "none" as const, label: t("通用通知", "Generic notification") },
  { value: "title" as const, label: t("仅标题", "Title only") },
  { value: "full" as const, label: t("标题和摘要", "Title and summary") },
];
const cloudErr = (c: unknown, fb: string, ro: string) => {
  if (!(c instanceof KuloApiError)) return { msg: fb, ro: false };
  const known = vaultHandoverError(c.code);
  return known ? { msg: known, ro: false } : isReadOnlyPushError(c) ? { msg: ro, ro: true } : { msg: fb, ro: false };
};
function useCloudEvents(enabled: boolean, onEvent: (k: Chan, quiet: boolean) => void, deps: readonly unknown[], onClean?: () => void) {
  const fnRef = useRef({ onEvent, onClean });
  fnRef.current = { onEvent, onClean };
  useEffect(() => {
    if (!enabled) return;
    const list = typeof window === "undefined" ? [] : CH.map((k) => [SPEC[k].ev, () => fnRef.current.onEvent(k, true)] as const);
    for (const [ev, fn] of list) window.addEventListener(ev, fn);
    for (const k of CH) fnRef.current.onEvent(k, false);
    return () => {
      for (const [ev, fn] of list) window.removeEventListener(ev, fn);
      fnRef.current.onClean?.();
    };
  }, deps);
}

export function ApnsPushSection({ refreshRevision }: { refreshRevision?: number } = {}) {
  useI18n();
  const [st, setSt] = useState<{
    cfg?: ApnsPushConfigView | null; p2p?: CloudP2pView | null;
    loading: boolean; readErr: string; err: string; pending?: PendingKey;
  }>({ loading: true, readErr: "", err: "" });
  const { cfg, p2p, loading, readErr, err, pending } = st;
  const r = useRef({
    inFlight: false, reads: { push: null as AbortController | null, p2p: null as AbortController | null },
    stale: { push: false, p2p: false },
  }).current;
  const p2pRef = useRef<HTMLInputElement>(null);
  const pushRef = useRef<HTMLInputElement>(null);
  const upd = (p: Partial<typeof st> | ((c: typeof st) => Partial<typeof st>)) =>
    setSt((c) => ({ ...c, ...(typeof p === "function" ? p(c) : p) }));
  const busy = loading || Boolean(pending);
  const title = t("Kulo 官方服务 (kulo.dev)", "Kulo Official Service (kulo.dev)");
  const notice = roNotice("推送设置", "push settings", "。");
  const onAccess = (c: unknown) => {
    if (!isReadOnlyPushError(c)) return false;
    const owner = c.code === "device_owner_control_required";
    upd((cur) => ({
      cfg: owner ? null : cur.cfg && { ...cur.cfg, canManageApnsCredentials: false },
      p2p: owner ? null : cur.p2p && { ...cur.p2p, canManageCloudP2p: false },
      err: "", readErr: "",
    }));
    return true;
  };
  const load = (k: Chan) => {
    if (r.inFlight) return void (r.stale[k] = true);
    r.reads[k]?.abort();
    const ctrl = (r.reads[k] = new AbortController());
    const req = k === "push" ? getApnsPushConfig(ctrl.signal) : getCloudP2pConfig(ctrl.signal);
    void req.then(
      (d) => !ctrl.signal.aborted && upd(k === "push" ? { cfg: d as ApnsPushConfigView, readErr: "" } : { p2p: d as CloudP2pView }),
      (c) => {
        if (ctrl.signal.aborted) return;
        if (k === "p2p") upd((cur) => ({ p2p: c instanceof KuloApiError && (c.status === 404 || c.status === 403) ? null : cur.p2p ?? null }));
        else if (!onAccess(c)) upd({ readErr: cloudErr(c, t("无法读取推送配置。", "Could not load the push configuration."), notice).msg });
      },
    ).finally(() => {
      if (r.reads[k] === ctrl) r.reads[k] = null;
      if (k === "push" && !ctrl.signal.aborted) upd({ loading: false });
    });
  };
  useCloudEvents(true, load, [refreshRevision], () => {
    for (const k of CH) r.reads[k]?.abort();
    r.stale = { push: false, p2p: false };
  });
  const save = async (kind: PendingKey, work: () => Promise<Partial<typeof st>>, fb: string, ref?: RefObject<HTMLInputElement | null>) => {
    if (!cfg?.canManageApnsCredentials || loading || r.inFlight || (kind === "cloudP2pEnabled" && !p2p?.canManageCloudP2p)) return;
    const hadFocus = Boolean(ref?.current && ref.current.ownerDocument.activeElement === ref.current);
    const flush = (aborting: boolean) => {
      for (const k of CH) {
        if (aborting ? !r.reads[k] : !r.stale[k]) continue;
        r.stale[k] = aborting;
        if (aborting) r.reads[k]!.abort();
        else load(k);
      }
    };
    r.inFlight = true;
    flush(true);
    upd({ pending: kind, err: "" });
    try { upd(await work()); }
    catch (c) { if (!onAccess(c)) upd({ err: cloudErr(c, fb, notice).msg }); }
    finally {
      r.inFlight = false;
      upd({ pending: undefined });
      flush(false);
      if (hadFocus && ref) focusLater(() => focusLater(() => {
        const el = ref.current;
        if (el && !el.disabled && el.isConnected !== false && el.ownerDocument.activeElement === el.ownerDocument.body) el.focus();
      }));
    }
  };
  const refresh = () => {
    upd({ loading: true, err: "", readErr: "" });
    for (const k of CH) load(k);
  };
  if (cfg === null) return null;
  if (!cfg) {
    return (
      <SettingsSection title={title}>
        {loading ? <Spinner size="sm" aria-label={t("正在读取推送配置", "Loading push configuration")} />
          : <StatusAlert status="danger" action={actionBtn(t("重试", "Retry"), refresh, { variant: "secondary" })}>{readErr || notice}</StatusAlert>}
      </SettingsSection>
    );
  }
  const pushErr = t("保存推送设置失败，请重试。", "Could not save push settings. Try again.");
  const p2pErr = t("保存 P2P 远程直连设置失败，请重试。", "Could not save P2P direct access settings. Try again.");
  const saveCfg = (patch: Partial<ApnsPushConfigView>, k: PendingKey, ref?: RefObject<HTMLInputElement | null>) =>
    void save(k, async () => ({ cfg: await saveApnsPushConfig(patch) }), pushErr, ref);
  const swRow = (k: PendingKey, ref: RefObject<HTMLInputElement | null>, label: string, on: boolean, onChange: (v: boolean) => void) => (
    <Switch key={k} inputRef={ref} className="w-full" aria-label={label} isSelected={on} isDisabled={busy} onChange={onChange}>
      <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
        <Label className="kulo-field-label">{label}{pending === k && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}</Label>
        <Switch.Control><Switch.Thumb /></Switch.Control>
      </Switch.Content>
    </Switch>
  );
  return (
    <SettingsSection title={title}>
      {cfg.canManageApnsCredentials ? (
        <SettingsList label={title}>
          {p2p?.canManageCloudP2p && swRow("cloudP2pEnabled", p2pRef, t("P2P 远程直连", "P2P direct access"), p2p.enabled, (enabled) =>
            void save("cloudP2pEnabled", async () => ({ p2p: await saveCloudP2pConfig({ enabled }) }), p2pErr, p2pRef))}
          {swRow("pushRelayEnabled", pushRef, t("离线推送", "Offline push"), cfg.pushRelayEnabled, (pushRelayEnabled) =>
            saveCfg({ pushRelayEnabled }, "pushRelayEnabled", pushRef))}
          <SelectField
            layout="settings" choice label={t("锁屏通知预览", "Lock screen preview")} value={cfg.contentPreview}
            options={previewOptions()} isDisabled={busy} isPending={pending === "contentPreview"}
            onChange={(contentPreview) => saveCfg({ contentPreview }, "contentPreview")}
          />
        </SettingsList>
      ) : <p className="kulo-item-description">{notice}</p>}
      {(!cfg.vaultAvailable || (p2p && !p2p.vaultAvailable)) && (
        <StatusAlert status="warning" action={actionBtn(t("刷新", "Refresh"), refresh, { variant: "secondary", isDisabled: busy, isPending: loading })}>
          {t("本地凭据库不可用，请在主机上解锁后刷新。", "The credential vault is unavailable. Unlock it on the host and refresh.")}
        </StatusAlert>
      )}
      {readErr && <StatusAlert status="danger">{readErr}</StatusAlert>}
      {err && <StatusAlert status="danger">{err}</StatusAlert>}
    </SettingsSection>
  );
}

export function MobilePairingCloudToggles({ open, active, scopeKey, onCloudP2pSaved, onMobilePushSaved }: {
  open: boolean; active: boolean; scopeKey: string; onCloudP2pSaved?: () => void; onMobilePushSaved?: () => void;
}) {
  useI18n();
  const [st, setSt] = useState<{ v: Partial<Record<Chan, boolean>>; b: Partial<Record<Chan, boolean>> }>({ v: {}, b: {} });
  const r = useRef({
    busy: { p2p: false, push: false }, rev: { p2p: 0, push: 0 },
    ctrls: {} as Partial<Record<Chan, AbortController>>, cb: { p2p: onCloudP2pSaved, push: onMobilePushSaved },
  }).current;
  r.cb = { p2p: onCloudP2pSaved, push: onMobilePushSaved };
  const setMap = (f: "v" | "b", k: Chan, val?: boolean) => setSt((c) => ({ ...c, [f]: { ...c[f], [k]: val } }));

  useEffect(() => {
    setSt({ v: {}, b: {} });
    r.busy = { p2p: false, push: false };
    return () => { for (const k of CH) r.rev[k] += 1; };
  }, [open, scopeKey]);
  useCloudEvents(open && active && typeof window !== "undefined", (k, quiet) => {
    if (r.busy[k]) return;
    r.ctrls[k]?.abort();
    const ctrl = (r.ctrls[k] = new AbortController());
    const rev = ++r.rev[k];
    const ok = () => !ctrl.signal.aborted && rev === r.rev[k];
    void SPEC[k].load(ctrl.signal).then(([can, val]) => {
      if (ok()) setSt((c) => ({ ...c, v: { ...c.v, [k]: can && (!val || c.v[k] !== undefined) ? Boolean(val) : undefined } }));
    }, (c: unknown) => {
      if (!ok() || (c instanceof Error && c.name === "AbortError")) return;
      const forbidden = c instanceof KuloApiError && c.status === 403;
      if (forbidden || k === "p2p" || !quiet) setMap("v", k, undefined);
      if (!forbidden && k === "push" && !quiet) toast.danger(t("离线推送设置读取失败。", "Failed to load offline push settings."));
    });
  }, [open, active, scopeKey], () => { for (const k of CH) r.ctrls[k]?.abort(); });
  const toggle = async (k: Chan, next: boolean) => {
    if (r.busy[k] || st.v[k] === undefined) return;
    const rev = ++r.rev[k];
    r.busy[k] = true;
    setMap("b", k, true);
    try {
      const [can, val] = await SPEC[k].save(next);
      if (rev === r.rev[k]) setMap("v", k, can ? Boolean(val) : undefined);
      r.cb[k]?.();
    } catch (c) {
      if (rev !== r.rev[k]) return;
      const fail = cloudErr(c, t(...SPEC[k].saveErr), roNotice(...SPEC[k].ro));
      if (fail.ro) setMap("v", k, undefined);
      toast.danger(fail.msg);
    } finally {
      if (rev === r.rev[k]) {
        r.rev[k] += 1;
        r.busy[k] = false;
        setMap("b", k, false);
      }
    }
  };
  if (!open || !active || (st.v.p2p === undefined && st.v.push === undefined)) return null;
  return (
    <div className="kulo-compact-fields">
      {(["p2p", "push"] as const).map((k) => st.v[k] !== undefined && (
        <SwitchRow key={k} layout="compact" label={t(...SPEC[k].label)} isSelected={st.v[k]!} isDisabled={st.b[k]} onChange={(v) => void toggle(k, v)} />
      ))}
    </div>
  );
}
