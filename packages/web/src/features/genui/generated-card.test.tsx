import { renderToStaticMarkup } from "react-dom/server";
import { getUiSpecFields, type UiActionInput, type UiCardSnapshot, type UiSpec } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { cardAdjustmentDraft, cardValueSummary } from "./card-value-summary";
import {
  cardInitialValues, createCardDraft, GeneratedCard, hasDraftConflict, isDefiniteActionRejection,
  readCardDraft, reconcileCardDraft, writeCardDraft, type DraftStorage,
} from "./generated-card";

const onAction = async () => { throw new Error("SSR must not submit"); };

function sampleCard(cardId = "render-test"): UiCardSnapshot {
  return {
    cardId, schemaVersion: 1, catalogVersion: 1, revision: 1, title: "选择照明方案", status: "ready",
    originConversationId: 1, committedState: {},
    actions: [{ id: "server-issued-action", label: "采用方案", kind: "submit", fields: [{ name: "plan", label: "方案", type: "enum", required: true, options: ["warm", "focus"] }] }],
    spec: {
      root: "root",
      state: { values: { plan: "warm" } },
      elements: {
        root: { type: "Card", props: { title: "选择照明方案" }, children: ["content"] },
        content: { type: "Stack", props: {}, children: ["choice", "preview", "submit"] },
        choice: { type: "Choice", props: { field: "plan", label: "照明方案", required: true, options: [{ value: "warm", label: "温暖", description: "柔和照明" }, { value: "focus", label: "专注" }] } },
        preview: { type: "Text", props: { field: "plan" } },
        submit: { type: "Button", props: { actionId: "server-issued-action", label: "采用方案" } },
      },
    },
  };
}

describe("GeneratedCard SSR and catalog", () => {
  it("renders controlled fields, offline state, redundant Card stack, implicit buttons, and submitted collapse", () => {
    const html = renderToStaticMarkup(<GeneratedCard card={sampleCard()} onAction={onAction} />);
    for (const token of ["温暖", "柔和照明", "采用方案", "warm</p>", 'role="radiogroup"', 'aria-label="收起卡片内容：选择照明方案"']) expect(html).toContain(token);
    expect(html).not.toContain("kulo-genui-section");
    expect(html.match(/>采用方案<\/button>/g)).toHaveLength(1);

    const offline = renderToStaticMarkup(<GeneratedCard card={sampleCard()} onAction={onAction} isConnected={false} />);
    expect(offline).toContain("离线 · 输入已保留");
    expect(offline).toMatch(/<button[^>]*disabled[^>]*>采用方案<\/button>/);

    const stacked = sampleCard();
    stacked.spec = { root: "root", elements: { root: { type: "Card", props: { title: stacked.title }, children: ["name", "count"] }, name: { type: "TextField", props: { field: "name", label: "名称" } }, count: { type: "NumberField", props: { field: "count", label: "数量" } } } };
    stacked.actions = [{ id: "submit", kind: "submit", label: "确认", fields: getUiSpecFields(stacked.spec) }];
    expect(renderToStaticMarkup(<GeneratedCard card={stacked} onAction={onAction} />)).toContain('class="kulo-genui-stack"');

    const implicit = sampleCard();
    implicit.spec.elements.content.children = ["choice", "preview"];
    delete implicit.spec.elements.submit;
    expect(renderToStaticMarkup(<GeneratedCard card={implicit} onAction={onAction} isConnected={false} />).match(/>采用方案<\/button>/g)).toHaveLength(1);

    const submitted: UiCardSnapshot = { ...sampleCard(), revision: 2, status: "submitted", committedState: { plan: "focus" }, resultSummary: "已将选择发送给 Agent" };
    const doneHtml = renderToStaticMarkup(<GeneratedCard card={submitted} onAction={onAction} onAdjust={() => undefined} />);
    for (const token of ["已提交", "已将选择发送给 Agent", "专注", 'aria-expanded="false"', "以此调整"]) expect(doneHtml).toContain(token);
  });

  it("renders read-only, selectable, paged tables, full catalog, code disclosure, and safe fallbacks", () => {
    const preview: UiCardSnapshot = { ...sampleCard("cmp"), actions: [], spec: { root: "t", elements: { t: { type: "Table", props: { columns: [{ key: "name", label: "方案" }], rows: [{ name: "方案一" }], caption: "方案对比" } } } } };
    expect(renderToStaticMarkup(<GeneratedCard card={preview} onAction={onAction} />)).toContain("预览");
    preview.spec.elements.t.props.rows = [];
    expect(renderToStaticMarkup(<GeneratedCard card={preview} onAction={onAction} />)).toContain("暂无数据");

    const multiSpec: UiSpec = { root: "t", state: { values: { sel: ["a", "b"] } }, elements: { t: { type: "Table", props: { field: "sel", selectionMode: "multiple", rowKey: "id", columns: [{ key: "name", label: "方案" }], rows: [{ id: "a", name: "方案甲" }, { id: "b", name: "方案乙" }], caption: "方案" } } } };
    const multiCard: UiCardSnapshot = { ...sampleCard("multi"), spec: multiSpec, actions: [{ id: "s", label: "提交所选", kind: "submit", fields: getUiSpecFields(multiSpec) }] };
    const multiHtml = renderToStaticMarkup(<GeneratedCard card={multiCard} onAction={onAction} />);
    expect(multiHtml.match(/aria-selected="true"/g)).toHaveLength(2);
    expect(multiHtml).toContain("选择本页全部行");
    expect(renderToStaticMarkup(<GeneratedCard card={{ ...multiCard, status: "submitted", committedState: { sel: ["a", "b"] } }} onAction={onAction} />)).toContain("方案甲、方案乙");

    const allSpec: UiSpec = {
      root: "stack",
      state: { values: { name: "客厅", budget: 300, mode: "auto" } },
      elements: {
        stack: { type: "Stack", props: {}, children: ["grid", "chip", "text", "number", "select", "slider", "sw", "chk", "tabs", "disc", "tbl", "chart", "media", "code", "submit"] },
        grid: { type: "Grid", props: { columns: 2 }, children: ["metric", "desc"] },
        metric: { type: "Metric", props: { label: "预算", field: "budget", unit: "元" } },
        desc: { type: "Text", props: { text: "方案预览", tone: "muted" } },
        chip: { type: "Chip", props: { text: "可调整", tone: "accent", variant: "soft" } },
        text: { type: "TextField", props: { field: "name", label: "名称", multiline: true } },
        number: { type: "NumberField", props: { field: "budget", label: "预算", min: 0 } },
        select: { type: "Select", props: { field: "mode", label: "模式", options: [{ value: "auto", label: "自动" }] } },
        slider: { type: "Slider", props: { field: "level", label: "亮度", min: 0, max: 100 } },
        sw: { type: "Switch", props: { field: "active", label: "启用" } },
        chk: { type: "Checkbox", props: { field: "save", label: "保存方案" } },
        tabs: { type: "Tabs", props: { tabs: [{ id: "a", label: "预览" }, { id: "b", label: "详情" }] }, children: ["ta", "tb"] },
        ta: { type: "Text", props: { text: "第一组内容" } },
        tb: { type: "Text", props: { text: "第二组内容" } },
        disc: { type: "Disclosure", props: { title: "更多参数", defaultExpanded: true }, children: ["det"] },
        det: { type: "Text", props: { text: "展开的内容" } },
        tbl: { type: "Table", props: { columns: [{ key: "name", label: "方案" }], rows: Array.from({ length: 10 }, (_, i) => ({ name: `方案${i}` })), caption: "多页方案" } },
        chart: { type: "Chart", props: { type: "line", data: [{ label: "一月", value: 25 }, { label: "二月", value: 40 }], label: "数据趋势" } },
        media: { type: "Media", props: { assetId: "authorized-asset", alt: "图片预览" } },
        code: { type: "Code", props: { code: "const value = 1;", language: "typescript", fileName: "scene.ts" } },
        submit: { type: "Button", props: { actionId: "server-issued-action" } },
      },
    };
    const allCard: UiCardSnapshot = { ...sampleCard("all"), spec: allSpec, actions: [{ id: "server-issued-action", label: "提交参数", kind: "submit", fields: getUiSpecFields(allSpec) }] };
    const allHtml = renderToStaticMarkup(<GeneratedCard card={allCard} onAction={onAction} renderMedia={({ assetId }) => <span>授权媒体：{assetId}</span>} />);
    for (const token of ["300", "第一组内容", "展开的内容", "数据趋势", "授权媒体：authorized-asset", "scene.ts", 'data-wide="true"', "card--secondary", "textarea--primary", "number-field--primary", "select--primary", "search-field--primary"]) {
      expect(allHtml).toContain(token);
    }
    expect(allHtml).not.toContain("const value = 1;");

    expect(renderToStaticMarkup(<GeneratedCard card={{ ...sampleCard(), catalogVersion: 99 } as unknown as UiCardSnapshot} onAction={onAction} />)).toContain("此卡片暂不支持显示");
    const bad = sampleCard();
    bad.spec.elements.submit.type = "UnknownWidget" as never;
    const escaped = renderToStaticMarkup(<GeneratedCard card={bad} onAction={onAction} fallbackText={"原文\n<script>alert(1)</script>"} />);
    expect(escaped).toContain("原文\n&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(escaped).not.toContain("<script>");
  });
});

describe("card drafts and adjustment summary", () => {
  const storage = (val: string | null): DraftStorage => ({ getItem: () => val, setItem: (_k, n) => { val = n; } });
  const draftCard = (cardId = "draft-test"): UiCardSnapshot => ({
    ...sampleCard(cardId),
    actions: [],
    spec: {
      root: "root",
      state: { values: { brightness: 50 } },
      elements: {
        root: { type: "Stack", props: {}, children: ["level", "enabled"] },
        level: { type: "Slider", props: { field: "brightness", label: "亮度", min: 10, max: 100 } },
        enabled: { type: "Switch", props: { field: "enabled", label: "启用" } },
      },
    },
  });

  it("tracks defaults, conflicts, pending recovery, secret redaction, and visible value summaries", () => {
    const snap = draftCard();
    expect(cardInitialValues(snap)).toEqual({ brightness: 50, enabled: false });
    const dirty = { ...createCardDraft(snap), values: { brightness: 35 }, dirty: true };
    const updated = { ...snap, revision: 2, committedState: { brightness: 90 } };
    expect(reconcileCardDraft(dirty, updated)).toEqual(dirty);
    expect(hasDraftConflict(dirty, updated)).toBe(true);
    expect(reconcileCardDraft(createCardDraft(snap), updated).values.brightness).toBe(90);

    const pendSnap = draftCard("restore-pending");
    const pending: UiActionInput = { cardId: pendSnap.cardId, actionId: "a", commandId: "c1", revision: 1, values: { brightness: 35 } };
    expect(readCardDraft(pendSnap, storage(JSON.stringify({ ...createCardDraft(pendSnap), values: pending.values, dirty: true, pending }))).draft.pending).toEqual(pending);
    expect(readCardDraft(draftCard("broken"), storage("{")).storageError).toBeTruthy();

    const priv = draftCard("private-draft");
    const privPending: UiActionInput = { cardId: priv.cardId, actionId: "save", commandId: "pc", revision: 1, values: { note: "密码：fixture-password-123", apiKey: "fixture-plain-key" } };
    let persisted = "";
    const target: DraftStorage = { getItem: () => persisted, setItem: (_k, v) => { persisted = v; } };
    expect(writeCardDraft(priv.cardId, { ...createCardDraft(priv), values: privPending.values, dirty: true, pending: privPending }, target)).toBe("敏感输入仅保留在当前窗口");
    expect(persisted).not.toContain("fixture-password-123");
    expect(persisted).not.toContain("fixture-plain-key");
    expect(JSON.parse(persisted).pending).toBeUndefined();
    expect(readCardDraft(priv).draft.pending).toEqual(privPending);

    expect(isDefiniteActionRejection({ status: 409 })).toBe(true);
    expect(isDefiniteActionRejection({ status: 408 })).toBe(false);
    expect(isDefiniteActionRejection({ status: 503 })).toBe(false);

    const summaryCard: UiCardSnapshot = {
      ...sampleCard("sum"), title: "照明偏好", status: "submitted",
      spec: {
        root: "r",
        elements: {
          r: { type: "Stack", props: {}, children: ["p", "m", "c"] },
          p: { type: "Choice", props: { field: "plan", label: "方案", options: [{ value: "warm", label: "温暖" }] } },
          m: { type: "Switch", props: { field: "maint", label: "便于维护" } },
          c: { type: "NumberField", props: { field: "count", label: "数量" } },
        },
      },
    };
    expect(cardAdjustmentDraft(summaryCard, { plan: "warm", maint: false, count: 0 })).toBe("调整「照明偏好」\n方案：温暖\n便于维护：否\n数量：0");
    const tbl: UiCardSnapshot = {
      ...summaryCard,
      spec: { root: "t", elements: { t: { type: "Table", props: { caption: "灯具", field: "sel", selectionMode: "multiple", rowKey: "id", columns: [{ key: "name", label: "名称" }], rows: [{ id: "a", name: "筒灯" }, { id: "b", name: "射灯" }] } } } },
    };
    expect(cardValueSummary(tbl, { sel: ["b", "a"] })).toEqual([{ name: "sel", label: "灯具", display: "射灯、筒灯" }]);
  });
});
