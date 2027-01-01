import type { WorkspaceAgent } from "@kulo/protocol";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { icon } from "./topic-row";
import "./topic-avatar.css";

// Center coordinates and diameter, in percent of the circular plate.
const layouts = [
  [],
  [[50, 50, 85]],
  [[36, 36, 55], [64, 64, 55]],
  [[50, 27, 47], [29, 64, 47], [71, 64, 47]],
  [[32, 32, 43.5], [69, 32, 43.5], [32, 69, 43.5]],
] as const;

export function TopicAvatar({ avatar, title, members, agents, size }: {
  avatar?: string; title: string; members: readonly string[]; agents: readonly WorkspaceAgent[]; size: number;
}) {
  if (avatar) return <WorkspaceAvatar avatar={avatar} name={title} size={size} />;
  const portraits = members.map((id) => agents.find((a) => a.id === id)).filter((a) => a !== undefined);
  const layout = layouts[Math.min(portraits.length, 4)]!;
  return <span className="kulo-topic-avatar-stack" aria-hidden="true" style={{ width: size, height: size }}>
    {!portraits.length && icon("forum", Math.round(size / 2))}
    {layout.map(([x, y, diameter], index) => {
      const member = portraits[index]!;
      return <span key={member.id} className="kulo-topic-avatar-face" style={{ left: `${x}%`, top: `${y}%` }}>
        <WorkspaceAvatar agentId={member.id} avatar={member.avatar} name={member.name} size={size * diameter / 100} />
      </span>;
    })}
    {portraits.length > 3 && <span className="kulo-topic-avatar-more"><i /><i /><i /></span>}
  </span>;
}
