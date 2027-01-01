import { useRef, useState, type ReactElement } from "react";
import { Button, Popover, Spinner } from "@heroui/react";
import { KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource } from "../../lib/async-hooks";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import type { VoiceCallMode } from "./use-voice-call";
import { voiceApi } from "./voice-api";
import { reselectMessage, type VoiceCallTarget } from "./voice-call-target";
import "./voice.css";

type Props = {
  topicId: string; revision: number; video: boolean; connected: boolean;
  onDial: (mode: VoiceCallMode, callee: NonNullable<VoiceCallTarget["callee"]>) => void;
};

async function loadMembers(topicId: string, revision: number, signal: AbortSignal) {
  const snapshot = await voiceApi.targets(topicId, signal).catch((error: unknown) => {
    if (error instanceof KuloApiError && error.status === 404 && !error.code) {
      throw new Error(t("无法获取通话对象，请确认 Hub 已更新。", "Cannot list call targets. Check that the Hub is up to date."));
    }
    throw error;
  });
  if (snapshot.kind !== "group" || snapshot.topicId !== topicId || snapshot.revision !== revision
    || !Array.isArray(snapshot.members) || snapshot.members.some(m => !m?.id?.trim() || !m.name?.trim())
    || new Set(snapshot.members.map(m => m.id)).size !== snapshot.members.length) throw new Error(reselectMessage());
  const names = new Set<string>(), duplicates = new Set<string>();
  for (const { name } of snapshot.members) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  return snapshot.members.map(m => ({ ...m, label: duplicates.has(m.name) ? `${m.name} (${m.id})` : m.name }));
}

function Members({ topicId, revision, video, connected, onDial }: Props) {
  const { data, error, reload } = useAbortableResource(
    signal => loadMembers(topicId, revision, signal), [topicId, revision], { enabled: connected, keepPreviousOnReload: false },
  );
  if (!connected) return <p role="status" className="text-sm text-muted">{t("已离线，重新连接后可选择通话对象。", "Offline. Reconnect to choose who to call.")}</p>;
  if (error || data?.length === 0) return <div className="flex items-center justify-between gap-2">
    <span className="text-sm text-muted [overflow-wrap:anywhere]" role="status">{error || t("暂无可通话的成员。", "No members available to call.")}</span>
    <Button type="button" size="sm" variant="secondary" onPress={() => void reload()}>{t("重试", "Retry")}</Button>
  </div>;
  if (!data) return <div className="flex justify-center py-3" role="status">
    <Spinner size="sm" aria-label={t("正在加载成员", "Loading members")} />
  </div>;
  return <ul className="scrollbar m-0 flex max-h-[min(16rem,55dvh)] list-none flex-col gap-2 overflow-y-auto p-1">
    {data.map(({ id, name, label, avatar }) => (
      <li key={id} className="flex min-w-0 items-center gap-2">
        <WorkspaceAvatar agentId={id} avatar={avatar} name={name} size={36} />
        <span className="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">{label}</span>
        <Button type="button" isIconOnly variant="secondary" className="kulo-voice-call-circle"
          aria-label={t(`与 ${label} 语音通话`, `Voice call with ${label}`)} onPress={() => onDial("audio", { id, name: label })}>
          <KuloIcon name="phone" size={20} />
        </Button>
        {video && <Button type="button" isIconOnly variant="secondary" className="kulo-voice-call-circle"
          aria-label={t(`与 ${label} 视频通话`, `Video call with ${label}`)} onPress={() => onDial("video", { id, name: label })}>
          <KuloIcon name="video" size={20} />
        </Button>}
      </li>
    ))}
  </ul>;
}

export function VoiceCallPicker({ children, onDial, ...props }: Props & { children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const selecting = useRef(false);
  const change = (next: boolean) => {
    selecting.current = next;
    setOpen(next);
  };
  return <Popover isOpen={open} onOpenChange={change}>
    {children}
    <Popover.Content placement="top end" offset={16} className="w-[300px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
      <Popover.Dialog className="flex flex-col gap-2 outline-none">
        <div className="flex items-center justify-between gap-2 pl-1">
          <Popover.Heading className="text-sm font-semibold text-foreground">{t("选择通话对象", "Choose who to call")}</Popover.Heading>
          <Button type="button" isIconOnly size="sm" variant="ghost" aria-label={t("关闭", "Close")} onPress={() => change(false)}>
            <KuloIcon name="close" size={16} />
          </Button>
        </div>
        {open && <Members key={String(props.connected)} {...props} onDial={(mode, callee) => {
          if (!selecting.current) return;
          change(false);
          onDial(mode, callee);
        }} />}
      </Popover.Dialog>
    </Popover.Content>
  </Popover>;
}
