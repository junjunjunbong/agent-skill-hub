import path from "node:path";
import type { ProblemsResponse, HealthProblemDto } from "../../shared/contracts/problems.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import type { SkillIssue } from "../../shared/contracts/skills.js";
import { HEALTH_RULES, healthRuleByCode } from "../../shared/health-rules.js";
import { sha256Hex } from "../ids.js";

const OPERATIONAL_TITLES: Record<string, string> = {
  "symlink-cycle": "Symlink cycle",
  "scan-depth-exceeded": "Scan depth exceeded",
  "file-tree-truncated": "File tree truncated",
};

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 } as const;

function canonicalIssue(issue: SkillIssue): {
  ruleId: HealthProblemDto["ruleId"];
  title: string;
  severity: HealthProblemDto["severity"];
} {
  const rule =
    issue.ruleId === undefined ? healthRuleByCode(issue.code) : HEALTH_RULES[issue.ruleId];
  return {
    ruleId: rule?.id ?? null,
    title: rule?.title ?? OPERATIONAL_TITLES[issue.code] ?? issue.code,
    severity: rule?.severity ?? issue.severity,
  };
}

function problemId(
  kind: HealthProblemDto["target"]["kind"],
  targetId: string,
  issue: SkillIssue,
): string {
  const rule = canonicalIssue(issue);
  // H001-H015 have one occurrence per target and stay stable even if their
  // explanatory message changes. Operational duplicates include the message.
  const occurrence = rule.ruleId ?? `${issue.code}:${issue.message}`;
  return sha256Hex(`${kind}:${targetId}:${occurrence}`);
}

function compareProblems(left: HealthProblemDto, right: HealthProblemDto): number {
  const severity = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (severity !== 0) {
    return severity;
  }
  const leftKey = `${left.ruleId ?? "Z999"}\0${left.target.path}\0${left.code}\0${left.id}`;
  const rightKey = `${right.ruleId ?? "Z999"}\0${right.target.path}\0${right.code}\0${right.id}`;
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

export function collectProblems(snapshot: ScanSnapshot): HealthProblemDto[] {
  const variantsById = new Map(snapshot.variants.map((variant) => [variant.id, variant]));
  const platformsByInstance = new Map<string, Set<string>>();
  for (const observation of snapshot.observations) {
    let ids = platformsByInstance.get(observation.instanceId);
    if (ids === undefined) {
      ids = new Set();
      platformsByInstance.set(observation.instanceId, ids);
    }
    ids.add(observation.platformId);
  }

  const problems: HealthProblemDto[] = [];
  for (const instance of snapshot.instances) {
    const variant = variantsById.get(instance.variantId);
    for (const issue of instance.issues) {
      const canonical = canonicalIssue(issue);
      problems.push({
        id: problemId("instance", instance.id, issue),
        ruleId: canonical.ruleId,
        code: issue.code,
        title: canonical.title,
        severity: canonical.severity,
        message: issue.message,
        target: {
          kind: "instance",
          id: instance.id,
          label: variant?.name ?? path.basename(instance.lexicalPath),
          path: instance.lexicalPath,
          variantId: instance.variantId,
          platformIds: [...(platformsByInstance.get(instance.id) ?? [])].sort(),
        },
      });
    }
  }

  for (const root of snapshot.roots) {
    for (const issue of root.issues) {
      const canonical = canonicalIssue(issue);
      problems.push({
        id: problemId("root", root.rootId, issue),
        ruleId: canonical.ruleId,
        code: issue.code,
        title: canonical.title,
        severity: canonical.severity,
        message: issue.message,
        target: {
          kind: "root",
          id: root.rootId,
          label: root.sourceLabel ?? path.basename(root.path),
          path: root.path,
          variantId: null,
          platformIds: [...root.platformIds].sort(),
        },
      });
    }
  }
  return problems.sort(compareProblems);
}

export function problemsResponse(snapshot: ScanSnapshot | null): ProblemsResponse {
  if (snapshot === null) {
    return {
      scanId: null,
      generatedAt: null,
      summary: { total: 0, errorCount: 0, warningCount: 0, infoCount: 0, byRule: {} },
      problems: [],
    };
  }
  const problems = collectProblems(snapshot);
  const summary: ProblemsResponse["summary"] = {
    total: problems.length,
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    byRule: {},
  };
  for (const problem of problems) {
    if (problem.severity === "error") {
      summary.errorCount += 1;
    } else if (problem.severity === "warning") {
      summary.warningCount += 1;
    } else {
      summary.infoCount += 1;
    }
    if (problem.ruleId !== null) {
      summary.byRule[problem.ruleId] = (summary.byRule[problem.ruleId] ?? 0) + 1;
    }
  }
  return {
    scanId: snapshot.scanId,
    generatedAt: snapshot.generatedAt,
    summary,
    problems,
  };
}
