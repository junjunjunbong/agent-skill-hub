import type { SkillIssueCode, IssueSeverity } from "./skills.js";
import type { HealthRuleId } from "../health-rules.js";

export type ProblemTargetKind = "instance" | "root";

export interface ProblemTargetDto {
  kind: ProblemTargetKind;
  id: string;
  label: string;
  path: string;
  variantId: string | null;
  platformIds: string[];
}

/** One stable, snapshot-derived problem occurrence used by Problems and Changes. */
export interface HealthProblemDto {
  id: string;
  ruleId: HealthRuleId | null;
  code: SkillIssueCode;
  title: string;
  severity: IssueSeverity;
  message: string;
  target: ProblemTargetDto;
}

export interface ProblemsSummaryDto {
  total: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  byRule: Partial<Record<HealthRuleId, number>>;
}

export interface ProblemsResponse {
  scanId: string | null;
  generatedAt: string | null;
  summary: ProblemsSummaryDto;
  problems: HealthProblemDto[];
}
