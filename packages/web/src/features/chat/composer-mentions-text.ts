import type { WorkspaceEffortMember } from "@kulo/protocol";
import { effortLabel } from "./effort-menu";
import { editMentions, mentionPositions, normalizeMention, type DraftMention } from "./workspace-draft";

export type MentionEdit = { text: string; caret: number; mentions: DraftMention[] };
export type Choice = Pick<WorkspaceEffortMember, "id" | "name">;

export function mentionChoices(raw: string, caret: number, members: readonly Choice[]) {
  const start = mentionPositions(raw).filter(i => i < caret).at(-1);
  if (start === undefined || /^[\w./-]/u.test(raw.slice(caret))) return;
  const query = normalizeMention(raw.slice(start + 1, caret));
  if (/^\s|\s$|\n/u.test(query)) return;
  const options = members.filter(m => normalizeMention(m.name).startsWith(query));
  if (!options.length || options.some(m => normalizeMention(m.name) === query)) return;
  return { start, end: caret, options };
}

export function replaceText(view: MentionView, start: number, end: number, added: string): MentionEdit {
  return {
    text: view.raw.slice(0, start) + added + view.raw.slice(end),
    caret: start + added.length,
    mentions: editMentions(view.mentions, start, end, start + added.length - end),
  };
}

export function insertMention(view: MentionView, range: { start: number; end: number }, member: Choice, revision?: number) {
  const { start, end } = range, { id, name } = member;
  const added = "@" + name + (/^[\s,，。！？!?、：:]/u.test(view.raw.slice(end)) ? "" : " ");
  const edit = replaceText(view, start, end, added);
  edit.mentions.push({ id, name, start, end: start + 1 + name.length, revision });
  edit.mentions.sort((a, b) => a.start - b.start);
  return edit;
}

// Only the textarea and its highlight layer use the effort annotation.
// The raw draft and the wire always use the undecorated string.
export function mentionView(raw: string, members: readonly WorkspaceEffortMember[], mentions: readonly DraftMention[] = []) {
  let value = "", previous = 0;
  const marks = mentions.map(mention => {
    const { id, start, end } = mention;
    const member = members.find(m => m.id === id);
    value += raw.slice(previous, start);
    const from = value.length;
    value += raw.slice(start, end);
    const label = value.length;
    if (member?.effort) value += " (" + effortLabel(member.effort, member.options) + ")";
    previous = end;
    return { id, from, label, to: value.length, end, mention };
  });
  value += raw.slice(previous);
  function rawIndex(offset: number) {
    let i = offset;
    for (const { label, to } of marks) {
      if (offset <= label) break;
      i -= Math.min(offset, to) - label;
    }
    return i;
  }
  function viewIndex(offset: number) {
    let i = offset;
    for (const { end, to, label } of marks) {
      if (offset < end) break;
      i += to - label;
    }
    return i;
  }
  return { raw, value, marks, mentions, rawIndex, viewIndex };
}
export type MentionView = ReturnType<typeof mentionView>;

// Keep only positional annotations for native undo. A cut followed by a
// paste of the same name must not give the paste the old recipient.
function frame(view: MentionView) {
  const marks = view.marks.map(({ from, label, to, mention }) => ({
    from, label, to, mention, rendered: view.value.slice(from, to),
  }));
  return { length: view.value.length, marks };
}
type Frame = ReturnType<typeof frame>;

export class MentionHistory {
  private undo: Frame[] = [];
  private redo: Frame[] = [];

  record(view: MentionView) {
    this.redo.length = 0;
    this.undo.push(frame(view));
    if (this.undo.length > 128) this.undo.shift();
  }

  restore(view: MentionView, value: string, caret: number, redo: boolean): MentionEdit {
    const source = redo ? this.redo : this.undo;
    const destination = redo ? this.undo : this.redo;
    // Browsers can coalesce a sequence of keystrokes into one step.
    const i = source.findLastIndex(f => f.length === value.length && f.marks.every(m => value.startsWith(m.rendered, m.from)));
    if (i < 0) return readMentionEdit(view, value, caret);
    destination.push(frame(view));
    const { marks } = source[i]!;
    source.length = i;
    let text = value;
    for (const { label, to } of [...marks].reverse()) {
      text = text.slice(0, label) + text.slice(to);
      caret -= Math.max(0, Math.min(caret, to) - label);
    }
    return { text, caret, mentions: marks.map(m => m.mention) };
  }
}

// A native textarea edit replaces one interval around the new caret. Constrain
// the common prefix by the caret so repeated identical text stays independent.
function editRange(old: string, value: string, caret: number, selectionStart = caret) {
  let first = 0, last = old.length, tail = value.length;
  while (tail > caret && last && old[last - 1] === value[tail - 1]) { --tail; --last; }
  while (first < last && first < Math.min(caret, selectionStart) && old[first] === value[first]) ++first;
  return { first, last, tail };
}

// Pinyin next to a name is provisional. Keep untouched mentions on either side
// of the edit and let the IME own the exact text until compositionend.
export function mentionPreedit(view: MentionView, value: string, caret: number, selectionStart?: number) {
  if (!view.marks.length || value === view.value) return { value, marks: view.marks };
  const { first, last } = editRange(view.value, value, caret, selectionStart);
  const shift = value.length - view.value.length;
  const marks = view.marks.flatMap(({ id, from, to }) => {
    if (to <= first) return [{ id, from, to }];
    if (from >= last) return [{ id, from: from + shift, to: to + shift }];
    return [];
  });
  return { value, marks };
}

export function readMentionEdit(view: MentionView, value: string, caret: number, selectionStart = caret): MentionEdit {
  if (!view.marks.length) return { text: value, caret, mentions: [] };
  const { first, last, tail } = editRange(view.value, value, caret, selectionStart);
  return replaceText(view, view.rawIndex(first), view.rawIndex(last), value.slice(first, tail));
}
