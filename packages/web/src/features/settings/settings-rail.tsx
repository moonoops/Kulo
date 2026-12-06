import type { ComponentProps } from "react";
import { Card } from "@heroui/react";
import { SettingsAssistantPanel } from "./settings-assistant-panel";

type P = ComponentProps<typeof SettingsAssistantPanel>;
type RailProps = Omit<P, "snapshot" | "loaded" | "error" | "controls"> & {
  assistant: P["snapshot"]; assistantLoaded: P["loaded"]; assistantError: P["error"]; assistantControls: P["controls"];
};

export function KuloSettingsRail({ assistant, assistantLoaded, assistantError, assistantControls, ...rest }: RailProps) {
  return (
    <Card className="kulo-settings-rail gap-0 rounded-3xl bg-surface p-0">
      <Card.Content className="flex min-h-0 flex-1 flex-col p-0">
        <SettingsAssistantPanel {...rest} snapshot={assistant} loaded={assistantLoaded} error={assistantError} controls={assistantControls} />
      </Card.Content>
    </Card>
  );
}
