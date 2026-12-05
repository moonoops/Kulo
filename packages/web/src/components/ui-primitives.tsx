import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode, type Ref, type RefObject } from "react";
import { Alert, Button, Description, FieldError, Input, Label, ListBox, Modal, Select, Spinner, Switch, Table, TextArea, TextField } from "@heroui/react";
import { useI18n } from "../kulo-i18n";
import { ConfirmDialog } from "./confirm-dialog";

export type FieldLayout = "settings" | "form" | "compact" | "context";
export type FieldVariant = "primary" | "secondary";

export interface AppModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  ariaLabel?: string;
  titleAddon?: ReactNode;
  headerAction?: ReactNode;
  hideCloseButton?: boolean;
  closeLabel?: string;
  size?: "xs" | "sm" | "md" | "lg" | "full";
  placement?: "auto" | "top" | "center" | "bottom";
  scroll?: "inside" | "outside";
  busy?: boolean;
  dismissable?: boolean;
  isDirty?: boolean;
  confirmDiscardWhenDirty?: boolean;
  discardTitle?: string;
  discardDescription?: ReactNode;
  discardConfirmLabel?: string;
  discardCancelLabel?: string;
  returnFocusTo?: RefObject<HTMLElement | null>;
  dialogClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  footer?: ReactNode;
  children: ReactNode;
}

export function AppModal({
  open, onClose, title, ariaLabel, titleAddon, headerAction, hideCloseButton = false, closeLabel,
  size = "md", placement = "center", scroll = "inside", busy = false, dismissable = true,
  isDirty = false, confirmDiscardWhenDirty = false, discardTitle, discardDescription,
  discardConfirmLabel, discardCancelLabel, returnFocusTo, dialogClassName, bodyClassName,
  footerClassName, footer, children,
}: AppModalProps) {
  const { t } = useI18n();
  const [discardOpen, setDiscardOpen] = useState(false);
  const wasOpenRef = useRef(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!wasOpen && open) {
      setDiscardOpen(false);
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) prevFocusRef.current = document.activeElement;
      return;
    }
    if (wasOpen && !open) {
      setDiscardOpen(false);
      const target = returnFocusTo?.current ?? prevFocusRef.current;
      prevFocusRef.current = null;
      if (!target || typeof document === "undefined") return;
      const restore = () => {
        const active = document.activeElement;
        if ((active === null || active === document.body) && target.isConnected && !("disabled" in target && target.disabled)) {
          target.focus({ preventScroll: true });
        }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
      else restore();
    }
  }, [open, returnFocusTo]);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (confirmDiscardWhenDirty && isDirty) { setDiscardOpen(true); return; }
    onClose();
  }, [busy, confirmDiscardWhenDirty, isDirty, onClose]);

  const resolvedLabel = ariaLabel ?? (typeof title === "string" ? title : undefined);
  const canDismiss = !busy && dismissable;

  return (
    <>
      <Modal isOpen={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
        <Modal.Backdrop isDismissable={canDismiss} isKeyboardDismissDisabled={!canDismiss}>
          <Modal.Container placement={placement} size={size} scroll={scroll}>
            <Modal.Dialog aria-label={resolvedLabel} className={dialogClassName}>
              <Modal.Header className="flex flex-row items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Modal.Heading>{title}</Modal.Heading>
                  {titleAddon}
                </div>
                {(headerAction || !hideCloseButton) && (
                  <div className="flex shrink-0 items-center gap-2">
                    {headerAction}
                    {!hideCloseButton && <Modal.CloseTrigger aria-label={closeLabel ?? t("关闭", "Close")} className="static" isDisabled={busy} />}
                  </div>
                )}
              </Modal.Header>
              <Modal.Body className={bodyClassName}>{children}</Modal.Body>
              {footer && <Modal.Footer className={footerClassName ?? "flex flex-wrap items-center justify-end gap-2"}>{footer}</Modal.Footer>}
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {confirmDiscardWhenDirty && (
        <ConfirmDialog
          open={open && discardOpen}
          title={discardTitle ?? t("放弃未保存的更改？", "Discard unsaved changes?")}
          description={discardDescription}
          confirmLabel={discardConfirmLabel ?? t("放弃更改", "Discard changes")}
          cancelLabel={discardCancelLabel ?? t("继续编辑", "Keep editing")}
          status="warning"
          isPending={busy}
          onCancel={() => setDiscardOpen(false)}
          onConfirm={() => { if (!busy) { setDiscardOpen(false); onClose(); } }}
        />
      )}
    </>
  );
}

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectFieldProps<T extends string = string> {
  label?: ReactNode;
  ariaLabel?: string;
  labelAction?: ReactNode;
  description?: ReactNode;
  errorMessage?: string;
  layout?: FieldLayout;
  choice?: boolean;
  variant?: FieldVariant;
  value: T | null;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  isDisabled?: boolean;
  isRequired?: boolean;
  isInvalid?: boolean;
  isPending?: boolean;
  fullWidth?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  popoverRef?: Ref<HTMLDivElement>;
  onOpenChange?: (open: boolean) => void;
}

export function SelectField<T extends string = string>({
  label, ariaLabel, labelAction, description, errorMessage, layout = "form", choice = false,
  variant = "secondary", value, options, onChange, placeholder, isDisabled = false,
  isRequired = false, isInvalid = false, isPending = false, fullWidth = true,
  triggerRef, popoverRef, onOpenChange,
}: SelectFieldProps<T>) {
  const { t } = useI18n();
  const layoutClass = layout === "settings"
    ? (choice ? "kulo-settings-row kulo-settings-row--choice" : "kulo-settings-row")
    : layout === "compact"
      ? (choice ? "kulo-compact-row kulo-compact-row--choice" : "kulo-compact-row")
      : layout === "context" ? "kulo-context-field" : "kulo-form-field";

  return (
    <Select
      className={layoutClass} variant={variant === "primary" ? "primary" : "secondary"}
      aria-label={ariaLabel} aria-busy={isPending || undefined} value={value} placeholder={placeholder}
      fullWidth={fullWidth} isDisabled={isDisabled} isRequired={isRequired}
      isInvalid={isInvalid || Boolean(errorMessage)} onOpenChange={onOpenChange}
      onChange={(next) => {
        if (next === null) return;
        const matched = options.find((opt) => opt.value === String(next));
        if (matched) onChange(matched.value);
      }}
    >
      {label && (labelAction || isPending ? (
        <div className="kulo-field-label">
          <Label>{label}</Label>
          {labelAction}
          {isPending && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
        </div>
      ) : <Label>{label}</Label>)}
      <Select.Trigger ref={triggerRef}><Select.Value /><Select.Indicator /></Select.Trigger>
      <Select.Popover ref={popoverRef}>
        <ListBox>
          {options.map((opt) => (
            <ListBox.Item key={opt.value} id={opt.value} textValue={opt.label} isDisabled={opt.disabled}>
              {opt.description ? <div className="flex flex-col"><Label>{opt.label}</Label><Description>{opt.description}</Description></div> : opt.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
      {description && <Description>{description}</Description>}
      {errorMessage && <FieldError>{errorMessage}</FieldError>}
    </Select>
  );
}

export interface SwitchRowProps {
  label: ReactNode;
  description?: ReactNode;
  ariaLabel?: string;
  layout?: "settings" | "compact" | "form";
  isSelected: boolean;
  onChange: (selected: boolean) => void;
  isDisabled?: boolean;
  isReadOnly?: boolean;
  isPending?: boolean;
  labelAction?: ReactNode;
}

export function SwitchRow({
  label, description, ariaLabel, layout = "settings", isSelected, onChange,
  isDisabled = false, isReadOnly = false, isPending = false, labelAction,
}: SwitchRowProps) {
  const { t } = useI18n();
  const contentClass = layout === "compact"
    ? "kulo-compact-row kulo-compact-row--toggle"
    : layout === "form" ? "kulo-form-toggle" : "kulo-settings-row kulo-settings-row--toggle";

  return (
    <Switch className="w-full" aria-label={ariaLabel} aria-busy={isPending || undefined}
      isSelected={isSelected} isDisabled={isDisabled} isReadOnly={isReadOnly} onChange={onChange}>
      <Switch.Content className={contentClass}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="kulo-field-label min-w-0">
            <Label className="font-normal text-foreground">{label}</Label>
            {labelAction}
            {isPending && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
          </div>
          {description && <span className="kulo-item-description">{description}</span>}
        </div>
        <Switch.Control className="justify-self-end"><Switch.Thumb /></Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

export interface SecretFieldProps {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  hasSaved?: boolean;
  cleared?: boolean;
  onClear?: () => void;
  onUndoClear?: () => void;
  layout?: FieldLayout;
  variant?: FieldVariant;
  placeholder?: string;
  savedPlaceholder?: string;
  clearedPlaceholder?: string;
  description?: ReactNode;
  errorMessage?: string;
  isDisabled?: boolean;
  isReadOnly?: boolean;
  isRequired?: boolean;
  isInvalid?: boolean;
  multiline?: boolean;
  rows?: number;
  autoComplete?: string;
  inputRef?: Ref<HTMLInputElement>;
  textAreaRef?: Ref<HTMLTextAreaElement>;
}

export function SecretField({
  label, value, onChange, hasSaved = false, cleared = false, onClear, onUndoClear,
  layout = "form", variant = "secondary", placeholder, savedPlaceholder, clearedPlaceholder,
  description, errorMessage, isDisabled = false, isReadOnly = false, isRequired = false,
  isInvalid = false, multiline = false, rows = 3, autoComplete = "off", inputRef, textAreaRef,
}: SecretFieldProps) {
  const { t } = useI18n();
  const layoutClass = layout === "settings" ? "kulo-settings-row"
    : layout === "compact" ? "kulo-compact-row"
      : layout === "context" ? "kulo-context-field" : "kulo-form-field";
  const resolvedPlaceholder = cleared
    ? (clearedPlaceholder ?? t("将在保存后清除", "Will clear on save"))
    : hasSaved ? (savedPlaceholder ?? t("已保存，留空保留", "Saved; leave blank to keep")) : placeholder;

  const field = (
    <TextField
      className={layoutClass} variant={variant === "primary" ? "primary" : "secondary"}
      value={value} onChange={onChange} fullWidth isDisabled={isDisabled} isReadOnly={isReadOnly}
      isRequired={isRequired} isInvalid={isInvalid || Boolean(errorMessage)}
    >
      <Label>{label}</Label>
      {multiline ? (
        <TextArea ref={textAreaRef} rows={rows} className="scrollbar font-mono [-webkit-text-security:disc]"
          autoComplete={autoComplete} spellCheck={false} placeholder={resolvedPlaceholder} />
      ) : (
        <Input ref={inputRef} type="password" autoComplete={autoComplete} autoCapitalize="off"
          autoCorrect="off" spellCheck={false} placeholder={resolvedPlaceholder} />
      )}
      {description && <Description>{description}</Description>}
      {errorMessage && <FieldError>{errorMessage}</FieldError>}
    </TextField>
  );

  const showClear = hasSaved && !cleared && Boolean(onClear);
  const showUndo = hasSaved && cleared && Boolean(onUndoClear);
  if (!showClear && !showUndo) return field;
  return (
    <div className="kulo-field-action-row">
      {field}
      <Button size="sm" variant="ghost" isDisabled={isDisabled || isReadOnly} onPress={showUndo ? onUndoClear : onClear}>
        {showUndo ? t("撤销清除", "Undo clear") : t("清除", "Clear")}
      </Button>
    </div>
  );
}

export interface StatusAlertProps {
  status?: "default" | "accent" | "success" | "warning" | "danger";
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  role?: "alert" | "status";
  className?: string;
}

export function StatusAlert({ status = "default", title, children, action, role, className }: StatusAlertProps) {
  return (
    <Alert status={status} role={role ?? (status === "danger" || status === "warning" ? "alert" : undefined)} className={className}>
      <Alert.Indicator />
      <Alert.Content>
        {title && <Alert.Title>{title}</Alert.Title>}
        {children && <Alert.Description>{children}</Alert.Description>}
      </Alert.Content>
      {action}
    </Alert>
  );
}

export interface SettingsTableProps {
  ariaLabel: string;
  columns: ComponentProps<typeof Table.Header>["children"];
  children: ComponentProps<typeof Table.Body>["children"];
  variant?: FieldVariant;
  wide?: boolean;
  emptyState?: ReactNode;
  className?: string;
}

export function SettingsTable({ ariaLabel, columns, children, variant = "secondary", wide = false, emptyState, className }: SettingsTableProps) {
  return (
    <Table variant={variant === "primary" ? "primary" : "secondary"} className={className ? `kulo-settings-table ${className}` : "kulo-settings-table"}>
      <Table.ScrollContainer className="kulo-settings-table-scroll scrollbar">
        <Table.Content
          aria-label={ariaLabel} selectionMode="none" keyboardNavigationBehavior="tab"
          className={wide ? "kulo-settings-table-content kulo-settings-table-content--wide" : "kulo-settings-table-content"}
        >
          <Table.Header>{columns}</Table.Header>
          <Table.Body renderEmptyState={emptyState ? () => emptyState : undefined}>{children}</Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  );
}
