import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button, toast } from "@heroui/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeLocalizedKuloError } from "../../kulo-error";
import { setLanguage } from "../../kulo-i18n";
import { KuloTurnErrorCard } from "./turn-error-card";

const hooks = vi.hoisted(() => ({ state: false }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => [
      hooks.state ?? initial,
      (next: unknown) => {
        hooks.state = Boolean(next);
      },
    ],
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

function findButtons(tree: ReactNode): ReactElement<ComponentProps<typeof Button>>[] {
  const out: ReactElement<ComponentProps<typeof Button>>[] = [];
  const visit = (node: ReactNode) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (node.type === Button) out.push(node as ReactElement<ComponentProps<typeof Button>>);
    visit(node.props.children);
  };
  visit(tree);
  return out;
}

afterEach(() => {
  hooks.state = false;
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("KuloTurnErrorCard safe clipboard copy and ACP recovery actions", () => {
  it("catches rejected clipboard writes and surfaces a danger toast instead of throwing", async () => {
    const dangerSpy = vi.spyOn(toast, "danger").mockImplementation(() => "toast-1");
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(() => Promise.reject(new Error("Clipboard permission denied"))),
      },
    });

    const descriptor = describeLocalizedKuloError({
      reason: "model_error",
      detail: "502 Bad Gateway from upstream provider",
    });

    const tree = KuloTurnErrorCard({
      descriptor,
      modelId: "gemini-4-neon",
      retrying: false,
      onRetry: vi.fn(),
      onOpenModelSettings: vi.fn(),
      onDismiss: vi.fn(),
    });

    const copyButton = findButtons(tree).find((button) =>
      Array.isArray(button.props.children) && button.props.children.includes("复制"),
    );
    expect(copyButton).toBeDefined();

    copyButton!.props.onPress?.({} as never);
    await Promise.resolve();
    await Promise.resolve();

    expect(dangerSpy).toHaveBeenCalledWith("复制失败，请选择文字复制");
  });

  it("shows a danger toast when clipboard API is unavailable", () => {
    setLanguage("en");
    const dangerSpy = vi.spyOn(toast, "danger").mockImplementation(() => "toast-2");
    vi.stubGlobal("navigator", {});

    const descriptor = describeLocalizedKuloError({
      reason: "main_brain_offline",
      detail: "No online Antigravity device.",
      rawMessage: "ECONNREFUSED 127.0.0.1:4190",
    });

    const tree = KuloTurnErrorCard({
      descriptor,
      retrying: false,
      onRetry: vi.fn(),
      onOpenModelSettings: vi.fn(),
      onDismiss: vi.fn(),
    });

    const copyButton = findButtons(tree).find((button) =>
      Array.isArray(button.props.children) && button.props.children.includes("Copy"),
    );
    expect(copyButton).toBeDefined();
    copyButton!.props.onPress?.({} as never);
    expect(dangerSpy).toHaveBeenCalledWith("Copy failed. Select the text to copy it.");
  });

  it("shows Retry and Open Model Settings for quota failures, and hides Retry for isolation failures", () => {
    const quota = describeLocalizedKuloError({
      reason: "main_brain_quota",
      detail: "订阅额度暂时用完。",
    });
    const quotaHtml = renderToStaticMarkup(
      <KuloTurnErrorCard
        descriptor={quota}
        modelId="gemini-4-neon"
        retrying={false}
        onRetry={() => {}}
        onOpenModelSettings={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(quotaHtml).toContain("重试");
    expect(quotaHtml).toContain("前往模型设置");
    expect(quotaHtml).not.toContain("查看原始诊断信息");

    const isolation = describeLocalizedKuloError({
      reason: "main_brain_isolation",
      detail: "安全隔离校验未通过。",
    });
    const isolationHtml = renderToStaticMarkup(
      <KuloTurnErrorCard
        descriptor={isolation}
        modelId="gemini-4-neon"
        retrying={false}
        onRetry={() => {}}
        onOpenModelSettings={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(isolationHtml).not.toContain(">重试<");
    expect(isolationHtml).toContain("前往模型设置");
    expect(isolationHtml).not.toContain("查看原始诊断信息");
  });
});
