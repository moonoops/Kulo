import {
  useCallback, useEffect, useRef, useState,
  type ComponentProps, type KeyboardEventHandler, type ReactNode, type Ref, type RefObject,
} from "react";
import {
  Alert, Button, Description, Disclosure, FieldError, Input, Label, ListBox, Modal,
  NumberField, Select, Spinner, Switch, Table, TextArea, TextField,
} from "@heroui/react";
import { useI18n } from "../kulo-i18n";
import { ConfirmDialog } from "./confirm-dialog";

type FieldLayout = "settings" | "form" | "compact" | "context";
type FieldVariant = "primary" | "secondary";

export function AppModal(p: {
  open: boolean; onClose: () => void; title: ReactNode; ariaLabel?: string; titleAddon?: ReactNode;
  headerAction?: ReactNode; hideCloseButton?: boolean; closeLabel?: string;
  size?: "xs" | "sm" | "md" | "lg" | "full" | "cover"; placement?: "auto" | "top" | "center" | "bottom";
  scroll?: "inside" | "outside"; busy?: boolean; dismissable?: boolean; isDirty?: boolean;
  confirmDiscardWhenDirty?: boolean; discardTitle?: string; discardDescription?: ReactNode;
  discardConfirmLabel?: string; discardCancelLabel?: string; returnFocusTo?: RefObject<HTMLElement | null>;
  dialogClassName?: string; dialogOverlay?: string; bodyClassName?: string; footerClassName?: string; footer?: ReactNode; children: ReactNode;
}) {
  const {
    open, onClose, title, ariaLabel, titleAddon, headerAction, hideCloseButton = false, closeLabel,
    size = "md", placement = "center", scroll = "inside", busy = false, dismissable = true,
    isDirty = false, confirmDiscardWhenDirty = false, discardTitle, discardDescription,
    discardConfirmLabel, discardCancelLabel, returnFocusTo, dialogClassName, dialogOverlay, bodyClassName, footerClassName, footer, children,
  } = p;
  const { t } = useI18n();
  const [discardOpen, setDiscardOpen] = useState(false);
  const wasOpen = useRef(false);
  const prevFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const prev = wasOpen.current;
    wasOpen.current = open;
    if (!prev && open) {
      setDiscardOpen(false);
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) prevFocus.current = document.activeElement;
      return;
    }
    if (!prev || open) return;
    setDiscardOpen(false);
    const target = returnFocusTo?.current ?? prevFocus.current;
    prevFocus.current = null;
    if (!target || typeof document === "undefined") return;
    const restore = () => {
      const active = document.activeElement;
      if ((active === null || active === document.body) && target.isConnected && !("disabled" in target && target.disabled)) target.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
    else restore();
  }, [open, returnFocusTo]);
  const requestClose = useCallback(() => {
    if (busy) return;
    if (confirmDiscardWhenDirty && isDirty) return setDiscardOpen(true);
    onClose();
  }, [busy, confirmDiscardWhenDirty, isDirty, onClose]);
  const canDismiss = !busy && dismissable;
  return (
    <>
      <Modal isOpen={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
        <Modal.Backdrop isDismissable={canDismiss} isKeyboardDismissDisabled={!canDismiss}>
          <Modal.Container placement={placement} size={size} scroll={scroll}>
            <Modal.Dialog aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)} className={dialogClassName} data-kulo-overlay={dialogOverlay}>
              <Modal.Header className="flex flex-row items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2"><Modal.Heading>{title}</Modal.Heading>{titleAddon}</div>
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
          open={open && discardOpen} status="warning" isPending={busy}
          title={discardTitle ?? t("放弃未保存的更改？", "Discard unsaved changes?")} description={discardDescription}
          confirmLabel={discardConfirmLabel ?? t("放弃更改", "Discard changes")} cancelLabel={discardCancelLabel ?? t("继续编辑", "Keep editing")}
          onCancel={() => setDiscardOpen(false)}
          onConfirm={() => {
            if (busy) return;
            setDiscardOpen(false);
            onClose();
          }}
        />
      )}
    </>
  );
}

export interface SelectOption<T extends string = string> {
  value: T; label: string; description?: string; textValue?: string; disabled?: boolean;
}

export function SelectField<T extends string = string>(p: {
  label?: ReactNode; ariaLabel?: string; labelAction?: ReactNode; description?: ReactNode;
  errorMessage?: string; layout?: FieldLayout; choice?: boolean; variant?: FieldVariant;
  value: T | null; valueText?: string; options: readonly SelectOption<T>[]; onChange: (value: T) => void;
  disabledKeys?: readonly string[]; placeholder?: string; isDisabled?: boolean; isRequired?: boolean;
  isInvalid?: boolean; isPending?: boolean; fullWidth?: boolean; triggerRef?: Ref<HTMLButtonElement>;
  popoverRef?: Ref<HTMLDivElement>; onOpenChange?: (open: boolean) => void;
}) {
  const {
    label, ariaLabel, labelAction, description, errorMessage, layout = "form", choice = false, variant = "secondary",
    value, valueText, options, onChange, disabledKeys, placeholder, isDisabled = false, isRequired = false,
    isInvalid = false, isPending = false, fullWidth = true, triggerRef, popoverRef, onOpenChange,
  } = p;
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
      fullWidth={fullWidth} disabledKeys={disabledKeys} isDisabled={isDisabled} isRequired={isRequired}
      isInvalid={isInvalid || Boolean(errorMessage)} onOpenChange={onOpenChange}
      onChange={(next) => {
        if (next === null) return;
        const matched = options.find((opt) => opt.value === String(next));
        if (matched) onChange(matched.value);
      }}
    >
      {label && (labelAction || isPending ? (
        <div className="kulo-field-label">
          <Label>{label}</Label>{labelAction}
          {isPending && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
        </div>
      ) : <Label>{label}</Label>)}
      <Select.Trigger ref={triggerRef}>
        <Select.Value className={valueText ? "truncate" : undefined}>{valueText ? () => valueText : undefined}</Select.Value>
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover ref={popoverRef}>
        <ListBox aria-label={typeof label === "string" ? label : ariaLabel}>
          {options.map((opt) => (
            <ListBox.Item key={opt.value} id={opt.value} textValue={opt.textValue ?? opt.label} isDisabled={opt.disabled}>
              {opt.description
                ? <div className="flex flex-col"><Label>{opt.label}</Label><Description>{opt.description}</Description></div>
                : opt.label}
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

export function SwitchRow(p: {
  label: ReactNode; description?: ReactNode; ariaLabel?: string; layout?: "settings" | "compact" | "form";
  isSelected: boolean; onChange: (selected: boolean) => void;
  isDisabled?: boolean; isReadOnly?: boolean; isPending?: boolean; labelAction?: ReactNode;
}) {
  const { label, description, ariaLabel, layout = "settings", isSelected, onChange, isDisabled = false, isReadOnly = false, isPending = false, labelAction } = p;
  const { t } = useI18n();
  const contentClass = layout === "compact"
    ? "kulo-compact-row kulo-compact-row--toggle"
    : layout === "form" ? "kulo-form-toggle" : "kulo-settings-row kulo-settings-row--toggle";
  return (
    <Switch className="w-full" aria-label={ariaLabel} aria-busy={isPending || undefined} isSelected={isSelected} isDisabled={isDisabled} isReadOnly={isReadOnly} onChange={onChange}>
      <Switch.Content className={contentClass}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="kulo-field-label min-w-0">
            <Label className="font-normal text-foreground">{label}</Label>{labelAction}
            {isPending && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
          </div>
          {description && <span className="kulo-item-description">{description}</span>}
        </div>
        <Switch.Control className="justify-self-end"><Switch.Thumb /></Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

export interface FormFieldProps {
  label?: ReactNode; ariaLabel?: string; mutedLabel?: boolean; value: string; onChange: (value: string) => void;
  layout?: FieldLayout; flex?: boolean; variant?: FieldVariant; placeholder?: string; description?: ReactNode;
  errorMessage?: string; type?: string; inputMode?: "numeric" | "text" | "url" | "email"; pattern?: string;
  isDisabled?: boolean; isReadOnly?: boolean; isRequired?: boolean; isInvalid?: boolean; isPending?: boolean;
  autoFocus?: boolean; autoComplete?: string; spellCheck?: boolean; maxLength?: number;
  multiline?: boolean; rows?: number; mono?: boolean; code?: boolean; secret?: boolean; actionInput?: boolean;
  inputClassName?: string; inputRef?: Ref<HTMLInputElement>; textAreaRef?: Ref<HTMLTextAreaElement>;
  dataName?: string; onBlur?: () => void; onKeyDown?: KeyboardEventHandler<HTMLInputElement>; onEnter?: () => void;
}

export function FormField(p: FormFieldProps) {
  const {
    label, ariaLabel, mutedLabel = false, value, onChange, layout = "form", flex = false,
    variant = "secondary", placeholder, description, errorMessage, type = "text", inputMode, pattern,
    isDisabled = false, isReadOnly = false, isRequired = false, isInvalid = false, isPending = false,
    autoFocus, autoComplete, spellCheck, maxLength, multiline = false, rows = 3, mono = false, code = false,
    secret = false, actionInput = false, inputClassName, inputRef, textAreaRef, dataName, onBlur, onKeyDown, onEnter,
  } = p;
  const { t } = useI18n();
  const layoutClass = layout === "settings" ? "kulo-settings-row"
    : layout === "compact" ? "kulo-compact-row"
      : layout === "context" ? "kulo-context-field"
        : flex ? "kulo-form-field min-w-0 flex-1" : "kulo-form-field";
  const inCls = actionInput
    ? (mono ? "kulo-field-action-input font-mono" : "kulo-field-action-input")
    : mono ? "font-mono" : inputClassName;
  const noCorrect = code || type === "url" || type === "password";
  const resolvedAuto = autoComplete ?? (noCorrect ? "off" : undefined);
  const resolvedSpell = spellCheck ?? (noCorrect ? false : undefined);
  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> | undefined = onKeyDown ?? (onEnter ? (e) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      onEnter();
    }
  } : undefined);
  return (
    <TextField
      className={layoutClass} variant={variant === "primary" ? "primary" : "secondary"}
      aria-label={ariaLabel} value={value} onChange={onChange} onBlur={onBlur} fullWidth
      isDisabled={isDisabled} isReadOnly={isReadOnly} isRequired={isRequired} isInvalid={isInvalid || Boolean(errorMessage)}
    >
      {label && (isPending
        ? <Label className="kulo-field-label">{label}<Spinner size="sm" aria-label={t("保存中", "Saving")} /></Label>
        : <Label className={mutedLabel ? "text-sm font-medium text-muted" : undefined}>{label}</Label>)}
      {multiline ? (
        <TextArea
          ref={textAreaRef} rows={rows}
          className={`scrollbar ${mono ? "font-mono " : ""}${secret ? "[-webkit-text-security:disc] " : ""}${inputClassName ?? ""}`}
          autoFocus={autoFocus} autoComplete={resolvedAuto} spellCheck={resolvedSpell} maxLength={maxLength} placeholder={placeholder}
        />
      ) : (
        <Input
          ref={inputRef} type={type} inputMode={inputMode} pattern={pattern} className={inCls}
          data-credential-field-name={dataName} autoFocus={autoFocus} autoComplete={resolvedAuto}
          autoCapitalize={noCorrect ? "off" : undefined} autoCorrect={noCorrect ? "off" : undefined}
          spellCheck={resolvedSpell} maxLength={maxLength} placeholder={placeholder} onKeyDown={handleKeyDown}
        />
      )}
      {description && <Description>{description}</Description>}
      {errorMessage && <FieldError>{errorMessage}</FieldError>}
    </TextField>
  );
}

export function FoldSection({ title, defaultExpanded, isExpanded, onExpandedChange, children }: {
  title: string; defaultExpanded?: boolean; isExpanded?: boolean;
  onExpandedChange?: (open: boolean) => void; children: ReactNode;
}) {
  return (
    <Disclosure defaultExpanded={defaultExpanded} isExpanded={isExpanded} onExpandedChange={onExpandedChange} className="min-w-0">
      <Disclosure.Heading level={3}>
        <Button size="sm" slot="trigger" variant="ghost" className="w-full justify-between">{title}<Disclosure.Indicator /></Button>
      </Disclosure.Heading>
      <Disclosure.Content><Disclosure.Body className="kulo-form-stack pt-2">{children}</Disclosure.Body></Disclosure.Content>
    </Disclosure>
  );
}

export interface SecretFieldProps {
  label: ReactNode; value: string; onChange: (value: string) => void;
  hasSaved?: boolean; cleared?: boolean; onClear?: () => void; onUndoClear?: () => void;
  layout?: FieldLayout; variant?: FieldVariant; placeholder?: string; savedPlaceholder?: string;
  clearedPlaceholder?: string; description?: ReactNode; errorMessage?: string;
  isDisabled?: boolean; isReadOnly?: boolean; isRequired?: boolean; isInvalid?: boolean;
  multiline?: boolean; rows?: number; autoComplete?: string;
  inputRef?: Ref<HTMLInputElement>; textAreaRef?: Ref<HTMLTextAreaElement>;
}

export function SecretField(p: SecretFieldProps) {
  const { hasSaved = false, cleared = false, onClear, onUndoClear, multiline = false, isDisabled = false, isReadOnly = false } = p;
  const { t } = useI18n();
  const placeholder = cleared ? (p.clearedPlaceholder ?? t("将在保存后清除", "Will clear on save"))
    : hasSaved ? (p.savedPlaceholder ?? t("已保存，留空保留", "Saved; leave blank to keep")) : p.placeholder;
  const field = (
    <FormField
      label={p.label} value={p.value} onChange={p.onChange} layout={p.layout} variant={p.variant}
      type="password" code multiline={multiline} rows={p.rows} mono={multiline} secret={multiline}
      autoComplete={p.autoComplete ?? "off"} placeholder={placeholder} description={p.description}
      errorMessage={p.errorMessage} isDisabled={isDisabled} isReadOnly={isReadOnly}
      isRequired={p.isRequired} isInvalid={p.isInvalid} inputRef={p.inputRef} textAreaRef={p.textAreaRef}
    />
  );
  const showUndo = hasSaved && cleared && Boolean(onUndoClear);
  if (!(hasSaved && !cleared && Boolean(onClear)) && !showUndo) return field;
  return (
    <div className="kulo-field-action-row">
      {field}
      <Button size="sm" variant="ghost" isDisabled={isDisabled || isReadOnly} onPress={showUndo ? onUndoClear : onClear}>
        {showUndo ? t("撤销清除", "Undo clear") : t("清除", "Clear")}
      </Button>
    </div>
  );
}
export function StatusAlert({ status = "default", title, children, action, role, className }: {
  status?: "default" | "accent" | "success" | "warning" | "danger";
  title?: ReactNode; children?: ReactNode; action?: ReactNode; role?: "alert" | "status"; className?: string;
}) {
  return (
    <Alert status={status} role={role ?? (status === "danger" || status === "warning" ? "alert" : undefined)} className={className}>
      <Alert.Indicator />
      <Alert.Content>{title && <Alert.Title>{title}</Alert.Title>}{children && <Alert.Description>{children}</Alert.Description>}</Alert.Content>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </Alert>
  );
}
export function SettingsTable({ ariaLabel, columns, children, variant = "secondary", wide = false, busy, emptyState, className, contentClassName }: {
  ariaLabel: string; columns: ComponentProps<typeof Table.Header>["children"];
  children: ComponentProps<typeof Table.Body>["children"];
  variant?: FieldVariant; wide?: boolean; busy?: boolean; emptyState?: ReactNode; className?: string; contentClassName?: string;
}) {
  return (
    <Table variant={variant === "primary" ? "primary" : "secondary"} aria-busy={busy} className={className ? `kulo-settings-table ${className}` : "kulo-settings-table"}>
      <Table.ScrollContainer className="kulo-settings-table-scroll scrollbar">
        <Table.Content
          aria-label={ariaLabel} selectionMode="none" keyboardNavigationBehavior="tab"
          className={contentClassName
            ? `kulo-settings-table-content ${contentClassName}`
            : wide ? "kulo-settings-table-content kulo-settings-table-content--wide" : "kulo-settings-table-content"}
        >
          <Table.Header>{columns}</Table.Header>
          <Table.Body renderEmptyState={emptyState ? () => emptyState : undefined}>{children}</Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  );
}
/** Guard-safe wrapper around HeroUI NumberField supporting standard field layouts and optional steppers. */
export function NumberBox({
  label, ariaLabel, value, onChange, minValue, maxValue, step = 1,
  layout = "form", variant = "secondary", steppers = true, fullWidth,
  labelClassName, inputClassName, isDisabled = false,
}: {
  label?: ReactNode; ariaLabel?: string; value: number; onChange: (value: number) => void;
  minValue?: number; maxValue?: number; step?: number; layout?: FieldLayout; variant?: FieldVariant;
  steppers?: boolean; fullWidth?: boolean; labelClassName?: string; inputClassName?: string; isDisabled?: boolean;
}) {
  const layoutClass = layout === "settings" ? "kulo-settings-row"
    : layout === "compact" ? "kulo-compact-row"
      : layout === "context" ? "kulo-context-field" : "kulo-form-field";
  return (
    <NumberField
      className={layoutClass} variant={variant === "primary" ? "primary" : "secondary"}
      aria-label={ariaLabel} value={value} minValue={minValue} maxValue={maxValue} step={step}
      isDisabled={isDisabled} fullWidth={fullWidth} onChange={onChange}
    >
      {label && <Label className={labelClassName}>{label}</Label>}
      <NumberField.Group>
        {steppers && <NumberField.DecrementButton />}
        <NumberField.Input className={inputClassName} />
        {steppers && <NumberField.IncrementButton />}
      </NumberField.Group>
    </NumberField>
  );
}
