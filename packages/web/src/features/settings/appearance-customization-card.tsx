import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button, Card } from "@heroui/react";
import {
  appearanceCustomizationVariables, appearanceFontStack, validateAppearanceCustomization, validateAppearanceFontFamily,
  type AppearanceCustomization, type AppearanceFontRole,
} from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { getAppearanceCustomization, previewAppearanceCustomization, saveAppearanceCustomizationProposal } from "../../kulo-appearance";
import { composerPlaceholder } from "../../kulo-composer";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";

export interface AppearanceCustomizationCardProps {
  proposal: AppearanceCustomization; expectedCurrent?: AppearanceCustomization | null;
  disabled?: boolean; historical?: boolean; applied?: boolean;
  onApply: (proposal: AppearanceCustomization) => Promise<boolean | void>;
  onCancel?: () => Promise<boolean | void>; onUndo?: () => Promise<boolean | void>;
}
export type AppearanceFontAvailability = "built-in" | "available" | "fallback" | "unknown";

const GENERICS = new Set(["system-ui", "sans-serif", "serif", "monospace", "ui-sans-serif", "ui-serif", "ui-monospace"]);
const ROLES: ReadonlyArray<readonly [AppearanceFontRole, string, string]> = [
  ["ui", "界面字体", "Interface font"], ["chat", "对话字体", "Chat font"], ["code", "代码字体", "Code font"],
];
const AVAIL_LABELS: Record<AppearanceFontAvailability, readonly [string, string]> = {
  "built-in": ["浏览器内置", "Browser default"], available: ["可用", "Available"],
  fallback: ["未检测到，使用后备字体", "Not detected; using fallback"], unknown: ["尚未确认可用性", "Availability unconfirmed"],
};
const P = "kulo-appearance-customization-preview";

export function detectAppearanceFont(family: string, doc: Document = document): AppearanceFontAvailability {
  const clean = validateAppearanceFontFamily(family);
  if (GENERICS.has(clean)) return "built-in";
  if (typeof doc.fonts?.check !== "function") return "unknown";
  const name = JSON.stringify(clean);
  if (!doc.fonts.check(`14px ${name}`, "中文 Aa 123")) return "fallback";
  const ctx = doc.createElement("canvas").getContext("2d");
  if (!ctx) return "unknown";
  const sample = "Kulo 中文阅读 AaBb 0123456789";
  for (const fb of ["monospace", "serif", "sans-serif"]) {
    ctx.font = `14px ${fb}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `14px ${name}, ${fb}`;
    if (Math.abs(ctx.measureText(sample).width - base) > 0.1) return "available";
  }
  return "fallback";
}

export function AppearanceCustomizationCard(props: AppearanceCustomizationCardProps) {
  useI18n();
  const checked = useMemo(() => {
    try { return { value: validateAppearanceCustomization(props.proposal) }; }
    catch (c) { return { error: c instanceof Error ? c.message : t("外观方案无效。", "Invalid appearance proposal.") }; }
  }, [props.proposal]);
  return checked.value ? <ValidCard {...props} proposal={checked.value} /> : <StatusAlert status="danger">{checked.error}</StatusAlert>;
}

function ValidCard({
  proposal, expectedCurrent, disabled = false, historical = false, applied = false, onApply, onCancel, onUndo,
}: AppearanceCustomizationCardProps) {
  useI18n();
  const sig = JSON.stringify(proposal);
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [previewing, setPreviewing] = useState(false);
  const [status, setStatus] = useState<"idle" | "saved" | "acked">(() => (JSON.stringify(getAppearanceCustomization()) === sig ? "saved" : "idle"));
  const [fonts, setFonts] = useState<Partial<Record<AppearanceFontRole, AppearanceFontAvailability>>>({});
  const original = useRef(expectedCurrent === undefined ? getAppearanceCustomization() : expectedCurrent);
  const act = useAsyncAction(async (work: () => Promise<boolean | void>, failMsg: string) => {
    if (await work() === false) throw new Error(failMsg);
  });
  const savedLocally = status === "saved";
  const completed = !historical && (applied || status === "acked");
  const blocked = disabled || act.busy || historical;

  useEffect(() => (previewing && !completed && !historical && !disabled ? previewAppearanceCustomization(proposal, mode) : undefined),
    [previewing, mode, sig, completed, historical, disabled]);
  useEffect(() => {
    setFonts(Object.fromEntries(ROLES.map(([role]) => {
      try { return [role, detectAppearanceFont(proposal.fonts[role])]; }
      catch { return [role, "unknown"]; }
    })));
  }, [sig]);

  const apply = () => void act.run(async () => {
    saveAppearanceCustomizationProposal(proposal, expectedCurrent === undefined ? original.current : expectedCurrent);
    setStatus("saved");
    setPreviewing(false);
    const ok = await onApply(proposal);
    if (ok !== false) setStatus("acked");
    return ok;
  }, t("外观已保存在本窗口，回执尚未确认，请重试确认。", "Saved locally. Retry to confirm receipt."));
  const smBtn = (label: string, onPress: () => void, variant?: "primary" | "secondary" | "tertiary" | "ghost", dis?: boolean, pending?: boolean) =>
    <Button size="sm" variant={variant} isDisabled={dis} isPending={pending} onPress={onPress}>{label}</Button>;

  return (
    <Card variant="secondary" className="kulo-appearance-customization-card" aria-label={proposal.name}>
      <Card.Header className="gap-2">
        <Card.Title className="text-sm font-medium">{proposal.name}</Card.Title>
        <div className="flex flex-wrap gap-2" aria-label={t("预览明暗模式", "Preview color mode")}>
          {(["light", "dark"] as const).map((m) => (
            <Button key={m} size="sm" variant={mode === m ? "secondary" : "ghost"} aria-pressed={mode === m} onPress={() => setMode(m)}>
              {m === "light" ? t("浅色", "Light") : t("深色", "Dark")}
            </Button>
          ))}
        </div>
      </Card.Header>
      <Card.Content className="flex min-w-0 flex-col gap-3">
        <div
          className={`${P} text-sm ${mode}`} data-theme={mode}
          style={appearanceCustomizationVariables(proposal, mode) as CSSProperties} aria-label={t("外观预览", "Appearance preview")}
        >
          <span className="font-medium">Kulo</span>
          <div className={`${P}__chat`}>{t("今天想一起做点什么？", "What shall we work on today?")}<br />中文阅读 · English text · 0123456789</div>
          <pre className={`${P}__code text-xs`}>const idea = "Hello, Kulo";</pre>
          <div className={`${P}__input`}>{composerPlaceholder("Kulo")}</div>
          <span className={`${P}__accent`}>{t("发送", "Send")}</span>
        </div>
        <dl className="flex min-w-0 flex-col gap-2 text-xs">
          {ROLES.map(([role, zh, en]) => (
            <div key={role} className="flex min-w-0 flex-wrap justify-between gap-2">
              <dt>{t(zh, en)}</dt>
              <dd className="min-w-0 break-words" style={{ fontFamily: appearanceFontStack(proposal.fonts[role], role) }}>
                {proposal.fonts[role]} · {t(...AVAIL_LABELS[fonts[role] ?? "unknown"])}
              </dd>
            </div>
          ))}
        </dl>
        {act.error && <p className="text-xs text-danger" role="alert">{act.error}</p>}
        {completed && <p className="text-xs" role="status">{t("已应用", "Applied")}</p>}
        {historical && <p className="text-xs text-muted">{t("历史方案", "Historical proposal")}</p>}
      </Card.Content>
      {!historical && (
        <Card.Footer className="kulo-appearance-customization-actions">
          {completed ? (
            onUndo && smBtn(t("恢复原方案", "Restore previous"), () => void act.run(() => onUndo(), t("未能恢复，请重试。", "Could not restore.")), "ghost", blocked)
          ) : <>
            {onCancel && smBtn(t("取消", "Cancel"), () => {
              setPreviewing(false);
              void act.run(() => onCancel(), t("未能取消，请重试。", "Could not cancel. Try again."));
            }, "tertiary", blocked || savedLocally)}
            {smBtn(previewing ? t("退出预览", "Exit preview") : t("全局预览", "Preview in app"), () => setPreviewing((v) => !v), "secondary", blocked || savedLocally)}
            {smBtn(savedLocally ? t("重试确认", "Retry confirmation") : t("应用", "Apply"), apply, undefined, disabled, act.busy)}
          </>}
        </Card.Footer>
      )}
    </Card>
  );
}
