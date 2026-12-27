import { useEffect, useRef, useState } from "react";
import { Button, Radio, RadioGroup, Spinner, TimeField } from "@heroui/react";
import { parseTime } from "@internationalized/date";
import { isEffectiveQuietHours, validQuietTime, type EffectiveQuietHours } from "@kulo/protocol";
import { StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest, QUIET_HOURS_CHANGED } from "../../kulo-api-rest";
import { translate as t } from "../../kulo-i18n";
import { useDirtyEffect } from "../../lib/async-hooks";
import { useSettingsPending } from "./settings-save-activity";

type Rule = EffectiveQuietHours;
const sameRule = (a: Rule, b: Rule) => a.enabled === b.enabled && a.mode === b.mode && a.timezone === b.timezone &&
  a.start === b.start && a.end === b.end;
const modeLabel = (mode: Rule["mode"]) => mode === "strict" ? t("绝不打扰", "Never interrupt") : t("智能", "Smart");
const nextDay = (q: Rule) => q.end && q.end < q.start ? t("次日", "next day") : "";
const describe = (q: Rule) => q.enabled ? [q.start, "–", nextDay(q), q.end, q.timezone, modeLabel(q.mode)].filter(Boolean).join(" ") : t("已关闭", "Off");
const title = () => t("免打扰", "Do Not Disturb");

export function QuietHoursSettings({ connected, onDirtyChange }: { connected: boolean; onDirtyChange?: (dirty: boolean) => void }) {
  const [server, setServer] = useState<Rule>();
  const [draft, setDraft] = useState<Rule>();
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [affected, setAffected] = useState<{ count: number; revision: number }>();
  const [reload, setReload] = useState(0);
  const newest = useRef(-1);
  const life = useRef<AbortController | null>(null);
  const flight = useRef(false);
  const q = draft ?? server;
  const dirty = Boolean(draft && server && !sameRule(draft, server));
  const conflict = dirty && draft?.revision !== server?.revision;
  const locked = !connected || saving || loading;
  const invalid = !!q && (!validQuietTime(q.start) || !validQuietTime(q.end) || q.start === q.end);
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useDirtyEffect(dirty, onDirtyChange);
  useSettingsPending(saving);

  const install = (next: Rule) => {
    if (next.revision < newest.current) return;
    newest.current = next.revision;
    setServer(next);
    setDraft(prev => prev && next.revision >= prev.revision && sameRule(prev, next) ? undefined : prev);
  };

  useEffect(() => {
    if (!connected) { setLoading(false); setSaving(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    life.current = controller;
    const changed = (e: Event) => {
      const next: unknown = (e as CustomEvent).detail;
      if (isEffectiveQuietHours(next)) install(next);
    };
    window.addEventListener(QUIET_HOURS_CHANGED, changed);
    setLoading(true);
    setError("");
    setSaving(false);
    flight.current = false;
    void kuloRest.getQuietHours(signal).then(next => {
      if (!signal.aborted) install(next);
    }).catch((cause: unknown) => {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : t("无法加载免打扰设置", "Unable to load quiet hours"));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => {
      controller.abort();
      window.removeEventListener(QUIET_HOURS_CHANGED, changed);
    };
  }, [connected, reload]);

  const save = async (next: Rule, explicit = false) => {
    const signal = life.current?.signal;
    if (!server || locked || flight.current || !signal || signal.aborted) return;
    setDraft(next);
    if (sameRule(next, server)) { setDraft(undefined); setError(""); return; }
    if (!isEffectiveQuietHours(next) || (!explicit && (conflict || error))) return;
    flight.current = true;
    setSaving(true);
    setError("");
    try {
      const saved = await kuloRest.saveQuietHours({ ...next, revision: server.revision }, signal);
      if (!signal.aborted) {
        install(saved);
        const count = saved.affectedSchedules;
        setAffected(count && Number.isSafeInteger(count) && count > 0 ? { count, revision: saved.revision } : undefined);
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof KuloApiError && cause.status === 409) {
        setReload(v => v + 1);
      } else {
        setError(cause instanceof Error ? cause.message : t("未能保存免打扰设置", "Unable to save quiet hours"));
      }
    } finally {
      if (!signal.aborted) { flight.current = false; setSaving(false); }
    }
  };

  const offline = t("连接 Hub 后可修改免打扰设置", "Connect to the Hub to change quiet hours");
  const loadAgain = <Button size="sm" variant="secondary" isDisabled={locked} onPress={() => { setDraft(undefined); setReload(v => v + 1); }}>
    {t("重新加载", "Reload")}
  </Button>;
  if (!q) return (
    <div className="kulo-settings-row">
      <span className="kulo-field-label">{title()}</span>
      <div className="kulo-field-control flex items-center justify-end gap-2" role="status">
        {!connected ? offline : loading ? <Spinner size="sm" aria-label={t("加载免打扰设置", "Loading quiet hours")} />
          : <>{error}{loadAgain}</>}
      </div>
    </div>
  );
  const time = (field: "start" | "end", label: string) => (
    <TimeField aria-label={label} hourCycle={24} granularity="minute" shouldForceLeadingZeros isDisabled={!connected} isReadOnly={locked}
      isInvalid={invalid} value={validQuietTime(q[field]) ? parseTime(q[field]) : null}
      onChange={value => {
        const next = { ...q, [field]: value?.toString().slice(0, 5) ?? "" };
        setDraft(server && sameRule(next, server) ? undefined : next);
      }}>
      <TimeField.Group variant="secondary">
        <TimeField.Input>{segment => <TimeField.Segment segment={segment} />}</TimeField.Input>
      </TimeField.Group>
    </TimeField>
  );
  return (
    <>
      <SwitchRow label={title()} ariaLabel={title()} isSelected={q.enabled} isDisabled={!connected} isReadOnly={locked} isPending={saving || loading}
        onChange={enabled => void save({ ...(invalid && server ? server : q), enabled })} />
      {q.enabled && (
        <>
          <div className="kulo-settings-row">
            <div className="min-w-0">
              <p className="kulo-field-label">{t("免打扰时段", "Quiet hours")}</p>
              <p className="kulo-item-description">{q.timezone}</p>
              {localZone && localZone !== q.timezone && (
                <Button variant="ghost" size="sm" isDisabled={locked}
                  onPress={() => void save({ ...q, timezone: localZone })}>{t(`改用本机时区 ${localZone}`, `Use local time zone ${localZone}`)}</Button>
              )}
            </div>
            <div className="kulo-field-control flex flex-wrap items-center justify-end gap-2"
              onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget) && dirty) void save(q); }}
              onKeyDownCapture={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void save(q); }
              }}>
              {time("start", t("免打扰开始时间", "Quiet hours start"))}
              <span className="kulo-item-description">{t("至", "to ")}{nextDay(q)}</span>
              {time("end", t("免打扰结束时间", "Quiet hours end"))}
            </div>
          </div>
          <div className="kulo-settings-row">
            <div className="min-w-0">
              <p className="kulo-field-label">{t("免打扰强度", "Interruption policy")}</p>
              {q.mode === "smart" && <p className="kulo-item-description">{t("仅在紧急且需要及时处理时通知", "Only notify for urgent matters that need action now")}</p>}
            </div>
            <RadioGroup aria-label={t("免打扰强度", "Interruption policy")} orientation="horizontal"
              className="kulo-field-control flex flex-wrap items-center justify-end gap-3" value={q.mode}
              isDisabled={!connected} isReadOnly={locked}
              onChange={mode => { if (mode === "smart" || mode === "strict") void save({ ...q, mode }); }}>
              {(["smart", "strict"] as const).map(mode => (
                <Radio key={mode} value={mode}>
                  <Radio.Content><Radio.Control><Radio.Indicator /></Radio.Control>{modeLabel(mode)}</Radio.Content>
                </Radio>
              ))}
            </RadioGroup>
          </div>
        </>
      )}
      {invalid && <StatusAlert status="danger">{q.start && q.start === q.end
        ? t("开始和结束时间不能相同", "Start and end must be different") : t("请填写完整的时间", "Enter both times")}</StatusAlert>}
      {affected && !dirty && !error && affected.revision === server?.revision && (
        <StatusAlert status="warning" role="status">
          {t(`有 ${affected.count} 个预约落在免打扰时段，可在对话中调整。`,
            `${affected.count} scheduled reminders fall within quiet hours. Adjust them in chat.`)}
        </StatusAlert>
      )}
      {!connected ? <StatusAlert status="warning">{offline}</StatusAlert>
        : (error || conflict) && server && (
          <StatusAlert status="warning" action={<>
            {loadAgain}
            {dirty && <Button size="sm" variant="primary" isDisabled={locked || invalid} onPress={() => void save(q, true)}>
              {t("重新保存", "Save again")}
            </Button>}
          </>}>
            {error || t("另一台设备修改了免打扰设置。", "Quiet hours changed on another device.")}
            {error ? t(` 上次读取的是${describe(server)}。`, ` Last loaded setting was ${describe(server)}.`)
              : t(` 当前生效的是${describe(server)}。`, ` Currently active is ${describe(server)}.`)}
          </StatusAlert>
        )}
    </>
  );
}
