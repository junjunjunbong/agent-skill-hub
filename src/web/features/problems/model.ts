import type { HealthProblemDto, ProblemTargetKind } from "../../../shared/contracts/problems.js";
import type { IssueSeverity } from "../../../shared/contracts/skills.js";
import type { HealthRuleId } from "../../../shared/health-rules.js";

export type ProblemRuleFilter = "" | HealthRuleId | "operational";
export type ProblemSortKey = "severity" | "rule" | "path";

export interface ProblemFilters {
  search: string;
  severity: "" | IssueSeverity;
  ruleId: ProblemRuleFilter;
  targetKind: "" | ProblemTargetKind;
}

export const EMPTY_PROBLEM_FILTERS: ProblemFilters = {
  search: "",
  severity: "",
  ruleId: "",
  targetKind: "",
};

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 } as const;

export function filterProblems(
  problems: readonly HealthProblemDto[],
  filters: ProblemFilters,
): HealthProblemDto[] {
  const needle = filters.search.trim().toLocaleLowerCase();
  return problems.filter((problem) => {
    if (filters.severity !== "" && problem.severity !== filters.severity) {
      return false;
    }
    if (
      filters.ruleId !== "" &&
      (filters.ruleId === "operational"
        ? problem.ruleId !== null
        : problem.ruleId !== filters.ruleId)
    ) {
      return false;
    }
    if (filters.targetKind !== "" && problem.target.kind !== filters.targetKind) {
      return false;
    }
    if (needle.length > 0) {
      const haystack = [
        problem.ruleId ?? "operational",
        problem.code,
        problem.title,
        problem.message,
        problem.target.label,
        problem.target.path,
        ...problem.target.platformIds,
      ]
        .join("\n")
        .toLocaleLowerCase();
      if (!haystack.includes(needle)) {
        return false;
      }
    }
    return true;
  });
}

export function sortProblems(
  problems: readonly HealthProblemDto[],
  sort: ProblemSortKey,
): HealthProblemDto[] {
  return [...problems].sort((left, right) => {
    let primary: number;
    if (sort === "severity") {
      primary = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    } else if (sort === "rule") {
      primary = (left.ruleId ?? "Z999").localeCompare(right.ruleId ?? "Z999");
    } else {
      primary = left.target.path.localeCompare(right.target.path);
    }
    if (primary !== 0) {
      return primary;
    }
    return `${left.target.path}\0${left.code}\0${left.id}`.localeCompare(
      `${right.target.path}\0${right.code}\0${right.id}`,
    );
  });
}
