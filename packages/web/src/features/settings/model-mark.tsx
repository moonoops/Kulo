import type { ExternalAgentKind } from "@kulo/protocol";
import { KuloIcon } from "../../kulo-icon";

/** Local glyphs keep the catalog usable without fetching third-party images. */
export function ModelMark({ kind, name = "" }: { kind?: ExternalAgentKind; name?: string }) {
  const key = (kind ?? name).toLowerCase();
  const svg = (shape: React.ReactNode, color = "currentColor") => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill={color} className="shrink-0" aria-hidden="true">{shape}</svg>
  );
  if (/claude|anthropic/.test(key)) return svg(Array.from({ length: 12 }, (_, i) =>
    <path key={i} d="M10.7 12 10 1.7 12.2.4 13 12Z" transform={`rotate(${i * 30} 12 12)`} />), "#dc7751");
  if (/^codex|openai|^gpt-|^o[134]/.test(key)) return svg(Array.from({ length: 6 }, (_, i) =>
    <path key={i} d="M8.3 14V7a5.6 5.6 0 0 1 10.4-2.7" fill="none" stroke="currentColor" strokeWidth="1.85" transform={`rotate(${i * 60} 12 12)`} />));
  if (key === "opencode") return svg(<path fillRule="evenodd" d="M3 1h18v22H3zM7 5v14h10V5zM8 10h8v8H8z" />);
  if (key === "antigravity") return svg(<path d="M1 20 9 4a3.3 3.3 0 0 1 6 0l8 16-4 .8-7-13-7 13z" />, "#568ee8");
  if (key === "pi") return svg(<path d="M2 6h20v3h-4v7.5q0 2 3.4 1.3l.2 3.1c-5 1.3-7.4-.6-7.4-4.5V9H9.5c0 6.8-.6 9.4-3 13L3 20c2-3.4 2.7-5.6 2.7-11H2z" />);
  if (/gemini|google/.test(key)) return svg(<path d="M12 0Q13 11 24 12 13 13 12 24 11 13 0 12 11 11 12 0" />, "#568df6");
  if (/deepseek|^dsh$/.test(key)) return svg(<path d="M1 8q6-6 14 3l2 1q-2-4-1-7 4 1 4 4l4-1q-1 4-4 5C16 26 4 20 1 8m5 2a1 1 0 1 0 2 0 1 1 0 0 0-2 0" />, "#4686ff");
  if (/kimi|moonshot/.test(key)) return svg(<><path d="M2 3h4v8l10-8h5L10 12l11 9h-6l-9-7v7H2z" /><circle cx="21" cy="2" r="2" fill="#5084ee" /></>);
  if (/grok|^xai/.test(key)) return svg(<path d="M2 21 17 2h5L7 21zM3 5h5l13 16h-5z" />);
  if (/glm|zhipu/.test(key)) return svg(<><ellipse cx="12" cy="12" rx="10" ry="6" fill="none" stroke="currentColor" strokeWidth="2" transform="rotate(-24 12 12)" /><ellipse cx="12" cy="12" rx="10" ry="6" fill="none" stroke="#577bf1" strokeWidth="2.5" /></>);
  if (key.includes("minimax")) return svg(<path d="M2 17V9m4 5V6m4 12V5m4 14V8m4 10V6m4 11v-6" stroke="#ed4669" strokeWidth="3" strokeLinecap="round" />);
  if (/modelbest|minicpm/.test(key)) return svg(<path d="M3 18V6l5.5 6.5L14 6v12M17 12a3.5 3.5 0 1 0 3.5-3.5" fill="none" stroke="#ff6b2c" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />);
  return <KuloIcon name={kind ? "terminal" : "token"} size={18} className="shrink-0 text-muted" />;
}
