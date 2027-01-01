import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { toast } from "@heroui/react";
import { readStored } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { listenAll } from "../chat/message-motion";

export interface PaneBounds { min: number; max: number }
type Side = "start" | "end" | "top";

export function clampPaneSize(size: number, bounds: PaneBounds) {
  const min = Math.round(bounds.min);
  return Math.max(min, Math.min(Math.round(bounds.max), Math.round(size)));
}

export function usePanePreference(key: string) {
  const { t } = useI18n();
  const [value, setValue] = useState(() => {
    const raw = readStored<unknown>(key, null);
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
  });
  function save(next: number | null) {
    setValue(next);
    try {
      if (next === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next));
    } catch {
      toast.warning(t("无法保存分栏大小，刷新后将恢复。", "Could not save the layout. Changes will reset on reload."));
    }
  }
  return [value, save] as const;
}

function direction(side: Side, rtl: boolean) {
  if (side === "top") return 1;
  return (side === "start") !== rtl ? 1 : -1;
}

export function stepPaneSize(size: number, key: string, shift: boolean, bounds: PaneBounds, side: Side, rtl = false) {
  const sign = direction(side, rtl);
  const delta = (shift ? 64 : 24) * sign;
  if (key === (side === "top" ? "ArrowUp" : "ArrowLeft")) return clampPaneSize(size - delta, bounds);
  if (key === (side === "top" ? "ArrowDown" : "ArrowRight")) return clampPaneSize(size + delta, bounds);
  if (key === "Home") return sign > 0 ? bounds.min : bounds.max;
  if (key === "End") return sign > 0 ? bounds.max : bounds.min;
  return key === "Enter" ? "reset" : null;
}

interface PaneResizerProps {
  side: Side; paneId: string; label: string; collapsed?: boolean;
  size: number; bounds: PaneBounds; resizing: boolean;
  onPreview: (size: number | null) => void;
  onChange: (size: number | null) => void;
}

export function PaneResizer(props: PaneResizerProps) {
  const { side, paneId, label, collapsed = false, size, bounds, onPreview, onChange } = props;
  const horizontal = side === "top";
  const disabled = collapsed || bounds.min >= bounds.max;
  const live = useRef(props);
  live.current = props;
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (disabled) cancel.current?.();
    return () => cancel.current?.();
  }, [disabled]);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0 || cancel.current) return;
    event.preventDefault();
    const { currentTarget: target, pointerId } = event;
    const origin = horizontal ? event.clientY : event.clientX;
    const sign = direction(side, getComputedStyle(target).direction === "rtl");
    target.setPointerCapture?.(pointerId);
    let next = size;
    function finish(commit: boolean) {
      cleanup();
      cancel.current = null;
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
      live.current.onPreview(null);
      if (commit && next !== size && !target.closest("[inert]")) live.current.onChange(clampPaneSize(next, live.current.bounds));
    }
    const cleanup = listenAll([
      [window, "pointermove", ((e: globalThis.PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        const delta = (horizontal ? e.clientY : e.clientX) - origin;
        next = clampPaneSize(size + sign * delta, live.current.bounds);
        live.current.onPreview(next);
      }) as EventListener],
      [window, "pointerup", ((e: globalThis.PointerEvent) => { if (e.pointerId === pointerId) finish(true); }) as EventListener],
      [window, "pointercancel", ((e: globalThis.PointerEvent) => { if (e.pointerId === pointerId) finish(false); }) as EventListener],
      [window, "blur", () => finish(false)],
      [document, "keydown", ((e: globalThis.KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }) as EventListener, true],
    ]);
    cancel.current = () => finish(false);
    onPreview(size);
  }

  function step(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || cancel.current) return;
    const next = stepPaneSize(size, event.key, event.shiftKey, bounds, side, getComputedStyle(event.currentTarget).direction === "rtl");
    if (next === null) return;
    event.preventDefault();
    onChange(next === "reset" ? null : next);
  }

  return <div role="separator" aria-orientation={horizontal ? "horizontal" : "vertical"} aria-label={label}
    aria-controls={paneId} aria-valuemin={bounds.min} aria-valuemax={bounds.max} aria-valuenow={size}
    aria-hidden={collapsed || undefined} inert={collapsed} tabIndex={disabled ? -1 : 0}
    aria-disabled={disabled || undefined} data-collapsed={collapsed} data-side={side} data-resizing={props.resizing || undefined}
    className={horizontal ? "kulo-sidebar-resizer" : "kulo-workbench-resizer"}
    onPointerDown={start} onKeyDown={step} onDoubleClick={() => { if (!disabled) onChange(null); }} />;
}
