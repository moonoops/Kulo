import { Button } from "@heroui/react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import { isComposingKeyboardEvent } from "../shortcuts/shortcuts";
import type { WorkingMember } from "./chat-work";
import { useWorkingMemberMotion } from "./working-member-motion";
import "./working-members.css";

interface WorkingMembersProps {
  members: readonly WorkingMember[];
  onStop: (member: WorkingMember) => Promise<void>;
  connected: boolean;
}

// Replacing any stop target must close the old control, even when the person's name stays the same.
function runKey({ id, ticketId, work }: WorkingMember) {
  return JSON.stringify([id, ticketId, work.topicId, work.conversationId, work.memberId, work.runEpoch, work.startedAt]);
}

function Elapsed({ id, startedAt }: { id: string; startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return <span id={id} className="kulo-work-elapsed" role="timer" aria-live="off">
    {parts.map((n) => String(n).padStart(2, "0")).join(":")}
  </span>;
}

function WorkingPill({ member, open, toggle, onStop }: {
  member: WorkingMember; open: boolean; toggle: () => void; onStop: WorkingMembersProps["onStop"];
}) {
  const { t } = useI18n();
  const timerId = useId();
  const summary = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const active = useRef(false);
  const coordinating = open && member.work.stopBlocked === "delegating";
  useLayoutEffect(() => {
    active.current = open && !coordinating;
    return () => { active.current = false; };
  }, [open, coordinating]);

  async function stop() {
    if (!active.current || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      await onStop(member);
    } catch (cause) {
      inFlight.current = false;
      setPending(false);
      setError(formatRedactedError(cause, t("停止失败，请重试", "Could not stop. Try again.")));
    }
  }

  const status = coordinating ? t("正在协调成员任务", "Coordinating tasks")
    : pending ? t("正在停止", "Stopping") : error ? t("停止失败", "Stop failed") : t("正在工作", "Working");
  const label = `${member.name} ${status}`;
  return <div className="kulo-work-pill" data-open={open} data-coordinating={coordinating || undefined}
    title={error || undefined} onKeyDown={(event) => {
    if (!open || event.key !== "Escape" || isComposingKeyboardEvent(event)) return;
    event.stopPropagation();
    event.preventDefault();
    toggle();
    summary.current?.focus({ preventScroll: true });
  }}>
    <span aria-hidden="true" className="kulo-work-plate" />
    <Button ref={summary} type="button" size="sm" variant="ghost" className="kulo-work-summary"
      aria-expanded={open} aria-label={label} aria-describedby={open ? timerId : undefined}
      onPress={toggle}>
      <strong className="kulo-work-name" title={error || member.name}>{member.name}</strong>
      <span id={timerId + "-status"} className="kulo-work-label" data-error={!!error && !coordinating}>{status}</span>
      <span aria-hidden="true" className="kulo-work-dots"><i /><i /><i /></span>
      {open && <Elapsed id={timerId} startedAt={member.startedAt} />}
    </Button>
    {open && <Button type="button" size="sm" variant="ghost" className="kulo-work-stop"
      isDisabled={coordinating} isPending={pending} aria-describedby={coordinating ? timerId + "-status" : undefined}
      aria-label={t(`停止 ${member.name} 的本次任务`, `Stop ${member.name}'s current task`)}
      onPress={() => void stop()}>
      <span className="kulo-work-stop-label">{error && !coordinating ? t("重试", "Retry") : t("停止", "Stop")}</span>
    </Button>}
    {error && <span role="alert" className="sr-only">{label} · {error}</span>}
  </div>;
}

interface StopNotice { id: string; name: string; key: string; index: number; visible: boolean }

function WorkingList({ members, onStop }: Omit<WorkingMembersProps, "connected">) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<string>();
  const [notices, setNotices] = useState<StopNotice[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const list = useRef<HTMLDivElement>(null);
  const exits = useRef<HTMLDivElement>(null);
  const focused = useRef<{ button: HTMLElement; index: number } | null>(null);
  const rows = members.map((member) => ({ member, key: runKey(member) }));
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    const scheduled = timers.current;
    return () => {
      live.current = false;
      for (const timer of scheduled) clearTimeout(timer);
      scheduled.clear();
    };
  }, []);

  // The snapshot may lose this member before the stop response arrives.
  async function stop(member: WorkingMember) {
    const key = runKey(member), index = members.indexOf(member);
    await onStop(member);
    if (!live.current) return;
    setNotices((prev) => [...prev, { id: member.id, name: member.name, key, index, visible: true }]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setNotices((prev) => prev.map((notice) => notice.key === key ? { ...notice, visible: false } : notice));
    }, 740);
    timers.current.add(timer);
  }

  // A confirmed run must not become clickable again if the snapshot lags behind the acknowledgement.
  const stopped = notices.filter((notice) => {
    const row = rows.find(({ member }) => member.id === notice.id);
    return row ? row.key === notice.key : notice.visible;
  });
  const visible = stopped.filter((notice) => notice.visible);
  const working = rows.filter(({ key }) => !stopped.some((notice) => notice.key === key));
  const pills = working.map(({ member, key }) => {
    return <WorkingPill key={key} member={member} open={expanded === key} onStop={stop}
      toggle={() => setExpanded((current) => current === key ? undefined : key)} />;
  });
  for (const notice of visible) {
    pills.splice(notice.index, 0, <div key={notice.key} className="kulo-work-pill kulo-work-stopped">
      <strong className="kulo-work-name">{notice.name}</strong>{t("已停止", "Stopped")}
    </div>);
  }
  const layout = JSON.stringify([rows.map(({ key, member }) => [key, member.work.stopBlocked]), expanded, notices]);
  useLayoutEffect(() => {
    if (expanded && !working.some(({ key }) => key === expanded)) setExpanded(undefined);
    if (stopped.length !== notices.length) setNotices(stopped);
    const last = focused.current;
    if (last && !last.button.isConnected && list.current) {
      focused.current = null;
      if (document.activeElement !== document.body) return;
      const next = list.current.querySelectorAll<HTMLElement>(".kulo-work-summary");
      const composer = list.current.closest(".kulo-conversation-composer");
      (next[Math.min(last.index, next.length - 1)] ?? composer?.querySelector<HTMLElement>(".kulo-composer-input"))?.focus({ preventScroll: true });
    }
  }, [layout]);
  const onScroll = useWorkingMemberMotion(list, exits, layout);
  const names = working.map(({ member }) => member.name).join(t("、", ", "));
  return <div className="kulo-working-members">
    <div ref={list} className="kulo-work-list" onScroll={onScroll} role={pills.length ? "group" : undefined}
      onFocus={(event) => {
        const pill = event.target.closest(".kulo-work-pill");
        if (pill) focused.current = { button: event.target, index: Array.from(event.currentTarget.children).indexOf(pill) };
      }}
      aria-label={pills.length ? t("话题成员工作状态", "Topic activity") : undefined}>{pills}</div>
    <div ref={exits} aria-hidden="true" inert className="kulo-work-exits" />
    <span role="status" className="sr-only">
      {visible.map((m) => t(`已停止 ${m.name} 的本次任务。`, `Stopped ${m.name}'s current task. `))}
      {names && t(`${names} 正在工作`, `Working: ${names}`)}
    </span>
  </div>;
}

export function WorkingMembers({ members, onStop, connected }: WorkingMembersProps) {
  return connected ? <WorkingList members={members} onStop={onStop} /> : null;
}
