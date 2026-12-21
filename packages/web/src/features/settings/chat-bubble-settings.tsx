import type { CSSProperties } from "react";
import { CatAvatar } from "../../components/cat-avatar";
import { useCatPreferences } from "../../components/cat-preferences";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences } from "../../components/user-profile-preferences";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import {
  ASSISTANT_BUBBLE_PRESETS,
  USER_BUBBLE_PRESETS,
  type AssistantBubbleColorId,
  type BubbleColorPreset,
  type ChatDisplayStyle,
  type UserBubbleColorId,
} from "../chat/chat-display-preferences";
import "../chat/chat-bubbles.css";
import "../chat/chat-content.css";
import "./chat-display-settings.css";

function BubbleColorSwatchRow<Id extends string>({
  label,
  value,
  presets,
  resolvedTheme,
  checkTone,
  onChange,
}: {
  label: string;
  value: Id;
  presets: readonly BubbleColorPreset<Id>[];
  resolvedTheme: "light" | "dark";
  checkTone: "contrast" | "foreground";
  onChange: (next: Id) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="kulo-settings-row">
      <span className="kulo-field-label text-sm text-foreground">{label}</span>
      <div className="kulo-field-control kulo-bubble-swatch-group" role="radiogroup" aria-label={label}>
        {presets.map((preset) => {
          const selected = preset.id === value;
          const swatchColor = preset.swatch[resolvedTheme];
          const checkColor = checkTone === "foreground" || preset.id === "neutral"
            ? "var(--foreground)"
            : "#ffffff";
          const presetLabel = t(preset.labelZh, preset.labelEn);
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={presetLabel}
              title={presetLabel}
              className="kulo-bubble-swatch"
              style={{
                "--kulo-swatch-color": swatchColor,
                "--kulo-swatch-check": checkColor,
              } as CSSProperties}
              onClick={() => onChange(preset.id)}
            >
              {selected && <KuloIcon name="check" size={14} />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function UserBubbleColorRow({
  value,
  resolvedTheme,
  onChange,
}: {
  value: UserBubbleColorId;
  resolvedTheme: "light" | "dark";
  onChange: (next: UserBubbleColorId) => void;
}) {
  const { t } = useI18n();
  return (
    <BubbleColorSwatchRow
      label={t("我的气泡底色", "My bubble color")}
      value={value}
      presets={USER_BUBBLE_PRESETS}
      resolvedTheme={resolvedTheme}
      checkTone="contrast"
      onChange={onChange}
    />
  );
}

export function AssistantBubbleColorRow({
  value,
  resolvedTheme,
  onChange,
}: {
  value: AssistantBubbleColorId;
  resolvedTheme: "light" | "dark";
  onChange: (next: AssistantBubbleColorId) => void;
}) {
  const { t } = useI18n();
  return (
    <BubbleColorSwatchRow
      label={t("对方气泡底色", "Reply bubble color")}
      value={value}
      presets={ASSISTANT_BUBBLE_PRESETS}
      resolvedTheme={resolvedTheme}
      checkTone="foreground"
      onChange={onChange}
    />
  );
}

export function ChatDisplayPreview({
  chatStyle,
  agentName,
  userNameOverride,
}: {
  chatStyle: ChatDisplayStyle;
  agentName: string;
  userNameOverride?: string;
}) {
  const { t } = useI18n();
  const cat = useCatPreferences();
  const profile = useUserProfilePreferences();
  const bubbleMode = chatStyle === "bubble";
  const greetingName = (userNameOverride !== undefined ? userNameOverride : profile.userName).trim();
  const userSample = t("明天帮我看一下日程吧", "Check my schedule for tomorrow");
  const assistantSample = greetingName
    ? t(`好的，${greetingName}！明天上午有两场会议，我已整理好要点。`, `Sure thing, ${greetingName}! You have two meetings tomorrow morning—I summarized the key points.`)
    : t("好的！明天上午有两场会议，我已整理好要点。", "Sure! You have two meetings tomorrow morning—I summarized the key points.");

  return (
    <div
      className="kulo-chat-preview-card"
      role="region"
      aria-label={t("对话样式预览", "Chat style preview")}
      data-chat-style={chatStyle}
    >
      <div className="kulo-chat-preview-user">
        {bubbleMode ? (
          <div className="kulo-chat-row" data-role="user" data-bubble="true">
            <div className="kulo-chat-row-body">
              <div className="mc-user-message kulo-chat-user-text">{userSample}</div>
            </div>
            <div className="kulo-chat-row-avatar" aria-hidden="true">
              <UserAvatar avatar={profile.userAvatar} name={greetingName || t("我", "Me")} size={32} />
            </div>
          </div>
        ) : (
          <div className="mc-user-message kulo-chat-user-text">{userSample}</div>
        )}
      </div>
      <div className="kulo-chat-preview-assistant">
        {bubbleMode ? (
          <div className="kulo-chat-row" data-role="assistant" data-bubble="true">
            <div className="kulo-chat-row-avatar" aria-hidden="true" title={agentName}>
              <CatAvatar appearance={cat.appearance} animated={false} className="kulo-chat-cat-avatar" />
            </div>
            <div className="kulo-chat-row-body">
              <div className="kulo-assistant-bubble">
                <div className="kulo-chat-markdown"><p>{assistantSample}</p></div>
              </div>
            </div>
          </div>
        ) : (
          <div className="kulo-chat-markdown"><p>{assistantSample}</p></div>
        )}
      </div>
    </div>
  );
}
