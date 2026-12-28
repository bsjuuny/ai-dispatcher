/**
 * Whether a finished change touches authentication, permissions, payment, security
 * or secrets, judged by file names and by the added and removed lines. Deliberately
 * broad. What a match does is set by `review.force_on_sensitive_change`.
 */
const PATHS = /auth|login|logout|session|token|permission|\brole|[_/.-](acl|rbac)\b|polic|guard|middleware|payment|billing|checkout|secur|secret|credential|crypt|password|passwd|(^|\/)\.env|\.pem$|\.key$/i;
const LINES: Array<[category: string, words: RegExp]> = [
  ['authentication or permission', /auth[a-z]*|permission|is_?admin|\badmin\b|\broles?\b|\bjwt\b|cookie|csrf|\bcors\b|oauth|인증|권한/i],
  ['payment', /payment|billing|결제/i],
  ['secrets or security', /password|passwd|secret|credential|api[_-]?key|access[_-]?token|encrypt|decrypt|비밀번호|보안/i],
];
const NOT_AUTH = /\bauthors?\b/gi;

/** Matched file paths, then one entry per category found in the changed lines. */
export function sensitiveChanges(changedFiles: string[], diff: string): string[] {
  const matched = changedFiles.filter((file) => PATHS.test(file.replace(NOT_AUTH, '')));
  const lines = diff
    .split('\n')
    .filter((line) => /^[+-](?![+-]{2} )/.test(line))
    .map((line) => line.replace(NOT_AUTH, ''));
  const categories = LINES.filter(([, words]) => lines.some((line) => words.test(line)))
    .map(([category]) => `changed lines: ${category}`);
  return [...matched, ...categories];
}
