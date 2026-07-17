import type { IssueSeverity } from "./contracts/skills.js";

export type HealthRuleId =
  | "H001"
  | "H002"
  | "H003"
  | "H004"
  | "H005"
  | "H006"
  | "H007"
  | "H008"
  | "H009"
  | "H010"
  | "H011"
  | "H012"
  | "H013"
  | "H014"
  | "H015";

export interface HealthRuleDefinition {
  id: HealthRuleId;
  code: string;
  title: string;
  severity: IssueSeverity;
}

/** Canonical Phase 4 health-rule registry (development plan section 10). */
export const HEALTH_RULES = {
  H001: { id: "H001", code: "broken-symlink", title: "Broken symlink", severity: "error" },
  H002: {
    id: "H002",
    code: "missing-skill-md",
    title: "Missing SKILL.md",
    severity: "warning",
  },
  H003: {
    id: "H003",
    code: "invalid-frontmatter",
    title: "Invalid frontmatter",
    severity: "warning",
  },
  H004: { id: "H004", code: "missing-name", title: "Missing name", severity: "warning" },
  H005: { id: "H005", code: "duplicate-copy", title: "Duplicate copy", severity: "info" },
  H006: {
    id: "H006",
    code: "content-conflict",
    title: "Content conflict",
    severity: "warning",
  },
  H007: { id: "H007", code: "unreadable-path", title: "Unreadable path", severity: "error" },
  H008: {
    id: "H008",
    code: "external-symlink-target",
    title: "External target",
    severity: "warning",
  },
  H009: {
    id: "H009",
    code: "nested-shadowing",
    title: "Nested shadowing",
    severity: "warning",
  },
  H010: {
    id: "H010",
    code: "ambiguous-platform-root",
    title: "Ambiguous platform root",
    severity: "warning",
  },
  H011: { id: "H011", code: "oversized-file", title: "Oversized file", severity: "info" },
  H012: { id: "H012", code: "path-escape", title: "Path escape", severity: "error" },
  H013: {
    id: "H013",
    code: "name-path-mismatch",
    title: "Name-path mismatch",
    severity: "info",
  },
  H014: {
    id: "H014",
    code: "shared-root-mutation-risk",
    title: "Shared-root mutation risk",
    severity: "warning",
  },
  H015: {
    id: "H015",
    code: "read-only-managed-source",
    title: "Read-only managed source",
    severity: "info",
  },
} as const satisfies Record<HealthRuleId, HealthRuleDefinition>;

export type HealthIssueCode = (typeof HEALTH_RULES)[HealthRuleId]["code"];

const HEALTH_RULE_BY_CODE = new Map<HealthIssueCode, HealthRuleDefinition>(
  Object.values(HEALTH_RULES).map((rule) => [rule.code, rule]),
);

export function healthRuleByCode(code: string): HealthRuleDefinition | null {
  return HEALTH_RULE_BY_CODE.get(code as HealthIssueCode) ?? null;
}
