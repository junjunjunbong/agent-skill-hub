/** Control characters (C0, DEL, C1), line separators and bidirectional controls. */
const UNSAFE_TO_SHOW = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * One line of untrusted text, such as a file name from a package, that cannot
 * reorder or forge what is shown around it. Escaped, not dropped, because a path
 * that silently lost a character would name a different entry.
 */
export function escapeUnsafeText(value: string): string {
  return value.replace(
    UNSAFE_TO_SHOW,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
