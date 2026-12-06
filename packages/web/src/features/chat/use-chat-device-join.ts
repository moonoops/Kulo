import { useEffect, useMemo, useRef, useState } from "react";
import { parseStandaloneDeviceInvitation, redactDeviceInvitationText, SENSITIVE_TEXT_REDACTION, type DeviceInterconnectionView } from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import { deviceApi, newDeviceTransitionId } from "../settings/device-api";

type Invitation = NonNullable<ReturnType<typeof parseStandaloneDeviceInvitation>>;
type JoinPhase = "preview" | "joining" | "conflict" | "retry" | "blocked";
export interface ComposerDeviceJoin {
  preview: string; sameHost?: boolean; phase: JoinPhase; message?: string;
  submit: () => void; confirmStop: () => void; cancel: () => void;
}
type JoinAttempt = { key: string; input: string; id: string; source?: string; forced?: boolean; phase: JoinPhase; message?: string; unconfirmed?: boolean };

function targetLabel(inv: Invitation): string {
  const addr = new URL(inv.hubUrl).host;
  return inv.hubName && inv.hubName !== addr ? t(`${inv.hubName}（${addr}）`, `${inv.hubName} (${addr})`) : addr;
}

export function previewChatDeviceJoin(inv: Invitation, view?: DeviceInterconnectionView) {
  const label = targetLabel(inv);
  if (view?.currentDeviceKnown && view.hubUrls.some((u) => u.replace(/\/$/u, "") === inv.hubUrl)) {
    if (view.role === "hub") return { kind: "self", text: t("这是本机的邀请，请在另一台 Kulo 发送。", "This invitation is from this device. Send it in the other Kulo.") } as const;
    const name = targetLabel({ ...inv, hubName: view.hubName });
    return view.hubError ? ({ kind: "reconnect", text: t(`重新连接 ${name}`, `Reconnect to ${name}`) } as const) : ({ kind: "same", text: t(`已连接到 ${name}`, `Already connected to ${name}`) } as const);
  }
  if (view?.role === "joined") {
    const from = view.hubName || view.hubUrls[0] || t("当前主机", "current host");
    return { kind: "switch", text: t(`将本机从 ${from} 切换到 ${label}`, `Switch this device from ${from} to ${label}`) } as const;
  }
  return { kind: "join", text: t(`将本机接入 ${label}`, `Join this device to ${label}`) } as const;
}

const localClientRequired = () => t("请在要接入的电脑上打开本机 Kulo 并发送这条邀请。", "Open the local Kulo on the computer you want to join and send this invitation there.");
const deviceId = (v: DeviceInterconnectionView) => JSON.stringify([v.role, v.hubId, v.currentDeviceId]);

export function deviceJoinFeedback(err: unknown, token?: string): { phase: JoinPhase; message: string; unconfirmed?: boolean } {
  const hide = (m: string) => (token ? redactDeviceInvitationText(m).replaceAll(token, SENSITIVE_TEXT_REDACTION) : redactDeviceInvitationText(m));
  if (err instanceof KuloApiError) {
    if (err.code === "local_tasks_running") return { phase: "conflict", message: hide(err.message) };
    if (err.code === "device_invitation_invalid") return { phase: "blocked", message: t("邀请已失效，请在主 Kulo 重新复制。", "This invitation is invalid or expired. Copy a new one from the host Kulo.") };
    if (err.code === "device_host_unreachable") return { phase: "retry", message: t("连不上目标主机，请确认主 Kulo 在线后重试。", "The host is unreachable. Check that the host Kulo is online and retry.") };
    if (err.code === "role_transition_unconfirmed") return { phase: "retry", message: hide(err.message), unconfirmed: true };
  }
  return {
    phase: "retry",
    message: err instanceof TypeError ? t("暂时无法连接本机 Kulo，请重试。", "The local Kulo is unreachable. Try again.")
      : err instanceof Error ? hide(err.message) : t("接入失败，请重试。", "Could not join the host. Try again."),
  };
}

export const requiresNewSwitchPreview = (inv: Invitation, actual: DeviceInterconnectionView, shown?: DeviceInterconnectionView): boolean =>
  previewChatDeviceJoin(inv, actual).kind === "switch" && (!shown || deviceId(shown) !== deviceId(actual) || previewChatDeviceJoin(inv, shown).kind !== "switch");

export function useChatDeviceJoin(opts: {
  enabled: boolean; draftKey: string; draft: string;
  onSource: (view: DeviceInterconnectionView) => void; onConsume: (draftKey: string, input: string) => void; onJoined: (target: string) => void;
}): ComposerDeviceJoin | undefined {
  const { enabled, draftKey, draft } = opts;
  const inv = useMemo(() => (enabled ? parseStandaloneDeviceInvitation(draft) : undefined), [enabled, draft]);
  const [attempt, setAttempt] = useState<JoinAttempt>();
  const [lookup, setLookup] = useState<{ key: string; input: string; view?: DeviceInterconnectionView; error?: string }>();
  const flight = useRef<AbortController | undefined>(undefined);
  const previewReq = useRef<AbortController | undefined>(undefined);
  const cb = useRef(opts);
  cb.current = opts;
  useEffect(() => () => flight.current?.abort(), []);
  const cur = attempt?.key === draftKey && attempt.input === draft ? attempt : undefined;
  const loc = lookup?.key === draftKey && lookup.input === draft ? lookup : undefined;

  useEffect(() => {
    if (!inv) return setLookup(undefined);
    const ac = new AbortController();
    previewReq.current = ac;
    void deviceApi.get(ac.signal).then(
      (view) => { if (!ac.signal.aborted) setLookup({ key: draftKey, input: draft, view }); },
      (e: unknown) => { if (!ac.signal.aborted) setLookup({ key: draftKey, input: draft, error: deviceJoinFeedback(e, inv.inviteToken).message }); },
    );
    return () => ac.abort();
  }, [draftKey, draft, inv]);
  useEffect(() => { if (attempt && !cur && !flight.current) setAttempt(undefined); }, [attempt, cur]);
  if (!inv) return undefined;

  const preview = previewChatDeviceJoin(inv, loc?.view);
  const forbidden = loc?.view && (!loc.view.currentDeviceKnown || !loc.view.canSwitchRole);

  const submit = async (force: boolean) => {
    if (flight.current || forbidden || preview.kind === "self" || cur?.phase === "blocked" || force !== (cur?.phase === "conflict")) return;
    const ac = new AbortController();
    flight.current = ac;
    previewReq.current?.abort();
    const id = cur?.unconfirmed ? cur.id : newDeviceTransitionId();
    const next: JoinAttempt = { key: draftKey, input: draft, id, phase: "joining" };
    setAttempt(next);
    let source: string | undefined;
    let forced = force;
    let posted = false;
    try {
      const view = await deviceApi.get(ac.signal);
      if (ac.signal.aborted) return;
      setLookup({ key: draftKey, input: draft, view });
      if (!view.currentDeviceKnown || !view.canSwitchRole) return setAttempt({ ...next, phase: "blocked", message: localClientRequired() });
      source = deviceId(view);
      if (previewChatDeviceJoin(inv, view).kind === "self" || (force && cur?.source !== source) || requiresNewSwitchPreview(inv, view, loc?.view)) return setAttempt(undefined);
      cb.current.onSource(view);
      forced ||= Boolean(cur?.unconfirmed && cur.forced && cur.source === source);
      posted = true;
      await deviceApi.join(draft, forced, undefined, ac.signal, id);
      if (ac.signal.aborted) return;
      cb.current.onConsume(draftKey, draft);
      cb.current.onJoined(targetLabel(inv));
      setAttempt(undefined);
    } catch (e) {
      if (!ac.signal.aborted) {
        setAttempt({
          ...next, source: source ?? cur?.source, forced: posted ? forced : cur?.forced,
          ...(!posted && cur?.unconfirmed ? { unconfirmed: true } : {}), ...deviceJoinFeedback(e, inv.inviteToken),
        });
      }
    } finally { if (flight.current === ac) flight.current = undefined; }
  };

  return {
    preview: preview.text, sameHost: preview.kind === "same",
    phase: cur?.phase ?? (forbidden || preview.kind === "self" ? "blocked" : loc?.error ? "retry" : "preview"),
    message: cur?.message ?? (forbidden ? localClientRequired() : loc?.error),
    submit: () => void submit(false), confirmStop: () => void submit(true),
    cancel: () => {
      if (flight.current) return;
      setAttempt(undefined);
      cb.current.onConsume(draftKey, draft);
    },
  };
}
