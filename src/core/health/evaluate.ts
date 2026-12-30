import path from "node:path";
import type { PlatformDto } from "../../shared/contracts/platforms.js";
import type { SnapshotRootDto } from "../../shared/contracts/scans.js";
import type {
  HealthSummary,
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillIssue,
  SkillVariantDto,
} from "../../shared/contracts/skills.js";
import { HEALTH_RULES, healthRuleByCode, type HealthRuleId } from "../../shared/health-rules.js";
import type { SupportedOs } from "../../shared/os.js";
import { recordedTreeDigest } from "../identity/tree-digest.js";
import { isPathInside, normalizePathForId } from "../paths.js";

export interface HealthEvaluationInput {
  os: SupportedOs;
  approvedRealDirs: readonly string[];
  roots: readonly SnapshotRootDto[];
  platforms: readonly PlatformDto[];
  groups: readonly SkillGroupDto[];
  variants: readonly SkillVariantDto[];
  instances: readonly SkillInstanceDto[];
  observations: readonly PlatformObservationDto[];
}

export interface HealthEvaluationResult {
  roots: SnapshotRootDto[];
  variants: SkillVariantDto[];
  instances: SkillInstanceDto[];
}

function ruleIssue(ruleId: HealthRuleId, message: string): SkillIssue {
  const rule = HEALTH_RULES[ruleId];
  return { ruleId, code: rule.code, severity: rule.severity, message };
}

function normalizedIssues(issues: readonly SkillIssue[]): SkillIssue[] {
  return issues.map((issue) => {
    const rule = healthRuleByCode(issue.code);
    return rule === null ? { ...issue } : { ...issue, ruleId: rule.id, severity: rule.severity };
  });
}

function addRuleIssue(
  target: { issues: SkillIssue[] },
  ruleId: HealthRuleId,
  message: string,
): void {
  const rule = HEALTH_RULES[ruleId];
  if (target.issues.some((issue) => issue.ruleId === ruleId || issue.code === rule.code)) {
    return;
  }
  target.issues.push(ruleIssue(ruleId, message));
}

function compareIssues(left: SkillIssue, right: SkillIssue): number {
  const leftKey = `${left.ruleId ?? "Z999"}\0${left.code}\0${left.message}`;
  const rightKey = `${right.ruleId ?? "Z999"}\0${right.code}\0${right.message}`;
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function compactName(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitution = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + substitution,
      );
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/**
 * H013 deliberately ignores case and separators, then reports only a large
 * mismatch (less than 40% edit similarity). Small naming-style differences
 * such as `My Skill` versus `my-skill` remain healthy.
 */
function namesDifferSubstantially(name: string, directoryName: string): boolean {
  const left = compactName(name);
  const right = compactName(directoryName);
  if (left.length === 0 || right.length === 0 || left === right) {
    return false;
  }
  const longest = Math.max(left.length, right.length);
  return 1 - editDistance(left, right) / longest < 0.4;
}

function isActiveRoot(status: PlatformDto["globalRoots"][number]["status"]): boolean {
  return status === "exists-empty" || status === "exists-with-skills";
}

/**
 * `rootId` hashes the real path, so a global and a project (or approved) root
 * leading to the same directory share it. Only the scope tells them apart.
 */
function rootKey(scope: string, rootId: string): string {
  return `${scope}\0${rootId}`;
}

function emptyHealth(): HealthSummary {
  return { errorCount: 0, warningCount: 0, infoCount: 0 };
}

/**
 * Applies the Phase 4 H001-H015 rules after identity assembly. Existing
 * scanner findings become canonical health rules, while relationship-based
 * checks are derived from the complete snapshot graph.
 */
export function evaluateHealth(input: HealthEvaluationInput): HealthEvaluationResult {
  const roots = input.roots.map((root) => ({ ...root, issues: normalizedIssues(root.issues) }));
  const instances = input.instances.map((instance) => ({
    ...instance,
    nestedSkillDirs: [...instance.nestedSkillDirs],
    issues: normalizedIssues(instance.issues),
  }));
  const rootByKey = new Map(roots.map((root) => [rootKey(root.scope, root.rootId), root]));
  const instanceById = new Map(instances.map((instance) => [instance.id, instance]));
  const variantById = new Map(input.variants.map((variant) => [variant.id, variant]));

  // H005: identical content installed at multiple real paths. A verified digest
  // decides on its own, within the skill's group: a stray .DS_Store changes the
  // fast fingerprint, and with it the variant, but not the content. Unverified
  // members never count as copies. Members without any digest record (v0.3.0
  // snapshots, fast scans) keep the fingerprint semantics of their variant.
  const copies = new Map<string, SkillInstanceDto[]>();
  for (const variant of input.variants) {
    if (variant.skillMdHash.length === 0) {
      continue;
    }
    for (const instanceId of variant.instanceIds) {
      const instance = instanceById.get(instanceId);
      const digest = recordedTreeDigest(variant, instance);
      if (instance === undefined || digest === null) {
        continue;
      }
      const key =
        digest === undefined ? `variant\0${variant.id}` : `digest\0${variant.groupId}\0${digest}`;
      const members = copies.get(key);
      if (members === undefined) {
        copies.set(key, [instance]);
      } else {
        members.push(instance);
      }
    }
  }
  for (const members of copies.values()) {
    const realPaths = new Set(
      members.map((instance) =>
        normalizePathForId(instance.resolvedPath ?? instance.lexicalPath, input.os),
      ),
    );
    if (realPaths.size > 1) {
      for (const instance of members) {
        addRuleIssue(
          instance,
          "H005",
          `the same skill content is installed at ${realPaths.size} real paths`,
        );
      }
    }
  }

  // H006: one normalized name points at multiple contents, seen either in the
  // SKILL.md hashes or in the verified package digests behind them.
  for (const group of input.groups) {
    const variants = group.variantIds
      .map((id) => variantById.get(id))
      .filter((variant): variant is SkillVariantDto => variant !== undefined);
    const hashes = new Set(variants.map((variant) => variant.skillMdHash).filter(Boolean));
    const digests = new Set(
      variants
        .filter((variant) => variant.skillMdHash.length > 0)
        .flatMap((variant) =>
          variant.instanceIds.map((id) => recordedTreeDigest(variant, instanceById.get(id))),
        )
        .filter((digest) => typeof digest === "string"),
    );
    if (hashes.size > 1 || digests.size > 1) {
      const name = JSON.stringify(group.displayName);
      const message =
        hashes.size > 1
          ? `skill name ${name} has ${Math.max(hashes.size, digests.size)} content variants`
          : `skill name ${name} has ${digests.size} differing package content digests although SKILL.md matches`;
      for (const variant of variants) {
        for (const instanceId of variant.instanceIds) {
          const instance = instanceById.get(instanceId);
          if (instance !== undefined) {
            addRuleIssue(instance, "H006", message);
          }
        }
      }
    }
  }

  const observationsByInstance = new Map<string, PlatformObservationDto[]>();
  for (const observation of input.observations) {
    const existing = observationsByInstance.get(observation.instanceId);
    if (existing === undefined) {
      observationsByInstance.set(observation.instanceId, [observation]);
    } else {
      existing.push(observation);
    }
  }

  for (const instance of instances) {
    // H009: tree collection found another SKILL.md below this skill root.
    if (instance.nestedSkillDirs.length > 0) {
      addRuleIssue(
        instance,
        "H009",
        `nested SKILL.md directories may be shadowed: ${instance.nestedSkillDirs.join(", ")}`,
      );
    }

    // H012: a readable skill path must remain in its source and approval boundaries.
    const sourceRoot =
      rootByKey.get(rootKey(instance.scope, instance.sourceRootId)) ??
      roots.find((root) => root.rootId === instance.sourceRootId);
    const outsideSource =
      sourceRoot !== undefined && !isPathInside(sourceRoot.path, instance.lexicalPath, input.os);
    const outsideApproval =
      instance.skillMdPath !== null &&
      instance.resolvedPath !== null &&
      !input.approvedRealDirs.some((boundary) =>
        isPathInside(boundary, instance.resolvedPath as string, input.os),
      );
    if (outsideSource || outsideApproval) {
      addRuleIssue(
        instance,
        "H012",
        `skill path escapes its approved boundary: ${instance.resolvedPath ?? instance.lexicalPath}`,
      );
    }

    // H013: compare frontmatter name to the containing directory name.
    const variant = variantById.get(instance.variantId);
    const directoryName = path.basename(instance.lexicalPath);
    if (
      variant !== undefined &&
      instance.skillMdPath !== null &&
      namesDifferSubstantially(variant.name, directoryName)
    ) {
      addRuleIssue(
        instance,
        "H013",
        `frontmatter name ${JSON.stringify(variant.name)} differs substantially from directory ${JSON.stringify(directoryName)}`,
      );
    }

    // H015: managed/plugin observations and explicit read-only flags are not mutation-safe.
    const observations = observationsByInstance.get(instance.id) ?? [];
    if (
      instance.readOnly ||
      observations.some(
        (observation) => observation.readOnly || observation.sourceKind === "plugin",
      )
    ) {
      addRuleIssue(instance, "H015", "instance is read-only or managed by an external source");
    }
  }

  // H010: one platform has multiple distinct active global candidates.
  for (const platform of input.platforms) {
    const activeRoots = platform.globalRoots.filter((root) => isActiveRoot(root.status));
    const targets = new Set(
      activeRoots.map((root) => normalizePathForId(root.realPath ?? root.expandedPath, input.os)),
    );
    if (targets.size > 1) {
      for (const rootId of new Set(activeRoots.map((root) => root.rootId))) {
        const root = rootByKey.get(rootKey("global", rootId));
        if (root !== undefined) {
          addRuleIssue(
            root,
            "H010",
            `platform ${platform.displayName} has ${targets.size} active global roots`,
          );
        }
      }
    }
  }

  // H014: mutating one directory affects every platform observing it, through
  // whichever of the roots leading to it.
  const platformsByRootId = new Map<string, Set<string>>();
  for (const root of roots) {
    const ids = platformsByRootId.get(root.rootId) ?? new Set<string>();
    root.platformIds.forEach((id) => ids.add(id));
    platformsByRootId.set(root.rootId, ids);
  }
  for (const root of roots) {
    const platformIds = [...(platformsByRootId.get(root.rootId) ?? [])].sort();
    if (root.scanned && platformIds.length > 1) {
      addRuleIssue(
        root,
        "H014",
        `root is shared by ${platformIds.length} platforms: ${platformIds.join(", ")}`,
      );
    }
  }

  for (const root of roots) {
    root.issues.sort(compareIssues);
  }
  for (const instance of instances) {
    instance.issues.sort(compareIssues);
  }

  const variants = input.variants.map((variant) => {
    const health = emptyHealth();
    for (const instanceId of variant.instanceIds) {
      for (const issue of instanceById.get(instanceId)?.issues ?? []) {
        if (issue.severity === "error") {
          health.errorCount += 1;
        } else if (issue.severity === "warning") {
          health.warningCount += 1;
        } else {
          health.infoCount += 1;
        }
      }
    }
    return { ...variant, instanceIds: [...variant.instanceIds], health };
  });

  return { roots, variants, instances };
}
