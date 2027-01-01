/**
 * Shared model-facing tool descriptions for Kulo Orchestrator, Content, and Worker tools.
 * Following the tool-local rule placement pattern, parameter- and tool-specific constraints live
 * directly alongside the tool declarations so the model sees them at call time.
 */

export const KULO_DISPATCH_DESCRIPTION =
  "Use {} for your own execution. The original request and authorized attachments carry over. Add only needed context, preserve assignments and limits. Omit schedule fields to run now. Use project_id for authorized directories, omit for scratch. Use target_scope when ungrouped and execution_domain='android' for phones. Reuse command_id on retry. For long work, optional notice announces your plan once.";

export const KULO_DISPATCH_GOAL_DESCRIPTION =
  "Task for a trigger without a chat request. Omit for chat.";

export const KULO_DISPATCH_EXECUTE_AT_DESCRIPTION =
  "First scheduled run in ISO 8601 with timezone. Use [KULO_MESSAGE_SOURCE] sentAt as reference.";

export const KULO_DISPATCH_REPEAT_EVERY_DESCRIPTION =
  "Positive whole seconds. Requires execute_at. For events use kulo_assistant_watch via tool_search.";

export const KULO_STOP_DESCRIPTION =
  "Stop a Ticket immediately (never auto-resumes). Skip if card action already carries systemEffect: ticket_stopped.";

export const KULO_UI_SHOW_DESCRIPTION =
  'Publish an interactive HeroUI v3 card (choices, forms, selectable tables; read `genui-cards` for multi-element/tabbed/chart cards). Example: `{"root":"main","elements":{"main":{"type":"Stack","props":{"gap":"md"},"children":["q","go"]},"q":{"type":"Choice","props":{"field":"choice","options":[{"value":"a","label":"Option A"}],"required":true}},"go":{"type":"Button","props":{"actionId":"ok","label":"Confirm","variant":"primary"}}},"state":{"values":{}}}` + `actions:[{"id":"ok","label":"Confirm","kind":"submit"}]` (<=80 elements, depth 8; no JS/style/class/URLs).';

export const KULO_UI_DIAGRAM_DESCRIPTION =
  "Embed an inline SVG chart or diagram in Main Chat when a visual is requested or materially clarifies complex structure (takeaway first; `--d-*` tokens; read `diagram-design` via `kulo_skill_read`, which auto-loads this tool; never invent points). `fallback_text` (up to 4000 chars) MUST be a self-sufficient text/ASCII/Markdown equivalent covering all key labels, relationships, and values; never leave dangling 'in the diagram above' prose references without inline explanation. 关键词：画图 图表 流程图 架构图 时序图 对比图 SVG diagram chart flowchart";
