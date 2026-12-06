import type { ChangeEvent, Dispatch, FormEvent, ReactNode, Ref, RefObject, SetStateAction } from "react";
import { Button, Checkbox, CheckboxGroup, Chip, Label, ProgressBar, Skeleton, Spinner, Switch, Table, type ChipProps, type ProgressBarProps } from "@heroui/react";
import { translate } from "../../kulo-i18n";
import type { useKeyedAction } from "../../lib/async-hooks";

export { is409 } from "../../lib/async-hooks";
export const colCls = (kind: string) => `kulo-settings-table-column kulo-settings-table-${kind}`;
export const cellCls = (kind: string) => `kulo-settings-table-cell kulo-settings-table-${kind}`;
export const td = (kind: string, c: ReactNode) => <Table.Cell className={cellCls(kind)}>{c}</Table.Cell>;

export const parseI18nMap = (raw: string): Record<string, readonly [string, string]> =>
  Object.fromEntries(raw.trim().split(/;;\s*|\n/).filter(Boolean).map((e) => e.trim().split("|")).map(([k, zh, en]) => [k!, [zh!, en!] as const]));

export const trMap = (map: Record<string, readonly [string, string]>, key: string) => {
  const p = Object.hasOwn(map, key) ? map[key] : undefined;
  return p ? translate(p[0], p[1]) : key;
};

export const onFilePick = (fn: (file: File) => void) => (e: ChangeEvent<HTMLInputElement>) => {
  const f = e.currentTarget.files?.[0];
  e.currentTarget.value = "";
  if (f) fn(f);
};

export function onSubmitForm(fn: () => unknown) {
  return (e: FormEvent) => {
    e.preventDefault();
    void fn();
  };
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

export function runSnap<T>(
  act: ReturnType<typeof useKeyedAction>, accept: (next: T) => void, onRefresh: () => void,
  op: string, work: () => Promise<T>,
  o?: { onDone?: (next: T) => void; onErr?: (msg: string, c: unknown) => void; onFinally?: () => void; keep?: boolean },
) {
  void act.run(op, async () => {
    const next = await work();
    if (!act.mounted.current) return;
    accept(next);
    act.setError(undefined);
    onRefresh();
    o?.onDone?.(next);
  }, {
    keepError: o?.keep,
    onFinally: o?.onFinally,
    onError: o?.onErr ?? ((msg) => {
      act.setError(msg);
      onRefresh();
    }),
  });
}

export const biOpts = <T extends string>(xs: ReadonlyArray<readonly [T, string, string?]>) =>
  xs.map(([value, z, e]) => ({ value, label: e ? translate(z, e) : z }));

export const withDefaultOpt = <T extends string>(defaultLabel: string, items: readonly (T | { value: T; label: string })[]) => [
  { value: "__default" as const, label: defaultLabel },
  ...items.map((i) => (typeof i === "string" ? { value: i, label: i } : i)),
];

export const toggleSetItem = (set: Dispatch<SetStateAction<Set<string>>>, id: string, on: boolean) => set((p) => {
  const n = new Set(p);
  if (on) n.add(id);
  else n.delete(id);
  return n;
});

const NOTE_CLS = { muted: "text-xs text-muted", warning: "break-words text-xs text-warning", danger: "break-words text-xs text-danger" } as const;
export const Note = ({ tone = "muted", alert, children }: { tone?: keyof typeof NOTE_CLS; alert?: boolean; children: ReactNode }) => (
  <p className={NOTE_CLS[tone]} role={alert ? "alert" : "status"}>{children}</p>
);

export const CheckGroup = <T extends string>({ label, value, items, variant, disabled, onChange, vertical }: {
  label: string; value: T[]; items: readonly { id: T; label: string }[];
  variant?: "primary" | "secondary"; disabled?: boolean; vertical?: boolean; onChange: (v: T[]) => void;
}) => (
  <CheckboxGroup className="kulo-form-field" value={value} isDisabled={disabled} isRequired={vertical} onChange={(v) => onChange(v as T[])}>
    <Label>{label}</Label>
    <div className={vertical ? "flex flex-col gap-3" : "flex flex-wrap gap-3"}>
      {items.map((i) => checkItem({ key: i.id, value: i.id, variant, children: i.label }))}
    </div>
  </CheckboxGroup>
);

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
  key?: string; value?: string; ariaLabel?: string; isSelected?: boolean; isDisabled?: boolean;
  variant?: "primary" | "secondary"; className?: string; onChange?: (checked: boolean) => void; children?: ReactNode;
}) => (
  <Checkbox key={o.key} value={o.value} aria-label={o.ariaLabel} isSelected={o.isSelected} isDisabled={o.isDisabled} variant={o.variant === "primary" ? "primary" : "secondary"} className={o.className} onChange={o.onChange}>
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

export const kvRow = (label: string, val: ReactNode) => (
  <div key={label} className="kulo-settings-list-row flex-wrap justify-between">
    <span>{label}</span><span className="min-w-0 break-all tabular-nums">{val}</span>
  </div>
);

export const progressTrack = (o: Omit<ProgressBarProps, "children">) => (
  <ProgressBar size="sm" className="w-full" {...o}><ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track></ProgressBar>
);

export const modalFooter = (o: {
  cancelLabel?: string; confirmLabel: string; formId?: string; busy?: boolean; pending?: boolean;
  confirmDisabled?: boolean; onCancel: () => void; onConfirm?: () => void; confirmVariant?: "primary" | "secondary";
}) => (
  <>
    <Button variant="tertiary" isDisabled={o.busy} onPress={o.onCancel}>{o.cancelLabel ?? translate("取消", "Cancel")}</Button>
    <Button
      type={o.formId ? "submit" : "button"} form={o.formId}
      variant={o.confirmVariant === "secondary" ? "secondary" : "primary"}
      isPending={o.pending} isDisabled={o.confirmDisabled ?? o.busy} onPress={o.formId ? undefined : o.onConfirm}
    >
      {o.confirmLabel}
    </Button>
  </>
);
