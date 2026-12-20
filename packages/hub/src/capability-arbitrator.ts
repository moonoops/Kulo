import type * as P from "@kulo/protocol";

export interface CapabilityArbitrationResult {
  enabledMcpTools: string[];
  suppressedReasons: Record<string, string>;
}

const MAIN_CORE_TOOLS = [
  "kulo_dispatch",
  "kulo_tasks",
  "kulo_messages",
  "kulo_schedule",
  "kulo_life",
] as const;

const WORKER_PROJECT_MEMORY_TOOLS = [
  "kulo_memory_recall",
  "kulo_memory_search_pages",
  "kulo_memory_read_page",
  "kulo_memory_reflect",
  "kulo_living_summary",
] as const;

const WORKER_COLLAB_TOOLS = [
  "kulo_agents",
  "kulo_request_collaboration",
  "kulo_child_task",
  "kulo_collab_call",
] as const;

const EPHEMERAL_BLOCKED_MEMORY_TOOLS = [
  "kulo_memory",
  "kulo_memory_recall",
  "kulo_memory_search_pages",
  "kulo_memory_read_page",
  "kulo_memory_reflect",
  "kulo_memory_ingest",
] as const;

/**
 * Computes the deterministic MCP tool allowlist and suppression reasons for Main Brain or Worker scopes.
 * Pure leaf function with zero Harness/Hub runtime side effects.
 */
export function arbitrateCapabilities(input: P.CapabilityArbitrationInput): CapabilityArbitrationResult {
  const enabled: string[] = [];
  const seen = new Set<string>();
  const suppressedReasons: Record<string, string> = {};

  const enable = (tool: string) => {
    if (!seen.has(tool)) {
      seen.add(tool);
      enabled.push(tool);
    }
  };
  const suppress = (tool: string, reason: string) => {
    suppressedReasons[tool] = reason;
  };

  const isMain = input.scope === "main";

  // 1. Scope & Three-Tier Memory tools
  if (isMain) {
    if (input.host.memoryEnabled) enable("kulo_memory");
    else suppress("kulo_memory", "memory_disabled");
    for (const tool of MAIN_CORE_TOOLS) enable(tool);
  } else {
    enable("kulo_task_context");
    enable("kulo_task_report");

    if (input.host.allowCollab) {
      for (const tool of WORKER_COLLAB_TOOLS) enable(tool);
    } else {
      for (const tool of WORKER_COLLAB_TOOLS) suppress(tool, "collab_disabled");
    }

    if (input.scope === "worker_project") {
      suppress("kulo_memory_ingest", "tier2_readonly");
      if (input.host.memoryEnabled) {
        for (const tool of WORKER_PROJECT_MEMORY_TOOLS) enable(tool);
      } else {
        for (const tool of WORKER_PROJECT_MEMORY_TOOLS) suppress(tool, "memory_disabled");
      }
    } else {
      for (const tool of EPHEMERAL_BLOCKED_MEMORY_TOOLS) suppress(tool, "ephemeral_scope");
      if (input.host.memoryEnabled) enable("kulo_living_summary");
      else suppress("kulo_living_summary", "memory_disabled");
    }
  }

  // 2. Shared Capability Ports (Browser / Desktop / Android / Skill / Connections / Web / Present)
  if (!input.host.browserEnabled) {
    suppress("kulo_browser", "host_disabled");
  } else if (input.nativeBrowser === true && input.posture === "federated_os") {
    suppress("kulo_browser", "native_browser");
  } else {
    enable("kulo_browser");
  }

  if (input.host.desktopEnabled) enable("kulo_desktop");
  else suppress("kulo_desktop", "host_disabled");

  if (input.host.androidOnline) enable("kulo_android");
  else suppress("kulo_android", "android_offline");

  if (input.host.hasSkills) enable("kulo_skill");
  else suppress("kulo_skill", "no_skills");

  if (input.host.hasConnections) {
    enable("kulo_connections");
    if (!isMain) enable("kulo_connection_use");
  } else {
    suppress("kulo_connections", "no_connections");
    if (!isMain) suppress("kulo_connection_use", "no_connections");
  }

  const effectiveNativeWebSearch = input.nativeWebSearch === true
    && !(isMain && input.posture === "isolated_brain" && input.kind !== "antigravity" && input.kind !== "hermes");
  if (effectiveNativeWebSearch) suppress("kulo_web", "native_web_search");
  else enable("kulo_web");

  if (isMain || input.promptCapabilities?.image === false) enable("kulo_present");
  else suppress("kulo_present", "worker_with_vision");

  if (input.httpMcp === false) {
    for (const tool of enabled) suppress(tool, "http_mcp_unavailable");
    return { enabledMcpTools: [], suppressedReasons };
  }
  return { enabledMcpTools: enabled, suppressedReasons };
}
