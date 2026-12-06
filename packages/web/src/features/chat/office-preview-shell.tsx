import { Button, Spinner } from "@heroui/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { translate as tr } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { ImagePreviewSource, PreviewableImage, PreviewSize } from "./asset-preview";
import { BlobUrlRegistry, normalizeOfficeError, type OfficePreviewError, type ResolvedOfficeImage } from "./office-archive";

export function resetPdfPageScroll(page: Pick<HTMLElement, "scrollTop" | "scrollLeft" | "closest"> | null, prev: number, next: number): void {
  if (!page || prev === next) return;
  for (const el of [page, page.closest<HTMLElement>(".kulo-artifact-live-preview")]) {
    if (el) Object.assign(el, { scrollTop: 0, scrollLeft: 0 });
  }
}

export function usePageScrollReset(el: HTMLElement | null, page: number): void {
  const prev = useRef(page);
  useLayoutEffect(() => {
    resetPdfPageScroll(el, prev.current, page);
    prev.current = page;
  }, [el, page]);
}

export function useElementSize(el: HTMLElement | null): PreviewSize {
  const [size, setSize] = useState<PreviewSize>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, [el]);
  return size;
}

export const PreviewFeedback = ({ error, retryable = true, onRetry, loadingText }: {
  error?: string; retryable?: boolean; onRetry?: () => void; loadingText?: string;
}) => (
  <div className="kulo-artifact-feedback" role={error ? "alert" : "status"}>
    {!error && <Spinner size="sm" />}
    <span>{error ?? loadingText ?? tr("正在加载预览", "Loading preview")}</span>
    {error && retryable && onRetry && <Button size="sm" variant="secondary" onPress={onRetry}>{tr("重试", "Retry")}</Button>}
  </div>
);

export const OfficeNotice = ({ children }: { children: ReactNode }) => (
  <p className="kulo-office-notice m-0 shrink-0 border-t border-separator bg-surface px-4 py-2 text-xs text-muted">{children}</p>
);

const toSrc = (img: ResolvedOfficeImage): ImagePreviewSource => ({ src: img.url, name: img.name, size: img.size });
export function useOfficeLightbox(images?: readonly ResolvedOfficeImage[], onPreviewImage?: (i: PreviewableImage) => void) {
  if (!onPreviewImage) return undefined;
  const gallery = (images ?? []).map(toSrc);
  return (img: ResolvedOfficeImage) => {
    const idx = gallery.findIndex((item) => item.src === img.url);
    onPreviewImage({ ...toSrc(img), gallery, index: idx >= 0 ? idx : 0 });
  };
}

export function OfficeImage({ image, alt, onOpen }: { image: ResolvedOfficeImage; alt: string; onOpen?: (i: ResolvedOfficeImage) => void }) {
  const img = <img className="kulo-office-image block h-auto max-h-[360px] w-auto max-w-full object-contain" src={image.url} alt={alt} />;
  return onOpen ? <button type="button" className="kulo-office-image-button" aria-label={tr(`查看大图：${alt}`, `Inspect image: ${alt}`)} onClick={() => onOpen(image)}>{img}</button> : img;
}

export const OfficeTable = <C extends { rowSpan: number; colSpan: number }>({ rows, isHeader, isShaded, renderCell }: {
  rows: (C | null)[][]; isHeader: (c: C, r: number) => boolean; isShaded?: (c: C) => boolean; renderCell: (c: C) => ReactNode;
}) => (
  <div className="kulo-office-table-scroll scrollbar min-w-0 overflow-x-auto rounded-lg border border-border">
    <table className="kulo-office-table">
      <tbody>
        {rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, c) => {
              if (!cell) return null;
              const hdr = isHeader(cell, r);
              const Tag = hdr ? "th" : "td";
              const cls = [hdr && "kulo-table-header", (hdr || isShaded?.(cell)) && "bg-surface-secondary"].filter(Boolean).join(" ") || undefined;
              return <Tag key={c} scope={hdr ? "col" : undefined} className={cls} rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined} colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}>{renderCell(cell)}</Tag>;
            })}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export const OfficePagerToolbar = (p: {
  ariaLabel: string; className: string; controlsClassName: string; labelClassName: string;
  page: number; total: number; prevLabel: string; nextLabel: string; pageLabel: string; onPage: (next: number) => void; right?: ReactNode;
}) => (
  <div className={p.className} aria-label={p.ariaLabel}>
    <div className={p.controlsClassName}>
      <Button size="sm" variant="ghost" isIconOnly aria-label={p.prevLabel} isDisabled={p.page <= 1} onPress={() => p.onPage(Math.max(1, p.page - 1))}><KuloIcon name="arrow-left" size={16} /></Button>
      <span className={p.labelClassName} aria-live="polite">{p.pageLabel}</span>
      <Button size="sm" variant="ghost" isIconOnly aria-label={p.nextLabel} isDisabled={p.page >= p.total} onPress={() => p.onPage(Math.min(p.total, p.page + 1))}><KuloIcon name="chevron-right" size={16} /></Button>
    </div>
    {p.right}
  </div>
);

export function useOfficeLoad<T>(
  deps: readonly unknown[],
  loader: (signal: AbortSignal, registry: BlobUrlRegistry, onDispose: (fn: () => void) => void) => Promise<T>,
  opts: { enabled?: boolean; fallbackError: string; withMedia?: boolean; onError?: (err?: OfficePreviewError) => void },
) {
  const [state, setState] = useState<{ data?: T; error?: OfficePreviewError; loading: boolean; attempt: number }>({ loading: false, attempt: 0 });
  const latest = useRef({ loader, opts });
  latest.current = { loader, opts };
  const enabled = opts.enabled ?? true;
  useEffect(() => {
    if (!enabled) return setState((s) => ({ ...s, data: undefined, loading: false }));
    const [ctrl, reg, cleanups] = [new AbortController(), new BlobUrlRegistry(), [] as (() => void)[]];
    setState((s) => ({ ...s, data: undefined, error: undefined, loading: true }));
    latest.current.opts.onError?.(undefined);
    void latest.current.loader(ctrl.signal, reg, (fn) => cleanups.push(fn)).then(
      (data) => {
        if (ctrl.signal.aborted) return void (latest.current.opts.withMedia && reg.dispose(0));
        setState((s) => ({ ...s, data, error: undefined, loading: false }));
      },
      (reason: unknown) => {
        if (latest.current.opts.withMedia) reg.dispose(0);
        if (ctrl.signal.aborted) return;
        const err = normalizeOfficeError(reason, latest.current.opts.fallbackError);
        setState((s) => ({ ...s, error: err, loading: false }));
        latest.current.opts.onError?.(err);
      },
    );
    return () => {
      ctrl.abort();
      cleanups.forEach((fn) => fn());
      if (latest.current.opts.withMedia) reg.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, state.attempt, ...deps]);
  return {
    data: state.data, error: state.error, loading: state.loading,
    setError: (error?: OfficePreviewError) => setState((s) => ({ ...s, error })),
    retry: () => setState((s) => ({ ...s, attempt: s.attempt + 1 })),
  };
}
