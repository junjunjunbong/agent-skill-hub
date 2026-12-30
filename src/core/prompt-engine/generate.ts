import {
  buildReverseDependencyIndex,
  type CombinedDependencyImpact,
} from "../identity/dependencies.js";
import { pathModuleFor } from "../paths.js";
import type {
  GeneratedPrompt,
  PromptImpactInstanceDto,
  PromptRequest,
  PromptRiskLevel,
} from "../../shared/contracts/prompts.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import type { SkillInstanceDto } from "../../shared/contracts/skills.js";
import { ACTION_TEMPLATES, templatePreamble } from "./templates/index.js";

export type PromptGenerationErrorCode =
  | "no-scan"
  | "unknown-variant"
  | "unknown-instance"
  | "instance-variant-mismatch"
  | "unknown-platform-scope";

export class PromptGenerationError extends Error {
  constructor(
    readonly code: PromptGenerationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PromptGenerationError";
  }
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

// Unicode "Cc" covers C0, DEL and C1; U+2028/2029 also break lines.
const LINE_BREAKING = /[\p{Cc}\u2028\u2029]/gu;

/**
 * Untrusted display text on a single line. A frontmatter name may contain
 * newlines, and with them could forge a whole section of the prompt.
 */
function singleLine(value: string): string {
  return value.replace(LINE_BREAKING, " ").replace(/ {2,}/g, " ").trim();
}

/**
 * A path on a single line. Characters are escaped, not dropped: a path that
 * silently lost its newline could name a different, existing directory.
 */
function displayPath(value: string): string {
  return value.replace(
    LINE_BREAKING,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function displayPlatform(id: string, names: ReadonlyMap<string, string>): string {
  const name = names.get(id);
  return name === undefined ? id : `${singleLine(name)} (${id})`;
}

function archivePath(
  configDir: string,
  snapshot: ScanSnapshot,
  name: string,
  instance: SkillInstanceDto,
) {
  // Path semantics follow the snapshot's OS, not the generating host, so the
  // same snapshot + request renders the same prompt on every platform.
  const p = pathModuleFor(snapshot.os);
  const safeName =
    name
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "skill";
  const base = p.basename(instance.lexicalPath) || "instance";
  return p.join(
    configDir,
    "archive",
    safeName,
    snapshot.scanId,
    `${base}-${instance.id.slice(0, 8)}`,
  );
}

function listLines(values: readonly string[], empty = "- none"): string[] {
  return values.length === 0 ? [empty] : values.map((value) => `- ${value}`);
}

function impactWarnings(
  request: PromptRequest,
  impacts: readonly PromptImpactInstanceDto[],
  selectedInstances: readonly SkillInstanceDto[],
  /** Impact of the whole selection; selected instances are not dependents in it. */
  combinedImpact: CombinedDependencyImpact,
): string[] {
  const warnings = new Set<string>();
  const mutating = request.action !== "inspect";
  if (mutating && impacts.some((impact) => impact.sharedRoot)) {
    warnings.add(
      "HIGH: one or more source roots are shared by multiple platforms; a path change can affect every observer.",
    );
  }
  if (mutating && impacts.some((impact) => impact.readOnly)) {
    warnings.add(
      "HIGH: one or more instances are read-only or externally managed; do not modify the managed source without explicit authority.",
    );
  }
  if (
    selectedInstances.some((instance) => instance.issues.some((issue) => issue.ruleId === "H012"))
  ) {
    warnings.add(
      "HIGH: a selected instance has a path-escape finding; do not follow or mutate paths outside approved roots.",
    );
  }
  if (
    selectedInstances.some((instance) => instance.issues.some((issue) => issue.ruleId === "H008"))
  ) {
    warnings.add(
      "A selected link has an external target; inspect the link itself without reading or changing the external target.",
    );
  }
  if (
    (request.action === "unlink" || request.action === "repair-link") &&
    impacts.some((impact) => impact.linkType !== "symlink" && impact.linkType !== "junction")
  ) {
    warnings.add(
      "At least one selected instance is not recorded as a symlink or junction; stop rather than treating it as a link.",
    );
  }
  if (
    request.selectedPlatformIds.length > 0 &&
    impacts.some((impact) => impact.selectedPlatformIds.length < impact.platformIds.length)
  ) {
    warnings.add(
      "The selected platform scope is narrower than actual visibility; changing a shared path may still affect unselected observers.",
    );
  }
  const dependentCount = combinedImpact.dependentInstanceIds.length;
  const indirectPlatformIds = uniqueSorted(combinedImpact.indirectPlatformIds);
  if (mutating && dependentCount > 0) {
    warnings.add(
      `HIGH: ${dependentCount} dependent symlink/alias instance(s) point to a selected target or share its content; changing or archiving it can break them and affect: ${indirectPlatformIds.join(", ") || "no observed platforms"}.`,
    );
  }
  const unselectedIndirectIds = indirectPlatformIds.filter(
    (platformId) => !request.selectedPlatformIds.includes(platformId),
  );
  if (request.selectedPlatformIds.length > 0 && unselectedIndirectIds.length > 0) {
    warnings.add(
      `The selected platform scope does not cover ${unselectedIndirectIds.join(", ")}; changing a selected target also affects platforms that reach it through dependent links.`,
    );
  }
  if (mutating && impacts.some((impact) => impact.unknownExternalDependents === true)) {
    warnings.add(
      "Some roots or link targets could not be scanned; unknown links into a selected target may exist, so the listed impact can be incomplete.",
    );
  }
  if (request.action === "delete") {
    warnings.add(
      "Permanent deletion is not authorized by this prompt; archive first and require a separate confirmation after rescan.",
    );
  }
  if (selectedInstances.length > 1) {
    warnings.add(
      `The variant has ${selectedInstances.length} selected filesystem instances; verify every copy and link independently.`,
    );
  }
  return [...warnings].sort((left, right) => left.localeCompare(right));
}

function riskLevel(
  request: PromptRequest,
  impacts: readonly PromptImpactInstanceDto[],
  selectedInstances: readonly SkillInstanceDto[],
): PromptRiskLevel {
  if (request.action === "inspect") {
    return "low";
  }
  if (
    request.action === "delete" ||
    impacts.some(
      (impact) =>
        impact.sharedRoot ||
        impact.readOnly ||
        (impact.indirectDependentInstanceIds ?? []).length > 0,
    ) ||
    selectedInstances.some((instance) =>
      instance.issues.some((issue) => issue.ruleId === "H008" || issue.ruleId === "H012"),
    )
  ) {
    return "high";
  }
  return "medium";
}

export function generatePrompt(input: {
  snapshot: ScanSnapshot | null;
  request: PromptRequest;
  configDir: string;
  platforms: readonly PlatformDefinition[];
}): GeneratedPrompt {
  const { snapshot, request } = input;
  if (snapshot === null) {
    throw new PromptGenerationError("no-scan", "run a scan before generating a prompt");
  }
  const variant = snapshot.variants.find((entry) => entry.id === request.targetVariantId);
  if (variant === undefined) {
    throw new PromptGenerationError(
      "unknown-variant",
      `unknown variant in current snapshot: ${request.targetVariantId}`,
    );
  }
  const instanceById = new Map(snapshot.instances.map((instance) => [instance.id, instance]));
  const selectedIds = uniqueSorted(request.selectedInstanceIds);
  const selectedInstances = selectedIds.map((id) => {
    const instance = instanceById.get(id);
    if (instance === undefined) {
      throw new PromptGenerationError(
        "unknown-instance",
        `unknown instance in current snapshot: ${id}`,
      );
    }
    if (instance.variantId !== variant.id) {
      throw new PromptGenerationError(
        "instance-variant-mismatch",
        `instance ${id} does not belong to variant ${variant.id}`,
      );
    }
    return instance;
  });
  selectedInstances.sort(
    (left, right) =>
      left.lexicalPath.localeCompare(right.lexicalPath) || left.id.localeCompare(right.id),
  );

  const selectedIdSet = new Set(selectedIds);
  const observations = snapshot.observations.filter((entry) => selectedIdSet.has(entry.instanceId));
  const observedPlatforms = new Set(observations.map((entry) => entry.platformId));
  const requestedPlatforms = new Set(
    request.selectedPlatformIds.length === 0
      ? observedPlatforms
      : uniqueSorted(request.selectedPlatformIds),
  );
  for (const platformId of requestedPlatforms) {
    if (!observedPlatforms.has(platformId)) {
      throw new PromptGenerationError(
        "unknown-platform-scope",
        `platform ${platformId} does not observe any selected instance`,
      );
    }
  }

  const dependencyIndex = buildReverseDependencyIndex(snapshot);
  // An edit made through a link lands in its target, so it reaches everything
  // sharing that target. Every other action touches only the link entry.
  const dependencyQuery = { throughLinks: request.action === "edit" };
  const combinedImpact = dependencyIndex.impactOf(selectedIds, dependencyQuery);

  // A global and a project root leading to one directory share its rootId, so
  // the platforms of all of them observe what happens in there.
  const platformsByRootId = new Map<string, Set<string>>();
  for (const root of snapshot.roots) {
    const ids = platformsByRootId.get(root.rootId) ?? new Set<string>();
    root.platformIds.forEach((id) => ids.add(id));
    platformsByRootId.set(root.rootId, ids);
  }
  const impacts: PromptImpactInstanceDto[] = selectedInstances.map((instance) => {
    const platformIds = uniqueSorted(
      observations
        .filter((observation) => observation.instanceId === instance.id)
        .map((observation) => observation.platformId),
    );
    const dependencies = dependencyIndex.dependentsOf(instance.id, dependencyQuery);
    return {
      instanceId: instance.id,
      lexicalPath: instance.lexicalPath,
      resolvedPath: instance.resolvedPath,
      linkType: instance.linkType,
      symlinkTarget: instance.symlinkTarget,
      scope: instance.scope,
      readOnly:
        instance.readOnly ||
        observations.some(
          (observation) => observation.instanceId === instance.id && observation.readOnly,
        ),
      platformIds,
      selectedPlatformIds: platformIds.filter((platformId) => requestedPlatforms.has(platformId)),
      sharedRoot: (platformsByRootId.get(instance.sourceRootId)?.size ?? 0) > 1,
      indirectDependentInstanceIds: dependencies.dependentInstanceIds,
      indirectPlatformIds: dependencies.indirectPlatformIds,
      unknownExternalDependents: dependencies.unknownExternalDependents,
    };
  });
  const affectedPaths = uniqueSorted([
    ...impacts.flatMap((impact) => [
      impact.lexicalPath,
      ...(impact.resolvedPath !== null && impact.resolvedPath !== impact.lexicalPath
        ? [impact.resolvedPath]
        : []),
      ...(impact.symlinkTarget !== null ? [impact.symlinkTarget] : []),
    ]),
    ...combinedImpact.dependentPaths,
  ]);
  const affectedPlatforms = uniqueSorted(combinedImpact.allPlatformIds);
  const warnings = impactWarnings(request, impacts, selectedInstances, combinedImpact);
  const risk = riskLevel(request, impacts, selectedInstances);
  const names = new Map(input.platforms.map((platform) => [platform.id, platform.displayName]));
  const template = ACTION_TEMPLATES[request.action];
  const skillName = singleLine(variant.name);
  const archiveMappings = selectedInstances.map(
    (instance) =>
      `${displayPath(instance.lexicalPath)} -> ${displayPath(archivePath(input.configDir, snapshot, variant.name, instance))}`,
  );
  const targetLines = impacts.flatMap((impact, index) => [
    `Target ${index + 1}:`,
    `- instance id: ${impact.instanceId}`,
    `- lexical path: ${displayPath(impact.lexicalPath)}`,
    `- real path: ${impact.resolvedPath === null ? "unresolved" : displayPath(impact.resolvedPath)}`,
    `- link: ${impact.linkType}${impact.symlinkTarget === null ? "" : ` -> ${displayPath(impact.symlinkTarget)}`}`,
    `- scope: ${impact.scope}`,
    `- source: ${impact.readOnly ? "read-only or managed" : "writable"}${impact.sharedRoot ? "; shared root" : ""}`,
    `- observing platforms: ${impact.platformIds.length === 0 ? "none" : impact.platformIds.map((id) => displayPlatform(id, names)).join(", ")}`,
    `- selected platform scope: ${impact.selectedPlatformIds.length === 0 ? "none" : impact.selectedPlatformIds.map((id) => displayPlatform(id, names)).join(", ")}`,
  ]);
  const dependentIdSet = new Set(combinedImpact.dependentInstanceIds);
  const dependentLines = snapshot.instances
    .filter((instance) => dependentIdSet.has(instance.id))
    .map((instance) => {
      const platformIds = uniqueSorted(
        snapshot.observations
          .filter((observation) => observation.instanceId === instance.id)
          .map((observation) => observation.platformId),
      );
      const link =
        instance.symlinkTarget === null ? "" : ` -> ${displayPath(instance.symlinkTarget)}`;
      const platforms = platformIds.map((id) => displayPlatform(id, names)).join(", ") || "none";
      return `${displayPath(instance.lexicalPath)} (${instance.linkType}${link}; platforms: ${platforms})`;
    });

  const prompt = [
    ...templatePreamble(request.agentFlavor, request.mode),
    "",
    `# ${template.label}: ${skillName}`,
    "",
    "## Objective",
    template.objective,
    ...(request.userInstruction ? ["", "User instruction:", request.userInstruction] : []),
    "",
    "## Snapshot identity",
    `- snapshot id: ${snapshot.scanId}`,
    `- generated at: ${snapshot.generatedAt}`,
    `- variant id: ${variant.id}`,
    `- skill name: ${skillName}`,
    "Treat these identifiers as stale-sensitive evidence. Before changing anything, confirm the live paths still represent this variant and stop on mismatch.",
    "",
    "## Selected targets",
    ...targetLines,
    "",
    "## Complete observed impact",
    "Paths:",
    ...listLines(affectedPaths.map(displayPath)),
    "Platforms:",
    ...listLines(affectedPlatforms.map((id) => displayPlatform(id, names))),
    "Indirect dependents (impact only, not additional targets):",
    ...listLines(uniqueSorted(dependentLines)),
    `Unknown external dependents: ${
      combinedImpact.unknownExternalDependents
        ? "possible. Some roots or link targets were not scanned, so other links into the selected targets may exist."
        : "none indicated by this snapshot."
    }`,
    ...(request.action === "archive" || request.action === "delete"
      ? ["Archive mappings:", ...listLines(archiveMappings)]
      : []),
    "",
    `## Risk and warnings (${risk})`,
    ...listLines(warnings, "- no additional warnings"),
    "",
    "## Required preflight",
    "1. Resolve each listed lexical path without following unapproved targets and print the actual item type, real path, owner/permissions, and link target.",
    "2. Recompute the selected paths' platform/link/copy impact. Print any difference from this prompt before acting.",
    "3. Confirm the exact paths to change and the paths that must remain untouched. Never expand the scope from names, globs, or inferred directories.",
    "",
    "## Action steps",
    ...template.steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "## Safety boundaries",
    "- Do not modify any unlisted skill or path.",
    "- Do not use an unresolved variable, wildcard, broad recursive operation, or raw user text as a filesystem target.",
    "- Do not read or mutate an external link target unless it is explicitly approved and listed.",
    "- Preserve unrelated changes and never overwrite an existing backup or archive destination.",
    "",
    "## Verification and handoff",
    "1. Verify every selected and affected path, link target, and observing platform after the action.",
    "2. Run the skill's relevant test or a safe dry-run when available.",
    "3. Report changed paths, untouched related paths, test results, warnings, and exact rollback/restore steps.",
    "4. Tell the user to run Agent Skill Hub Rescan and inspect Changes for unexpected removals, broken links, or visibility changes.",
  ].join("\n");

  return {
    title: `${template.label} ${skillName}`,
    prompt,
    affectedPaths,
    affectedPlatforms,
    warnings,
    riskLevel: risk,
    generatedFromSnapshotId: snapshot.scanId,
    impacts,
    indirectAffectedInstanceIds: combinedImpact.dependentInstanceIds,
    indirectAffectedPaths: combinedImpact.dependentPaths,
    unknownExternalDependents: combinedImpact.unknownExternalDependents,
  };
}
