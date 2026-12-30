import { useRef, useState, type ReactNode } from "react";
import { Button } from "@heroui/react";
import { DropIndicator, GridList, GridListItem, useDragAndDrop } from "react-aria-components";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { moveSidebarEntry, sidebarDropSlots, type SidebarEntry } from "./sidebar-order";

interface SidebarRow extends SidebarEntry {
  label: string;
  content: ReactNode;
}

const dragType = "application/x-kulo-sidebar-row";

export function SidebarReorderList({ label, className, rows, onReorder, emptyState }: {
  label: string;
  className: string;
  emptyState?: ReactNode;
  rows: SidebarRow[];
  onReorder: (siblings: string[]) => void;
}) {
  const { t } = useI18n();
  const source = useRef("");
  const allowDrag = useRef(false);
  const [pointerDragFocus, setPointerDragFocus] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const { canMove, gapFor } = sidebarDropSlots(rows);
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: () => [{ [dragType]: "move" }],
    getAllowedDropOperations: () => ["move"],
    acceptedDragTypes: [dragType],
    onDragStart: event => { source.current = String([...event.keys][0]); },
    onDragEnd: () => { source.current = ""; },
    getDropOperation: target => target.type === "item" &&
      gapFor(source.current, String(target.key), target.dropPosition) !== undefined ? "move" : "cancel",
    onReorder: ({ keys, target }) => {
      const id = String([...keys][0]);
      const gap = gapFor(id, String(target.key), target.dropPosition);
      if (gap === undefined) return;
      const ids = moveSidebarEntry(rows, id, gap);
      if (ids) onReorder(ids);
    },
    renderDropIndicator: target => <DropIndicator target={target} className="kulo-sidebar-drop" />,
  });

  // GridList restores keyboard-style focus even after a native pointer drop.
  // Reordering can briefly blur the moved button before dragend.
  return <nav aria-label={label} className={className} data-pointer-drag-focus={pointerDragFocus || undefined}
    onFocusCapture={event => setRenaming(event.target.matches(".kulo-topic-rename"))}
    onBlurCapture={() => { if (!source.current) setPointerDragFocus(false); }}
    onKeyDownCapture={() => setPointerDragFocus(false)}
    onPointerDownCapture={event => {
      allowDrag.current = event.target instanceof Element &&
        !!event.target.closest("[data-movable] :is(.kulo-topic-select, .kulo-personal-bot-select)");
    }}
    onDragStartCapture={event => {
      if (!allowDrag.current) event.preventDefault();
      else setPointerDragFocus(true);
    }}>
    {!rows.length ? emptyState : (
      <GridList aria-label={label} className="kulo-sidebar-order" keyboardNavigationBehavior={renaming ? "tab" : "arrow"}
        selectionMode="none" dragAndDropHooks={dragAndDropHooks}>
        {rows.map(row => (
          <GridListItem key={row.id} id={row.id} textValue={row.label} className="kulo-sidebar-entry"
            data-movable={canMove(row) || undefined} focusMode="child">
            {row.content}
            <Button slot="drag" isDisabled={!canMove(row)} variant="ghost" size="sm" isIconOnly className="kulo-sidebar-grip"
              aria-label={t(`调整${row.label}的顺序`, `Reorder ${row.label}`)}>
              <KuloIcon name="grip" size={20} strokeWidth={3} />
            </Button>
          </GridListItem>
        ))}
      </GridList>
    )}
  </nav>;
}
