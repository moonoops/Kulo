import { useState } from "react";
import { Chip, Disclosure, Spinner } from "@heroui/react";
import type { ChatDisplayItem, KuloLanguage, ToolActionStatus } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { formatReadSummaryLabel, resolveToolActionLabel, resolveToolActionStatusLabel } from "./live-status";
import "./tool-step-list.css";

export type ChatToolCallItem = NonNullable<ChatDisplayItem["toolCalls"]>[number];
export type ChatToolStepSegment = { kind: "read_group"; id: string; steps: ChatToolCallItem[] } | { kind: "step"; id: string; step: ChatToolCallItem };

export const effectiveToolStepStatus = (step: ChatToolCallItem, activeToolIds?: ReadonlySet<string>): ToolActionStatus =>
  activeToolIds?.has(step.id) ? "running" : step.actionMeta ? step.actionMeta.status : step.result?.isError ? "error" : "ok";

export const isFoldableReadStep = (step: ChatToolCallItem, activeToolIds?: ReadonlySet<string>): boolean =>
  !activeToolIds?.has(step.id) && step.actionMeta?.category === "read" && step.actionMeta.status === "ok";

export function groupChatToolSteps(toolCalls: readonly ChatToolCallItem[], { activeToolIds, liveBusy = false }: { activeToolIds?: ReadonlySet<string>; liveBusy?: boolean } = {}): ChatToolStepSegment[] {
  const segments: ChatToolStepSegment[] = [];
  const inFlight = (s: ChatToolCallItem) => liveBusy && s.actionMeta?.category === "read" && effectiveToolStepStatus(s, activeToolIds) === "running";
  for (let i = 0; i < toolCalls.length; ) {
    const span: ChatToolCallItem[] = [];
    let hasRunning = false;
    while (i < toolCalls.length) {
      const c = toolCalls[i]!;
      const running = inFlight(c);
      if (!isFoldableReadStep(c, activeToolIds) && !running) break;
      span.push(c);
      hasRunning ||= running;
      i++;
    }
    if (!span.length) {
      const step = toolCalls[i++]!;
      segments.push({ kind: "step", id: step.id, step });
    } else if (hasRunning || span.length < 2) {
      for (const step of span) segments.push({ kind: "step", id: step.id, step });
    } else segments.push({ kind: "read_group", id: `read-group:${span[0]!.id}`, steps: span });
  }
  return segments;
}

export function summarizeReadGroupTargets(steps: readonly ChatToolCallItem[]): string | undefined {
  const unique = [...new Set(steps.map((s) => s.actionMeta?.targetLabel?.trim()).filter(Boolean))].slice(0, 2);
  return unique.length ? unique.join(" · ") : undefined;
}

function ToolStepItem({ step, activeToolIds, language, as: Tag }: { step: ChatToolCallItem; activeToolIds?: ReadonlySet<string>; language: KuloLanguage; as: "div" | "li" }) {
  const status = effectiveToolStepStatus(step, activeToolIds);
  const label = resolveToolActionLabel({ name: step.name, actionMeta: step.actionMeta, running: status === "running", language });
  const statusLabel = resolveToolActionStatusLabel(status, language);
  const target = step.actionMeta?.targetLabel ?? (!step.actionMeta && label !== step.name ? step.name : undefined);
  return (
    <Tag className={Tag === "div" ? "kulo-tool-step-row" : "kulo-tool-step-detail-item"} data-call-id={step.id} data-category={step.actionMeta?.category ?? "other"} data-status={status}>
      <div className="kulo-tool-step-main">
        <div className="kulo-tool-step-line">
          <span className="kulo-tool-step-label">{label}</span>
          {target && <span className="kulo-tool-step-target" title={target}>{target}</span>}
          {status === "running" && <Spinner size="sm" aria-label={statusLabel ?? (language === "en" ? "Running" : "执行中")} />}
          {(status === "awaiting_confirm" || status === "error") && statusLabel && <Chip size="sm" variant="soft" color={status === "error" ? "danger" : "warning"}>{statusLabel}</Chip>}
        </div>
        {status === "error" && step.actionMeta?.errorBrief && <p className="kulo-tool-step-error" role="status">{step.actionMeta.errorBrief}</p>}
      </div>
    </Tag>
  );
}

export function ChatToolStepList({ toolCalls, activeToolIds, liveBusy = false, language: langOverride, defaultExpandedGroupIds }: {
  toolCalls: readonly ChatToolCallItem[]; activeToolIds?: ReadonlySet<string>; liveBusy?: boolean;
  language?: KuloLanguage; defaultExpandedGroupIds?: readonly string[];
}) {
  const language = langOverride ?? useI18n().language;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpandedGroupIds ?? []));
  if (!toolCalls.length) return null;
  const setOpen = (id: string, open: boolean) => setExpanded((cur) => {
    if (open === cur.has(id)) return cur;
    const next = new Set(cur);
    next[open ? "add" : "delete"](id);
    return next;
  });
  return (
    <div className="kulo-tool-steps" aria-label={language === "en" ? "Execution steps" : "执行步骤"}>
      {groupChatToolSteps(toolCalls, { activeToolIds, liveBusy }).map((seg) => {
        if (seg.kind === "step") return <ToolStepItem key={seg.id} step={seg.step} activeToolIds={activeToolIds} language={language} as="div" />;
        const preview = summarizeReadGroupTargets(seg.steps);
        return (
          <Disclosure key={seg.id} isExpanded={expanded.has(seg.id)} onExpandedChange={(open) => setOpen(seg.id, open)} className="kulo-tool-step-group">
            <Disclosure.Heading level={4} className="kulo-tool-step-heading">
              <Disclosure.Trigger className="kulo-tool-step-trigger">
                <span className="kulo-tool-step-summary-label">{formatReadSummaryLabel(seg.steps.length, language)}</span>
                {preview && <span className="kulo-tool-step-preview" aria-hidden="true">{preview}</span>}
                <Disclosure.Indicator className="kulo-tool-step-indicator" />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content className="kulo-tool-step-content">
              <Disclosure.Body className="kulo-tool-step-body">
                <ol className="kulo-tool-step-detail-list">
                  {seg.steps.map((step) => <ToolStepItem key={step.id} step={step} activeToolIds={activeToolIds} language={language} as="li" />)}
                </ol>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        );
      })}
    </div>
  );
}
