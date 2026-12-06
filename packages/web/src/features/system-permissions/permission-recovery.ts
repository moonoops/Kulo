import { translate as t } from "../../kulo-i18n";

export const isMicrophonePermissionFailure = (cause: unknown): boolean =>
  cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "SecurityError");

export const microphonePermissionFailureMessage = (): string =>
  t("麦克风访问未获允许", "Microphone access is not allowed");
