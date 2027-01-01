import { isArtifactPreviewArgs, parseHistoryCitationRef, parseMemoryDateBound } from "@kulo/protocol";
import { CTRL_RE, isObj } from "./external-agent-rpc.js";
import { tryJson } from "./platform-fs.js";
import { ordinaryArguments, type ToolContracts } from "./mcp-action-contract.js";
import { opsContracts } from "./mcp-ops-contract.js";
import { deviceContracts } from "./mcp-device-contract.js";
import { S } from "./mcp-input-schema.js";

const nonBlank = (v: unknown) => typeof v === "string" && !!v.trim();
const readSkill = 'Read a known skill directly with {"action":"read","id":"<skill-id>"}. Reuse the supplied skill identifier. Omit resource for SKILL.md.';
const shared: ToolContracts = {
  kulo_skill: {
    usage: readSkill,
    actions: {
      list: { only: ["scope"], usage: "Use list to discover ids." },
      read: { required: ["id"], only: ["resource", "version"], usage: readSkill },
      inspect: { required: ["id"], only: ["version"] },
      materialize: { required: ["id"], only: [] },
      import: { signature: "source|id", only: ["source", "id"], usage: "Provide source or id. Requires manual review." },
      update: { required: ["id"], only: [], usage: "Requires manual review." },
      enable: { required: ["id"], only: ["audiences"] },
      disable: { required: ["id"], only: ["audiences"] },
      rollback: { required: ["id"], only: [] },
      remove: { required: ["id"], only: [] },
    },
    check: a => a.action === "import" && !nonBlank(a.source) && !nonBlank(a.id) ? "Provide source or id." : undefined,
  },
  kulo_tool_output_read: {
    usage: "Use exactly one archive_id or tool_call_id from a receipt. No paths. Without a receipt, do not rerun the original operation.",
    check(a) {
      if (nonBlank(a.archive_id) === nonBlank(a.tool_call_id) || (a.archive_id !== undefined && a.tool_call_id !== undefined))
        return "Expected exactly one nonblank receipt ID.";
      if (Number(a.end_line ?? Number.MAX_SAFE_INTEGER) < Number(a.start_line ?? 1)) return "end_line must be at least start_line.";
    },
  },
  kulo_web: {
    actions: {
      search: { required: ["query"], only: ["max_results", "include_domains", "exclude_domains", "time_range"] },
      fetch: { required: ["url"], only: [], usage: "Use an absolute HTTP(S) URL." },
    },
    check(a) {
      if (a.action !== "fetch") return;
      const url = URL.parse(String(a.url));
      if (CTRL_RE.test(String(a.url)) || !url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
        return "Use an HTTP(S) URL without credentials.";
    },
  },
  kulo_browser: deviceContracts.kulo_browser!,
  kulo_desktop: deviceContracts.kulo_desktop!,
  kulo_android: deviceContracts.kulo_android!,
  kulo_service: opsContracts.kulo_service!,
};

const mediaFields = ["name", "capability_id", "format"];
const uiFields = ["actions", "fallback_text"];
export const mainContracts: ToolContracts = {
  ...opsContracts, ...shared, kulo_life: deviceContracts.kulo_life!, kulo_connections: deviceContracts.kulo_connections!,
  kulo_batch_read: {
    units: { code: "UTF-8 bytes" },
    usage: 'Use JS with return and await tools.kulo_tool_output_read(args). Pass sources:[] for math only.',
    check: a => !nonBlank(a.code) ? "Supply nonblank JavaScript." : undefined,
  },
  kulo_memory: {
    actions: {
      history_recent: { only: ["limit"], usage: "This chat only. Omit scope." },
      history_read: { required: ["ref"], only: ["offset", "max_chars"], usage: "Copy the exact citation ref from a history result." },
      history_search: { required: ["query"], only: ["mode", "sort", "role", "after", "before", "limit", "scope", "cursor"],
        fields: { query: S(1024) }, when: { key: "mode", value: "phrase", fields: { query: S(256) } },
        usage: "Nonblank query. Use cursor from the last result. Scope: conversation, project or personal." },
      recall: { signature: "query|after|before", only: ["query", "budget", "limit", "scope", "after", "before"], usage: "Supply query or after/before (YYYY-MM-DD)." },
      retain: { required: ["content"], only: ["scope"], usage: "No secrets or health data." },
    },
    check(a) {
      if (a.action === "history_read" && !parseHistoryCitationRef(a.ref)) return "Invalid citation ref.";
      if (a.action === "history_search") {
        if (a.scope === "global") return "history_search does not support global scope.";
        if (!nonBlank(a.query)) return "Use a nonblank query.";
      }
      if (a.action === "retain" || a.action === "recall") {
        if (a.scope === "personal") return "Use global, project or topic scope for notes.";
        if (a.action === "recall" && ![a.query, a.after, a.before].some(nonBlank)) return "Provide a search query or date bound.";
      }
      try {
        const start = typeof a.after === "string" ? parseMemoryDateBound(a.after, "start") : -Infinity;
        const end = typeof a.before === "string" ? parseMemoryDateBound(a.before, "end") : Infinity;
        if (start > end) return "after must not be later than before.";
      } catch { return "Use YYYY-MM-DD or an ISO timestamp for after and before."; }
    },
  },
  kulo_present: {
    actions: {
      ui_show: { required: ["title", "spec_json"], only: uiFields },
      ui_update: { required: ["title", "spec_json", "card_id", "revision"], only: uiFields },
      diagram: { required: ["title", "svg", "fallback_text"], only: ["caption", "motion", "allow_geometry_warnings"] },
      publish_asset: { required: ["asset_id"], only: ["name", "mime_type", "caption"], usage: "Provide a managed asset_id, never a file path." },
      inspect_asset: { required: ["asset_id"], only: ["limit", "offset"], units: { limit: "UTF-16 units", offset: "UTF-16 units" },
        usage: "Provide a managed asset_id (or user_avatar/agent_avatar), never a file path. limit is a ceiling. Continue at nextOffset." },
      synthesize_speech: { required: ["text"], only: [] },
      generate_image: { required: ["operation_id", "prompt"], only: [...mediaFields, "aspect_ratio", "count"], fields: { name: S(180) } },
      generate_video: { required: ["operation_id", "prompt"], only: [...mediaFields, "duration_seconds"], fields: { name: S(180) } },
      media_status: { only: ["job_id"], usage: "Omit job_id to list this chat's jobs." },
      report_progress: { required: ["text", "evidence"], only: [], fields: { text: S(240) } },
    },
    check(a) {
      if (a.spec_json !== undefined && !ordinaryArguments(tryJson(String(a.spec_json)))) return "spec_json must be a JSON object encoded as a string.";
      if (Array.isArray(a.actions)) for (const item of a.actions) {
        if (item.fields_json === undefined) continue;
        const fields = tryJson(item.fields_json);
        if (!Array.isArray(fields) || !ordinaryArguments({ fields })) return "fields_json must encode an array of form fields.";
      }
    },
  },
};

export const workerContracts: ToolContracts = {
  ...shared,
  kulo_artifact: {
    actions: { preview: { required: ["path"], only: ["root", "widths", "motion"] } },
    check: a => isArtifactPreviewArgs(a) ? undefined : "Use a task-relative .html or .htm path without URLs, drive letters, parent segments or control characters.",
  },
  kulo_context_recall: {
    usage: "Supply a query for this assignment's authorized context.",
    check: a => !nonBlank(a.query) ? "Provide a nonblank query." : undefined,
  },
  kulo_context: {
    actions: {
      recall: { required: ["query"], only: [] },
      history_search: { required: ["query"], only: [] },
      history_read: { required: ["ref"], only: ["limit", "offset"], units: { limit: "UTF-16 units", offset: "UTF-16 units" } },
    },
  },
  kulo_work: {
    actions: {
      members: { only: [] },
      delegate: { required: ["member_id", "goal"], only: ["delivery", "read_only", "scope", "acceptance", "context_summary", "attachments", "inputs", "assignment_versions"],
        usage: "Use a brief objective and only authorized context or attachment IDs. Create files in execution." },
      status: { only: ["task_id", "notice"] },
      prepare: { required: ["inputs"], only: [], usage: "Use result_refs from inspect. Prepare files without paging." },
      inspect: { required: ["task_id"], only: ["asset_id", "limit", "offset", "notice"], usage: "limit is a ceiling. Continue at nextOffset.", units: { limit: "UTF-16 units", offset: "UTF-16 units" } },
      deliver: { required: ["task_id"], only: [] },
      accept: { required: ["task_id", "feedback"], only: [] },
      revise: { required: ["task_id", "feedback"], only: [] },
      wait: { only: ["review_ids"], usage: "End the turn on waiting=true." },
    },
  },
  kulo_connections: { usage: "List authorized connections with {}." },
  kulo_connection_use: deviceContracts.kulo_connection_use!,
  kulo_task_context: { usage: "Read the current task with {}." },
  kulo_task_report: {
    usage: "Supply state and summary. files is an array of {path,name?,mime_type?,caption?,public?}. Only if instructed, select public_text and public files for ready. proposed_facts is an array of {content,title?,category?}.",
    check(a) {
      if (!nonBlank(a.summary)) return "Provide nonblank summary.";
      if (a.state !== "ready" && (a.public_text !== undefined || Array.isArray(a.files) && a.files.some(f => isObj(f) && f.public)))
        return "Only ready may select public_text or public files.";
      for (const key of ["deliverable", "question", "public_text"]) if (a[key] !== undefined && !nonBlank(a[key])) return `Provide nonblank ${key} or omit it.`;
      if (Array.isArray(a.files) && a.files.some(f => !isObj(f) || !nonBlank(f.path))) return "Each file requires a nonblank path.";
      if (Array.isArray(a.proposed_facts) && a.proposed_facts.some(f => !isObj(f) || !nonBlank(f.content))) return "Each fact requires nonblank content.";
    },
  },
  kulo_child_task: {
    usage: "Use the existing child's task_id.",
    check: a => !nonBlank(a.task_id) ? "Missing task_id." : undefined,
  },
  kulo_memory_recall: {
    usage: "Supply query for this workspace.",
    check: a => !nonBlank(a.query) ? "Use a nonblank query." : undefined,
  },
  kulo_living_summary: {
    actions: {
      read: { only: ["ticket_id"], usage: "Read the current task's summary." },
      update: { required: ["summary"], only: ["section", "ticket_id"] },
      append: { required: ["summary"], only: ["section", "ticket_id"] },
    },
  },
};
