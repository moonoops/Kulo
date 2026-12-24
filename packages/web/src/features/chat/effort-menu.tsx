import { useState, type ReactNode } from "react";
import { Dropdown, Label } from "@heroui/react";
import { Pressable } from "react-aria-components";
import type { WorkspaceEffortMember } from "@kulo/protocol";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { useCollaboration, type ChatEfforts } from "../collaboration/context";
import "./effort-menu.css";

const standard = new Map(["Off", "Minimal", "Low", "Medium", "High", "XHigh", "Max"].map(label => [label.toLowerCase(), label]));
const empty: WorkspaceEffortMember[] = [];

export function effortLabel(id: string, options?: WorkspaceEffortMember["options"]) {
  return options?.find(option => option.id === id)?.label || standard.get(id) || id;
}

export function canEditMemberEffort(member?: WorkspaceEffortMember) {
  return !!member?.options.length && (member.options.length > 1 || member.effort !== undefined);
}

export function useChatEfforts() {
  const { efforts } = useCollaboration();
  return { group: !!efforts?.view?.groupId, members: efforts?.view?.members ?? empty, busy: !!efforts?.busy };
}

function EffortMenu({ member, efforts, children, className, inlineText }: {
  member: WorkspaceEffortMember; efforts: ChatEfforts; children?: ReactNode; className?: string; inlineText?: boolean;
}) {
  const { t } = useI18n();
  const [openedRevision, setOpenedRevision] = useState<string>();
  const group = !!efforts.view?.groupId;
  const { name, defaultLevel, options } = member;
  const label = effortLabel(defaultLevel, options);
  const current = group ? member.effort ?? null : defaultLevel;
  const choices: { level: string | null; label: string }[] = options.map(option => ({
    level: option.id, label: effortLabel(option.id, options),
  }));
  if (group) choices.unshift({ level: null, label: t(`默认（${label}）`, `Default (${label})`) });
  const selected = choices.find(option => option.level === current);
  const caption = group
    ? t(`${name} 在本群的思考强度`, `${name} thinking effort in this group`)
    : t(`${name} 的默认思考强度`, `${name} default thinking effort`);
  const key = (level: string | null) => level === null ? "default" : "level:" + level;
  const trigger = {
    className: group ? className : "kulo-chat-effort",
    "aria-label": `${caption} · ${selected?.label ?? label}`, "aria-busy": efforts.busy, "aria-disabled": efforts.busy,
  };
  return (
    <Dropdown isOpen={!!openedRevision && openedRevision === efforts.view?.revision && !efforts.busy}
      onOpenChange={next => setOpenedRevision(next && !efforts.busy ? efforts.view?.revision : undefined)}>
      {/* Inline mentions must wrap exactly like the plain text in the editor underneath. */}
      {inlineText ? <Pressable><span role="button" {...trigger}>{children}</span></Pressable> : <Dropdown.Trigger type="button" isPending={efforts.busy} {...trigger}>
        {group ? children : <span className="kulo-chat-effort-value">
          <span className="truncate">{label}</span><KuloIcon name="chevron-down" size={12} />
        </span>}
      </Dropdown.Trigger>}
      <Dropdown.Popover placement="bottom end" shouldFlip className="w-60 max-w-[calc(100vw-2rem)]">
        <Dropdown.Menu aria-label={caption} selectionMode="single" selectedKeys={new Set([key(current)])}
          onAction={id => {
            const choice = choices.find(option => key(option.level) === id);
            if (choice && choice.level !== current && openedRevision === efforts.view?.revision) efforts.select(member.id, choice.level);
          }}>
          {choices.map(option => (
            <Dropdown.Item key={key(option.level)} id={key(option.level)} textValue={option.label} className="ps-3 pe-8">
              <Label className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{option.label}</Label>
              <Dropdown.ItemIndicator className="start-auto end-3" />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

export function DirectEffortMenu() {
  const { efforts } = useCollaboration();
  const view = efforts?.view;
  const member = view?.members[0];
  if (!view || view.groupId || !member || member.options.length < 2) return null;
  return <EffortMenu key={view.topicId} member={member} efforts={efforts} />;
}

export function MemberEffortMenu({ agentId, children, className, inlineText }: {
  agentId: string; children: ReactNode; className?: string; inlineText?: boolean;
}) {
  const { efforts } = useCollaboration();
  const view = efforts?.view;
  const member = view?.groupId && view.members.find(option => option.id === agentId);
  if (!efforts || !member || !canEditMemberEffort(member)) return <>{children}</>;
  return <EffortMenu key={view.topicId} member={member} efforts={efforts} className={className} inlineText={inlineText}>{children}</EffortMenu>;
}
