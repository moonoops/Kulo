export const mainMember = { id: "kulo", name: "Kulo" };

// Test fixtures must name each selection explicitly, in editor order.
export function picked(text: string, ...members: { id: string; name: string }[]) {
  let cursor = 0;
  const workspaceMentions = members.map(({ id, name }) => {
    const start = text.indexOf("@" + name, cursor);
    if (start < 0) throw new Error(`Missing selected @${name} after offset ${cursor}`);
    cursor = start + 1 + name.length;
    return { id, name, start, end: cursor };
  });
  return { workspaceMentions };
}
