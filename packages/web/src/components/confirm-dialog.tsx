import { useCallback, useRef, type ReactNode } from "react";
import { AlertDialog, Button } from "@heroui/react";
import { translate as tr, useI18n } from "../kulo-i18n";

export function ConfirmDialog({
  open, title, description, confirmLabel = tr("确认", "Confirm"), cancelLabel = tr("取消", "Cancel"),
  status = "danger", isPending = false, isConfirmDisabled = false, isKeyboardDismissDisabled = true,
  onConfirm, onCancel, onCloseComplete,
}: {
  open: boolean; title: string; description?: ReactNode; confirmLabel?: string; cancelLabel?: string;
  status?: "danger" | "warning" | "accent" | "default"; isPending?: boolean; isConfirmDisabled?: boolean;
  isKeyboardDismissDisabled?: boolean; onConfirm: () => void; onCancel: () => void; onCloseComplete?: () => void;
}) {
  useI18n();
  const latest = useRef({ open, onCloseComplete });
  latest.current = { open, onCloseComplete };
  const backdropRef = useCallback((el: HTMLDivElement | null) => {
    if (!el && !latest.current.open) latest.current.onCloseComplete?.();
  }, []);
  const handleOpenChange = (next: boolean) => { if (!next && !isPending) onCancel(); };
  return (
    <AlertDialog isOpen={open} onOpenChange={handleOpenChange}>
      <AlertDialog.Backdrop ref={backdropRef} isOpen={open} isKeyboardDismissDisabled={isKeyboardDismissDisabled || isPending} onOpenChange={handleOpenChange}>
        <AlertDialog.Container placement="center" size="sm">
          <AlertDialog.Dialog>
            <AlertDialog.Header>
              <AlertDialog.Icon status={status === "danger" ? "danger" : "warning"} />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            {description && <AlertDialog.Body>{description}</AlertDialog.Body>}
            <AlertDialog.Footer>
              <Button variant="tertiary" isDisabled={isPending} onPress={onCancel}>{cancelLabel}</Button>
              <Button variant={status === "danger" ? "danger" : "primary"} isPending={isPending} isDisabled={isConfirmDisabled || isPending} onPress={onConfirm}>{confirmLabel}</Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
