import { Badge, Spinner } from "@heroui/react";
import type { VoiceCallState } from "@kulo/protocol";
import { KuloIcon } from "../../kulo-icon";
import "./voice.css";

export function CallStatusIcon({ state = "idle", muted = false, size = 20 }: { state?: VoiceCallState | "idle"; muted?: boolean; size?: 16 | 20 }) {
  const connecting = state === "connecting" || state === "reconnecting";
  const active = state !== "idle" && state !== "ended" && !connecting;
  return (
    <span className={`inline-flex flex-none items-center justify-center ${size === 16 ? "size-4" : "size-5"}`} data-call-state={state} aria-hidden="true">
      {connecting ? <Spinner size="sm" color="current" /> : (
        <Badge.Anchor className="size-full">
          <KuloIcon name={state === "idle" ? "waveform" : "phone"} size={size} className="size-full" />
          {active && <Badge className="kulo-call-status-dot size-1.5 min-h-1.5 min-w-1.5" size="sm" color={muted ? "warning" : "success"} />}
        </Badge.Anchor>
      )}
    </span>
  );
}
