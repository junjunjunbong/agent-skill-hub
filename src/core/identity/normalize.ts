/**
 * Canonical form of a skill name used for grouping (plan §7.1, §7.6).
 * Unicode-normalized, trimmed and lower-cased so "My Skill" and "my skill "
 * land in the same group while staying distinct variants when content
 * differs. Anything stronger (hyphen/underscore folding) would merge names
 * users consider different, so it stays minimal.
 */
export function normalizeSkillName(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}
