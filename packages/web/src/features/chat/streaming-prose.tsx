import { memo, useState, type ReactNode } from "react";
import type { Components } from "react-markdown";

const MAX_BATCHES = 4;

// Keep only a short overlap between incoming batches. Keys are offsets within
// the rendered text so a later update never restarts an earlier fade.
const StreamingText = memo(function StreamingText({ text }: { text: string }) {
  const [tail, setTail] = useState({ text, starts: [] as number[] });
  if (tail.text !== text) {
    const offset = tail.text.length;
    // A chunk can finish a character (e.g. a joined emoji or accent).
    const append = text.startsWith(tail.text) && !tail.text.endsWith("\u200d")
      && !/^[\uDC00-\uDFFF\u200D\p{Mark}\p{Emoji_Modifier}]/u.test(text.slice(offset));
    setTail({ text, starts: append ? [...tail.starts, offset].slice(-MAX_BATCHES) : [] });
    return null;
  }
  const { starts } = tail;
  if (!starts.length) return text;
  const settle = () => setTail(current => current === tail ? { text, starts: [] } : current);
  return <>{text.slice(0, starts[0])}{starts.map((start, i) => (
    <span key={start} className="kulo-stream-delta" onAnimationEnd={i === starts.length - 1 ? settle : undefined}>
      {text.slice(start, starts[i + 1])}
    </span>
  ))}</>;
});

// Split only the trailing plain text after Markdown has resolved formatting.
// Links, emphasis, inline code and any preceding children stay in place.
function withTail(children: ReactNode) {
  if (typeof children === "string") return <StreamingText text={children} />;
  const nodes = Array.isArray(children) ? children : [children];
  const last = nodes.at(-1);
  const prefix = typeof last === "string" ? nodes.slice(0, -1) : nodes;
  return [...prefix, <StreamingText key={prefix.length} text={typeof last === "string" ? last : ""} />];
}

export const streamingProse: Components = {
  p: ({ node, children, ...props }) => <p {...props}>{withTail(children)}</p>,
  li: ({ node, children, ...props }) => <li {...props}>{withTail(children)}</li>,
};
