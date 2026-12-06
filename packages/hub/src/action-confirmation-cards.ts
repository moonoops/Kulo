import { createHash } from "node:crypto";
import type { TicketWaitOption, UiCardInput } from "@kulo/protocol";
import { compact } from "./core/validation.js";

export const hashConfirmationValue = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const clip = (text: string, max: number): string => {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`;
};

export interface ConfirmButtonSpec {
  id: string;
  elementId?: string;
  logicalId?: string;
  label: string;
  kind: "submit" | "cancel";
  variant: "primary" | "secondary" | "danger";
}

export interface ConfirmCardSpec {
  title: string;
  description?: string;
  fallbackText: string;
  body: Record<string, UiCardInput["spec"]["elements"][string]>;
  bodyOrder?: string[];
  buttons: ConfirmButtonSpec[];
  actionsLayout?: "grid1" | "grid2" | "stack";
  manual?: false | string;
}

export function buildConfirmCard(spec: ConfirmCardSpec): { input: UiCardInput; logicalIds: string[] } {
  const bodyChildren = [...(spec.bodyOrder ?? Object.keys(spec.body))];
  const elements: UiCardInput["spec"]["elements"] = {
    root: { type: "Card", props: compact({ title: spec.title, description: spec.description }), children: ["body"] },
    body: { type: "Stack", props: { gap: "sm" }, children: bodyChildren },
    ...spec.body,
  };
  const actions: UiCardInput["actions"] = [];
  const logicalIds: string[] = [];

  if (spec.buttons.length > 0) {
    const layout = spec.actionsLayout ?? "grid2";
    const buttonIds = spec.buttons.map((btn) => {
      const elId = btn.elementId ?? btn.id;
      elements[elId] = { type: "Button", props: { actionId: btn.id, label: btn.label, variant: btn.variant } };
      actions.push({ id: btn.id, label: btn.label, kind: btn.kind });
      logicalIds.push(btn.logicalId ?? btn.id);
      return elId;
    });
    bodyChildren.push("actions");
    elements.actions = layout === "stack"
      ? { type: "Stack", props: { gap: "sm" }, children: buttonIds }
      : { type: "Grid", props: { columns: layout === "grid1" ? 1 : 2 }, children: buttonIds };
  }

  if (spec.manual !== false) {
    const manualLabel = spec.manual ?? "按说明处理";
    bodyChildren.push("manual_input", "btn_manual");
    elements.manual_input = {
      type: "TextField",
      props: { field: "instruction", label: "手动输入", placeholder: "输入补充说明或替代要求…", multiline: false, maxLength: 2000 },
    };
    elements.btn_manual = { type: "Button", props: { actionId: "manual", label: manualLabel, variant: "secondary" } };
    actions.push({
      id: "manual",
      label: manualLabel,
      kind: "submit",
      fields: [{ name: "instruction", type: "string", label: "手动输入", required: true, maxLength: 2000 }],
    });
    logicalIds.push("manual");
  }

  return { input: { title: spec.title, fallbackText: spec.fallbackText, spec: { root: "root", elements }, actions }, logicalIds };
}

const BINARY_BUTTONS = (confirmLabel = "允许", cancelLabel = "拒绝"): ConfirmButtonSpec[] => [
  { id: "confirm", elementId: "btn_confirm", label: confirmLabel, kind: "submit", variant: "primary" },
  { id: "cancel", elementId: "btn_cancel", label: cancelLabel, kind: "cancel", variant: "secondary" },
];

export const customizationValidateFingerprint = (sessionId: string, revision: number, changedFiles: readonly string[]): string =>
  hashConfirmationValue(["customization_validate", sessionId, revision, [...changedFiles].sort()]);

export const externalPermissionFingerprint = (ticketId: string, runEpoch: number, permissionId: string): string =>
  hashConfirmationValue(["external_permission", ticketId, runEpoch, permissionId]);

export const stagedApplyFingerprint = (i: { ticketId: string; runEpoch: number; paths?: readonly string[]; allowConflicts: boolean; sensitivePaths: readonly string[]; conflictFiles: readonly string[] }): string =>
  hashConfirmationValue(["staged_apply", i.ticketId, i.runEpoch, i.paths ? [...i.paths].sort() : null, i.allowConflicts, [...i.sensitivePaths].sort(), [...i.conflictFiles].sort()]);

export const hostActionFingerprint = (i: { envId: string; commands: readonly string[]; cwd?: string; ticketId?: string; runEpoch?: number; requestId?: string }): string =>
  hashConfirmationValue(["host_action", i.envId, [...i.commands], i.cwd ?? null, i.ticketId ?? null, i.runEpoch ?? null, i.requestId ?? null]);

export const ticketDecisionFingerprint = (i: { ticketId: string; runEpoch: number; question: string; options: readonly TicketWaitOption[] }): string =>
  hashConfirmationValue(["ticket_decision", i.ticketId, i.runEpoch, i.question, i.options.map((o) => [o.id, o.label, o.value ?? null, o.action ?? "reply"])]);

export const memoryServiceOperationFingerprint = (i: { jobId: string; clientId: string; operation: "deploy" | "configure" | "uninstall" }): string =>
  hashConfirmationValue(["memory_service_operation", i.jobId, i.clientId, i.operation]);

export function buildHostActionConfirmCard(input: { envName: string; summary: string; commands: readonly string[]; cwd?: string; reason?: string }) {
  const title = clip(`在 ${input.envName} 执行本机操作`, 120);
  const description = clip(input.reason?.trim() ? `${input.summary}（${input.reason.trim()}）` : input.summary, 240);
  return buildConfirmCard({
    title,
    description,
    fallbackText: clip(`${title}：${description}`, 400),
    body: { commands: { type: "Code", props: { fileName: clip(input.cwd ? `${input.envName} · ${input.cwd}` : input.envName, 120), code: input.commands.join("\n") } } },
    buttons: BINARY_BUTTONS(),
  });
}

export function buildCustomizationConfirmCard(summary: string, changedFiles: readonly string[]) {
  const preview = changedFiles.slice(0, 20).join("\n") + (changedFiles.length > 20 ? `\n… +${changedFiles.length - 20}` : "");
  return buildConfirmCard({
    title: "确认界面源码定制",
    description: clip(summary || "构建并准备在下次启动时替换桌面 Web 界面。", 240),
    fallbackText: `确认构建并应用界面定制：${summary}`,
    body: { files: { type: "Code", props: { fileName: `变更文件（${changedFiles.length}）`, code: preview || "(无文件列表)" } } },
    buttons: BINARY_BUTTONS(),
  });
}

export function buildExternalPermissionCard(permissionTitle: string, choices: ReadonlyArray<{ id: string; label: string }>, reason?: string) {
  return buildConfirmCard({
    title: "外部智能体权限请求",
    description: reason?.trim() ? clip(reason, 240) : undefined,
    fallbackText: clip(permissionTitle, 400),
    body: { prompt: { type: "Text", props: { text: clip(permissionTitle, 4000) } } },
    buttons: choices.slice(0, 11).map((c, i) => ({
      id: `choice_${i}`, logicalId: c.id, label: clip(c.label || c.id, 200), kind: "submit", variant: i === 0 ? "primary" : "secondary",
    })),
    actionsLayout: "stack",
  });
}

export function buildTicketDecisionCard(input: { title: string; question: string; options: readonly TicketWaitOption[] }) {
  const bounded = input.options.slice(0, 11);
  return buildConfirmCard({
    title: clip(input.title || "任务需要你的决定", 120),
    fallbackText: clip(input.question, 400),
    body: { prompt: { type: "Text", props: { text: clip(input.question, 4000) } } },
    buttons: bounded.map((o, i) => ({
      id: `choice_${i}`, logicalId: o.id, label: clip(o.label || o.id, 200),
      kind: o.action === "stop" ? "cancel" : "submit", variant: o.tone ?? (i === 0 ? "primary" : "secondary"),
    })),
    actionsLayout: bounded.length <= 1 ? "grid1" : bounded.length === 2 ? "grid2" : "stack",
    manual: bounded.length > 0 ? "按说明处理" : "提交回复",
  });
}

export function buildStagedApplyConfirmCard(input: { ticketId: string; sensitivePaths: readonly string[]; conflictFiles: readonly string[]; allowConflicts: boolean }) {
  const lines = [
    ...input.sensitivePaths.slice(0, 15).map((f) => `[敏感] ${f}`),
    ...input.conflictFiles.slice(0, 15).map((f) => `[冲突] ${f}`),
  ];
  if (!lines.length && input.allowConflicts) lines.push("[强制合并冲突]");
  const chips: string[] = [];
  const body: ConfirmCardSpec["body"] = {
    tags: { type: "Grid", props: { columns: 2 }, children: chips },
    files: { type: "Code", props: { fileName: `${input.ticketId} 需确认路径`, code: lines.join("\n") } },
  };
  if (input.sensitivePaths.length > 0) {
    chips.push("chip_sensitive");
    body.chip_sensitive = { type: "Chip", props: { text: `敏感路径 (${input.sensitivePaths.length})`, tone: "warning" } };
  }
  if (input.conflictFiles.length > 0 || input.allowConflicts) {
    chips.push("chip_conflict");
    body.chip_conflict = { type: "Chip", props: { text: `并发冲突 (${input.conflictFiles.length})`, tone: "danger" } };
  }
  return buildConfirmCard({
    title: "确认合并高风险改动",
    fallbackText: `确认合并 ${input.ticketId} 的敏感路径或冲突变更`,
    body,
    bodyOrder: ["tags", "files"],
    buttons: BINARY_BUTTONS(),
  });
}

export function buildMemoryServiceConfirmCard(input: { operation: "deploy" | "configure" | "uninstall"; title: string; deviceName: string; changes: readonly string[] }) {
  const confirmLabel = input.operation === "uninstall" ? "允许卸载" : input.operation === "deploy" ? "允许部署" : "允许保存";
  const summaryLines = input.changes.length ? input.changes.map((l) => `- ${l}`).join("\n") : `- ${input.deviceName}`;
  return buildConfirmCard({
    title: clip(input.title, 120),
    description: clip(`目标主机：${input.deviceName}`, 240),
    fallbackText: `${input.title}（${input.deviceName}）`,
    body: { details: { type: "Text", props: { text: clip(summaryLines, 2000) } } },
    buttons: BINARY_BUTTONS(confirmLabel),
  });
}
