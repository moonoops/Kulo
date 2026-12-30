import type { AssistantDurableState } from "./assistant-state.js";
import { isPrivateHealthEvidence, parseBackstageVerdict, scrubBackstageText,
  type BackstageAuthInspection, type BackstageVoiceContext, type ParsedModelVerdict } from "./backstage-review-evidence.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { parseReviewRequest } from "./review-intent.js";
import { agentSelection } from "./specialist-models.js";
import { authorizedBackground, subconsciousChoice } from "./subconscious-model.js";

type State = Parameters<typeof agentSelection>[0];
type Settings = Parameters<typeof agentSelection>[1];

// Bind both roles to the same allowed audience before inviting a second
// opinion. A secondary call has an independent question and no tools.
export function reviewRoles(auth: BackstageAuthInspection, state: State | undefined, settings: Settings | undefined,
  asst: Readonly<AssistantDurableState> | undefined, topicId: string) {
  if (!state || !settings || !asst || !auth.authorized || !auth.bindingKey || auth.route === "local_ambient") return;
  const topic = state.topics?.[topicId], group = topic?.collaboration;
  if (!topic || topic.archived || topic.archivedFromRoot || topic.deletedAt != null || state.pausedChats?.[String(topic.conversationId)]
    || (group && (group.enabled === false || !group.members.includes("kulo")))) return;
  const parent = group?.parentId && state.topics?.[group.parentId];
  if (group?.kind === "item" && (!parent || parent.deletedAt != null || parent.archived || parent.archivedFromRoot
    || parent.collaboration?.enabled === false || !(parent.collaboration?.members ?? ["kulo"]).includes("kulo"))) return;
  const main = agentSelection(state, settings, "kulo");
  if (!main || asst.backgroundModel.consent === "declined") return;
  if (auth.route === "kulo_provider_background" && (main.mainBrain || main.defaultProvider !== auth.defaultProvider
    || main.defaultModel !== auth.defaultModel)) return;
  const bg = authorizedBackground(state, settings, asst.backgroundModel);
  return {
    stamp: JSON.stringify([auth.route, auth.bindingKey, main, topic.projectId, topic.assistantRevision, group?.revision,
      parent && parent.collaboration?.revision, asst.backgroundModel.revision, bg]),
    background: bg.mode === "kulo-provider" && !!bg.bindingKey,
    installed: bg.providerId === "acp:pi",
    provider: bg.providerId, model: bg.modelId, effort: subconsciousChoice(state, settings)?.thinkingLevel,
  };
}

export async function decideBackstage(opts: {
  allowEvidencePass: boolean; allowReview: boolean; personal: boolean;
  redact: (s: string) => string; voice: () => BackstageVoiceContext;
  invoke: (question?: string) => Promise<string>;
}): Promise<ParsedModelVerdict> {
  const raw = await opts.invoke();
  const { question } = parseReviewRequest(raw) ?? {};
  let decision = raw;
  if (question) {
    if (!opts.allowReview) return { ok: false, outcome: "uncertain", reason: "review_unavailable" };
    const clean = scrubBackstageText(question, opts.redact, 800);
    if (!clean || isPrivateHealthEvidence({ summary: clean }) || findMatchingForgottenTerm(question, opts.voice().forgottenTerms)) {
      return { ok: false, outcome: "failed", reason: "unsafe_review_question" };
    }
    decision = await opts.invoke(clean);
    if (parseReviewRequest(decision)) return { ok: false, outcome: "uncertain", reason: "review_exhausted" };
  }
  return parseBackstageVerdict(decision, { allowEvidencePass: !question && opts.allowEvidencePass, personal: opts.personal,
    redact: opts.redact, forgottenTerms: opts.voice().forgottenTerms });
}
