import type { WorkspaceAgent } from "@kulo/protocol";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { icon } from "./topic-row";

export function TopicAvatar({ avatar, title, members, agents, size }: {
  avatar?: string; title: string; members: readonly string[]; agents: readonly WorkspaceAgent[]; size: number;
}) {
  const portraits = members.map((id) => agents.find((a) => a.id === id)).filter((a) => a !== undefined).slice(0, 2);
  if (avatar) return <WorkspaceAvatar avatar={avatar} name={title} size={size} />;
  if (!portraits[0]) return <span className="inline-flex shrink-0 items-center justify-center text-muted" style={{ width: size, height: size }}>{icon("forum")}</span>;
  if (!portraits[1]) return <WorkspaceAvatar agentId={portraits[0].id} avatar={portraits[0].avatar} name={portraits[0].name} size={size} />;
  const portraitSize = size === 32 ? 23 : Math.round(size * 2 / 3);
  return <span className="kulo-topic-avatar-stack relative inline-block shrink-0" aria-hidden="true" style={{ width: size, height: size }}>
    {portraits.map((member, index) => <span key={member.id} className={index
      ? "absolute bottom-0 right-0 grid overflow-hidden rounded-full ring-1 ring-background" : "absolute left-0 top-0 grid"}>
      <WorkspaceAvatar agentId={member.id} avatar={member.avatar} name={member.name} size={portraitSize} />
    </span>)}
  </span>;
}
