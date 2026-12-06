import { translate as t } from "../../kulo-i18n";

export async function copyDeviceTextWhenReady(value: Promise<string>, signal?: AbortSignal): Promise<void> {
  if (typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function") {
    const blob = value.then((s) => new Blob([s], { type: "text/plain" }));
    const write = navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    if (await Promise.all([blob, write]).then(() => true, () => blob.then(() => false))) return;
  }
  const text = await value;
  signal?.throwIfAborted();
  return copyDeviceText(text);
}
export async function copyDeviceText(value: string): Promise<void> {
  if (typeof navigator.clipboard?.writeText === "function") return navigator.clipboard.writeText(value);
  const prev = document.activeElement;
  const el = document.body.appendChild(Object.assign(document.createElement("textarea"), { value, tabIndex: -1 }));
  el.setAttribute("aria-hidden", "true");
  el.style.cssText = "position:fixed;opacity:0";
  el.select();
  try {
    if (!document.execCommand("copy")) throw new Error(t("自动复制不可用，请选中内容复制", "Automatic copying is unavailable. Select the content and copy it."));
  } finally {
    el.remove();
    if (prev instanceof HTMLElement) prev.focus({ preventScroll: true });
  }
}
