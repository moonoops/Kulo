/**
 * Universal fail-closed benign project dotfile policy shared across asset publication,
 * task deliverable reading, offline report staging, and customization source archives.
 */

/** Exact-match allowlist of standard benign project configuration dotfiles (lowercase leaf names only). */
export const BENIGN_PROJECT_DOTFILES: ReadonlySet<string> = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".editorconfig",
  ".dockerignore",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierignore",
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
  ".eslintignore",
  ".browserslistrc",
  ".nvmrc",
  ".node-version",
  ".python-version",
  ".tool-versions",
  ".clang-format",
  ".flake8",
  ".pylintrc",
  ".markdownlint.json",
  ".stylelintrc",
  ".stylelintrc.json",
]);

/** Sensitive credential / private key filenames that must never be published or delivered. */
export const DELIVERABLE_SENSITIVE_NAME_RE =
  /^(?:credentials?(?:\.[^.]+)?|auth\.json|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|p12|pfx))$/i;

export function isSensitiveDeliverableFilename(name: string): boolean {
  return typeof name === "string" && DELIVERABLE_SENSITIVE_NAME_RE.test(name);
}

/**
 * Returns true ONLY for exact-match benign project configuration dotfiles in `BENIGN_PROJECT_DOTFILES`
 * (never `.env*`, `.npmrc`, `.netrc`, `.git`, `.ssh`, `.DS_Store`, or any credential filename).
 */
export function isBenignProjectDotfile(basename: string): boolean {
  return (
    typeof basename === "string"
    && BENIGN_PROJECT_DOTFILES.has(basename)
    && !DELIVERABLE_SENSITIVE_NAME_RE.test(basename)
  );
}

/**
 * Fail-closed hidden path segment check over relative path segments:
 * - Any dot-segment in a parent directory (`index < segments.length - 1`) is ALWAYS disallowed.
 * - The final filename (`index === segments.length - 1`) may start with `.` ONLY if it is an
 *   exact-match benign project dotfile (`isBenignProjectDotfile`).
 */
export function hasDisallowedHiddenPathSegment(segments: readonly string[]): boolean {
  const flat: string[] = [];
  for (const raw of segments) {
    if (typeof raw !== "string") return true;
    for (const seg of raw.split(/[\\/]/)) flat.push(seg);
  }
  for (let i = 0; i < flat.length; i++) {
    const seg = flat[i]!;
    if (!seg.startsWith(".")) continue;
    if (i !== flat.length - 1 || !isBenignProjectDotfile(seg)) return true;
  }
  return false;
}
