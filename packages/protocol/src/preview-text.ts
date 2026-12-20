/** Text-only projections. Keep the original Markdown intact for rendering and authorization checks. */
export function previewText(input: string): string {
  return input.slice(0, 32_768)
    .replace(/^[ \t]{0,3}(?:\x60{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/^[ \t]{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/!?\[([^\]\n]{0,1024})\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/^[ \t]{0,64}\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/gm, "")
    .replace(/^[ \t]*\||\|[ \t]*$/gm, "")
    .replace(/(?<![ \t])[ \t]+\|[ \t]+/g, " · ")
    .replace(/(\*\*|__|~~)([^\n]{1,1024}?)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}])([*_])([^\n*_]{1,512})\1(?![\p{L}\p{N}])/gu, "$2")
    .replace(/\x60+/g, "").replace(/\s+/g, " ").trim();
}
