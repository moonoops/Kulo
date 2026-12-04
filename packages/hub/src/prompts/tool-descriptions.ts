/**
 * Shared model-facing tool descriptions for Kulo Orchestrator, Content, and Worker tools.
 * Following the tool-local rule placement pattern, parameter- and tool-specific constraints live
 * directly alongside the tool declarations so the model sees them at call time.
 */

export const KULO_DISPATCH_DESCRIPTION =
  "Dispatch a durable background Worker ticket (multi-step coding, builds/tests, browser/desktop/Android, external Agents, or standalone .html reports). Pin project_id without env_id/workspace_dir; omit workspace_dir for isolated table/<ticket> sandbox, or pass it for existing ungrouped files. Use target_scope ('hub_local'|'sender_device') when ungrouped; execution_domain='android' for phones. Pass attachment_ids/board_id/review_ticket_id instead of copying prose; reuse command_id on retry.";

export const KULO_DISPATCH_GOAL_DESCRIPTION =
  "Self-contained task for the Worker (no chat/identity/private memory access; never include secrets).";

export const KULO_DISPATCH_EXECUTE_AT_DESCRIPTION =
  "Scheduled ISO 8601 time with timezone (from sentAt in [KULO_MESSAGE_SOURCE]).";

export const KULO_DISPATCH_REPEAT_EVERY_DESCRIPTION =
  "Repeat interval in seconds (requires execute_at). For incoming messages/events use kulo_assistant_watch via tool_search.";

export const KULO_STOP_DESCRIPTION =
  "Stop a Ticket immediately (never auto-resumes). Skip if card action already carries systemEffect: ticket_stopped.";

export const KULO_REPORT_DESCRIPTION =
  'Report progress, a blocker, completion, or failure to the main Agent. Files are privately staged for the main Agent to inspect; only the main Agent may approve and publish them to the user. A ready report never means approved or sent. The main Agent does not receive your transcript, tool output, or reasoning, so a closing remark like "done" gives it nothing to use: include the result and the evidence. Report earlier when a partial finding changes what it should do next.';

export const KULO_UI_SHOW_DESCRIPTION =
  'Publish an interactive HeroUI v3 card (choices, forms, selectable tables; read `genui-cards` for multi-element/tabbed/chart cards). Example: `{"root":"main","elements":{"main":{"type":"Stack","props":{"gap":"md"},"children":["q","go"]},"q":{"type":"Choice","props":{"field":"choice","options":[{"value":"a","label":"Option A"}],"required":true}},"go":{"type":"Button","props":{"actionId":"ok","label":"Confirm","variant":"primary"}}},"state":{"values":{}}}` + `actions:[{"id":"ok","label":"Confirm","kind":"submit"}]` (<=80 elements, depth 8; no JS/style/class/URLs).';

export const KULO_UI_DIAGRAM_DESCRIPTION =
  "Embed an inline SVG chart or diagram in Main Chat when a visual is requested or materially clarifies complex structure (takeaway first; `--d-*` tokens; read `diagram-design` via `kulo_skill_read`, which auto-loads this tool; never invent points). `fallback_text` (up to 4000 chars) MUST be a self-sufficient text/ASCII/Markdown equivalent covering all key labels, relationships, and values; never leave dangling 'in the diagram above' prose references without inline explanation. 关键词：画图 图表 流程图 架构图 时序图 对比图 SVG diagram chart flowchart";
