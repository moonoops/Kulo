import type { WorkspaceEffortMember } from "@kulo/protocol";
import { effortLabel } from "./effort-menu";
import { mentionPositions, mentionRanges, normalizeMention } from "./workspace-draft";

export function mentionChoices(raw: string, caret: number, members: readonly WorkspaceEffortMember[]) {
  const start = mentionPositions(raw).filter(i => i < caret).at(-1);
  if (start === undefined || /^[\w./-]/u.test(raw.slice(caret))) return;
  const query = normalizeMention(raw.slice(start + 1, caret));
  if (/^\s|\s$|\n/u.test(query)) return;
  const options = members.filter(m => normalizeMention(m.name).startsWith(query));
  if (!options.length || options.some(m => normalizeMention(m.name) === query)) return;
  return { start, end: caret, options };
}

export function insertMention(raw: string, range: { start: number; end: number }, name: string) {
  const tail = raw.slice(range.end);
  const added = "@" + name + (/^[\s,，。！？!?、：:]/u.test(tail) ? "" : " ");
  return { text: raw.slice(0, range.start) + added + tail, caret: range.start + added.length };
}

// Keep all editing and submission offsets in the underlying plain text. Only
// the text area and its highlight layer use the display string. Never strip
// something that looks like an effort from text typed or pasted by the user.
export function mentionView(raw: string, members: readonly WorkspaceEffortMember[]) {
  let value = "", previous = 0;
  const marks = (members.length ? mentionRanges(raw, members) : []).map(({ id, start, end }) => {
    const member = members.find(m => m.id === id)!;
    value += raw.slice(previous, start);
    const from = value.length;
    value += raw.slice(start, end);
    const label = value.length;
    if (member.effort) value += " (" + effortLabel(member.effort, member.options) + ")";
    previous = end;
    return { id, from, label, to: value.length, end };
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
  return { raw, value, marks, rawIndex, viewIndex };
}
export type MentionView = ReturnType<typeof mentionView>;

// An undo can restore a deleted mention after its group setting has changed.
// Remember just the emitted labels, never earlier drafts or the user's prose.
export function rememberMentionLabels(labels: Map<string, number>, view: MentionView) {
  for (const { from, label, to } of view.marks) {
    if (label < to) labels.set(view.value.slice(from, to), label - from);
  }
}

export function readMentionHistory(value: string, caret: number, labels: ReadonlyMap<string, number>) {
  let text = value;
  for (const start of mentionPositions(value).reverse()) {
    for (const [rendered, nameLength] of labels) {
      if (!value.startsWith(rendered, start)) continue;
      const from = start + nameLength, end = start + rendered.length;
      text = text.slice(0, from) + text.slice(end);
      caret -= Math.max(0, Math.min(caret, end) - from);
      break;
    }
  }
  return { text, caret };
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
export function mentionPreedit(view: MentionView, value: string, caret: number) {
  if (!view.marks.length || value === view.value) return { value, marks: view.marks };
  const { first, last } = editRange(view.value, value, caret);
  const shift = value.length - view.value.length;
  const marks = view.marks.flatMap(({ id, from, to }) => {
    if (to <= first) return [{ id, from, to }];
    if (from >= last) return [{ id, from: from + shift, to: to + shift }];
    return [];
  });
  return { value, marks };
}

export function readMentionEdit(view: MentionView, value: string, caret: number, selectionStart = caret) {
  if (view.value === view.raw) return { text: value, caret };
  const { first, last, tail } = editRange(view.value, value, caret, selectionStart);
  const start = view.rawIndex(first);
  return {
    text: view.raw.slice(0, start) + value.slice(first, tail) + view.raw.slice(view.rawIndex(last)),
    caret: start + caret - first,
  };
}
