import { describe, expect, it, vi } from "vitest";
import {
  MAIN_BRAIN_MCP_TOOLS, startExternalAgentMcp, startMainBrainMcp, validateMainBrainToolArguments as valid,
} from "../packages/env/src/loopback-mcp-server.js";
import { opsContracts } from "../packages/env/src/mcp-ops-contract.js";

type Args = Record<string, unknown>;
const task = { task_id: "ticket" }, checkin = { checkin_id: "checkin" }, rule = { rule_id: "rule" };
const anchor = { ...checkin, plan_version: 1, expected_at: 1000 };
const clock = { hour: 9, minute: 0 }, weekly = { ...clock, schedule_kind: "weekly", days_of_week: [1] };
const checkinOptions = { title: "News", instruction: "Review" };
const plan = {
  title: "Daily", notify: "failure", schedule: { kind: "daily", timezone: "UTC", ...clock },
  steps: [{ memberId: "writer", instruction: "Review" }],
};
const version = { id: "plan", version: "v1" };
const prefs = { summary: "Summary", directory_revision: 0, expected_sha256: "missing" };
const quiet = {
  quiet_enabled: false, quiet_start: "23:00", quiet_end: "06:00", quiet_timezone: "UTC", quiet_mode: "strict", expected_revision: 0,
};
const permission = { ...task, permission_id: "request", run_epoch: 1 };
const session = { session_id: "session" }, file = { ...session, path: "packages/web/src/example.ts" };
const request = (v: Args) => ({ request: JSON.stringify(v) });
const trial = request({ trial_id: "trial" });

// Minimal valid examples are checked against the wire catalog as well as the executing validator.
// A new action or a parameter rename must be accounted for here.
const examples: Record<string, Record<string, Args>> = {
  kulo_tasks: {
    status: {}, conversation: { limit: 1 }, inspect: task, steer: { ...task, text: "Go" }, stop: task,
    diff: { ...task, file_path: "a" }, apply: { ...task, paths: ["a"] },
    approve_permission: { ...permission, mode: "ask_user" }, decide_host_action: { request_id: "request", decision: "ask_user" },
    environment: {}, members: {}, transfer: { ...task, mode: "owner" },
  },
  kulo_messages: {
    digests: { hours: 720 }, event_read: { event_ids: ["event"] },
    lark_status: {}, lark_sync: {}, lark_chats: { query: "Project" }, lark_read: { chat_id: "chat" },
    lark_search: { query: "release", hours: 168 },
    lark_propose_reply: { chat_id: "chat", text: "Ready", thread_id: "thread", reply_to_message_id: "message" },
    spark_status: {}, spark_emails: { folder: "Inbox", unread: true }, spark_search: { query: "release" },
    spark_thread: { thread_id: "thread" }, spark_events: { from: "2026-01-02" }, spark_propose_draft: { body: "Draft" },
  },
  kulo_schedule: {
    checkin_list: {}, checkin_create: { ...checkinOptions, ...weekly }, checkin_update: { ...checkin, enabled: false },
    checkin_pause: checkin, checkin_resume: checkin, checkin_delete: checkin, checkin_skip: anchor, checkin_move: { ...anchor, next_at: 2000 },
    watch_list: {}, watch_create: { label: "News", keywords: ["release"] }, watch_update: { ...rule, mode: "once" },
    watch_pause: rule, watch_resume: rule, watch_delete: rule, set_quiet_hours: quiet,
    plan_list: {}, plan_history: { id: "plan" }, plan_create: { plan_json: JSON.stringify(plan) },
    plan_change: { plan_json: JSON.stringify({ ...version, action: "reschedule", time: "09:30" }) },
    plan_pause_until: { plan_json: JSON.stringify({ changes: [version], until: 4_102_444_800_000 }) },
    prefs_read: {}, prefs_write: { ...prefs, content: "" },
  },
  kulo_watch: { watch: { ref: "w1:member", after: 0 }, cancel: { ref: "watch" } },
  kulo_evolve: {
    observe: { days: 365 }, diagnose: { days: 366 }, feedback: { digest_ids: ["d1"], expected_rule_ids: [] },
    experiment: { app_id: "calendar" }, schedule: { app_id: "calendar", ...weekly }, review: { id: "run" },
    rollback: { app_id: "calendar" }, status: {},
  },
  kulo_customization: {
    status: {}, prepare: request({ summary: "Review" }), read: request(file),
    write: request({ ...file, expected_revision: 1, content: null }), validate: request(session), cancel: request(session),
    withdraw: request(session), source: request({ ...session, tests: true }), trial: request({ asset_id: "asset", cases: [1] }),
    propose: request({ ...session, edits: [{ path: file.path, find: "old", replace: "new" }] }),
    trial_status: trial, source_apply: trial, source_restore: trial, source_status: trial,
  },
};

describe("Kulo main and task operation contracts", () => {
  for (const [name, actions] of Object.entries(examples)) {
    it(`matches every ${name} action to an executable argument shape`, () => {
      const schema = MAIN_BRAIN_MCP_TOOLS.find(t => t.name === name)!.inputSchema;
      const rules = opsContracts[name]!.actions!;
      expect(Object.keys(actions).sort()).toEqual([...schema.properties!.action!.enum!].sort());
      expect(Object.keys(rules).sort()).toEqual(Object.keys(actions).sort());
      const usedFields = new Set(Object.values(rules).flatMap(rule => [...(rule.required ?? []), ...(rule.only ?? [])]));
      expect([...usedFields].sort()).toEqual(Object.keys(schema.properties!).filter(k => k !== "action").sort());
      for (const [action, args] of Object.entries(actions)) {
        expect(valid(name, { action, ...args }), action).toBe(true);
        for (const key of rules[action]!.required ?? []) {
          const copy = { ...args };
          delete copy[key];
          expect(valid(name, { action, ...copy }), action + "." + key).toBe(false);
        }
      }
    });
  }

  it("keeps the original dispatch, file selection and permission intent", () => {
    const ok = { goal: "Review", execute_at: "2028-02-29T10:00Z", repeat_every_seconds: 3600 };
    expect(valid("kulo_dispatch", ok)).toBe(true);
    for (const args of [
      { ...ok, execute_at: "2027-02-29T10:00Z" }, { ...ok, execute_at: "2028-02-29T10:00" },
      { goal: "Review", preference_ids: ["p"] }, { goal: "Review", read_only: true, workspace_mode: "direct" },
    ]) expect(valid("kulo_dispatch", args)).toBe(false);
    for (const args of [
      { action: "apply", ...task, file_path: "a" }, { action: "apply", ...task, paths: [] },
      { action: "diff", ...task, paths: ["a"] }, { action: "transfer", ...task, mode: "owner", member_id: " " },
      { action: "approve_permission", ...permission, ask_user: true, choice_id: "allow" },
      { action: "approve_permission", ...permission, mode: "decide" },
    ]) expect(valid("kulo_tasks", args)).toBe(false);
  });

  it("keeps service discovery separate from argument checks and validates service-specific inputs", () => {
    expect(valid("kulo_service", { service: "directory", action: "list" })).toBe(true);
    expect(valid("kulo_service", { service: "orchestrator", action: "history", id: "plan" })).toBe(true);
    expect(valid("kulo_service", { service: "orchestrator", action: "history" })).toBe(false);
    expect(valid("kulo_service", { service: "evolver", action: "submit", text: "Feedback" })).toBe(true);
    expect(valid("kulo_service", { service: "evolver", action: "submit" })).toBe(false);
  });

  it("rejects query fields a connector would silently drop or truncate", () => {
    for (const args of [
      { action: "event_read", event_ids: [] },
      { action: "lark_propose_reply", chat_id: "chat", thread_id: "thread", text: "Hello" },
      { action: "lark_read", chat_id: "chat", hours: 169 }, { action: "lark_chats", hours: 14 },
      { action: "spark_emails", hours: 48 }, { action: "spark_search", query: "x".repeat(301) },
      { action: "spark_events", from: "yesterday" }, { action: "spark_thread", thread_id: "wrong id" },
    ]) expect(valid("kulo_messages", args)).toBe(false);
  });

  it("checks conditional requirements and nested JSON without filling in missing write fields", () => {
    for (const args of [
      { action: "checkin_create", ...checkinOptions, ...clock, schedule_kind: "weekly" },
      { action: "checkin_update", ...checkin }, { action: "checkin_skip", ...anchor, next_at: 2000 },
      { action: "watch_create", label: "Missing filter" }, { action: "set_quiet_hours", ...quiet, quiet_end: quiet.quiet_start },
      { action: "plan_change", plan_json: JSON.stringify({ ...version, action: "pause", version: 1 }) },
      { action: "plan_create", plan_json: JSON.stringify({ ...plan, topicId: "other" }) },
      { action: "prefs_write", ...prefs, content: "text", backup_id: "backup" },
    ]) expect(valid("kulo_schedule", args)).toBe(false);
    for (const args of [
      { action: "experiment" }, { action: "observe", days: 366 },
      { action: "feedback", digest_ids: ["a", "b"], expected_rule_ids: [] },
      { action: "schedule", app_id: "calendar", ...weekly, digest_ids: ["d"] },
    ]) expect(valid("kulo_evolve", args)).toBe(false);
    for (const args of [
      { action: "source", ...request({ ...file, tests: true }) }, { action: "read", request: "[]" },
      { action: "write", ...request({ ...file, expected_revision: 1 }) },
      { action: "trial", ...request({ asset_id: "asset", cases: [1, 1] }) },
    ]) expect(valid("kulo_customization", args)).toBe(false);
  });

  it.each(["main", "worker"])("corrects malformed service plans locally on the %s endpoint", async role => {
    const handler = vi.fn(async () => ({ ok: true }));
    const scope = { runId: "run", taskId: "task", runEpoch: 1, cwd: ".", enabledTools: ["kulo_service"], handler };
    const endpoint = role === "main"
      ? await startMainBrainMcp({ ...scope, conversationId: 1, turnToken: "turn" })
      : await startExternalAgentMcp({ ...scope, allowSubagents: false });
    try {
      const call = async (id: number, data: Args) => {
        const response = await fetch(endpoint.server.url, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: endpoint.server.headers[0]!.value },
          body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: {
            name: "kulo_service", arguments: { service: "orchestrator", action: "create", plan_json: JSON.stringify(data) },
          } }),
        });
        return (await response.json() as { result: { isError?: boolean; content: { text: string }[] } }).result;
      };
      const error = await call(1, { title: "private-value" });
      expect(error.isError).toBe(true);
      expect(error.content[0]!.text).toMatch(/plan_json.*steps/);
      expect(JSON.stringify(error)).not.toContain("private-value");
      expect(handler).not.toHaveBeenCalled();
      expect((await call(2, plan)).isError).toBeFalsy();
      expect(handler).toHaveBeenCalledTimes(1);
    } finally { await endpoint.close(); }
  });
});
