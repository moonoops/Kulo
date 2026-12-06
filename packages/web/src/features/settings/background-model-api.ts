import type { AmbientLocalEngine, AssistantBackgroundModelAdvice, AssistantBackgroundModelStatus } from "@kulo/protocol";
import { rest } from "../../kulo-api";

export interface BackgroundModelView {
  backgroundModel: AssistantBackgroundModelStatus;
  advice?: AssistantBackgroundModelAdvice;
  localHost?: boolean;
  canManageHub?: boolean;
}

const PATH = "/api/assistant/background-model";
export const backgroundModelApi = {
  get: (options?: { includeAdvice?: boolean; signal?: AbortSignal }) =>
    rest.get<BackgroundModelView>(`${PATH}${options?.includeAdvice ? "?includeAdvice=1" : ""}`, { signal: options?.signal }),
  configure: (body: { mode: "auto" | "local-managed" | "kulo-provider"; engine?: AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean }) =>
    rest.post<BackgroundModelView & { requiresConfirmation?: boolean; proposal?: Record<string, unknown> }>(PATH, body),
};
