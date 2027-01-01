import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@heroui/react";
import { DropIndicator, GridList, GridListItem, useDragAndDrop } from "react-aria-components";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { moveSidebarEntry, sidebarDropSlots, type SidebarEntry } from "./sidebar-order";
import { SidebarReorderController, type ExpandAnimationPlan } from "./sidebar-reorder-controller";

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
  const navRef = useRef<HTMLElement>(null);
  const listWrapRef = useRef<HTMLDivElement>(null);
  const pocketRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const kbSource = useRef("");
  const pendingExpandRef = useRef<ExpandAnimationPlan | undefined>(undefined);
  const [commitSeq, setCommitSeq] = useState(0);
  const [pointerDragFocus, setPointerDragFocus] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const controllerRef = useRef<SidebarReorderController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new SidebarReorderController({
      getNav: () => navRef.current,
      getList: () => listWrapRef.current?.querySelector<HTMLElement>(".kulo-sidebar-order") ?? null,
      getPocket: () => pocketRef.current,
      getRows: () => rowsRef.current,
      onPointerDragFocus: active => setPointerDragFocus(active),
      onCommit: payload => {
        pendingExpandRef.current = payload.expand;
        if (payload.siblings) onReorderRef.current(payload.siblings);
        setCommitSeq(n => n + 1);
      },
    });
  }

  useLayoutEffect(() => {
    if (commitSeq === 0) return;
    const expand = pendingExpandRef.current;
    pendingExpandRef.current = undefined;
    controllerRef.current?.completeCommitAndExpand(expand);
  }, [commitSeq]);

  useEffect(() => () => {
    controllerRef.current?.dispose();
  }, []);

  const { canMove, gapFor } = sidebarDropSlots(rows);

  // Keep React Aria GridList dragAndDropHooks for accessible keyboard reordering
  // (via focus-visible .kulo-sidebar-grip); pointer drags are handled by the spring controller.
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: () => [{ [dragType]: "move" }],
    getAllowedDropOperations: () => ["move"],
    acceptedDragTypes: [dragType],
    onDragStart: event => { kbSource.current = String([...event.keys][0]); },
    onDragEnd: () => { kbSource.current = ""; },
    getDropOperation: target => target.type === "item" &&
      gapFor(kbSource.current, String(target.key), target.dropPosition) !== undefined ? "move" : "cancel",
    onReorder: ({ keys, target }) => {
      const id = String([...keys][0]);
      const gap = gapFor(id, String(target.key), target.dropPosition);
      if (gap === undefined) return;
      const ids = moveSidebarEntry(rows, id, gap);
      if (ids) onReorder(ids);
    },
    renderDropIndicator: target => <DropIndicator target={target} className="kulo-sidebar-drop" />,
  });

  return <nav ref={navRef} aria-label={label} className={className} data-pointer-drag-focus={pointerDragFocus || undefined}
    onFocusCapture={event => setRenaming(event.target.matches(".kulo-topic-rename"))}
    onBlurCapture={() => { if (!kbSource.current && !controllerRef.current?.isDragging()) setPointerDragFocus(false); }}
    onKeyDownCapture={() => setPointerDragFocus(false)}
    onPointerDownCapture={event => {
      if (renaming) return;
      const rowEl = event.target instanceof Element ? event.target.closest<HTMLElement>(".kulo-sidebar-entry[data-row-id]") : null;
      const rowId = rowEl?.dataset.rowId;
      if (rowId) controllerRef.current?.handlePointerDown(event.nativeEvent, rowId);
    }}
    onDragStartCapture={event => {
      // Prevent HTML5 native pointer drag bitmap ghost; pointer drags use spring physics.
      event.preventDefault();
    }}>
    {!rows.length ? emptyState : (
      <div ref={listWrapRef} className="kulo-sidebar-order-stage">
        <div ref={pocketRef} className="kulo-sidebar-pocket" aria-hidden="true" />
        <GridList aria-label={label} className="kulo-sidebar-order" keyboardNavigationBehavior={renaming ? "tab" : "arrow"}
          selectionMode="none" dragAndDropHooks={dragAndDropHooks}>
          {rows.map(row => (
            <GridListItem key={row.id} id={row.id} textValue={row.label} className="kulo-sidebar-entry"
              data-row-id={row.id} data-movable={canMove(row) || undefined} focusMode="child">
              {row.content}
              <Button slot="drag" isDisabled={!canMove(row)} variant="ghost" size="sm" isIconOnly className="kulo-sidebar-grip"
                aria-label={t(`调整${row.label}的顺序`, `Reorder ${row.label}`)}>
                <KuloIcon name="grip" size={20} strokeWidth={3} />
              </Button>
            </GridListItem>
          ))}
        </GridList>
      </div>
    )}
  </nav>;
}
