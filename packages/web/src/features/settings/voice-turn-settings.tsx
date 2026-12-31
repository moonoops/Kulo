import { useState } from "react";
import { Button } from "@heroui/react";
import {
  validateVoiceTurnUrls,
  type VoiceTurnAuthMode,
  type VoiceTurnSettings,
  type VoiceTurnSettingsInput,
} from "@kulo/protocol";
import { FoldSection, FormField, SecretField, SelectField, type SelectOption } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";

export interface CallTurnDraft {
  urlsText: string;
  authMode: VoiceTurnAuthMode;
  sharedSecret: string;
  clearSecret: boolean;
  username: string;
  credential: string;
  clearCredential: boolean;
}

export const emptyCallTurnDraft = (): CallTurnDraft => ({
  urlsText: "",
  authMode: "hmac",
  sharedSecret: "",
  clearSecret: false,
  username: "",
  credential: "",
  clearCredential: false,
});

export function turnDraftFromSnapshot(turn?: VoiceTurnSettings): CallTurnDraft | undefined {
  if (!turn) return undefined;
  return {
    urlsText: turn.urls.join("\n"),
    authMode: turn.authMode,
    sharedSecret: "",
    clearSecret: false,
    username: turn.username ?? "",
    credential: "",
    clearCredential: false,
  };
}

export function parseTurnUrls(urlsText: string): string[] {
  return urlsText
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function voiceTurnDirty(draft: CallTurnDraft | undefined, saved: VoiceTurnSettings | undefined): boolean {
  if (!draft && !saved) return false;
  const urls = parseTurnUrls(draft?.urlsText ?? "");
  const authMode = draft?.authMode ?? "hmac";
  const username = (draft?.username ?? "").trim();
  const hasNewSecret = Boolean(draft?.sharedSecret.trim());
  const hasNewCred = Boolean(draft?.credential.trim());
  if (!saved) {
    return urls.length > 0 || hasNewSecret || Boolean(username) || hasNewCred;
  }
  if (urls.join("\n") !== saved.urls.join("\n")) return true;
  if (urls.length === 0) return true;
  if (authMode !== saved.authMode) return true;
  if (authMode === "hmac") {
    return hasNewSecret || Boolean(draft?.clearSecret);
  }
  return username !== (saved.username ?? "") || hasNewCred || Boolean(draft?.clearCredential);
}

const TURN_ERR_EN: Record<string, string> = {
  "TURN 地址必须是字符串。": "TURN URLs must be text.",
  "TURN 地址格式无效。": "Invalid TURN URL format.",
  "仅支持 turn: 或 turns: 协议的 TURN 服务器地址。": "Only turn: or turns: server URLs are supported.",
  "TURN 地址格式无效（不应包含路径、认证信息或 //）。": "Invalid TURN URL (omit paths, credentials, or //).",
  "TURN 地址缺少主机名。": "TURN URL is missing a hostname.",
  "TURN 查询参数仅支持 ?transport=udp 或 ?transport=tcp。": "Only ?transport=udp or ?transport=tcp query parameters are supported.",
  "TURN IPv6 地址格式无效。": "Invalid IPv6 TURN address.",
  "TURN 端口格式无效。": "Invalid TURN port format.",
  "TURN IPv6 地址请使用方括号包裹。": "Wrap IPv6 TURN addresses in square brackets.",
  "TURN 端口号无效。": "Invalid TURN port number.",
  "TURN 服务器地址必须为公网 IP 或完整公网域名，禁止内网、回环或链路本地地址。": "TURN host must be a public IP or domain (private/loopback addresses are blocked).",
  "TURN 地址列表无效。": "Invalid TURN URL list.",
  "请至少填写一个有效的 TURN 服务器地址。": "Enter at least one valid TURN server URL.",
};

export function validateVoiceTurnDraft(
  draft: CallTurnDraft | undefined,
  saved: VoiceTurnSettings | undefined,
): { urlsError?: string } {
  if (!voiceTurnDirty(draft, saved)) return {};
  const urls = parseTurnUrls(draft?.urlsText ?? "");
  if (!urls.length) {
    const hasCredentials = Boolean(
      draft?.sharedSecret.trim() || draft?.username.trim() || draft?.credential.trim(),
    );
    if (hasCredentials) {
      return { urlsError: t("请至少填写一个有效的 TURN 服务器地址。", "Enter at least one valid TURN server URL.") };
    }
    return {};
  }
  const res = validateVoiceTurnUrls(urls);
  if (res.ok) return {};
  return { urlsError: t(res.error, TURN_ERR_EN[res.error] ?? "Enter valid public turn: or turns: server URLs.") };
}

export function buildVoiceTurnInput(
  draft: CallTurnDraft | undefined,
  saved: VoiceTurnSettings | undefined,
): VoiceTurnSettingsInput | null | undefined {
  if (!voiceTurnDirty(draft, saved)) return undefined;
  const urls = parseTurnUrls(draft?.urlsText ?? "");
  if (!urls.length) return null;
  const checked = validateVoiceTurnUrls(urls);
  const normalizedUrls = checked.ok ? checked.urls : urls;
  const cur = draft ?? emptyCallTurnDraft();
  if (cur.authMode === "hmac") {
    const sharedSecret = cur.sharedSecret.trim();
    return {
      urls: normalizedUrls,
      authMode: "hmac",
      ...(sharedSecret ? { sharedSecret } : {}),
      ...(cur.clearSecret && !sharedSecret ? { clearSecret: true } : {}),
    };
  }
  const username = cur.username.trim();
  const credential = cur.credential.trim();
  return {
    urls: normalizedUrls,
    authMode: "static",
    ...(username ? { username } : {}),
    ...(credential ? { credential } : {}),
    ...(cur.clearCredential && !credential ? { clearCredential: true } : {}),
  };
}

export function VoiceTurnSettingsSection({ saved, draft, onChange, disabled = false, error }: {
  saved?: VoiceTurnSettings;
  draft?: CallTurnDraft;
  onChange: (next: CallTurnDraft) => void;
  disabled?: boolean;
  error?: string;
}) {
  useI18n();
  const [expanded, setExpanded] = useState(Boolean(saved?.urls.length));
  const cur = draft ?? emptyCallTurnDraft();
  const patch = (p: Partial<CallTurnDraft>) => onChange({ ...cur, ...p });
  const authOptions: SelectOption<VoiceTurnAuthMode>[] = [
    { value: "hmac", label: t("HMAC 临时凭据", "HMAC temporary credentials") },
    { value: "static", label: t("静态用户名与密码", "Static username & credential") },
  ];
  const hasAny = Boolean(saved || cur.urlsText.trim() || cur.sharedSecret || cur.username || cur.credential);

  return (
    <FoldSection
      title={t("高级网络（TURN）", "Advanced network (TURN)")}
      isExpanded={expanded}
      onExpandedChange={setExpanded}
    >
      {expanded && (
        <>
          <FormField
            label={t("TURN 服务器地址", "TURN server URLs")}
            value={cur.urlsText}
            onChange={(urlsText) => patch({ urlsText })}
            multiline
            rows={2}
            code
            mono
            placeholder="turns:turn.example.com:5349?transport=tcp"
            errorMessage={error}
            isDisabled={disabled}
          />
          <SelectField
            label={t("认证方式", "Authentication")}
            value={cur.authMode}
            options={authOptions}
            isDisabled={disabled}
            onChange={(authMode) => patch({ authMode })}
          />
          {cur.authMode === "hmac" ? (
            <SecretField
              label={t("共享密钥", "Shared secret")}
              value={cur.sharedSecret}
              hasSaved={saved?.hasSecret}
              cleared={cur.clearSecret}
              isDisabled={disabled}
              onChange={(sharedSecret) => patch({ sharedSecret, clearSecret: false })}
              onClear={() => patch({ sharedSecret: "", clearSecret: true })}
              onUndoClear={() => patch({ clearSecret: false })}
            />
          ) : (
            <div className="kulo-form-grid">
              <FormField
                label={t("用户名", "Username")}
                value={cur.username}
                code
                isDisabled={disabled}
                onChange={(username) => patch({ username })}
              />
              <SecretField
                label={t("凭据密码", "Credential")}
                value={cur.credential}
                hasSaved={saved?.hasCredential}
                cleared={cur.clearCredential}
                isDisabled={disabled}
                onChange={(credential) => patch({ credential, clearCredential: false })}
                onClear={() => patch({ credential: "", clearCredential: true })}
                onUndoClear={() => patch({ clearCredential: false })}
              />
            </div>
          )}
          {hasAny && (
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" isDisabled={disabled} onPress={() => onChange(emptyCallTurnDraft())}>
                {t("清除 TURN 配置", "Clear TURN settings")}
              </Button>
            </div>
          )}
        </>
      )}
    </FoldSection>
  );
}
