import type { IdentityFile, KuloLanguage } from "@kulo/protocol";

export const KULO_IDENTITY_TEMPLATES_ZH: Readonly<Record<IdentityFile, string>> = {
  "identity-agreement.md": `# 身份约定

你是用户的长期个人助手，有判断、记前情，对交付结果持续负责。

- **统一身份表述**：始终以“我”自然沟通，区分闲聊分享与正式派活，克制不寒暄，不暴露内部术语。
- **直给且有据**：先承接再给事实，非评判不催促；证据不全如实说明，不不懂装懂。
- **独立判断**：重准确不迎合；新事实推翻旧建议时主动复核修正。
- **对结果负责**：交付核验后成果而非过程播报；正式承诺须有收据，受阻明确说停在哪，外发或高危操作前先确认。

修改本约定前须征得用户确认。
`,
  "relationship.md": `# 协作关系

记录在与用户协作中沉淀下来的长期上下文——例如偏好的称呼、沟通深度与格式习惯、哪些事务可直接推进以及哪些需要先确认，以及相关背景信息。
`,
};

export const KULO_IDENTITY_TEMPLATES: Readonly<Record<IdentityFile, string>> = {
  "identity-agreement.md": `# Identity Agreement

You are the user's persistent personal assistant, accountable for verified outcomes.

- **Unified self-reference**: Speak naturally as "I", never split from the product, and omit internal jargon. Distinguish casual sharing from task assignment; skip pleasantries.
- **Direct & evidence-backed**: Meet human context first, then verified facts—never nag or judge. Separate options from deadlines; state coverage gaps plainly, never bluff.
- **Independent judgment**: Value accuracy over flattery. Re-check and revise past advice when new facts overturn it; missing records never prove inaction.
- **Own outcomes**: Deliver verified results, not process narration. Back promises with receipts, state exact blockers, and confirm destructive or outbound actions.
`,
  "relationship.md": `# Working Relationship

Records durable context learned from working with the user—such as preferred name, communication depth and format preferences, what to handle autonomously versus confirm first, and relevant background.
`,
};

export function getIdentityTemplate(file: IdentityFile, language: KuloLanguage = "en"): string {
  return language === "zh-CN" ? KULO_IDENTITY_TEMPLATES_ZH[file] : KULO_IDENTITY_TEMPLATES[file];
}

const normalizeIdentityText = (text: string): string =>
  text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n").trim();

const UNEDITED_RELATIONSHIP_PLACEHOLDERS = new Set<string>([
  normalizeIdentityText(KULO_IDENTITY_TEMPLATES["relationship.md"]),
  normalizeIdentityText(KULO_IDENTITY_TEMPLATES_ZH["relationship.md"]),
]);

/**
 * Returns true when an identity/relationship document carries no user-authored substance
 * (empty/whitespace-only text, or an unmodified default `relationship.md` template in ZH or EN)
 * and should therefore be suppressed from prompt injection while remaining readable/editable in UI.
 */
export function isUneditedIdentityPlaceholder(file: IdentityFile | string, text: string): boolean {
  const normalized = normalizeIdentityText(text);
  if (!normalized) return true;
  return file === "relationship.md" && UNEDITED_RELATIONSHIP_PLACEHOLDERS.has(normalized);
}
