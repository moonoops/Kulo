import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  getUiSpecFields, getUiTableRowIds, UI_COMPONENT_SCHEMAS, UiActionDefinitionSchema, UiCardSnapshotSchema,
  validateUiActionValues, validateUiCardInput, validateUiValues, type UiCardInput,
} from "@kulo/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { KuloUiCards } from "../../../../hub/src/ui-cards";
import {
  buildTableCsv, keyedTableRows, selectedTableIds, tableCsvFileName, tableSelectionValue, tableView, type DataRow,
} from "./data-views";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

describe("table CSV export", () => {
  it("quotes special chars, preserves types, includes extra columns, and builds filenames", () => {
    expect(buildTableCsv([{ key: "name", label: '名称,"备注"' }], [{ name: '中文,\r\n含"引号"' }]))
      .toBe('"名称,""备注"""\r\n"中文,\r\n含""引号"""\r\n');
    const cols = ["number", "yes", "no", "empty", "absent"].map((k) => ({ key: k, label: k }));
    expect(buildTableCsv(cols, [{ number: -12.5, yes: true, no: false, empty: null }]))
      .toBe('"number","yes","no","empty","absent"\r\n"-12.5","true","false","",""\r\n');

    const rows: DataRow[] = Array.from({ length: 100 }, (_, i) => ({ index: i, name: `行${i}`, source: `原始${i}` }));
    const lines = buildTableCsv([{ key: "name", label: "名称" }], rows).split("\r\n");
    expect(lines).toHaveLength(102);
    expect(lines[0]).toBe('"名称","index","source"');
    expect(lines[100]).toBe('"行99","99","原始99"');

    expect([tableCsvFileName("方案对比"), tableCsvFileName("A/B:C\nD"), tableCsvFileName("  ... "), tableCsvFileName()])
      .toEqual(["方案对比.csv", "A_B_C_D.csv", "数据表.csv", "数据表.csv"]);
  });

  it.each(["=1+2", "+SUM(1,2)", "-1+2", "@SUM(A1:A2)", " =1", "\t=1", "\r=1", "\n=1", "\u0000=1", "\ufeff=1", "\u200b=1", "＝1+2", "＋1", "－1", "＠SUM(A1)"])(
    "keeps formula text literal: %j",
    (value) => {
      expect(buildTableCsv([{ key: "text", label: "=SUM(A1)" }], [{ text: value }]))
        .toBe(`"\t=SUM(A1)"\r\n"\t${value.replaceAll('"', '""')}"\r\n`);
    },
  );
});

describe("table state and selection validation", () => {
  const tableCard = (mode: "single" | "multiple" = "single", rowKey?: string): UiCardInput => ({
    title: "方案对比",
    actions: [{ id: "confirm", label: "采用", kind: "submit" }],
    spec: {
      root: "table",
      elements: {
        table: {
          type: "Table",
          props: {
            columns: [{ key: "name", label: "方案" }, { key: "price", label: "价格" }],
            rows: rowKey ? [{ id: "a", name: "方案甲", price: 20 }, { id: "b", name: "方案乙", price: 10 }] : [{ name: "方案甲", price: 20 }, { name: "方案乙", price: 10 }],
            field: "selected",
            selectionMode: mode,
            ...(rowKey ? { rowKey } : {}),
            caption: "方案",
          },
        },
      },
    },
  });

  it("validates single/multiple selection, row keys, and 100-row tables", () => {
    const single = validateUiCardInput(tableCard());
    const fields = getUiSpecFields(single.spec);
    expect(fields).toEqual([{ name: "selected", label: "方案", type: "enum", options: ["0", "1"] }]);
    const action = { ...single.actions[0]!, fields };
    expect(validateUiActionValues(action, {})).toEqual({ success: true, data: {} });
    expect(validateUiActionValues(action, { selected: "99" })).toMatchObject({ success: false });

    const multiFields = getUiSpecFields(validateUiCardInput(tableCard("multiple", "id")).spec);
    expect(validateUiValues(multiFields, { selected: ["b", "a"] })).toEqual({ selected: ["b", "a"] });
    expect(() => validateUiValues(multiFields, { selected: ["a", "a"] })).toThrow();

    const big = tableCard("multiple");
    big.spec.elements.table!.props.rows = Array.from({ length: 100 }, (_, i) => ({ name: `方案${i}`, price: i }));
    const bigAct = UiActionDefinitionSchema.parse({ ...big.actions[0], fields: getUiSpecFields(validateUiCardInput(big).spec) });
    expect(validateUiActionValues(bigAct, { selected: Array.from({ length: 100 }, (_, i) => String(i)) })).toMatchObject({ success: true });
    expect(UI_COMPONENT_SCHEMAS.Choice.safeParse({ field: "c", options: Array.from({ length: 41 }, (_, i) => ({ value: String(i), label: String(i) })) }).success).toBe(false);

    for (const badRows of [[], [{ name: "x", price: 1 }], [{ id: "a" }, { id: "a" }], [{ id: 1 }, { id: "1" }], [{ id: null }], [{ id: " " }]]) {
      const inp = tableCard("single", "id");
      inp.spec.elements.table!.props.rows = badRows;
      expect(() => validateUiCardInput(inp)).toThrow();
    }
    expect(getUiTableRowIds({ rows: [{ id: 0 }, { id: "a" }], rowKey: "id" })).toEqual(["0", "a"]);
  });

  it("preserves selections across sort, pagination, and filter views and rejects malformed IDs", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `方案${i}`, price: 12 - i }));
    const cols = [{ key: "name", label: "方案" }, { key: "price", label: "价格" }];
    const keyed = keyedTableRows(rows);
    const ids = keyed.map((r) => r.id);
    const sort = { column: "price", direction: "ascending" } as const;
    const p1 = tableView(keyed, cols, "", sort, 1, 4);
    expect(p1.rows.map((r) => r.id)).toEqual(["11", "10", "9", "8"]);
    const s1 = tableSelectionValue(new Set(["10"]), "multiple", ids, p1.rows.map((r) => r.id), undefined);
    const p2 = tableView(keyed, cols, "", sort, 2, 4);
    const s2 = tableSelectionValue(new Set(["6"]), "multiple", ids, p2.rows.map((r) => r.id), s1);
    expect(s2).toEqual(["6", "10"]);
    const filt = tableView(keyed, cols, "方案1", sort, 1, 4);
    const allVis = tableSelectionValue("all", "multiple", ids, filt.rows.map((r) => r.id), s2);
    expect(allVis).toEqual(["1", "6", "10", "11"]);
    const cleared = tableSelectionValue(new Set(), "multiple", ids, filt.rows.map((r) => r.id), allVis);
    expect(selectedTableIds(cleared, "multiple", ids)).toEqual(["6"]);
    expect(() => tableSelectionValue(new Set(["unknown"]), "multiple", ["0"], ["0"], [])).toThrow();
    expect(() => tableSelectionValue(new Set(["0", "1"]), "single", ["0", "1"], ["0", "1"], null)).toThrow();
    expect(tableView([], cols, "", undefined, 5, 8)).toMatchObject({ rows: [], total: 0, page: 1, pageCount: 1 });
  });
});

describe("durable table selection actions", () => {
  it.each(["single", "multiple"] as const)("admits %s row IDs and rejects forged IDs via KuloUiCards", async (mode) => {
    const provider = fauxProvider({ provider: "openai", models: [{ id: "table-test" }] });
    provider.setResponses([() => fauxAssistantMessage([fauxText("已收到所选行。")])]);
    const models = createModels();
    models.setProvider(provider.provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry(), identity: { attribution: null } }, BACKGROUND_CONTEXT);
    cleanup.push(() => harness.close(BACKGROUND_CONTEXT));
    const conv = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "openai", modelId: "table-test" }, extensions: [], thinkingLevel: "off" } });
    const service = new KuloUiCards({ harness });
    const source = { conversationId: Number(conv.id), callId: "table-publication" };
    const card = await service.show({
      title: "选择对比结果",
      actions: [{ id: "confirm", label: "采用", kind: "submit" }],
      spec: {
        root: "table",
        elements: {
          table: {
            type: "Table",
            props: {
              field: "selected", selectionMode: mode, rowKey: "id", caption: "方案",
              columns: [{ key: "name", label: "方案" }],
              rows: Array.from({ length: 100 }, (_, i) => ({ id: `scheme-${i}`, name: `方案${i}` })),
            },
          },
        },
      },
    }, source);
    const action = card.actions[0]!;
    const baseCmd = { cardId: card.cardId, revision: card.revision, actionId: action.id };
    await expect(service.submit({ ...baseCmd, commandId: "bad", values: { selected: mode === "multiple" ? ["forged"] : "forged" } }, source))
      .rejects.toMatchObject({ code: "invalid_ui_values" });
    const values = { selected: mode === "multiple" ? Array.from({ length: 100 }, (_, i) => `scheme-${i}`) : "scheme-99" };
    const receipt = await service.submit({ ...baseCmd, commandId: "ok", values }, source);
    expect(receipt).toMatchObject({ status: "submitted", card: { committedState: values } });
    expect(UiCardSnapshotSchema.safeParse(receipt.card).success).toBe(true);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const history = JSON.stringify((await conv.context(BACKGROUND_CONTEXT)).messages);
    expect(history).toContain("kulo.ui.action");
    expect(history).toContain("scheme-99");
  });
});
