/**
 * Glob matching for action and resource patterns.
 *
 * Supports `*` (any run of characters, including path separators) and `?`
 * (single character). Patterns are anchored to the full string. This is
 * deliberately simple and dependency-free; the resource paths we match
 * (".env", "src/auth.ts", "*.env") don't need full gitignore semantics.
 */
export function globMatch(pattern: string, value: string): boolean {
  const regex = globToRegExp(pattern);
  return regex.test(value);
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += escapeRegExp(ch);
  }
  out += "$";
  return new RegExp(out);
}

function escapeRegExp(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
