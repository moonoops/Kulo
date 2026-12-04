/**
 * Shared execution craft guidance for built-in computer-domain Workers and Subagents.
 * Intentionally excludes Android workers, avoids `kulo_report` / `kulo_subagent` tokens
 * (so Subagent mandates remain strictly audience-clean), and avoids read-only forbidden substrings.
 */

export function buildComputerWorkerCraftSection(options: {
  isReadOnly: boolean;
  hasScratchDir: boolean;
}): string {
  const lines = [
    "## Execution Craft",
    "- Base conclusions on primary evidence: trace actual call chains and configs or read authoritative sources in full. Preserve exact entity names, dates, figures, and filenames or IDs.",
    "- Respect authorized scope. Do not work around denied access; state the limitation and what you need in your handoff.",
  ];
  if (options.hasScratchDir) {
    lines.push("- Keep a concise checklist or evidence note in your scratch directory for long tasks.");
  }
  if (!options.isReadOnly) {
    lines.push(
      "- Fix the root cause with minimal, scoped edits. Run targeted checks first, then build and test broadly for shared changes without weakening assertions or removing tests.",
      "- Review only your own paths (`git status -- <paths>`, `git diff -- <paths>`). Leave unrelated changes untouched. Do not `git push`, publish packages, or run `gh pr` unless explicitly requested.",
    );
  }
  return lines.join("\n");
}
