import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type Ref, type RefObject } from "react";
import { Button, Checkbox, Chip, Description, FieldError, Input, Label, Skeleton, Spinner, Switch, Table, TextArea, TextField, type ChipProps } from "@heroui/react";
import { translate } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";

export const colCls = (kind: string) => `kulo-settings-table-column kulo-settings-table-${kind}`;
export const cellCls = (kind: string) => `kulo-settings-table-cell kulo-settings-table-${kind}`;

export function onSubmitForm(fn: () => unknown) {
  return (e: FormEvent) => {
    e.preventDefault();
    void fn();
  };
}

export function useMountedRef(): RefObject<boolean> {
  const ref = useRef(true);
  useLayoutEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return ref;
}

export function useDirtyEffect(dirty: boolean, onDirtyChange?: (dirty: boolean) => void): void {
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
}

export function useMonotonicSnapshot<T>(incoming: T, accept: (prev: T, next: T) => T) {
  const [snapshot, setSnapshot] = useState<T>(incoming);
  const apply = useCallback((next: T) => { setSnapshot((prev) => accept(prev, next)); }, [accept]);
  useEffect(() => { if (incoming !== null && incoming !== undefined) apply(incoming); }, [incoming, apply]);
  return [snapshot, apply, setSnapshot] as const;
}

export function useRemoteSnapshot<T>(
  incoming: T | undefined, connected: boolean, load: () => Promise<T>, acceptFn: (prev: T | undefined, next: T) => T, fallbackError: string,
) {
  const [snapshot, setSnapshot] = useState<T | undefined>(incoming);
  const [loading, setLoading] = useState(!incoming);
  const [error, setError] = useState<string>();
  const mounted = useMountedRef();
  const seqRef = useRef(0);
  const latestRef = useRef({ load, acceptFn, fallbackError });
  latestRef.current = { load, acceptFn, fallbackError };

  const accept = useCallback((next: T) => { setSnapshot((prev) => latestRef.current.acceptFn(prev, next)); }, []);
  useEffect(() => {
    if (incoming === undefined) return;
    ++seqRef.current;
    accept(incoming);
    setLoading(false);
    setError(undefined);
  }, [incoming, accept]);

  const refresh = useCallback(async (clearError = true) => {
    const seq = ++seqRef.current;
    setLoading(true);
    if (clearError) setError(undefined);
    try {
      const next = await latestRef.current.load();
      if (mounted.current && seq === seqRef.current) {
        accept(next);
        setError(undefined);
      }
    } catch (c) {
      if (mounted.current && seq === seqRef.current) setError(formatRedactedError(c, latestRef.current.fallbackError));
    } finally {
      if (mounted.current && seq === seqRef.current) setLoading(false);
    }
  }, [accept, mounted]);

  useEffect(() => { if (incoming === undefined && connected) void refresh(); }, [incoming, connected, refresh]);
  return { snapshot, accept, loading, error, setError, refresh };
}

export function useKeyedAction(fallbackError?: string) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const lockRef = useRef(false);
  const mounted = useMountedRef();
  const fallbackRef = useRef(fallbackError);
  fallbackRef.current = fallbackError;

  const run = useCallback(async <R,>(
    op: string, work: () => Promise<R>,
    opts?: { onError?: (msg: string, cause: unknown) => void; keepError?: boolean; onFinally?: () => void },
  ): Promise<R | undefined> => {
    if (lockRef.current) return undefined;
    lockRef.current = true;
    setBusy(op);
    if (!opts?.keepError) setError(undefined);
    try {
      return await work();
    } catch (cause) {
      if (mounted.current) {
        const msg = formatRedactedError(cause, fallbackRef.current ?? translate("操作失败，请重试。", "Action failed. Please retry."));
        if (opts?.onError) opts.onError(msg, cause);
        else setError(msg);
      }
      return undefined;
    } finally {
      lockRef.current = false;
      if (mounted.current) setBusy(undefined);
      opts?.onFinally?.();
    }
  }, [mounted]);

  return { busy, setBusy, error, setError, lockRef, mounted, run };
}

export function bindMapRef<K, T>(mapRef: RefObject<Map<K, T>>, id: K) {
  return (node: T | null) => {
    if (node) mapRef.current.set(id, node);
    else mapRef.current.delete(id);
  };
}

export function focusLater(fn: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(fn);
  else fn();
}

export function TableCols({ cols }: { cols: ReadonlyArray<readonly [string, string, string, boolean?]> }) {
  return <>{cols.map(([id, label, kind, rowHeader]) => <Table.Column key={id} id={id} isRowHeader={rowHeader} className={colCls(kind)}>{label}</Table.Column>)}</>;
}

export const statusChip = (label: ReactNode, color?: ChipProps["color"], className?: string) => (
  <Chip size="sm" variant="soft" color={color} className={className ?? "shrink-0 whitespace-nowrap"}>{label}</Chip>
);

export const loadingRow = (label: string) => (
  <div className="flex items-center gap-2 text-sm text-muted" role="status"><Spinner size="sm" />{label}</div>
);

export function emptyTableState(o: { hasData: boolean; connected: boolean; loading?: boolean; error?: string | null; emptyLabel: string; loadLabel?: string }) {
  if (o.hasData) return <div className="kulo-table-empty-state">{o.emptyLabel}</div>;
  if (o.error || !o.connected || o.loading === false) {
    return <div className="kulo-table-empty-state">{o.error ? translate("暂时无法读取", "Unable to load") : translate("等待连接", "Waiting for connection")}</div>;
  }
  return (
    <div className="kulo-table-empty-state w-full gap-4" role="status" aria-label={o.loadLabel ?? translate("加载中", "Loading")}>
      <span className="sr-only">{translate("加载中…", "Loading…")}</span>
      <Skeleton animationType="none" className="h-3 w-32" />
      <Skeleton animationType="none" className="h-3 w-16" />
    </div>
  );
}

export const srSwitch = (o: {
  label: string; isSelected: boolean; onChange: (v: boolean) => void;
  isDisabled?: boolean; isReadOnly?: boolean; size?: "sm" | "md" | "lg"; className?: string;
}) => (
  <Switch size={o.size} className={o.className} isSelected={o.isSelected} isDisabled={o.isDisabled} isReadOnly={o.isReadOnly} onChange={o.onChange}>
    <Switch.Content><Label className="sr-only">{o.label}</Label><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
  </Switch>
);

export const checkItem = (o: {
  key?: string; value?: string; isSelected?: boolean; isDisabled?: boolean;
  variant?: "primary" | "secondary"; className?: string; onChange?: (checked: boolean) => void; children: ReactNode;
}) => (
  <Checkbox key={o.key} value={o.value} isSelected={o.isSelected} isDisabled={o.isDisabled} variant={o.variant === "primary" ? "primary" : "secondary"} className={o.className} onChange={o.onChange}>
    <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>{o.children}</Checkbox.Content>
  </Checkbox>
);

export const actionBtn = (label: ReactNode, onPress: () => void, o?: {
  ariaLabel?: string; variant?: "ghost" | "secondary" | "primary";
  isDisabled?: boolean; isPending?: boolean; ariaPressed?: boolean; ariaDescription?: string; btnRef?: Ref<HTMLButtonElement>;
}) => (
  <Button
    ref={o?.btnRef} size="sm" variant={o?.variant === "primary" ? "primary" : o?.variant === "secondary" ? "secondary" : "ghost"}
    aria-label={o?.ariaLabel} aria-pressed={o?.ariaPressed} aria-description={o?.ariaDescription}
    isDisabled={o?.isDisabled} isPending={o?.isPending} onPress={onPress}
  >
    {label}
  </Button>
);

export const modalFooter = (o: {
  cancelLabel?: string; confirmLabel: string; formId?: string; busy?: boolean; pending?: boolean;
  confirmDisabled?: boolean; onCancel: () => void; onConfirm?: () => void; confirmVariant?: "primary" | "secondary";
}) => (
  <>
    <Button variant="tertiary" isDisabled={o.busy} onPress={o.onCancel}>{o.cancelLabel ?? translate("取消", "Cancel")}</Button>
    <Button
      type={o.formId ? "submit" : "button"}
      form={o.formId}
      variant={o.confirmVariant === "secondary" ? "secondary" : "primary"}
      isPending={o.pending}
      isDisabled={o.confirmDisabled ?? o.busy}
      onPress={o.formId ? undefined : o.onConfirm}
    >
      {o.confirmLabel}
    </Button>
  </>
);

export interface FormFieldProps {
  label?: ReactNode; ariaLabel?: string; value: string; onChange: (value: string) => void;
  layout?: "form" | "settings" | "compact"; variant?: "primary" | "secondary";
  placeholder?: string; description?: ReactNode; errorMessage?: string;
  type?: "text" | "url" | "password" | "email"; inputMode?: "numeric" | "text" | "url" | "email";
  isDisabled?: boolean; isReadOnly?: boolean; isRequired?: boolean; isInvalid?: boolean;
  autoFocus?: boolean; autoComplete?: string; spellCheck?: boolean; maxLength?: number;
  multiline?: boolean; rows?: number; inputClassName?: string; onBlur?: () => void;
}

export function FormField({
  label, ariaLabel, value, onChange, layout = "form", variant = "secondary", placeholder, description, errorMessage,
  type = "text", inputMode, isDisabled = false, isReadOnly = false, isRequired = false, isInvalid = false,
  autoFocus, autoComplete, spellCheck, maxLength, multiline = false, rows = 3, inputClassName, onBlur,
}: FormFieldProps) {
  const cls = layout === "settings" ? "kulo-settings-row" : layout === "compact" ? "kulo-compact-row" : "kulo-form-field";
  return (
    <TextField
      className={cls} variant={variant === "primary" ? "primary" : "secondary"} aria-label={ariaLabel}
      value={value} onChange={onChange} onBlur={onBlur} fullWidth isDisabled={isDisabled}
      isReadOnly={isReadOnly} isRequired={isRequired} isInvalid={isInvalid || Boolean(errorMessage)}
    >
      {label && <Label>{label}</Label>}
      {multiline
        ? (
          <TextArea
            rows={rows}
            className={inputClassName ? `scrollbar ${inputClassName}` : "scrollbar"}
            autoFocus={autoFocus}
            autoComplete={autoComplete}
            spellCheck={spellCheck}
            maxLength={maxLength}
            placeholder={placeholder}
          />
        ) : (
          <Input
            type={type}
            inputMode={inputMode}
            className={inputClassName}
            autoFocus={autoFocus}
            autoComplete={autoComplete}
            spellCheck={spellCheck}
            maxLength={maxLength}
            placeholder={placeholder}
          />
        )}
      {description && <Description>{description}</Description>}
      {errorMessage && <FieldError>{errorMessage}</FieldError>}
    </TextField>
  );
}
