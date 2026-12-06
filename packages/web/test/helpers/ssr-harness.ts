import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect } from "vitest";

export const renderHtml = (node: ReactNode): string => renderToStaticMarkup(node);
export { renderHtml as ssr };

export function expectContains(html: string, ...items: string[]): void {
  for (const item of items) expect(html).toContain(item);
}

export function expectLacks(html: string, ...items: string[]): void {
  for (const item of items) expect(html).not.toContain(item);
}

export function has(
  html: string,
  present: readonly string[],
  absent: readonly string[] = [],
): void {
  for (const item of present) expect(html).toContain(item);
  for (const item of absent) expect(html).not.toContain(item);
}

export function buttonTag(html: string, label: string): string {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    html.match(new RegExp(`<button\\b[^>]*aria-label="${esc}"[^>]*>`))?.[0] ??
    html.match(new RegExp(`<button\\b[^>]*>${esc}</button>`))?.[0] ??
    ""
  );
}
export { buttonTag as btn };

export function bDis(html: string, label: string): boolean {
  return /\sdisabled(?:=|\s|>)/.test(buttonTag(html, label));
}

export function ord(text: string, ...items: string[]): void {
  for (let i = 1; i < items.length; i++) {
    expect(text.indexOf(items[i - 1]!)).toBeLessThan(text.indexOf(items[i]!));
  }
}

export function cnt(html: string, pattern: RegExp, count: number): void {
  expect(html.match(pattern) ?? []).toHaveLength(count);
}
