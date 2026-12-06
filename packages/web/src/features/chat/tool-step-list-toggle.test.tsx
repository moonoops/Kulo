import { isValidElement, type ComponentProps } from "react";
import { Disclosure } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findElements, renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { ChatToolStepList, type ChatToolCallItem } from "./conversation-message-row";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
beforeEach(() => resetReactHarness());
afterEach(() => resetReactHarness());
const rd = (id: string, name: string, targetLabel: string): ChatToolCallItem => ({
  id, name, argsSummary: "{}", actionMeta: { category: "read", labelKey: name, targetLabel, status: "ok" },
});

it("toggles read group across writes", () => {
  const reads = [rd("c1", "web_search", "Kulo"), rd("c2", "web_fetch", "example.com"), rd("c3", "read", "app.ts")];
  const disc = (toolCalls: readonly ChatToolCallItem[]) =>
    findElements<ComponentProps<typeof Disclosure>>(renderWithHooks(() => ChatToolStepList({ toolCalls, language: "zh-CN" })), Disclosure);
  const d1 = disc(reads);
  expect([d1.length, d1[0]!.props.isExpanded]).toEqual([1, false]);
  d1[0]!.props.onExpandedChange?.(true);
  expect(disc(reads)[0]!.props.isExpanded).toBe(true);
  const w: ChatToolCallItem = { id: "w1", name: "bash", argsSummary: "{}", actionMeta: { category: "write", labelKey: "bash", status: "running" } };
  const d2 = disc([...reads, w]);
  expect([d2.length, d2[0]!.props.isExpanded]).toEqual([1, true]);
  d2[0]!.props.onExpandedChange?.(false);
  expect(disc(reads)[0]!.props.isExpanded).toBe(false);
});
