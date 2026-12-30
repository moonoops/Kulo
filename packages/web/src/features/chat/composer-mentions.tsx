import {
  Fragment, useId, useLayoutEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject,
} from "react";
import { isPlanServiceAgent, type TopicCollaboration, type WorkspaceEffortMember } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { useCollaboration } from "../collaboration/context";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { insertMention, mentionChoices, mentionPreedit, mentionView, readMentionEdit, replaceText, MentionHistory, type MentionEdit, type MentionView } from "./composer-mentions-text";
import type { DraftChange, DraftMention } from "./workspace-draft";
import { MemberEffortMenu, useChatEfforts } from "./effort-menu";
import "./composer-mentions.css";

const empty: WorkspaceEffortMember[] = [];
type Input = HTMLTextAreaElement;
type Caret = { text: string; start: number; end: number; direction?: Input["selectionDirection"] };
type MentionDisplay = ReturnType<typeof mentionPreedit>;

function readSelection(el: Input, view: MentionView): Caret {
  return { text: view.raw, start: view.rawIndex(el.selectionStart), end: view.rawIndex(el.selectionEnd), direction: el.selectionDirection };
}

function MentionLayer({ view, layer }: { view: MentionDisplay; layer: RefObject<HTMLDivElement | null> }) {
  return (
    <div ref={layer} className="kulo-mention-layer kulo-composer-input pointer-events-none absolute inset-0 select-none overflow-hidden">
      {view.marks.map(({ id, from, to }, i) => (
        <Fragment key={id + ":" + i}>
          <span aria-hidden="true">{view.value.slice(view.marks[i - 1]?.to ?? 0, from)}</span>
          <MemberEffortMenu agentId={id} inlineText className="kulo-mention-target">
            <span className="kulo-mention-label">{view.value.slice(from, to)}</span>
          </MemberEffortMenu>
        </Fragment>
      ))}
      <span aria-hidden="true">{view.value.slice(view.marks.at(-1)?.to)}{"\u200b"}</span>
    </div>
  );
}

export function useComposerMentions(
  enabled: boolean, input: RefObject<Input | null>, raw: string,
  update: DraftChange, conversationKey?: string, mentions?: DraftMention[], group?: TopicCollaboration, draftRevision?: number,
) {
  const efforts = useChatEfforts();
  const { agents } = useCollaboration();
  const active = enabled && (group ? group.kind !== "direct" : efforts.group);
  const members = active && efforts.group ? efforts.members : empty;
  const roster = active && group && !efforts.group
    ? agents.filter(a => group.members.includes(a.id) && a.enabled !== false && !isPlanServiceAgent(a)) : members;
  const view = useMemo(() => mentionView(raw, members, active ? mentions : undefined), [raw, members, active, mentions]);
  const mirror = useRef<HTMLDivElement>(null);
  const id = useId();
  const caret = useRef<Caret | undefined>(undefined);
  const [search, setSearch] = useState<{ text: string; at: number; index: number; key?: string }>();
  const composing = useRef<MentionView | undefined>(undefined);
  const [composition, setComposition] = useState<MentionDisplay>();
  const nativeEdit = useRef<(MentionEdit & { expected: string }) | undefined>(undefined);
  const history = useRef(new MentionHistory());
  const editStart = useRef<number | undefined>(undefined);
  const choices = active && search && search.text === raw && search.key === conversationKey && !composing.current
    ? mentionChoices(raw, search.at, roster) : undefined;
  const avatars = choices && new Map(agents.map(agent => [agent.id, agent.avatar]));
  const selected = choices ? Math.min(search!.index, choices.options.length - 1) : 0;
  const optionId = (i: number) => id + "-" + i;
  const display = composition ?? view;
  const highlighted = active && !!display.marks.length;
  const dismiss = () => setSearch(undefined);

  function syncScroll() {
    const el = input.current, layer = mirror.current;
    if (!el || !layer) return;
    layer.scrollTop = el.scrollTop;
    layer.scrollLeft = el.scrollLeft;
  }

  useLayoutEffect(() => {
    history.current = new MentionHistory();
    caret.current = undefined;
    composing.current = undefined;
    nativeEdit.current = undefined;
    editStart.current = undefined;
    setComposition(undefined);
    dismiss();
  }, [conversationKey, draftRevision]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el || composing.current) return;
    if (caret.current?.text === raw) {
      const { start, end, direction } = caret.current;
      const a = view.viewIndex(start), b = view.viewIndex(end);
      if (a !== el.selectionStart || b !== el.selectionEnd) el.setSelectionRange?.(a, b, direction);
    }
    if (!active) caret.current = undefined;
  }, [active, view, composition, input]);

  useLayoutEffect(() => {
    const el = input.current, layer = mirror.current;
    if (!el || !layer) return;
    const fit = () => {
      const style = getComputedStyle(el);
      layer.style.width = el.clientWidth + "px";
      layer.style.paddingInline = style.paddingInline;
      layer.style.whiteSpace = style.whiteSpace;
      layer.style.overflowWrap = style.overflowWrap;
      syncScroll();
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [highlighted, display.value, input]);

  useLayoutEffect(() => {
    if (!choices) return;
    document.getElementById(optionId(selected))?.scrollIntoView?.({ block: "nearest" });
  }, [search, selected]);

  // Assigning textarea.value after a paste clears the browser undo buffer.
  // When annotations change, commit the whole visible edit in one native step.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el || !active) return;
    const beforeInput = (e: InputEvent) => {
      if (nativeEdit.current || e.isComposing || composing.current) return;
      editStart.current = el.selectionStart;
      if (el.selectionStart === el.selectionEnd && e.inputType === "deleteContentBackward") {
        const mark = view.marks.find(m => m.to === el.selectionStart && m.to > m.label);
        if (mark) {
          const last = [...raw.slice(0, mark.end)].at(-1)!;
          el.setSelectionRange(mark.label - last.length, mark.to);
        }
      }
      if (!e.cancelable || !e.data || !view.marks.length || !["insertFromPaste", "insertText"].includes(e.inputType)) return;
      const { start, end } = readSelection(el, view);
      const data = e.data.replace(/\r\n?/g, "\n");
      const edit = replaceText(view, start, end, data);
      const next = mentionView(edit.text, members, edit.mentions);
      if (next.value === view.value.slice(0, el.selectionStart) + data + view.value.slice(el.selectionEnd)) return;
      e.preventDefault();
      replace(start, end, edit);
    };
    // React skips onChange if the visible text is unchanged (e.g. pasting
    // the exact same name over a picked member without an effort label).
    const sameText = (e: Event) => {
      const type = (e as InputEvent).inputType;
      if (el.value !== view.value || composing.current || nativeEdit.current) return;
      if (type?.startsWith("history")) {
        apply(history.current.restore(view, el.value, el.selectionEnd, type === "historyRedo"), false, false);
      } else if (editStart.current !== undefined && editStart.current < el.selectionEnd) {
        const edit = readMentionEdit(view, el.value, el.selectionEnd, editStart.current);
        if (edit.mentions.length !== view.marks.length) apply(edit, false);
      }
      editStart.current = undefined;
    };
    el.addEventListener("beforeinput", beforeInput);
    el.addEventListener("input", sameText);
    return () => {
      el.removeEventListener("beforeinput", beforeInput);
      el.removeEventListener("input", sameText);
    };
  }, [input, view, active]);

  function apply(edit: MentionEdit, suggest: boolean, record = true) {
    if (record) history.current.record(view);
    caret.current = { text: edit.text, start: edit.caret, end: edit.caret };
    setSearch(suggest ? { text: edit.text, at: edit.caret, index: 0, key: conversationKey } : undefined);
    update(edit.text, edit.mentions);
  }

  function onChange(e: ChangeEvent<Input>) {
    const el = e.target;
    if (!active) return update(el.value);
    const native = e.nativeEvent as InputEvent;
    if (composing.current) {
      setComposition(mentionPreedit(composing.current, el.value, el.selectionEnd, editStart.current));
      return;
    }
    const command = nativeEdit.current?.expected === el.value ? nativeEdit.current : undefined;
    nativeEdit.current = undefined;
    const undo = !command && native.inputType?.startsWith("history");
    const edit = command ?? (undo
      ? history.current.restore(view, el.value, el.selectionEnd, native.inputType === "historyRedo")
      : readMentionEdit(view, el.value, el.selectionEnd ?? el.value.length, editStart.current));
    editStart.current = undefined;
    apply(edit, !command && !/Paste|Drop|history/i.test(native.inputType), !undo);
  }

  // Prefer the browser's edit command for a single native undo step. Keep the
  // plain-text replacement authoritative even if the browser has no command.
  function replace(start: number, end: number, edit: MentionEdit) {
    const el = input.current;
    if (!el) return;
    dismiss();
    el.focus({ preventScroll: true });
    const next = mentionView(edit.text, members, edit.mentions);
    if (next.value === view.value) return apply(edit, false);
    let a = 0, b = view.value.length, c = next.value.length;
    const from = view.viewIndex(start), to = view.viewIndex(end), cursor = next.viewIndex(edit.caret);
    while (a < from && a < cursor && view.value[a] === next.value[a]) ++a;
    while (b > to && c > cursor && view.value[b - 1] === next.value[c - 1]) { --b; --c; }
    el.setSelectionRange?.(a, b);
    const insert = next.value.slice(a, c);
    nativeEdit.current = { ...edit, expected: next.value };
    if (!document.execCommand?.(insert ? "insertText" : "delete", false, insert)) {
      nativeEdit.current = undefined;
      apply(edit, false);
    }
  }

  function choose(index: number) {
    const person = choices?.options[index];
    if (choices && person) replace(choices.start, choices.end, insertMention(view, choices, person, group?.revision));
  }

  function handleKey(e: KeyboardEvent<Input>, action?: "newline" | "send") {
    if (!active) return false;
    const el = e.currentTarget;
    if (choices && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      const n = choices.options.length;
      if (["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") dismiss();
        else if (e.key === "Enter" || e.key === "Tab") choose(selected);
        else setSearch({ ...search!, index: (selected + n + (e.key === "ArrowUp" ? -1 : 1)) % n });
        return true;
      }
    }
    if (action === "newline") {
      e.preventDefault();
      const { start, end } = readSelection(el, view);
      replace(start, end, replaceText(view, start, end, "\n"));
      return true;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") dismiss();
    return false;
  }

  function onSelect() {
    const el = input.current;
    if (!el || composing.current || el.value !== view.value) return;
    const prev = caret.current;
    const range = readSelection(el, view);
    const label = view.marks.find(m => m.label <= el.selectionStart && el.selectionStart < m.to);
    if (label && prev?.start === label.end) {
      --range.start;
      if (el.selectionStart === el.selectionEnd) range.end = range.start;
    }
    if (view.value !== raw) {
      const a = view.viewIndex(range.start), b = view.viewIndex(range.end);
      if (a !== el.selectionStart || b !== el.selectionEnd) el.setSelectionRange(a, b, range.direction);
    }
    caret.current = range;
    if (search && (range.start !== range.end || range.end !== search.at)) dismiss();
  }

  function clipboard(e: ClipboardEvent<Input>) {
    const el = e.currentTarget, { start, end } = readSelection(el, view);
    if (el.selectionEnd - el.selectionStart === end - start) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", raw.slice(start, end));
    if (e.type === "cut" && start < end) replace(start, end, replaceText(view, start, end, ""));
  }

  function startComposition() {
    if (!active) return;
    dismiss();
    composing.current = view;
    editStart.current = input.current?.selectionStart;
    setComposition(view);
  }

  function endComposition() {
    const initial = composing.current, el = input.current;
    if (!initial || !el) return;
    composing.current = undefined;
    setComposition(undefined);
    const edit = readMentionEdit(initial, el.value, el.selectionEnd, editStart.current);
    editStart.current = undefined;
    if (el.value !== initial.value) apply(edit, true);
    else setSearch({ text: raw, at: edit.caret, index: 0, key: conversationKey });
  }

  return {
    active, value: display.value, onChange, handleKey, startComposition, endComposition, saving: enabled && efforts.busy,
    inputProps: !active ? {} : {
      "aria-autocomplete": "list" as const,
      "aria-controls": choices ? id : undefined,
      "aria-activedescendant": choices ? optionId(selected) : undefined,
      "data-mentions": highlighted || undefined,
      onScroll: syncScroll, onBlur: dismiss, onSelect, onCopy: clipboard, onCut: clipboard,
      onDragStart: (e: DragEvent<Input>) => {
        const { start, end } = readSelection(e.currentTarget, view);
        if (view.value !== raw) e.dataTransfer.setData("text/plain", raw.slice(start, end));
      },
    },
    layer: active && <>
      {highlighted && <MentionLayer layer={mirror} view={display} />}
      {choices && (
        <ul role="listbox" id={id} aria-label={t("选择成员", "Mention a member")}
          className="kulo-mention-choices scrollbar absolute start-0 z-10 space-y-1 overflow-y-auto p-1 text-sm">
          {choices.options.map((member, i) => (
            <li key={member.id} role="option" id={optionId(i)} aria-selected={selected === i}
              className="flex cursor-pointer items-center gap-2 px-3 py-2 pointer-coarse:min-h-11"
              onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}
              onPointerMove={() => { if (selected !== i) setSearch({ ...search!, index: i }); }}>
              <WorkspaceAvatar agentId={member.id} avatar={avatars?.get(member.id)} name={member.name} size={24} />
              <span className="truncate">{member.name}</span>
            </li>
          ))}
        </ul>
      )}
    </>,
  };
}
