import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect } from "vitest";

export const renderHtml = (node: ReactNode): string => renderToStaticMarkup(node);

export function expectContains(html: string, ...items: string[]): void {
  for (const item of items) expect(html).toContain(item);
}

export function expectLacks(html: string, ...items: string[]): void {
  for (const item of items) expect(html).not.toContain(item);
}

export function buttonTag(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.match(new RegExp(`<button\\b[^>]*aria-label="${escaped}"[^>]*>`))?.[0] ?? "";
}
