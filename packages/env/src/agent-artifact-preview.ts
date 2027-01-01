import type * as P from "@kulo/protocol";
import { artifactPreviewAvailable, renderArtifactPreview } from "./artifact-preview.js";

export const ARTIFACT_PREVIEW_CONCURRENCY = 2;
const UNAVAILABLE = "artifact_preview_unavailable";
const BUSY = "artifact_preview_busy";
const TIMEOUT = "artifact_preview_timeout";
const INVALID_RESULT = "artifact_preview_invalid_result";

// The browser capability here reflects the runtime's KULO_COMPUTER_USE authorization.
// The renderer has its own executable check and never receives a browser session.
export function artifactPreviewEnabled(computerCapabilities: readonly string[]): boolean {
  return computerCapabilities.includes("agent-browser") && artifactPreviewAvailable();
}

export function artifactPreviewError(error: unknown): string {
  const code = error instanceof Error ? error.message : error;
  switch (code) {
    case UNAVAILABLE: case BUSY: case TIMEOUT: case INVALID_RESULT: return code;
    default: return "artifact_preview_failed";
  }
}

export class ArtifactPreviewService {
  readonly #running = new Set<Promise<P.ArtifactPreviewResult>>();
  constructor(private readonly computerCapabilities: () => readonly string[]) {}

  get active() { return this.#running.size > 0; }
  async drain() { await Promise.allSettled(this.#running); }

  async render(request: P.ArtifactPreviewRequest, signal: AbortSignal) {
    if (!artifactPreviewEnabled(this.computerCapabilities())) throw new Error(UNAVAILABLE);
    if (this.#running.size >= ARTIFACT_PREVIEW_CONCURRENCY) throw new Error(BUSY);
    const work = renderArtifactPreview(request, signal);
    this.#running.add(work);
    try { return await work; }
    finally { this.#running.delete(work); }
  }
}
